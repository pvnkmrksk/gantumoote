# SPDX-License-Identifier: AGPL-3.0-or-later
"""Verify the dashboard can serve a private local feed during an Apple outage."""

from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from unittest.mock import patch

from . import server


class LiveBLERouteTests(unittest.TestCase):
    def test_local_receptions_are_private_and_independent_of_apple(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            with patch.multiple(server, DATA=root, PRIVATE=root / "secrets"):
                with server.Dashboard(("127.0.0.1", 0)) as dashboard:
                    thread = Thread(target=dashboard.serve_forever, daemon=True)
                    thread.start()
                    try:
                        self.check_feed(root, dashboard)
                    finally:
                        dashboard.shutdown()
                        thread.join(timeout=5)

    def check_feed(self, root, dashboard):
        def request(path, headers=None):
            connection = HTTPConnection("127.0.0.1", dashboard.server_port, timeout=5)
            try:
                connection.request("GET", path, headers=headers or {})
                response = connection.getresponse()
                return response.status, response.read(), response.getheader("Cache-Control")
            finally:
                connection.close()

        path = "/api/ble/live"
        headers = {"Cookie": f"{server.COOKIE_NAME}={dashboard.session}"}
        dashboard.portal.apple_login = "UnauthorizedError"
        self.assertEqual(request(path)[0], 401)
        self.assertEqual(json.loads(request(path, headers)[1]), {
            "active": False, "updated_at": None, "tags": [],
        })

        now = datetime.now(timezone.utc)
        heard = now.isoformat()
        earlier = (now - timedelta(minutes=2)).isoformat()
        snapshot = {
            "updated_at": heard,
            "tags": {
                "Hagalu-001": {"last_seen": earlier, "rssi": None},
                "Irulu-002": {"last_seen": heard, "rssi": -67, "status_byte": 52},
            },
        }
        source = root / "ble-live.json"
        source.write_text(json.dumps(snapshot))
        code, payload, cache = request(path, headers)
        self.assertEqual((code, cache), (200, "no-store"))
        self.assertEqual(json.loads(payload), {
            "active": True, "updated_at": heard,
            "tags": [
                {"tag": "Irulu-002", "last_seen": heard, "rssi": -67},
                {"tag": "Hagalu-001", "last_seen": earlier, "rssi": None},
            ],
        })
        self.assertIn(b'id="piBleStatus"', request("/", headers)[1])
        self.assertNotIn(b'id="piBleStatus"', request("/")[1])

        snapshot["updated_at"] = earlier
        source.write_text(json.dumps(snapshot))
        stale = json.loads(request(path, headers)[1])
        self.assertFalse(stale["active"])
        self.assertEqual(stale["tags"][0]["last_seen"], heard)
