# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
"""Synthetic data only: crypto integrity, zero-leak audit, JS Web Crypto interop, and 50k-sighting stress tests."""

import base64
import json
import secrets
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from cryptography.exceptions import InvalidTag

from . import mirror
from .portal import Portal
from .settings import write_private

TEST_ITERATIONS = 100_000


class MirrorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.access = secrets.token_urlsafe(32)
        write_private(self.root / "secrets/access-code.txt", (self.access + "\n").encode())
        self.portal = Portal(self.root)

    def tearDown(self):
        self.tmp.cleanup()

    def key(self, n):
        return base64.b64encode(n.to_bytes(28, "big")).decode()

    def populate_portal(self):
        tag_a = self.portal.add({"name": "SECRET-TAG-ALPHA-999", "private_key": self.key(7)})["id"]
        tag_b = self.portal.add({"name": "SECRET-TAG-BETA-888", "private_key": self.key(8)})["id"]
        self.portal.save_reports(
            self.portal.device(tag_a),
            [
                {"timestamp": "2026-12-01T10:00:00Z", "latitude": 48.123456, "longitude": 11.654321, "accuracy_m": 12, "status": 0x2C},
                {"timestamp": "2026-12-01T10:20:00Z", "latitude": 48.223456, "longitude": 11.754321, "accuracy_m": 15, "status": 0x2E},
            ],
        )
        self.portal.set_status_format({"id": tag_a, "status_format": "temp_half_c"})
        self.portal.save_reports(
            self.portal.device(tag_b),
            [{"timestamp": "2026-12-01T10:10:00Z", "latitude": 47.999999, "longitude": 10.111111, "accuracy_m": 20}],
        )
        self.portal.connect({"org_id": "secret-org-42", "token": "hubble-super-secret-token"})
        with self.portal.db() as c:
            con = dict(c.execute("SELECT * FROM connections").fetchone())
        with patch.object(
            self.portal, "hubble_request", return_value=({"devices": [{"id": "hub-1", "name": "Hubble-Sentinel"}]}, None, 0)
        ):
            self.portal.discover(con)
        hubble_dev = next(d for d in self.portal.devices() if d["provider"] == "hubble")
        self.portal.save_hubble_key({"id": hubble_dev["id"], "private_key": "00112233445566778899aabbccddeeff"})
        packet = {
            "device": {
                "id": "hub-1",
                "timestamp": 1796119200,
                "payload": base64.b64encode(bytes.fromhex("6dcc070f000000")).decode(),
            },
            "location": {"latitude": 48.5, "longitude": 11.5, "horizontal_accuracy": 9, "timestamp": 1796119200},
        }
        self.portal.ingest_packets(con, [packet])
        write_private(self.root / "secrets/apple-session.json", b'{"account":"apple-session-secret"}')
        (self.root / "public-url.txt").write_text("https://tracker.example.org\n")
        return tag_a, tag_b, hubble_dev["id"]

    def test_crypto_roundtrip_padding_and_tamper_detection(self):
        self.populate_portal()
        snapshot = mirror.build_snapshot(self.root)
        blob1 = mirror.encrypt_snapshot(snapshot, self.access, iterations=TEST_ITERATIONS)
        blob2 = mirror.encrypt_snapshot(snapshot, self.access, iterations=TEST_ITERATIONS)

        # Fresh random salt + IV on every encryption.
        self.assertNotEqual(blob1, blob2)
        # Ciphertext payload (excluding 40-byte header and 16-byte GCM tag) is padded to 64 KiB blocks.
        self.assertEqual((len(blob1) - mirror.HEADER_LEN - 16) % mirror.PAD_BLOCK_BYTES, 0)

        decrypted = mirror.decrypt_snapshot(blob1, self.access)
        self.assertEqual(decrypted, snapshot)

        with self.assertRaises(InvalidTag):
            mirror.decrypt_snapshot(blob1, "wrong-access-code")

        # Flipping a bit anywhere in header (AAD), salt, IV, ciphertext, or tag must fail.
        for pos in (0, 10, 15, 30, mirror.HEADER_LEN + 5, len(blob1) - 1):
            tampered = bytearray(blob1)
            tampered[pos] ^= 0x01
            with self.assertRaises((InvalidTag, ValueError)):
                mirror.decrypt_snapshot(bytes(tampered), self.access)

    def test_zero_leak_in_static_bundle_and_decrypted_snapshot(self):
        self.populate_portal()
        out_dir = self.root / "site"
        mirror.publish(self.root, output_dir=out_dir, iterations=TEST_ITERATIONS)

        # Nothing sensitive may appear in plaintext in ANY file of the published site.
        plaintext_forbidden = [
            self.access.encode(),
            b"SECRET-TAG-ALPHA-999",
            b"SECRET-TAG-BETA-888",
            b"Hubble-Sentinel",
            b"48.123456",
            b"11.654321",
            self.key(7).encode(),
            self.key(8).encode(),
            b"00112233445566778899aabbccddeeff",
            b"hubble-super-secret-token",
            b"apple-session-secret",
            b"tracker.example.org",
        ]
        files = [p for p in out_dir.rglob("*") if p.is_file()]
        self.assertIn(out_dir / "snapshot.bin", files)
        self.assertIn(out_dir / "index.html", files)
        self.assertIn(out_dir / ".nojekyll", files)
        for path in files:
            data = path.read_bytes()
            for needle in plaintext_forbidden:
                self.assertNotIn(needle, data, f"Leaked secret/metadata in {path.name}")

        # Even inside the decrypted snapshot, NO credentials or private keys may exist.
        decrypted = mirror.decrypt_snapshot((out_dir / "snapshot.bin").read_bytes(), self.access)
        decrypted_bytes = json.dumps(decrypted).encode()
        for secret_needle in [
            self.access.encode(),
            self.key(7).encode(),
            self.key(8).encode(),
            b"00112233445566778899aabbccddeeff",
            b"hubble-super-secret-token",
            b"apple-session-secret",
            b"key_file",
            b"secret_file",
        ]:
            self.assertNotIn(secret_needle, decrypted_bytes)

    def test_js_webcrypto_interop_and_virtual_api(self):
        if not shutil.which("node"):
            self.skipTest("node is required for Web Crypto interop test")
        tag_a, tag_b, hubble_id = self.populate_portal()
        snapshot = mirror.build_snapshot(self.root)
        blob = mirror.encrypt_snapshot(snapshot, self.access, iterations=TEST_ITERATIONS)
        blob_path = self.root / "snapshot.bin"
        blob_path.write_bytes(blob)

        script = r"""
const fs = require('fs');
const assert = require('assert');
const mod = require(process.argv[1]);
const blob = fs.readFileSync(process.argv[2]);
const access = process.argv[3];
const [tagA, tagB, hubbleId] = JSON.parse(process.argv[4]);

(async () => {
    const snap = await mod.decryptSnapshot(blob, access);
    assert.strictEqual(snap.version, 1);
    assert.strictEqual(snap.source_url, 'https://tracker.example.org');
    assert.strictEqual(snap.inventory.devices.length, 3);
    assert.strictEqual(snap.histories[tagA].report_count, 2);
    assert.strictEqual(snap.histories[tagA].reports[0].temp_c, 22);
    assert.strictEqual(snap.packets[hubbleId].length, 1);

    // Wrong key must reject with BAD_KEY.
    await assert.rejects(() => mod.decryptSnapshot(blob, 'wrong-key'), err => err.code === 'BAD_KEY');

    // Tampered header (iterations byte) must reject.
    const bad = Buffer.from(blob);
    bad[11] ^= 1;
    await assert.rejects(() => mod.decryptSnapshot(bad, access));

    // Virtual read-only API works for all read endpoints and cleanly blocks mutations/fetches.
    const api = mod.createApiHandler(snap);
    const inv = await api('/api/devices', '', 'GET').json();
    assert.strictEqual(inv.devices.length, 3);
    assert.strictEqual(inv.apple_sign_in_reason, null);

    const allHist = await api('/api/history', '?device=all', 'GET').json();
    assert.strictEqual(allHist.device_id, 'all');
    assert.strictEqual(allHist.report_count, 4);
    assert.strictEqual(allHist.collector.state, 'cached');

    const hubHist = await api('/api/history', '?device=' + hubbleId + '&packets=1', 'GET').json();
    assert.strictEqual(hubHist.packets.length, 1);
    assert.strictEqual(hubHist.collector.state, 'cached');

    const fetchRes = api('/api/connections/apple/fetch', '', 'POST');
    assert.strictEqual(fetchRes.status, 400);
    assert.match((await fetchRes.json()).error, /Cached snapshot/);

    const delRes = api('/api/devices/delete', '', 'POST');
    assert.strictEqual(delRes.status, 400);
    assert.match((await delRes.json()).error, /Read-only/);

    const missing = api('/api/history', '?device=does-not-exist', 'GET');
    assert.strictEqual(missing.status, 404);
    console.log('JS_INTEROP_OK');
})().catch(err => { console.error(err); process.exit(1); });
"""
        proc = subprocess.run(
            ["node", "-e", script, str(Path(__file__).resolve().parent / "assets/mirror-boot.js"),
             str(blob_path), self.access, json.dumps([tag_a, tag_b, hubble_id])],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("JS_INTEROP_OK", proc.stdout)

    def test_orphan_git_publish_and_change_detection(self):
        tag_a, _, _ = self.populate_portal()
        remote = self.root / "remote.git"
        subprocess.run(["git", "init", "--bare", "--quiet", str(remote)], check=True)
        (self.root / "mirror.json").write_text(json.dumps({"repo": str(remote), "branch": "gh-pages"}))

        self.assertTrue(mirror.publish(self.root, push=True, iterations=TEST_ITERATIONS))
        self.assertFalse(mirror.publish(self.root, push=True, iterations=TEST_ITERATIONS))

        count = subprocess.check_output(
            ["git", "-C", str(remote), "rev-list", "--count", "gh-pages"], text=True
        ).strip()
        self.assertEqual(count, "1")
        message = subprocess.check_output(
            ["git", "-C", str(remote), "log", "-1", "--format=%s", "gh-pages"], text=True
        ).strip()
        self.assertEqual(message, "Update encrypted snapshot")

        # Adding a sighting triggers a fresh single-commit orphan push (history stays flat at 1 commit).
        self.portal.save_reports(
            self.portal.device(tag_a),
            [{"timestamp": "2026-12-01T11:00:00Z", "latitude": 48.3, "longitude": 11.8, "accuracy_m": 10}],
        )
        self.assertTrue(mirror.publish(self.root, push=True, iterations=TEST_ITERATIONS))
        count2 = subprocess.check_output(
            ["git", "-C", str(remote), "rev-list", "--count", "gh-pages"], text=True
        ).strip()
        self.assertEqual(count2, "1")

    def test_stress_50_trackers_50000_sightings_python_and_js(self):
        if not shutil.which("node"):
            self.skipTest("node is required for JS stress test")
        # Construct a large 50-device x 1,000-sighting (50,000 total sightings) snapshot.
        devices = []
        histories = {}
        base_ts = 1_796_000_000
        for d in range(50):
            ident = f"stress-{d:03d}"
            reports = [
                {
                    "timestamp": f"2026-12-{(i // 60) + 1:02d}T{(i % 24):02d}:{(i % 60):02d}:00+00:00",
                    "latitude": round(48.1 + d * 0.01 + (i % 100) * 0.0001, 6),
                    "longitude": round(11.5 + d * 0.01 + (i % 100) * 0.0001, 6),
                    "accuracy_m": 12 + (i % 25),
                    "status": 0x2C,
                    "temp_c": 22.0,
                }
                for i in range(1000)
            ]
            devices.append({
                "id": ident, "name": f"Stress Tag {d}", "provider": "openhaystack",
                "active": 1, "state": "ok", "error": None, "report_count": len(reports),
                "packet_count": 0, "checked_at": reports[-1]["timestamp"],
                "latest_observation": reports[-1]["timestamp"],
                "latest_report_at": reports[-1]["timestamp"],
                "last_received_at": reports[-1]["timestamp"],
                "key_saved": False, "status_format": "temp_half_c", "temp_unit": None,
            })
            histories[ident] = {
                "device_id": ident, "tag": f"Stress Tag {d}", "provider": "openhaystack",
                "status_format": "temp_half_c", "temp_unit": None,
                "reports": reports, "report_count": len(reports),
                "checked_at": reports[-1]["timestamp"],
                "last_received_at": reports[-1]["timestamp"],
                "latest_observation": reports[-1]["timestamp"],
                "collector": {"state": "ok", "error": None, "next_poll_at": None},
            }
        snapshot = {
            "version": 1,
            "generated_at": "2026-12-08T06:00:00+00:00",
            "source_url": "https://tracker.example.org",
            "inventory": {
                "devices": devices, "connections": [], "default_device": devices[0]["id"],
                "apple_poll_minutes": 20, "apple_sign_in_reason": None,
            },
            "histories": histories,
            "packets": {},
            "ble_live": {"active": False, "tags": []},
        }

        t0 = time.monotonic()
        blob = mirror.encrypt_snapshot(snapshot, self.access, iterations=mirror.PBKDF2_ITERATIONS)
        enc_elapsed = time.monotonic() - t0
        # 50,000 sightings gzip + pad well under 2 MiB and encrypt fast.
        self.assertLess(len(blob), 2 * 1024 * 1024)
        self.assertLess(enc_elapsed, 10.0)

        dec = mirror.decrypt_snapshot(blob, self.access)
        self.assertEqual(len(dec["histories"]), 50)
        self.assertEqual(sum(h["report_count"] for h in dec["histories"].values()), 50_000)

        blob_path = self.root / "stress.bin"
        blob_path.write_bytes(blob)
        script = r"""
const fs = require('fs');
const assert = require('assert');
const mod = require(process.argv[1]);
const blob = fs.readFileSync(process.argv[2]);
const access = process.argv[3];
(async () => {
    const t0 = Date.now();
    const snap = await mod.decryptSnapshot(blob, access);
    const all = mod.buildHistory(snap, 'all', false);
    const ms = Date.now() - t0;
    assert.strictEqual(all.device_count, 50);
    assert.strictEqual(all.report_count, 50000);
    console.log(JSON.stringify({bytes: blob.length, ms, reports: all.report_count}));
})().catch(err => { console.error(err); process.exit(1); });
"""
        proc = subprocess.run(
            ["node", "-e", script, str(Path(__file__).resolve().parent / "assets/mirror-boot.js"),
             str(blob_path), self.access],
            capture_output=True,
            text=True,
            check=True,
        )
        metrics = json.loads(proc.stdout.strip())
        self.assertEqual(metrics["reports"], 50_000)
        self.assertLess(metrics["ms"], 10_000)


if __name__ == "__main__":
    unittest.main()
