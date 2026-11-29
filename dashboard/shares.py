# SPDX-License-Identifier: AGPL-3.0-or-later
"""Read-only, single-tracker links. Store only digests of the link credentials."""

from contextlib import closing
from datetime import date, datetime, time, timezone
from hashlib import sha256
import os
import re
import secrets
import sqlite3
from urllib.error import HTTPError

from . import watercolor

COOKIE = "gantu_share"
HTML = "text/html; charset=utf-8"
POLICY = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob: https://tiles.openfreemap.org; "
    "connect-src 'self' https://tiles.openfreemap.org; worker-src blob:; "
    "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
)
SHARED_ASSETS = {
    "share.css": "text/css",
    **dict.fromkeys(("shared-view.js", "maplibre.js", "map-view.js", "trajectory.js"), "application/javascript"),
    "maplibre.css": "text/css",
}
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}\Z")
FIELDS = ("timestamp", "latitude", "longitude", "accuracy_m", "temp_c")


class Shares:
    def __init__(self, path):
        self.path = path
        descriptor = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(descriptor)
        with closing(self.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS shares (
                id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL,
                starts_at TEXT NOT NULL, start_day TEXT NOT NULL, issued_at TEXT NOT NULL
            )""")

    def connect(self):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        return db

    def issue(self, device_id, start_day):
        if not isinstance(start_day, str):
            raise ValueError("Choose a start date.")
        day = date.fromisoformat(start_day)
        if day.isoformat() != start_day:
            raise ValueError("Choose a start date.")
        cutoff = datetime.combine(day, time.min).astimezone(timezone.utc).isoformat()
        token = secrets.token_urlsafe(32)
        ident = secrets.token_hex(16)
        with closing(self.connect()) as db, db:
            db.execute("INSERT INTO shares VALUES (?, ?, ?, ?, ?, ?)", (
                ident, sha256(token.encode()).hexdigest(), device_id, cutoff, start_day,
                datetime.now(timezone.utc).isoformat(),
            ))
        return {"id": ident, "key": token, "starts_at": cutoff}

    def lookup(self, token):
        if not isinstance(token, str) or not TOKEN.fullmatch(token):
            return None
        with closing(self.connect()) as db:
            return db.execute(
                "SELECT device_id, starts_at, start_day FROM shares WHERE digest=?",
                (sha256(token.encode()).hexdigest(),),
            ).fetchone()

    def inventory(self):
        with closing(self.connect()) as db:
            return [dict(row) for row in db.execute(
                "SELECT id, device_id, start_day, issued_at FROM shares ORDER BY issued_at DESC"
            )]

    def revoke(self, ident):
        if not isinstance(ident, str):
            raise ValueError("Choose a share to revoke.")
        with closing(self.connect()) as db, db:
            db.execute("DELETE FROM shares WHERE id=?", (ident,))


def scoped_history(portal, device, scope):
    cutoff = datetime.fromisoformat(scope["starts_at"])
    reports = []
    for report in portal.device_history(device)["reports"]:
        try:
            timestamp = datetime.fromisoformat(report["timestamp"].replace("Z", "+00:00"))
            if timestamp.tzinfo is None:
                timestamp = timestamp.replace(tzinfo=timezone.utc)
        except (AttributeError, ValueError):
            continue
        if timestamp >= cutoff:
            reports.append({field: report[field] for field in FIELDS if field in report})
    return {"tag": device["name"], "start_day": scope["start_day"], "starts_at": scope["starts_at"], "reports": reports}


class ShareRoutes:
    def share_scope(self, key):
        scope = self.server.shares.lookup(key)
        if scope:
            try:
                return scope, self.server.portal.device(scope["device_id"])
            except ValueError:
                pass
        return None, None

    def share_get(self, path):
        if path == "/shared/start.js":
            return self.share_asset("shared-start.js", "application/javascript")
        scope, device = self.share_scope(self.cookie_value(COOKIE))
        if path == "/shared":
            return self.share_page("shared.html" if scope else "shared-gate.html")
        if not scope:
            return self.send(401, {"error": "Open a valid tracker share link."})
        if path == "/shared/history":
            return self.send(200, scoped_history(self.server.portal, device, scope))
        if path.startswith("/shared" + watercolor.PREFIX):
            return self.watercolor_tile(path.removeprefix("/shared"))
        asset = path.removeprefix("/shared/assets/")
        if asset in SHARED_ASSETS and path.startswith("/shared/assets/"):
            return self.share_asset(asset, SHARED_ASSETS[asset])
        return self.send(404, {})

    def share_admin_get(self, path):
        if path == "/shares":
            return self.share_page("shares.html")
        if path == "/shares/admin.js":
            return self.share_asset("shares.js", "application/javascript")
        if path == "/shares/style.css":
            return self.share_asset("share.css", "text/css")
        if path == "/shares/inventory":
            devices = [{"id": row["id"], "name": row["name"]} for row in self.server.portal.devices()]
            return self.send(200, {"devices": devices, "shares": self.server.shares.inventory(),
                                   "today": date.today().isoformat()})
        return self.send(404, {})

    def share_post(self, path):
        try:
            data = self.read_json()
        except ValueError:
            return self.send(400, {"error": "Expected a JSON request."})
        if path == "/shared/session":
            key = data.get("key")
            scope, _ = self.share_scope(key)
            if not scope:
                return self.send(401, {"error": "This tracker link is invalid or was revoked."})
            secure = "; Secure" if self.headers.get("X-Forwarded-Proto") == "https" else ""
            cookie = f"{COOKIE}={key}; HttpOnly; SameSite=Lax; Path=/shared; Max-Age=2592000{secure}"
            return self.send(200, {}, headers={"Set-Cookie": cookie})
        try:
            if path == "/shares/issue":
                device = self.server.portal.device(data.get("device_id"))
                return self.send(201, self.server.shares.issue(device["id"], data.get("start_day")))
            self.server.shares.revoke(data.get("id"))
        except (TypeError, ValueError):
            return self.send(400, {"error": "Choose a valid tracker and start date."})
        return self.send(200, {})

    def share_page(self, name):
        return self.send(200, (self.share_root / name).read_bytes(), HTML,
                         headers={"Content-Security-Policy": POLICY})

    def share_asset(self, name, kind):
        return self.send(200, (self.share_root / "assets" / name).read_bytes(), kind)

    def watercolor_tile(self, path):
        tile = watercolor.coordinates(path)
        if tile is None:
            return self.send(404, {})
        try:
            image = watercolor.load_tile(*tile)
        except HTTPError as error:
            return self.send(404 if error.code == 404 else 502, {})
        except (OSError, ValueError):
            return self.send(502, {})
        return self.send(200, image, "image/jpeg", cache_control="private, max-age=604800")
