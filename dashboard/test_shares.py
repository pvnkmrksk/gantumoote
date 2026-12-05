# SPDX-License-Identifier: AGPL-3.0-or-later
"""Only synthetic sightings and access codes."""

import base64
from datetime import datetime, timedelta
from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

from . import server


class ShareRouteTests(unittest.TestCase):
    def test_share_cutoff_tracker_and_revocation(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.multiple(server, DATA=root, PRIVATE=root / "secrets"):
                with server.Dashboard(("127.0.0.1", 0)) as dashboard:
                    self.check_server(dashboard)

    def check_server(self, dashboard):
        thread = Thread(target=dashboard.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        try:
            port = dashboard.server_address[1]
            admin = {"Authorization": "Bearer " + dashboard.access}

            def request(path, headers=None, body=None):
                headers = dict(headers or {})
                with self.subTest(path=path):
                    connection = HTTPConnection("127.0.0.1", port, timeout=5)
                    try:
                        if body is not None:
                            headers["Content-Type"] = "application/json"
                        connection.request("GET" if body is None else "POST", path,
                                           None if body is None else json.dumps(body), headers)
                        response = connection.getresponse()
                        payload = response.read()
                        if response.getheader("Content-Type") == "application/json":
                            payload = json.loads(payload)
                        return response.status, payload, response.getheader("Set-Cookie")
                    finally:
                        connection.close()

            primary, other = [
                dashboard.portal.add({"name": name,
                                      "private_key": base64.b64encode(i.to_bytes(28, "big")).decode()})["id"]
                for i, name in enumerate(("Primary", "Other"), 1)
            ]
            status, share, _ = request("/shares/issue", admin, {"device_id": primary, "start_day": "2026-11-29"})
            self.assertEqual(status, 201)
            self.assertNotIn(share["key"].encode(), dashboard.shares.path.read_bytes())
            self.assertEqual(dashboard.shares.path.stat().st_mode & 0o777, 0o600)
            cutoff = datetime.fromisoformat(share["starts_at"])
            for device, second, lat in ((primary, -1, 1), (primary, 0, 2), (primary, 1, 3), (other, 1, 4)):
                dashboard.portal.save_reports(dashboard.portal.device(device), [{
                    "timestamp": (cutoff + timedelta(seconds=second)).isoformat(),
                    "latitude": lat, "longitude": 10, "accuracy_m": 25, "status": 64,
                }])
            self.assertEqual(request("/shared/history")[0], 401)
            self.assertEqual(request("/shared/assets/maplibre.js")[0], 401)
            status, _, cookie = request("/shared/session", {"X-Forwarded-Proto": "https"}, {"key": share["key"]})
            self.assertEqual(status, 200)
            self.assertIn("HttpOnly; SameSite=Lax; Path=/shared;", cookie)
            self.assertIn("; Secure", cookie)
            guest = {"Cookie": cookie.split(";")[0]}
            status, history, _ = request(f"/shared/history?device={other}&start=2020-01-01", guest)
            self.assertEqual(status, 200)
            self.assertEqual(history["tag"], "Primary")
            self.assertEqual([row["latitude"] for row in history["reports"]], [2, 3])
            self.assertEqual(set(history["reports"][0]), {"timestamp", "latitude", "longitude", "accuracy_m"})
            self.assertIn(b"/shared/assets/shared-view.js", request("/shared", guest)[1])
            for route in ("/api/devices", "/api/history", "/api/packets", "/flash", "/shares", "/shares/inventory"):
                self.assertEqual(request(route, guest)[0], 401)
            self.assertEqual(request("/api/ble/live", guest)[0], 401)
            self.assertNotIn(b"WALK_BOOT", request("/", guest)[1])
            self.assertEqual(request("/shares/issue", guest, {"device_id": other, "start_day": "2026-11-28"})[0], 401)
            self.assertEqual(request("/api/devices/delete", guest, {"id": primary})[0], 401)
            self.assertNotIn(share["key"], json.dumps(request("/shares/inventory", admin)[1]))
            self.assertEqual(request("/shares/revoke", admin, {"id": share["id"]})[0], 200)
            self.assertEqual(request("/shared/history", guest)[0], 401)
            self.assertEqual(request("/shared/session", body={"key": share["key"]})[0], 401)
        finally:
            dashboard.shutdown()
