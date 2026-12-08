# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).

import asyncio
import base64
import io
import json
import sys
import tempfile
import threading
import time
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

from . import apple
from .apple import apply_fetch_windows, sign_in_error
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

    def test_browser_recovers_collection_when_no_session_is_saved(self):
        with tempfile.TemporaryDirectory() as root:
            portal = Portal(root)
            tag = portal.add({
                "name": "Test tag",
                "private_key": base64.b64encode((1).to_bytes(28, "big")).decode(),
            })["id"]
            stop = threading.Event()
            push = lambda *_: None
            with patch("dashboard.portal.subprocess.run", return_value=CompletedProcess(
                [], 0, '{"ok":false,"error":"AppleSessionMissing","http_status":null}'
            )):
                portal.apple(stop, push)
            self.assertEqual(portal.inventory()["apple_sign_in_reason"], "AppleSessionMissing")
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

    def test_apply_fetch_windows_narrows_per_key_without_mutating_payload(self):
        end_ms = 1_800_000_000_000
        seven_days_ago = end_ms - 168 * 3600 * 1000
        payload = {
            "clientContext": {"policy": "foregroundClient"},
            "fetch": [
                {"primaryIds": ["hash-old"], "secondaryIds": [], "startDate": seven_days_ago, "startDateSecondary": seven_days_ago, "endDate": end_ms},
                {"primaryIds": ["hash-new"], "secondaryIds": [], "startDate": seven_days_ago, "startDateSecondary": seven_days_ago, "endDate": end_ms},
                {"primaryIds": ["hash-gap"], "secondaryIds": [], "startDate": seven_days_ago, "startDateSecondary": seven_days_ago, "endDate": end_ms},
            ],
        }
        rewritten = apply_fetch_windows(payload, {"hash-old": 12, "hash-new": 168, "hash-gap": 24})
        self.assertEqual(rewritten["fetch"][0]["startDate"], end_ms - 12 * 3600 * 1000)
        self.assertEqual(rewritten["fetch"][0]["startDateSecondary"], end_ms - 12 * 3600 * 1000)
        self.assertEqual(rewritten["fetch"][1]["startDate"], seven_days_ago)
        self.assertEqual(rewritten["fetch"][2]["startDate"], end_ms - 24 * 3600 * 1000)
        # Original payload dict is untouched.
        self.assertEqual(payload["fetch"][0]["startDate"], seven_days_ago)
        # Non-fetch payloads pass through untouched.
        other = {"action": "auth"}
        self.assertIs(apply_fetch_windows(other, {"hash-old": 12}), other)

    def test_fetch_chunks_large_key_sets_applies_windows_and_caps_empty_retries(self):
        with tempfile.TemporaryDirectory() as root:
            data_dir = Path(root)
            session = data_dir / "apple-session.json"
            identity = data_dir / "apple-identity"
            identity.mkdir()
            session.write_text("{}")
            (identity / "identity.json").write_text("{}")
            devices = []
            for i in range(5):
                key_rel = f"k{i}.b64"
                (data_dir / key_rel).write_text(f"key-{i}")
                devices.append({"id": f"d{i}", "key_file": key_rel, "lookback_hours": 12 if i < 4 else 168})

            class FakeKeyPair:
                def __init__(self, raw):
                    self.raw = raw
                    self.hashed_adv_key_b64 = f"hash-{raw}"

                @classmethod
                def from_b64(cls, raw):
                    return cls(raw)

            class FakeResponse:
                def __init__(self, code, body):
                    self.status_code = code
                    self.headers = {}
                    self._body = body

                def text(self):
                    return self._body

            class FakeReport:
                def __init__(self, lat):
                    self.timestamp = datetime(2026, 12, 1, tzinfo=timezone.utc)
                    self.latitude = lat
                    self.longitude = 2.0
                    self.horizontal_accuracy = 5
                    self.status = 0

            posted_bodies = []

            class FakeAccount:
                def __init__(self, responses):
                    self._evt_loop = asyncio.new_event_loop()
                    self._responses = list(responses)
                    self.chunk_sizes = []
                    self._http = types.SimpleNamespace(post=self._raw_post)
                    self._asyncacc = types.SimpleNamespace(_http=self._http)

                async def _raw_post(self, *args, **kwargs):
                    posted_bodies.append(kwargs.get("json"))
                    return self._responses.pop(0)

                def fetch_location_history(self, keys):
                    self.chunk_sizes.append(len(keys))
                    end_ms = 1_800_000_000_000
                    payload = {
                        "fetch": [
                            {
                                "primaryIds": [k.hashed_adv_key_b64],
                                "secondaryIds": [],
                                "startDate": end_ms - 168 * 3600 * 1000,
                                "startDateSecondary": end_ms - 168 * 3600 * 1000,
                                "endDate": end_ms,
                            }
                            for k in keys
                        ]
                    }

                    async def do_fetch():
                        # Mirror FindMy.py's retry loop on empty HTTP 200 responses.
                        for _ in range(6):
                            resp = await self._asyncacc._http.post("https://example.invalid", json=payload)
                            if resp.status_code != 200 or resp.text().strip():
                                return resp
                        return resp

                    self._evt_loop.run_until_complete(do_fetch())
                    return {k: [FakeReport(float(idx))] for idx, k in enumerate(keys)}

                async def close(self):
                    pass

            fake_findmy = types.ModuleType("findmy")
            fake_findmy.KeyPair = FakeKeyPair

            # Empty device list short-circuits without touching Apple setup/session.
            with patch.object(sys, "stdin", io.StringIO("[]")), patch.object(apple, "prepare_imports") as prep:
                self.assertEqual(apple.fetch(), {"ok": True, "devices": {}})
                self.assertEqual(prep.call_count, 0)

            # 5 devices with MAX_KEYS_PER_BATCH=2 -> 3 batched POSTs (2 + 2 + 1), with per-key lookback windows.
            ok_acc = FakeAccount([FakeResponse(200, '{"ok":1}') for _ in range(3)])
            try:
                with (
                    patch.dict(sys.modules, {"findmy": fake_findmy}),
                    patch.object(apple, "DATA", data_dir),
                    patch.object(apple, "SESSION", session),
                    patch.object(apple, "IDENTITY", identity),
                    patch.object(apple, "MAX_KEYS_PER_BATCH", 2),
                    patch.object(apple, "BATCH_PAUSE_SECONDS", 0),
                    patch.object(apple, "prepare_imports"),
                    patch.object(apple, "apple_account", return_value=ok_acc),
                    patch.object(sys, "stdin", io.StringIO(json.dumps(devices))),
                ):
                    result = apple.fetch()
            finally:
                ok_acc._evt_loop.close()

            self.assertTrue(result["ok"])
            self.assertEqual(set(result["devices"].keys()), {f"d{i}" for i in range(5)})
            self.assertEqual(ok_acc.chunk_sizes, [2, 2, 1])
            self.assertEqual(len(posted_bodies), 3)
            # First 4 devices narrowed to 12h; 5th device kept 168h (7d).
            end_ms = 1_800_000_000_000
            self.assertEqual(posted_bodies[0]["fetch"][0]["startDate"], end_ms - 12 * 3600 * 1000)
            self.assertEqual(posted_bodies[2]["fetch"][0]["startDate"], end_ms - 168 * 3600 * 1000)

            # Repeated empty HTTP 200 responses stop after 1 retry (2 POSTs total, not 6) and return an error.
            posted_bodies.clear()
            empty_acc = FakeAccount([FakeResponse(200, "") for _ in range(6)])
            try:
                with (
                    patch.dict(sys.modules, {"findmy": fake_findmy}),
                    patch.object(apple, "DATA", data_dir),
                    patch.object(apple, "SESSION", session),
                    patch.object(apple, "IDENTITY", identity),
                    patch.object(apple, "prepare_imports"),
                    patch.object(apple, "apple_account", return_value=empty_acc),
                    patch.object(sys, "stdin", io.StringIO(json.dumps(devices[:2]))),
                ):
                    empty_result = apple.fetch()
            finally:
                empty_acc._evt_loop.close()

            self.assertEqual(len(posted_bodies), 2)
            self.assertFalse(empty_result["ok"])
            self.assertEqual(empty_result["error"], "AppleEmptyResponseError")
            self.assertEqual(empty_result["http_status"], 200)
