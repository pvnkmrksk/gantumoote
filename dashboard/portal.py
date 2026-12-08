# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
"""Device registry and serialized provider collection; never return credentials."""

import base64
import hashlib
import json
import logging
import math
import random
import re
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.parse import quote, urlencode
from urllib.error import HTTPError
from cryptography.hazmat.primitives.asymmetric import ec

from .apple import BrowserSignIn, FULL_LOOKBACK_HOURS, MAX_KEYS_PER_BATCH
from .hubble_ble import TEMP_UNIT, VCC_UNIT, parse_sensors
from .settings import PROJECT, REGISTRY, write_private

DEFAULT_APPLE_POLL_MINUTES = 20
RECENT_APPLE_LOOKBACK_HOURS = 12
MEDIUM_APPLE_LOOKBACK_HOURS = 24
APPLE_LOOKBACK_OVERLAP_HOURS = 6
MIN_MANUAL_APPLE_FETCH_SECONDS = 120
RELOAD_APPLE_COOLDOWN_SECONDS = 300
MAX_PERSISTED_POLL_DELAY_SECONDS = 86400
ALL_TRACKERS = "all"
TIMESYNC_MARKER = Path("/run/systemd/timesync/synchronized")
CLOCK_RETRY_SECONDS = 15


def apple_lookback_hours(checked_at, now_ts=None):
    """Pull full 7-day history on first fetch, then narrow progressively to 12h/24h once caught up."""
    if not checked_at:
        return FULL_LOOKBACK_HOURS
    try:
        checked_ts = (
            datetime.fromisoformat(checked_at.replace("Z", "+00:00")).astimezone(timezone.utc).timestamp()
        )
    except (AttributeError, TypeError, ValueError):
        return FULL_LOOKBACK_HOURS
    current_ts = time.time() if now_ts is None else now_ts
    age_hours = max(0.0, (current_ts - checked_ts) / 3600)
    if age_hours <= RECENT_APPLE_LOOKBACK_HOURS - APPLE_LOOKBACK_OVERLAP_HOURS:
        return RECENT_APPLE_LOOKBACK_HOURS
    if age_hours <= MEDIUM_APPLE_LOOKBACK_HOURS - APPLE_LOOKBACK_OVERLAP_HOURS:
        return MEDIUM_APPLE_LOOKBACK_HOURS
    return min(FULL_LOOKBACK_HOURS, math.ceil(age_hours + APPLE_LOOKBACK_OVERLAP_HOURS))


def apple_poll_jitter(interval_seconds):
    """Add 0-10% positive jitter (capped at 2 min) so scheduled polls aren't metronomic."""
    return random.uniform(0.0, min(120.0, max(0.0, interval_seconds) * 0.1))


def clock_synchronized():
    """Wait for systemd-timesyncd on hosts without a battery-backed RTC before minting 30s CoreADI OTPs."""
    if TIMESYNC_MARKER.exists():
        return True
    if TIMESYNC_MARKER.parent.is_dir():
        return False
    return True

# The chip's temperature unit is global, so a tag that also sends temperature in its Find My status byte
# (0.5 degC steps) sends Hubble's 2-byte temperature in 0.5 degC too. Set per Hubble device.
HUBBLE_TEMP_UNITS = (0.01, 0.5)


# What an OpenHaystack tag puts in its Find My status byte (advert byte 6), which finders copy into
# every location report. Plain tags send 0x00. gantu-tag's temperature configs send the IN100's
# temperature as one signed byte in 0.5 degC steps (On-Chip Measurement Units: 0.5).
STATUS_FORMATS = {"temp_half_c": "Temperature, signed byte × 0.5 °C"}


def status_temperature(fmt, status):
    """Decode a report's status byte for a device whose tag carries temperature there, else None."""
    if fmt != "temp_half_c" or isinstance(status, bool) or not isinstance(status, int) or not 0 <= status <= 255:
        return None
    return (status - 256 if status > 127 else status) * 0.5


def now():
    return datetime.now(timezone.utc).isoformat()


def timestamp(value):
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc).isoformat()
    return datetime.fromisoformat(value.replace("Z", "+00:00")).astimezone(timezone.utc).isoformat()


class ClosingConnection(sqlite3.Connection):
    def __exit__(self, *args):
        try:
            return super().__exit__(*args)
        finally:
            self.close()


def location_db(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    c = sqlite3.connect(path, timeout=15, factory=ClosingConnection)
    c.execute("PRAGMA journal_mode=WAL")
    c.execute(
        "CREATE TABLE IF NOT EXISTS sightings(timestamp TEXT,latitude REAL,longitude REAL,accuracy_m REAL,first_fetched_at TEXT,UNIQUE(timestamp,latitude,longitude,accuracy_m))"
    )
    c.execute("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT)")
    if "status" not in {row[1] for row in c.execute("PRAGMA table_info(sightings)")}:
        c.execute("ALTER TABLE sightings ADD COLUMN status INTEGER")  # Find My status byte, NULL if unknown
    return c


def valid_key(encoded):
    try:
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) != 28:
            raise ValueError()
        ec.derive_private_key(int.from_bytes(raw, "big"), ec.SECP224R1())
        # cryptography may reduce some scalars modulo the order; reject non-canonical keys.
        if int.from_bytes(raw, "big") >= 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFF16A2E0B8F03E13DD29455C5C2A3D:
            raise ValueError()
        return raw
    except Exception:
        raise ValueError("Use a valid 28-byte OpenHaystack private key in standard base64") from None


def hubble_sensors(packet, temp_unit=TEMP_UNIT):
    """Read the decrypted seven-byte Gantu payload returned by Hubble."""
    device = packet.get("device")
    encoded = device.get("payload") if isinstance(device, dict) else None
    if not isinstance(encoded, str) or len(encoded) != 12:
        return None
    try:
        return parse_sensors(base64.b64decode(encoded, validate=True), temp_unit)
    except ValueError:
        return None


def hubble_temp_unit(cfg):
    unit = cfg.get("temp_unit")
    return unit if unit in HUBBLE_TEMP_UNITS else TEMP_UNIT


class Portal:
    def __init__(self, root):
        self.root = Path(root)
        self.path = self.root / REGISTRY
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        with self.db() as c:
            c.executescript("""
                CREATE TABLE IF NOT EXISTS devices (
                    id TEXT PRIMARY KEY, name TEXT, provider TEXT, active INTEGER, config TEXT,
                    state TEXT DEFAULT 'waiting', error TEXT, checked_at TEXT,
                    next_poll REAL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS connections (
                    id TEXT PRIMARY KEY, org_id TEXT UNIQUE, secret_file TEXT, cursor TEXT,
                    next_poll REAL DEFAULT 0, next_discovery REAL DEFAULT 0,
                    state TEXT DEFAULT 'waiting', error TEXT, failures INTEGER DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS collector_settings (
                    key TEXT PRIMARY KEY, value INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS packets (
                    device_id TEXT, fingerprint TEXT, observed_at TEXT, payload TEXT,
                    PRIMARY KEY(device_id, fingerprint)
                );
                CREATE TABLE IF NOT EXISTS hubble_receipts (
                    device_id TEXT PRIMARY KEY, received_at TEXT NOT NULL
                );
            """)
            if "deleted" not in {row["name"] for row in c.execute("PRAGMA table_info(devices)")}:
                c.execute("ALTER TABLE devices ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0")
            setting = c.execute(
                "SELECT value FROM collector_settings WHERE key='apple_poll_minutes'"
            ).fetchone()
            apple_state = c.execute(
                """SELECT MAX(next_poll), MAX(checked_at),
                          MAX(CASE WHEN state='backoff' AND coalesce(error,'')!='ClockUnsynchronized'
                                   THEN 1 ELSE 0 END)
                   FROM devices WHERE provider='openhaystack' AND active=1 AND deleted=0"""
            ).fetchone()
        self.apple_poll_minutes = setting[0] if setting else DEFAULT_APPLE_POLL_MINUTES
        now_ts = time.time()
        persisted_next = apple_state[0] if apple_state and apple_state[0] else 0
        self.apple_next = (
            min(persisted_next, now_ts + MAX_PERSISTED_POLL_DELAY_SECONDS) if persisted_next > now_ts else 0
        )
        self.apple_failures = 1 if self.apple_next and apple_state and apple_state[2] else 0
        self.apple_last_fetch = 0
        if apple_state and apple_state[1]:
            try:
                checked_ts = (
                    datetime.fromisoformat(apple_state[1].replace("Z", "+00:00"))
                    .astimezone(timezone.utc)
                    .timestamp()
                )
                self.apple_last_fetch = min(checked_ts, now_ts)
            except ValueError:
                self.apple_last_fetch = 0
        self.apple_login = None
        self.apple_waiting_clock = False
        self.apple_sign_in = BrowserSignIn(self.apple_signed_in)
        self.apple_running = False
        self.apple_progress = {"state": "idle"}

    def db(self):
        c = sqlite3.connect(self.path, timeout=15, factory=ClosingConnection)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        return c

    def devices(self):
        with self.db() as c:
            rows = c.execute("SELECT * FROM devices WHERE deleted=0 ORDER BY rowid").fetchall()
        return [dict(r) for r in rows]

    def device(self, ident):
        with self.db() as c:
            r = c.execute("SELECT * FROM devices WHERE id=? AND deleted=0", (ident,)).fetchone()
        if not r:
            raise ValueError("Device not found")
        return dict(r)

    @property
    def default(self):
        with self.db() as c:
            row = c.execute("SELECT id FROM devices WHERE deleted=0 ORDER BY rowid LIMIT 1").fetchone()
        return row["id"] if row else None

    def path_for(self, d):
        return self.root / json.loads(d["config"])["database"]

    def history(self, ident=None):
        with self.lock:
            ident = ident or self.default
            if ident == ALL_TRACKERS:
                return self.combined_history()
            if ident:
                return self.device_history(self.device(ident))
        return {
            "device_id": None,
            "tag": "Gantumoote",
            "provider": None,
            "reports": [],
            "report_count": 0,
            "checked_at": None,
            "latest_observation": None,
            "collector": {"state": "idle", "error": None, "next_poll_at": None},
        }

    def combined_history(self):
        devices = self.devices()
        histories = [self.device_history(device) for device in devices]
        reports = [
            {**report, "device_id": history["device_id"], "device_name": history["tag"], "provider": history["provider"]}
            for history in histories for report in history["reports"]
        ]
        reports.sort(key=lambda report: (report["timestamp"], report["device_id"]))
        return {
            "device_id": ALL_TRACKERS,
            "tag": "All trackers",
            "provider": None,
            "device_count": len(devices),
            "reports": reports,
            "report_count": len(reports),
            "checked_at": max((h["checked_at"] for h in histories if h["checked_at"]), default=None),
            "latest_observation": reports[-1]["timestamp"] if reports else None,
            "collector": {"state": "overview", "error": None, "next_poll_at": None},
        }

    def device_history(self, d):
        reports = []
        last_received = None
        cfg = json.loads(d["config"])
        fmt = cfg.get("status_format")
        if cfg.get("database") and self.path_for(d).is_file():
            with location_db(self.path_for(d)) as c:
                for *row, status in c.execute(
                    "SELECT timestamp,latitude,longitude,accuracy_m,status FROM sightings ORDER BY timestamp,latitude,longitude,accuracy_m"
                ):
                    report = dict(zip(["timestamp", "latitude", "longitude", "accuracy_m"], row))
                    if status is not None:
                        report["status"] = status
                        temp = status_temperature(fmt, status)
                        if temp is not None:
                            report["temp_c"] = temp
                    reports.append(report)
                row = c.execute("SELECT value FROM meta WHERE key='checked_at'").fetchone()
                checked = row[0] if row else d["checked_at"]
                last_received = c.execute("SELECT max(first_fetched_at) FROM sightings").fetchone()[0]
        else:
            checked = d["checked_at"]
        if d["provider"] == "hubble":
            with self.db() as c:
                received = c.execute(
                    "SELECT coalesce((SELECT received_at FROM hubble_receipts WHERE device_id=?), max(observed_at))"
                    " FROM packets WHERE device_id=?", (d["id"], d["id"])
                ).fetchone()[0]
            last_received = max(filter(None, (last_received, received)), default=None)
        unit = hubble_temp_unit(cfg) if d["provider"] == "hubble" else None
        if unit and reports:
            # A Hubble sighting is the relay's fix for one packet: give it that packet's temperature.
            temps = {}
            with self.db() as c:
                for row in c.execute("SELECT observed_at,payload FROM packets WHERE device_id=?", (d["id"],)):
                    sensors = hubble_sensors(json.loads(row["payload"]), unit)
                    if sensors:
                        temps[row["observed_at"]] = sensors["temp_c"]
            for report in reports:
                if report["timestamp"] in temps:
                    report["temp_c"] = temps[report["timestamp"]]
        return {
            "device_id": d["id"],
            "tag": d["name"],
            "provider": d["provider"],
            "status_format": fmt,
            "temp_unit": unit,
            "reports": reports,
            "report_count": len(reports),
            "checked_at": checked,
            "last_received_at": last_received,
            "latest_observation": reports[-1]["timestamp"] if reports else None,
            "collector": {
                "state": d["state"],
                "error": d["error"],
                "next_poll_at": datetime.fromtimestamp(d["next_poll"], timezone.utc).isoformat()
                if d["next_poll"]
                else None,
            },
        }

    def inventory(self):
        items = []
        with self.db() as c:
            packets = {r["device_id"]: r for r in c.execute("""
                SELECT packets.device_id, count(*) AS count, max(observed_at) AS observed,
                       coalesce(hubble_receipts.received_at, max(observed_at)) AS received
                FROM packets LEFT JOIN hubble_receipts ON packets.device_id=hubble_receipts.device_id
                GROUP BY packets.device_id
            """)}
            connections = [dict(r) for r in c.execute("SELECT id,org_id,state,error FROM connections")]
        for d in self.devices():
            cfg = json.loads(d["config"])
            count, latest, received, checked = 0, None, None, d["checked_at"]
            if cfg.get("database") and self.path_for(d).is_file():
                with location_db(self.path_for(d)) as c:
                    count, latest, received = c.execute(
                        "SELECT count(*), max(timestamp), max(first_fetched_at) FROM sightings"
                    ).fetchone()
                    row = c.execute("SELECT value FROM meta WHERE key='checked_at'").fetchone()
                    checked = row[0] if row else checked
            packet = packets.get(d["id"])
            items.append(
                {k: d[k] for k in ("id", "name", "provider", "active", "state", "error")}
                | {
                    "report_count": count,
                    "packet_count": packet["count"] if packet else 0,
                    "checked_at": checked,
                    "latest_observation": latest,
                    "latest_report_at": max(filter(None, (latest, packet["observed"] if packet else None)), default=None),
                    "last_received_at": max(filter(None, (received, packet["received"] if packet else None)), default=None),
                    "key_saved": d["provider"] == "hubble" and self.hubble_key_path(d["id"]).is_file(),
                    "status_format": cfg.get("status_format"),
                    "temp_unit": hubble_temp_unit(cfg) if d["provider"] == "hubble" else None,
                }
            )
        default = items[0]["id"] if items else None
        return {
            "devices": items, "connections": connections, "default_device": default,
            "apple_poll_minutes": self.apple_poll_minutes,
            "apple_sign_in_reason": self.apple_login,
        }

    def add(self, data):
        name = str(data.get("name", "")).strip()
        if not 1 <= len(name) <= 100:
            raise ValueError("Enter a device name (1–100 characters)")
        raw = valid_key(str(data.get("private_key", "")).strip())
        digest = hashlib.sha256(raw).hexdigest()
        with self.lock:
            for d in self.devices():
                if d["provider"] != "openhaystack":
                    continue
                cfg = json.loads(d["config"])
                p = self.root / cfg["key_file"]
                content = p.read_bytes()
                existing = base64.b64decode(content.strip()) if cfg.get("key_format") == "base64" else content
                if hashlib.sha256(existing).hexdigest() == digest:
                    raise ValueError("This OpenHaystack key is already registered")
            ident = uuid.uuid4().hex
            keyfile = f"secrets/devices/{ident}.b64"
            p = self.root / keyfile
            write_private(p, base64.b64encode(raw))
            cfg = {"key_file": keyfile, "key_format": "base64", "database": f"devices/{ident}.sqlite3"}
            try:
                with self.db() as c:
                    c.execute(
                        "INSERT INTO devices(id,name,provider,active,config) VALUES(?,?,?,?,?)",
                        (ident, name, "openhaystack", 1, json.dumps(cfg)),
                    )
            except sqlite3.Error:
                p.unlink(missing_ok=True)
                raise
            # Join the next existing Apple cycle; adding never starts an extra fetch.
            return {"id": ident}

    def toggle(self, data):
        enabled = data.get("active")
        if not isinstance(enabled, bool):
            raise ValueError("active must be boolean")
        with self.lock:
            d = self.device(str(data.get("id", "")))
            if d["provider"] != "openhaystack":
                raise ValueError(
                    "Hubble is collected by organization. Delete the device to stop collecting it."
                )
            with self.db() as c:
                c.execute(
                    "UPDATE devices SET active=?,state=?,error=NULL WHERE id=?",
                    (enabled, "waiting" if enabled else "archived", d["id"]),
                )
        return {"ok": True}

    def rename(self, data):
        """Rename an OpenHaystack tag. History and exports carry the new name from now on."""
        name = str(data.get("name", "")).strip()
        if not 1 <= len(name) <= 100:
            raise ValueError("Enter a device name (1–100 characters)")
        with self.lock:
            d = self.device(str(data.get("id", "")))
            if d["provider"] != "openhaystack":
                # Discovery copies every Hubble device's name from the organization on each sync.
                raise ValueError("Rename Hubble devices in the Hubble dashboard; the new name appears here at the next sync.")
            with self.db() as c:
                c.execute("UPDATE devices SET name=? WHERE id=?", (name, d["id"]))
        return {"ok": True}

    def set_status_format(self, data):
        """Say what an OpenHaystack tag sends in its Find My status byte: nothing (None) or a STATUS_FORMATS key."""
        fmt = data.get("status_format") or None
        if fmt is not None and fmt not in STATUS_FORMATS:
            raise ValueError("Unknown status byte format")
        with self.lock:
            d = self.device(str(data.get("id", "")))
            if d["provider"] != "openhaystack":
                raise ValueError("Only OpenHaystack tags carry a Find My status byte")
            cfg = json.loads(d["config"])
            if fmt:
                cfg["status_format"] = fmt
            else:
                cfg.pop("status_format", None)
            with self.db() as c:
                c.execute("UPDATE devices SET config=? WHERE id=?", (json.dumps(cfg), d["id"]))
        return {"ok": True}

    def set_temp_unit(self, data):
        """Say in what unit a Hubble tag sends its 2-byte temperature: 0.01 degC (default) or 0.5 degC."""
        unit = data.get("temp_unit")
        if unit not in HUBBLE_TEMP_UNITS or isinstance(unit, bool):
            raise ValueError("Temperature unit must be 0.01 or 0.5 °C")
        with self.lock:
            d = self.device(str(data.get("id", "")))
            if d["provider"] != "hubble":
                raise ValueError("Only Hubble tags send a temperature field")
            cfg = json.loads(d["config"])
            cfg["temp_unit"] = unit
            with self.db() as c:
                c.execute("UPDATE devices SET config=? WHERE id=?", (json.dumps(cfg), d["id"]))
        return {"ok": True}

    def delete(self, data):
        """Remove a device from the portal and stop collection, retaining its private files."""
        ident = str(data.get("id", ""))
        with self.lock, self.db() as c:
            device = c.execute("SELECT * FROM devices WHERE id=?", (ident,)).fetchone()
            if not device:
                raise ValueError("Device not found")
            c.execute("UPDATE devices SET deleted=1, active=0 WHERE id=?", (ident,))
            config = json.loads(device["config"])
            if device["provider"] == "hubble" and config.get("remote_id"):
                # Older registries may contain two entries bound to the same remote device.
                c.execute(
                    """UPDATE devices SET deleted=1, active=0 WHERE provider='hubble'
                             AND json_extract(config, '$.connection')=?
                             AND json_extract(config, '$.remote_id')=?""",
                    (config["connection"], config["remote_id"]),
                )
        return {"ok": True}

    def hubble_key_path(self, ident):
        return self.root / "secrets/devices" / f"{ident}.hubble.b64"

    def save_hubble_key(self, data):
        encoded = str(data.get("private_key", "")).strip()
        try:
            raw = (
                bytes.fromhex(encoded)
                if re.fullmatch(r"[a-fA-F0-9]{32}", encoded)
                else base64.b64decode(encoded, validate=True)
            )
        except ValueError:
            raw = b""
        if len(raw) != 16:
            raise ValueError("Enter a 16-byte Hubble key in hex or standard base64")
        with self.lock:
            device = self.device(str(data.get("id", "")))
            if device["provider"] != "hubble":
                raise ValueError("Select a Hubble device")
            write_private(self.hubble_key_path(device["id"]), base64.b64encode(raw))
        return {"ok": True}

    def connect(self, data):
        org = str(data.get("org_id", "")).strip()
        token = str(data.get("token", "")).strip()
        if (
            not re.fullmatch(r"[A-Za-z0-9_-]{1,120}", org)
            or not token
            or len(token) > 8192
            or any(ord(c) < 33 or ord(c) > 126 for c in token)
        ):
            raise ValueError("Enter a valid organization ID and API token")
        ident = hashlib.sha256(org.encode()).hexdigest()[:24]
        rel = f"secrets/hubble/{ident}.json"
        p = self.root / rel
        with self.lock:
            write_private(p, json.dumps({"token": token}).encode())
            with self.db() as c:
                c.execute(
                    "INSERT INTO connections(id,org_id,secret_file) VALUES(?,?,?) ON CONFLICT(org_id) DO UPDATE SET next_poll=0,next_discovery=0,state='waiting',error=NULL,failures=0",
                    (ident, org, rel),
                )
        return {"ok": True, "message": "Connection saved; discovery runs in the background"}

    def packets(self, ident):
        with self.lock:
            ident = ident or self.default
            if not ident:
                return {"packets": []}
            unit = hubble_temp_unit(json.loads(self.device(ident)["config"]))
            with self.db() as c:
                rows = c.execute(
                    "SELECT observed_at,payload FROM packets WHERE device_id=? ORDER BY observed_at DESC LIMIT 50",
                    (ident,),
                ).fetchall()
        packets = []
        for row in rows:
            packet = json.loads(row["payload"])
            entry = {"timestamp": row["observed_at"], "packet": packet}
            if sensors := hubble_sensors(packet, unit):
                entry["sensors"] = sensors
            packets.append(entry)
        return {"packets": packets}

    def status(self, ids, state, error=None, delay=0, *, record=True):
        from .diagnostics import POLL_STATES, record_poll

        findmy_tags = []
        next_poll = time.time() + delay if delay else 0
        with self.db() as c:
            for ident in ids:
                device = c.execute(
                    "UPDATE devices SET state=?,error=?,next_poll=? WHERE id=? AND active=1 AND deleted=0 "
                    "RETURNING name,provider",
                    (state, error, next_poll, ident),
                ).fetchone()
                if device and state in POLL_STATES and device[1] == "openhaystack":
                    findmy_tags.append(device[0])
        if record:
            record_poll(self.root, state, findmy_tags, error=error)

    def save_reports(self, d, reports):
        added = 0
        with location_db(self.path_for(d)) as c:
            for r in reports:
                lat = float(r["latitude"])
                lon = float(r["longitude"])
                acc = float(r["accuracy_m"])
                if not all(math.isfinite(v) for v in (lat, lon, acc)) or not (
                    -90 <= lat <= 90 and -180 <= lon <= 180 and acc >= 0
                ):
                    continue
                status = r.get("status")
                if isinstance(status, bool) or not isinstance(status, int) or not 0 <= status <= 255:
                    status = None
                key = (timestamp(r["timestamp"]), lat, lon, acc)
                result = c.execute(
                    "INSERT OR IGNORE INTO sightings(timestamp,latitude,longitude,accuracy_m,first_fetched_at,status)"
                    " VALUES(?,?,?,?,?,?)",
                    (*key, now(), status),
                )
                added += result.rowcount
                if not result.rowcount and status is not None:
                    # Sightings saved before the status byte was kept get it from Apple's 7-day history.
                    c.execute(
                        "UPDATE sightings SET status=? WHERE timestamp=? AND latitude=? AND longitude=?"
                        " AND accuracy_m=? AND status IS NULL",
                        (status, *key),
                    )
            c.execute("INSERT OR REPLACE INTO meta VALUES('checked_at',?)", (now(),))
        with self.db() as c:
            c.execute("UPDATE devices SET checked_at=? WHERE id=?", (now(), d["id"]))
        return added

    def configure_apple_poll(self, data):
        minutes = data.get("minutes")
        if type(minutes) is not int or not 1 <= minutes <= 1440:
            raise ValueError("Enter a whole number from 1 to 1440 minutes.")
        with self.lock:
            next_poll = self.apple_next
            with self.db() as c:
                c.execute(
                    "INSERT OR REPLACE INTO collector_settings VALUES('apple_poll_minutes',?)", (minutes,)
                )
                if next_poll and not (self.apple_failures or self.apple_login):
                    next_poll = max(time.time(), next_poll + 60 * (minutes - self.apple_poll_minutes))
                    c.execute(
                        "UPDATE devices SET next_poll=? WHERE provider='openhaystack' AND state='ok'"
                        " AND active=1 AND deleted=0",
                        (next_poll,),
                    )
            self.apple_poll_minutes = minutes
            self.apple_next = next_poll
        return {"minutes": minutes}

    def request_apple_sign_in(self, data):
        with self.lock:
            if data.get("action") == "start" and self.apple_running:
                raise ValueError("Apple is checking for reports. Try signing in again after that check finishes.")
            return self.apple_sign_in.request(data)

    def apple_signed_in(self):
        with self.lock:
            # A new session clears an authorization failure. Honor any active fetch backoff.
            if self.apple_login or not self.apple_failures:
                self.apple_next = 0
                self.apple_failures = 0
                self.apple_progress = {"id": uuid.uuid4().hex, "state": "queued"}
            self.apple_login = None

    def apple_fetch_status(self):
        with self.lock:
            return dict(self.apple_progress)

    def request_apple_fetch(self, data):
        source = data.get("source") if isinstance(data, dict) else None
        with self.lock:
            if self.apple_login:
                raise ValueError("Apple sign-in is needed before fetching again.")
            if self.apple_running or self.apple_progress["state"] == "queued":
                return self.apple_fetch_status()
            now_ts = time.time()
            if self.apple_failures and now_ts < self.apple_next:
                raise ValueError("Apple fetching is backing off. Try again after the next scheduled check.")
            if not any(d["active"] and d["provider"] == "openhaystack" for d in self.devices()):
                return {"state": "idle"}
            cooldown = RELOAD_APPLE_COOLDOWN_SECONDS if source == "reload" else MIN_MANUAL_APPLE_FETCH_SECONDS
            remaining = (self.apple_last_fetch + cooldown) - now_ts
            if self.apple_last_fetch and 0 < remaining <= cooldown:
                retry_at = datetime.fromtimestamp(self.apple_last_fetch + cooldown, timezone.utc).isoformat()
                if source == "reload":
                    return {"state": "recent", "retry_at": retry_at}
                wait = f"{math.ceil(remaining / 60)} min" if remaining > 60 else f"{math.ceil(remaining)} s"
                raise ValueError(f"Apple was checked recently. Wait {wait} before fetching again.")
            self.apple_next = 0
            self.apple_progress = {"id": uuid.uuid4().hex, "state": "queued"}
            return self.apple_fetch_status()

    def apple(self, stop, push):
        with self.lock:
            if self.apple_waiting_clock and clock_synchronized():
                self.apple_next = 0
            if self.apple_running or time.time() < self.apple_next or self.apple_sign_in.active():
                return
            ds = [d for d in self.devices() if d["provider"] == "openhaystack" and d["active"]]
            if not ds:
                if self.apple_progress["state"] == "queued":
                    self.apple_progress = {**self.apple_progress, "state": "idle"}
                return
            if self.apple_login:
                newly_added = [d["id"] for d in ds if d["state"] != "needs_login"]
                if newly_added:
                    self.status(newly_added, "needs_login", self.apple_login)
                return
            if not clock_synchronized():
                delay = CLOCK_RETRY_SECONDS
                self.apple_next = time.time() + delay
                first_wait = not self.apple_waiting_clock
                self.apple_waiting_clock = True
                self.status(
                    [d["id"] for d in ds],
                    "backoff",
                    "ClockUnsynchronized",
                    delay=delay,
                    record=first_wait,
                )
                retry_at = datetime.fromtimestamp(self.apple_next, timezone.utc).isoformat()
                self.apple_progress = {
                    **self.apple_progress,
                    "state": "backoff",
                    "error": "ClockUnsynchronized",
                    "retry_at": retry_at,
                }
                return
            self.apple_waiting_clock = False
            self.status([d["id"] for d in ds], "polling")
            self.apple_next = 0
            self.apple_running = True
            batch_id = self.apple_progress.get("id") if self.apple_progress["state"] == "queued" else uuid.uuid4().hex
            self.apple_progress = {"id": batch_id, "state": "polling"}
        try:
            self.fetch_apple(ds, push)
        finally:
            with self.lock:
                self.apple_running = False

    def fetch_apple(self, ds, push):
        ids = [d["id"] for d in ds]
        start = time.monotonic()
        try:
            now_ts = time.time()
            items = [
                {
                    "id": d["id"],
                    **json.loads(d["config"]),
                    "lookback_hours": apple_lookback_hours(d.get("checked_at"), now_ts),
                }
                for d in ds
            ]
            chunks = max(1, math.ceil(len(items) / MAX_KEYS_PER_BATCH))
            result = subprocess.run(
                [sys.executable, "-m", "dashboard.apple", "fetch"],
                cwd=PROJECT,
                input=json.dumps(items),
                capture_output=True,
                text=True,
                timeout=max(100, 60 * chunks + 40),
            )
            data = json.loads(result.stdout)
            if not data.get("ok"):
                error = data.get("error") or "FetchError"
                # Apple's report service may accept the same saved session on a later check.
                if error in (
                    "AppleLoginRequired",
                    "AppleSetupRequired",
                    "AppleSessionMissing",
                    "AppleIdentityMismatch",
                    "InvalidCredentialsError",
                    "InvalidStateError",
                ):
                    with self.lock:
                        self.apple_login = error
                        self.status(ids, "needs_login", self.apple_login)
                        self.apple_progress = {**self.apple_progress, "state": "needs_login"}
                    return
                raise ProviderError(error, data.get("http_status"), data.get("retry_after"))
            new_sightings = 0
            for d in ds:
                with self.lock:
                    try:
                        if not self.device(d["id"])["active"]:
                            continue
                    except ValueError:
                        continue
                    added = self.save_reports(d, data["devices"].get(d["id"], []))
                new_sightings += added
                if added:
                    push(
                        d["name"] + ": new location report", f"{added} new sighting(s).",
                        d["id"],
                    )
            with self.lock:
                interval = 60 * self.apple_poll_minutes
                delay = max(1, interval - (time.monotonic() - start)) + apple_poll_jitter(interval)
                self.apple_failures = 0
                self.apple_last_fetch = time.time()
                self.apple_next = self.apple_last_fetch + delay
                self.status(ids, "ok", delay=delay)
                self.apple_progress = {**self.apple_progress, "state": "ok", "added": new_sightings}
        except Exception as e:
            with self.lock:
                self.apple_failures += 1
                backoff = min(3600, 300 * 2 ** min(self.apple_failures - 1, 4))
                delay = max(60 * self.apple_poll_minutes, backoff)
                if isinstance(e, ProviderError):
                    rate_limit_floor = (
                        min(14400, 1800 * 2 ** min(self.apple_failures - 1, 3)) if e.code == 429 else 0
                    )
                    delay = max(delay, e.retry, rate_limit_floor)
                self.apple_next = time.time() + delay
                detail = (
                    f"{e.name}:{e.code}"
                    if isinstance(e, ProviderError) and e.code
                    else (e.name if isinstance(e, ProviderError) else type(e).__name__)
                )
                self.status(ids, "backoff", detail, delay)
                retry_at = datetime.fromtimestamp(self.apple_next, timezone.utc).isoformat()
                self.apple_progress = {
                    **self.apple_progress,
                    "state": "backoff",
                    "error": detail,
                    "retry_at": retry_at,
                }

    def hubble_request(self, con, path, cursor=None, query=None):
        token = json.loads((self.root / con["secret_file"]).read_text())["token"]
        headers = {
            "Authorization": "Bearer " + token,
            "Accept": "application/json",
            "User-Agent": "Gantumoote/1.0",
        }
        if cursor:
            headers["Continuation-Token"] = cursor
        url = "https://api.hubble.com" + path
        if query and not cursor:
            url += "?" + urlencode(query)
        try:
            with urlopen(Request(url, headers=headers), timeout=20) as response:
                body = response.read(20 * 1024 * 1024 + 1)
                if len(body) > 20 * 1024 * 1024:
                    raise ValueError("Response too large")
                return (
                    json.loads(body),
                    response.headers.get("Continuation-Token"),
                    int(response.headers.get("Retry-After") or 0),
                )
        except HTTPError as e:
            raise ProviderError("HubbleHTTP" + str(e.code), e.code, e.headers.get("Retry-After")) from None

    def discover(self, con):
        cursor = None
        for page in range(100):
            body, cursor, _ = self.hubble_request(
                con, "/v2/org/" + quote(con["org_id"], safe="") + "/devices", cursor, {"limit": 100}
            )
            for item in body.get("devices", []):
                remote = str(item.get("device_id") or item.get("id") or "")
                if not remote or len(remote) > 200:
                    continue
                name = str(item.get("name") or remote)[:100]
                ident = "h-" + hashlib.sha256((con["id"] + remote).encode()).hexdigest()[:24]
                with self.lock, self.db() as c:
                    bound = c.execute(
                        """SELECT id FROM devices WHERE provider='hubble'
                                         AND json_extract(config, '$.connection')=?
                                         AND json_extract(config, '$.remote_id')=?
                                         ORDER BY deleted DESC, id=? DESC, rowid LIMIT 1""",
                        (con["id"], remote, ident),
                    ).fetchone()
                    if bound:
                        ident = bound["id"]
                    cfg = {
                        "connection": con["id"],
                        "remote_id": remote,
                        "database": f"devices/{ident}.sqlite3",
                    }
                    c.execute(
                        # json_patch keeps settings made here (such as temp_unit) across every sync.
                        "INSERT INTO devices(id,name,provider,active,config) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET config=json_patch(devices.config,excluded.config),name=excluded.name",
                        (ident, name, "hubble", 1, json.dumps(cfg)),
                    )
            if not cursor:
                return
        raise ValueError("Device discovery exceeded page limit")

    def ingest_packets(self, con, packets, skip_unknown=False, received=None):
        with self.lock:
            return self.store_hubble_packets(con, packets, skip_unknown, received)

    def store_hubble_packets(self, con, packets, skip_unknown=False, received=None):
        with self.db() as c:
            devices = c.execute(
                """SELECT * FROM devices WHERE provider='hubble'
                                   AND json_extract(config, '$.connection')=? ORDER BY deleted, rowid""",
                (con["id"],),
            ).fetchall()
        mapping = {json.loads(d["config"]).get("remote_id"): d for d in devices}
        added = 0
        for packet in packets:
            device = packet.get("device") or {}
            remote = device.get("id") or device.get("device_id")
            d = mapping.get(remote)
            if not d:
                if skip_unknown:
                    # Still not listed after a fresh discovery (e.g. removed from the organization):
                    # skip it, so one stale packet can't hold up every other device's stream.
                    logging.warning("Skipped a Hubble packet from a device the organization doesn't list.")
                    continue
                raise UndiscoveredDevice("Undiscovered Hubble device; retry after discovery")
            if d["deleted"]:
                continue
            # Paused devices are still archived from the organization stream so the global cursor cannot lose their data.
            try:
                ts = timestamp(device.get("timestamp") or (packet.get("location") or {}).get("timestamp"))
            except (AttributeError, TypeError, ValueError, OverflowError, OSError):
                logging.warning("Skipped a Hubble packet without a usable timestamp.")
                continue
            encoded = json.dumps(packet, sort_keys=True, separators=(",", ":"))
            fingerprint = hashlib.sha256(encoded.encode()).hexdigest()
            with self.db() as c:
                inserted = c.execute(
                    "INSERT OR IGNORE INTO packets(device_id,fingerprint,observed_at,payload) "
                    "VALUES(?,?,?,?)", (d["id"], fingerprint, ts, encoded)
                ).rowcount
                if inserted:
                    c.execute("INSERT OR REPLACE INTO hubble_receipts VALUES(?,?)", (d["id"], now()))
            added += inserted
            if inserted and received is not None:
                received[d["id"]] = (d["name"], received.get(d["id"], (None, 0))[1] + inserted)
            loc = packet.get("location") or {}
            if (
                loc.get("timestamp")
                and loc.get("horizontal_accuracy") is not None
                and loc.get("latitude") is not None
                and loc.get("longitude") is not None
            ):
                # Terrestrial coordinates are the relay gateway's GPS fix, not on-board GPS.
                try:
                    self.save_reports(
                        d,
                        [
                            {
                                "timestamp": ts,
                                "latitude": loc["latitude"],
                                "longitude": loc["longitude"],
                                "accuracy_m": loc["horizontal_accuracy"],
                            }
                        ],
                    )
                except (TypeError, ValueError):
                    # The packet itself is archived above; only an unreadable location is left out.
                    logging.warning("Skipped an unreadable Hubble relay location.")
        return added

    def hubble(self, push):
        with self.db() as c:
            cons = [
                dict(r) for r in c.execute("SELECT * FROM connections WHERE next_poll<=?", (time.time(),))
            ]
        for con in cons:
            delay = 60
            state = "ok"
            error = None
            failures = 0
            try:
                if time.time() >= con["next_discovery"]:
                    self.discover(con)
                    with self.db() as c:
                        c.execute(
                            "UPDATE connections SET next_discovery=? WHERE id=?",
                            (time.time() + 300, con["id"]),
                        )
                cursor = con["cursor"]
                for page in range(5):
                    body, next_cursor, retry = self.hubble_request(
                        con,
                        "/v1/org/" + quote(con["org_id"], safe="") + "/packets",
                        cursor,
                        {"start": int(time.time()) - 7 * 86400},
                    )
                    packets = body.get("packets", [])
                    received = {}
                    try:
                        self.ingest_packets(con, packets, received=received)
                    except UndiscoveredDevice:
                        # Most likely registered since the last discovery: look again now, then skip
                        # packets from any device the organization still doesn't list.
                        self.discover(con)
                        with self.db() as c:
                            c.execute(
                                "UPDATE connections SET next_discovery=? WHERE id=?",
                                (time.time() + 300, con["id"]),
                            )
                        self.ingest_packets(con, packets, skip_unknown=True, received=received)
                    # Advance only after durable idempotent writes to every device database.
                    with self.db() as c:
                        c.execute("UPDATE connections SET cursor=? WHERE id=?", (next_cursor, con["id"]))
                    for ident, (name, count) in received.items():
                        push(name + ": Hubble packets received", f"{count} new packet(s) saved.", ident)
                    if not packets or retry or not next_cursor or next_cursor == cursor:
                        delay = max(60, retry)
                        break
                    cursor = next_cursor
                    delay = 5
                with self.db() as c:
                    for d in self.devices():
                        if json.loads(d["config"]).get("connection") == con["id"] and d["active"]:
                            c.execute(
                                "UPDATE devices SET state='ok',checked_at=?,error=NULL,next_poll=? WHERE id=?",
                                (now(), time.time() + delay, d["id"]),
                            )
            except Exception as e:
                failures = con["failures"] + 1
                delay = min(3600, 300 * 2 ** min(failures - 1, 4))
                error = e.name if isinstance(e, ProviderError) else type(e).__name__
                if isinstance(e, ProviderError) and e.code in (401, 403):
                    state = "needs_connection"
                    delay = 3600
                else:
                    state = "backoff"
                if isinstance(e, ProviderError) and e.code == 429:
                    delay = max(900, delay, e.retry)
                ids = [
                    d["id"]
                    for d in self.devices()
                    if json.loads(d["config"]).get("connection") == con["id"] and d["active"]
                ]
                self.status(ids, state, error, delay)
            with self.db() as c:
                c.execute(
                    "UPDATE connections SET next_poll=?,state=?,error=?,failures=? WHERE id=?",
                    (time.time() + delay, state, error, failures, con["id"]),
                )

    def collect(self, stop, push):
        while not stop.is_set():
            try:
                self.apple(stop, push)
            except Exception as error:
                logging.warning("Apple collection loop failed (%s).", type(error).__name__)
            if stop.is_set():
                return
            try:
                self.hubble(push)
            except Exception as error:
                logging.warning("Hubble collection loop failed (%s).", type(error).__name__)
            stop.wait(2)


class UndiscoveredDevice(ValueError):
    """A Hubble packet names a device the last discovery didn't list."""


class ProviderError(Exception):
    def __init__(self, name, code=None, retry=None):
        self.name = name
        self.code = code
        try:
            self.retry = max(0, float(retry or 0))
        except (TypeError, ValueError):
            self.retry = 0
