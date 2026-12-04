# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).

import base64
import tempfile
import threading
import time
import unittest
from subprocess import CompletedProcess
from unittest.mock import patch

from .apple import sign_in_error
from .portal import Portal


class AppleSignInTests(unittest.TestCase):
    def test_service_unavailable_has_its_own_message(self):
        class AppleServiceUnavailableError(Exception):
            status_code = 503

        self.assertIn("Apple sign-in is unavailable", sign_in_error(AppleServiceUnavailableError()))

    def wait_for(self, portal, attempt, state):
        for _ in range(100):
            result = portal.request_apple_sign_in({"action": "status", "id": attempt})
            if result["state"] == state:
                return result
            time.sleep(0.01)
        self.fail(f"Expected {state}, got {result}")

    def test_browser_recovers_collection_after_apple_rejects_saved_session(self):
        with tempfile.TemporaryDirectory() as root:
            portal = Portal(root)
            tag = portal.add({
                "name": "Test tag",
                "private_key": base64.b64encode((1).to_bytes(28, "big")).decode(),
            })["id"]
            stop = threading.Event()
            push = lambda *_: None
            with patch("dashboard.portal.subprocess.run", return_value=CompletedProcess(
                [], 0, '{"ok":false,"error":"UnauthorizedError","http_status":401}'
            )):
                portal.apple(stop, push)
            self.assertEqual(portal.inventory()["apple_sign_in_reason"], "UnauthorizedError")
            self.assertEqual(portal.device(tag)["state"], "needs_login")

            def authenticate(email, password, verify):
                self.assertEqual((email, password), ("test@example.org", "test-password"))
                self.assertEqual(verify(True), "123456")

            with patch("dashboard.apple.authenticate", side_effect=authenticate):
                attempt = portal.request_apple_sign_in({
                    "action": "start", "email": "test@example.org", "password": "test-password",
                })["id"]
                challenge = self.wait_for(portal, attempt, "verification")
                self.assertTrue(challenge["prompt_sent"])
                with self.assertRaises(ValueError):
                    portal.request_apple_sign_in({"action": "verify", "id": "wrong", "code": "123456"})
                portal.request_apple_sign_in({"action": "verify", "id": attempt, "code": "123456"})
                self.wait_for(portal, attempt, "signed_in")

            self.assertIsNone(portal.inventory()["apple_sign_in_reason"])
            self.assertEqual(portal.apple_fetch_status()["state"], "queued")
            with patch("dashboard.portal.subprocess.run", return_value=CompletedProcess(
                [], 0, '{"ok":true,"devices":{}}'
            )):
                portal.apple(stop, push)
            self.assertEqual(portal.device(tag)["state"], "ok")

    def test_cancelled_challenge_keeps_existing_collector_state(self):
        with tempfile.TemporaryDirectory() as root:
            portal = Portal(root)
            with patch("dashboard.apple.authenticate", side_effect=lambda _e, _p, verify: verify(False)):
                attempt = portal.request_apple_sign_in({
                    "action": "start", "email": "test@example.org", "password": "test-password",
                })["id"]
                self.assertFalse(self.wait_for(portal, attempt, "verification")["prompt_sent"])
                portal.request_apple_sign_in({"action": "cancel", "id": attempt})
                self.wait_for(portal, attempt, "cancelled")
            self.assertEqual(portal.apple_fetch_status()["state"], "idle")
