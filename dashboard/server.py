# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
"""Run the private dashboard and provider collector on loopback."""

import base64
from collections import OrderedDict
import csv
import hashlib
import hmac
import io
import ipaddress
import json
import logging
import os
import secrets
import signal
import sqlite3
import subprocess
import threading
import time
from datetime import date, datetime, timedelta, timezone
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pywebpush import WebPushException, webpush

from . import ble_day_web, flash, watercolor
from .ble import live_receptions, reception_history
from .ble_day import match_events, matches_csv
from .guide_view import guide_html, GUIDES
from .portal import ALL_TRACKERS, ClosingConnection, Portal
from .shares import ShareRoutes, Shares
from .settings import DATA, HERE, LOCAL_URL, PRIVATE, PUSH_DB, public_url, write_private

COOKIE_NAME = "gantu_session"
ASSETS = {
    "maplibre.css": "text/css",
    "maplibre.js": "application/javascript",
    "trajectory.js": "application/javascript",
    "ui.js": "application/javascript",
    "devices.js": "application/javascript",
    "refresh.js": "application/javascript",
    "icons.svg": "image/svg+xml",
    "ui.css": "text/css",
    "map-modes.css": "text/css",
    "map-view.js": "application/javascript",
    "flash.css": "text/css",
    "ble-day.js": "application/javascript",
    "ble-live.js": "application/javascript",
}
ICON = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192">
<rect width="192" height="192" rx="36" fill="#141119"/>
<circle cx="96" cy="96" r="47" fill="none" stroke="#ffb36a" stroke-width="6"/>
<circle cx="96" cy="96" r="15" fill="#ed8129"/></svg>"""


class Dashboard(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address):
        super().__init__(address, Handler)
        self.portal = Portal(DATA)
        self.login_failures = OrderedDict()
        self.login_lock = threading.Lock()
        PRIVATE.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.shares = Shares(PRIVATE / "tracker-shares.sqlite3")
        access_file = PRIVATE / "access-code.txt"
        if not access_file.is_file():
            write_private(access_file, secrets.token_urlsafe(32).encode() + b"\n")
        self.access = access_file.read_text().strip()
        self.session = hmac.new(self.access.encode(), b"gantu-browser-session", hashlib.sha256).hexdigest()
        self.vapid_key = PRIVATE / "vapid.pem"
        if not self.vapid_key.is_file():
            key = ec.generate_private_key(ec.SECP256R1())
            write_private(
                self.vapid_key,
                key.private_bytes(
                    serialization.Encoding.PEM,
                    serialization.PrivateFormat.PKCS8,
                    serialization.NoEncryption(),
                ),
            )
        key = serialization.load_pem_private_key(self.vapid_key.read_bytes(), password=None)
        public = key.public_key().public_bytes(
            serialization.Encoding.X962,
            serialization.PublicFormat.UncompressedPoint,
        )
        self.push_key = base64.urlsafe_b64encode(public).decode().rstrip("=")
        with self.push_db() as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS subscriptions(endpoint TEXT PRIMARY KEY, subscription TEXT NOT NULL)"
            )

    def login_limited(self, client):
        now = time.monotonic()
        with self.login_lock:
            expires, failures = self.login_failures.pop(client, (now + 60, 0))
            if expires <= now:
                expires, failures = now + 60, 0
            self.login_failures[client] = (expires, min(failures + 1, 9))
            if len(self.login_failures) > 2048:
                self.login_failures.popitem(last=False)
            return failures >= 8

    def push_db(self):
        return sqlite3.connect(DATA / PUSH_DB, timeout=15, factory=ClosingConnection)

    def history(self, device=None):
        data = self.portal.history(device)
        with self.push_db() as db:
            data["collector"]["subscribers"] = db.execute("SELECT COUNT(*) FROM subscriptions").fetchone()[0]
        return data

    def push(self, title, body, device_id=None):
        with self.push_db() as db:
            subscriptions = db.execute("SELECT endpoint, subscription FROM subscriptions").fetchall()
        delivered = 0
        for endpoint, subscription in subscriptions:
            try:
                webpush(
                    subscription_info=json.loads(subscription),
                    data=json.dumps({"title": title, "body": body, "device_id": device_id}),
                    vapid_private_key=str(self.vapid_key),
                    vapid_claims={"sub": public_url()},
                    timeout=10,
                    ttl=3600,
                )
                delivered += 1
            except WebPushException as error:
                if error.response is not None and error.response.status_code in (404, 410):
                    with self.push_db() as db:
                        db.execute("DELETE FROM subscriptions WHERE endpoint=?", (endpoint,))
            except Exception:
                logging.warning("A browser notification could not be delivered.")
        return delivered


class Handler(ShareRoutes, BaseHTTPRequestHandler):
    share_root = HERE
    server_version = "Gantumoote"
    sys_version = ""

    def log_message(self, *_):
        # Access logs can contain tracker paths. Keep only startup and operational messages.
        pass

    def send(self, code, body, kind="application/json", headers=None, *, cache_control="no-store"):
        if kind in ("application/json", "application/manifest+json"):
            body = json.dumps(body)
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache_control)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def bearer(self):
        value = self.headers.get("Authorization", "")
        return hmac.compare_digest(value.encode(), ("Bearer " + self.server.access).encode())

    def authorized(self):
        if self.bearer():
            return True
        value = self.cookie_value(COOKIE_NAME)
        return hmac.compare_digest(value.encode(), self.server.session.encode())

    def cookie_value(self, name):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(name)
        except CookieError:
            return ""
        return cookie.value if cookie else ""

    def appearance(self):
        try:
            mode = SimpleCookie(self.headers.get("Cookie", "")).get("gantu_appearance")
        except CookieError:
            mode = None
        return "street" if mode and mode.value == "street" else "watercolor"

    def login_client(self):
        client = self.client_address[0]
        if ipaddress.ip_address(client).is_loopback and self.headers.get("CF-Ray"):
            try:
                return str(ipaddress.ip_address(self.headers.get("CF-Connecting-IP", "")))
            except ValueError:
                pass
        return client

    def do_GET(self):
        url = urlsplit(self.path)
        path = url.path
        if path == "/shared" or path.startswith("/shared/"):
            return self.share_get(path)
        if path == "/manifest.json":
            return self.send(
                200,
                {
                    "id": "/",
                    "name": "Gantumoote",
                    "short_name": "Gantumoote",
                    "start_url": "/",
                    "display": "standalone",
                    "background_color": "#141119",
                    "theme_color": "#141119",
                    "icons": [
                        {"src": "/icon.svg", "sizes": "any", "type": "image/svg+xml", "purpose": "any"}
                    ],
                },
                "application/manifest+json",
            )
        if path == "/icon.svg":
            return self.send(200, ICON, "image/svg+xml")
        if path == "/sw.js":
            return self.send(200, (HERE / "sw.js").read_bytes(), "application/javascript")
        if not self.authorized():
            if path == "/":
                return self.send(200, (HERE / "login.html").read_bytes(), "text/html; charset=utf-8")
            return self.send(401, {"error": "Sign in required"})

        if path == "/":
            device = parse_qs(url.query).get("device", [None])[0]
            try:
                history = self.server.history(device)
            except ValueError:
                history = self.server.history()
            boot = json.dumps({"access": self.server.access, "history": history}).replace(
                "<", "\\u003c"
            )
            page = (HERE / "ui.html").read_text().replace("__BOOT_JSON__", boot)
            return self.send(200, page, "text/html; charset=utf-8")
        if path == "/shares" or path.startswith("/shares/"):
            return self.share_admin_get(path)
        if path.startswith(watercolor.PREFIX):
            return self.watercolor_tile(path)
        if path == "/flash":
            return self.send(200, flash.page(DATA, appearance=self.appearance()), "text/html; charset=utf-8", {
                "Content-Security-Policy": "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'",
            })
        if path in (ble_day_web.PAGE, ble_day_web.IMAGE, ble_day_web.DIAGNOSTICS,
                    ble_day_web.MATCHES, ble_day_web.EVENTS):
            today = date.today()
            try:
                day, tags = ble_day_web.selection(url.query, today)
            except ValueError:
                return self.send(400, {"error": "Choose a valid date and up to 12 tag names."})
            if path == ble_day_web.PAGE:
                return self.send(200, ble_day_web.page(day, tags, today, appearance=self.appearance()), "text/html; charset=utf-8",
                                 ble_day_web.PAGE_HEADERS)
            if path == ble_day_web.EVENTS:
                try:
                    events = match_events(day, tags)
                except (OSError, ValueError, sqlite3.Error):
                    return self.send(503, {"error": "Report details are temporarily unavailable."})
                return self.send(200, events, headers=ble_day_web.CHART_HEADERS)
            if path == ble_day_web.MATCHES:
                try:
                    csv_text = matches_csv(day, tags)
                except (OSError, ValueError, sqlite3.Error):
                    return self.send(503, {"error": "Advert matches are temporarily unavailable."})
                return self.send(200, csv_text, "text/csv", {
                    **ble_day_web.CHART_HEADERS,
                    "Content-Disposition": f'attachment; filename="ble-find-my-matches-{day}.csv"',
                })
            try:
                png = ble_day_web.plot(day, tags, diagnostics=path == ble_day_web.DIAGNOSTICS,
                                       appearance=self.appearance())
            except (OSError, subprocess.SubprocessError):
                return self.send(503, {"error": "The day plot is temporarily unavailable."},
                                 headers={"Retry-After": "30"})
            return self.send(200, png, "image/png", ble_day_web.CHART_HEADERS)
        if path == "/flash/ble.csv":
            since = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()[:16]
            with io.StringIO() as stream:
                writer = csv.writer(stream)
                writer.writerow(("tag", "minute_utc", "receptions", "last_seen_utc", "rssi_dbm", "status_byte"))
                writer.writerows(reception_history(DATA, since))
                return self.send(200, stream.getvalue(), "text/csv", {
                    "Content-Disposition": 'attachment; filename="pi-ble-last-24h.csv"',
                })
        if path.startswith("/flash/files/"):
            if self.headers.get("Sec-Fetch-Site") not in (None, "none", "same-origin"):
                return self.send(403, {"error": "Open the files from Flash history"})
            name = path.removeprefix("/flash/files/")
            contents = flash.download(DATA, name)
            if contents is None:
                return self.send(404, {"error": "Private file unavailable"})
            return self.send(200, contents, "application/octet-stream", {
                "Content-Disposition": f'attachment; filename="{name}"',
                "Cross-Origin-Resource-Policy": "same-origin",
            })
        if path.startswith("/assets/"):
            name = path.removeprefix("/assets/")
            if name in ASSETS:
                return self.send(200, (HERE / "assets" / name).read_bytes(), ASSETS[name])
        if path.startswith("/guides/"):
            name = path.removeprefix("/guides/")
            if name in GUIDES:
                return self.send(200, guide_html(name), "text/html; charset=utf-8")
        if path == "/api/devices":
            return self.send(200, self.server.portal.inventory())
        if path == "/api/ble/live":
            return self.send(200, live_receptions(DATA))
        if path == "/api/connections/apple/fetch":
            return self.send(200, self.server.portal.apple_fetch_status())
        if path == "/api/push-config":
            return self.send(200, {"public_key": self.server.push_key})
        if path in ("/api/history", "/api/packets", "/history.csv"):
            query = parse_qs(url.query)
            device = query.get("device", [None])[0]
            try:
                if path == "/api/packets":
                    return self.send(200, self.server.portal.packets(device))
                history = self.server.history(device)
                if path == "/api/history":
                    if history["provider"] == "hubble" and query.get("packets") == ["1"]:
                        history["packets"] = self.server.portal.packets(history["device_id"])["packets"]
                    return self.send(200, history)
            except ValueError:
                return self.send(404, {"error": "Device not found"})
            with io.StringIO() as stream:
                fields = ["timestamp", "latitude", "longitude", "accuracy_m", "status", "temp_c"]
                if device == ALL_TRACKERS:
                    fields += ["device_id", "device_name", "provider"]
                writer = csv.DictWriter(stream, fieldnames=fields, extrasaction="ignore")
                writer.writeheader()
                for report in history["reports"]:
                    name = report.get("device_name", "")
                    if name.lstrip().startswith(("=", "+", "-", "@")):
                        report = {**report, "device_name": "'" + name}
                    writer.writerow(report)
                return self.send(
                    200,
                    stream.getvalue(),
                    "text/csv",
                    {
                        "Content-Disposition": 'attachment; filename="gantu-history.csv"',
                    },
                )
        return self.send(404, {})

    def read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= 16384 or self.headers.get_content_type() != "application/json":
            raise ValueError("Expected a JSON body up to 16 KiB")
        data = json.loads(self.rfile.read(length))
        if not isinstance(data, dict):
            raise ValueError("Expected a JSON object")
        return data

    def subscribe(self, data):
        endpoint = data.get("endpoint", "")
        host = urlsplit(endpoint)
        hostname = host.hostname or ""
        keys = data.get("keys", {})
        allowed = hostname.endswith(".push.apple.com") or hostname in (
            "fcm.googleapis.com",
            "updates.push.services.mozilla.com",
        )
        if host.scheme != "https" or not allowed or host.port not in (None, 443):
            raise ValueError("Unsupported push service")
        if not keys.get("p256dh") or not keys.get("auth"):
            raise ValueError("Missing subscription keys")
        with self.server.push_db() as db:
            db.execute("INSERT OR REPLACE INTO subscriptions VALUES(?,?)", (endpoint, json.dumps(data)))
        return {"ok": True}

    def apple_sign_in_origin(self):
        origin = self.headers.get("Origin", "")
        if self.headers.get("Sec-Fetch-Site") not in (None, "same-origin"):
            return False
        if origin.startswith("https://"):
            return origin == public_url() and self.headers.get("X-Forwarded-Proto") == "https"
        if any(self.headers.get(name) for name in ("X-Forwarded-Proto", "X-Forwarded-For", "CF-Connecting-IP")):
            return False
        host = self.headers.get("Host", "")
        return (
            origin == f"http://{host}"
            and host.partition(":")[0] in ("localhost", "127.0.0.1")
        )

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/shared/session":
            return self.share_post(path)
        if path in ("/shares/issue", "/shares/revoke"):
            if not self.authorized():
                return self.send(401, {"error": "Sign in required"})
            return self.share_post(path)
        if path == "/session":
            if not self.bearer():
                if self.server.login_limited(self.login_client()):
                    return self.send(429, {"error": "Too many sign-in attempts. Try again in a minute."},
                                     headers={"Retry-After": "60"})
                return self.send(401, {"error": "Invalid access code"})
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            cookie = f"{COOKIE_NAME}={self.server.session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200{secure}"
            return self.send(200, {}, headers={"Set-Cookie": cookie})

        portal = self.server.portal
        if path == "/api/connections/apple/sign-in":
            if not self.bearer():
                return self.send(401, {"error": "Sign in to Gantumoote first."})
            if not self.apple_sign_in_origin():
                return self.send(403, {"error": "Open the configured Gantumoote HTTPS address or a local loopback connection."})
            try:
                data = self.read_json()
            except ValueError:
                return self.send(400, {"error": "Expected a JSON sign-in request."})
            try:
                return self.send(200, portal.request_apple_sign_in(data))
            except ValueError as error:
                return self.send(400, {"error": str(error)})
        actions = {
            "/api/devices": portal.add,
            "/api/devices/update": portal.toggle,
            "/api/devices/rename": portal.rename,
            "/api/devices/status-format": portal.set_status_format,
            "/api/devices/temp-unit": portal.set_temp_unit,
            "/api/devices/delete": portal.delete,
            "/api/devices/hubble-key": portal.save_hubble_key,
            "/api/connections/hubble": portal.connect,
            "/api/connections/apple/poll": portal.configure_apple_poll,
            "/api/connections/apple/fetch": portal.request_apple_fetch,
        }
        if path in actions:
            if not self.bearer():
                return self.send(401, {"error": "Sign in required"})
            try:
                return self.send(200, actions[path](self.read_json()))
            except ValueError as error:
                return self.send(400, {"error": str(error)})
            except (KeyError, TypeError):
                return self.send(400, {"error": "Invalid request"})
            except Exception:
                return self.send(500, {"error": "Could not save dashboard settings"})

        if not self.authorized():
            return self.send(401, {"error": "Sign in required"})
        if path == "/api/subscribe":
            try:
                return self.send(200, self.subscribe(self.read_json()))
            except (AttributeError, TypeError, ValueError):
                return self.send(400, {"error": "Invalid subscription"})
        if path == "/api/test-push":
            delivered = self.server.push("Gantumoote", "Notifications are working.")
            return self.send(200 if delivered else 409, {"delivered": delivered})
        return self.send(404, {})


def main():
    os.umask(0o077)
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s: %(message)s")
    stop = threading.Event()
    origin = urlsplit(LOCAL_URL)
    with Dashboard((origin.hostname, origin.port)) as server:
        worker = threading.Thread(target=server.portal.collect, args=(stop, server.push), daemon=True)
        worker.start()

        def shutdown(*_):
            stop.set()
            threading.Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, shutdown)
        signal.signal(signal.SIGINT, shutdown)
        print(f"Gantumoote at {LOCAL_URL}. Access code file: {PRIVATE / 'access-code.txt'}", flush=True)
        try:
            server.serve_forever()
        finally:
            stop.set()


if __name__ == "__main__":
    main()
