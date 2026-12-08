# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 Pavan Kumar Kaushik. Part of gantumoote, https://github.com/pvnkmrksk/gantumoote (see NOTICE).
"""Build and publish a zero-knowledge, AES-256-GCM encrypted static mirror for GitHub Pages.

Configured by DATA/mirror.json, for example:
    {"repo": "git@github.com:you/gantumoote.git", "branch": "gh-pages"}
with a deploy key that can push to that repository in DATA/secrets/mirror-key and GitHub's host
keys pinned in DATA/secrets/github-known-hosts.

The exported snapshot contains only read-only device inventory, historical sightings, Hubble
sensor packets, and the latest Pi BLE summary—never tag private keys, Apple sessions, Hubble API
tokens, VAPID keys, share secrets, or the access code itself. It is gzipped, padded to 64 KiB
blocks, and encrypted with PBKDF2-HMAC-SHA256 (600,000 iterations) + AES-256-GCM using the
dashboard's existing access code (DATA/secrets/access-code.txt). GitHub Pages only ever stores
ciphertext plus the public static UI shell.
"""

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

from .ble import live_receptions
from .portal import Portal
from .server import ASSETS, ICON
from .settings import DATA, HERE, LOCAL_URL, write_private

CONFIG = "mirror.json"
MAGIC = b"GANTUMR1"
SALT_LEN = 16
IV_LEN = 12
HEADER_LEN = len(MAGIC) + 4 + SALT_LEN + IV_LEN  # 40 bytes
PBKDF2_ITERATIONS = 600_000
PAD_BLOCK_BYTES = 64 * 1024
DEFAULT_BRANCH = "gh-pages"
MIRROR_ASSETS = (*ASSETS.keys(), "mirror-boot.js")


def _source_url(root):
    path = root / "public-url.txt"
    url = path.read_text().strip().rstrip("/") if path.is_file() else ""
    return url if url.startswith("https://") and url != LOCAL_URL else None


def build_snapshot(root=DATA):
    """Collect strictly read-only historical display data from the local databases (no secrets)."""
    root = Path(root)
    portal = Portal(root)
    inventory = portal.inventory()
    devices = portal.devices()
    histories = {}
    packets = {}
    for device in devices:
        ident = device["id"]
        histories[ident] = portal.device_history(device)
        if device["provider"] == "hubble":
            packets[ident] = portal.packets(ident)["packets"]
    return {
        "version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "source_url": _source_url(root),
        "inventory": inventory,
        "histories": histories,
        "packets": packets,
        "ble_live": live_receptions(root),
    }


def content_digest(snapshot):
    """Hash everything except generated_at so unchanged data never triggers a redundant push."""
    stable = {k: v for k, v in snapshot.items() if k != "generated_at"}
    encoded = json.dumps(stable, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _derive_key(access_code, salt, iterations):
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=iterations,
    )
    return kdf.derive(access_code.encode("utf-8"))


def encrypt_snapshot(snapshot, access_code, *, iterations=PBKDF2_ITERATIONS):
    """Compress, pad to 64 KiB blocks, and encrypt snapshot JSON with PBKDF2 + AES-256-GCM."""
    if not isinstance(access_code, str) or not access_code:
        raise ValueError("Access code is required to encrypt the mirror snapshot.")
    if not 100_000 <= iterations <= 5_000_000:
        raise ValueError("PBKDF2 iterations out of supported bounds.")
    raw_json = json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    compressed = gzip.compress(raw_json, compresslevel=9, mtime=0)
    framed = struct.pack(">I", len(compressed)) + compressed
    remainder = len(framed) % PAD_BLOCK_BYTES
    pad_len = (PAD_BLOCK_BYTES - remainder) if remainder else 0
    padded = framed + os.urandom(pad_len)
    salt = os.urandom(SALT_LEN)
    iv = os.urandom(IV_LEN)
    header = MAGIC + struct.pack(">I", iterations) + salt + iv
    key = _derive_key(access_code, salt, iterations)
    ciphertext = AESGCM(key).encrypt(iv, padded, header)
    return header + ciphertext


def decrypt_snapshot(blob, access_code):
    """Verify AAD header, decrypt AES-256-GCM snapshot, unpad, gunzip, and parse JSON."""
    if len(blob) <= HEADER_LEN + 16 or blob[: len(MAGIC)] != MAGIC:
        raise ValueError("Unrecognized encrypted snapshot header.")
    (iterations,) = struct.unpack_from(">I", blob, len(MAGIC))
    if not 100_000 <= iterations <= 5_000_000:
        raise ValueError("Unsupported PBKDF2 iteration count.")
    header = blob[:HEADER_LEN]
    salt = blob[len(MAGIC) + 4 : len(MAGIC) + 4 + SALT_LEN]
    iv = blob[len(MAGIC) + 4 + SALT_LEN : HEADER_LEN]
    ciphertext = blob[HEADER_LEN:]
    key = _derive_key(access_code, salt, iterations)
    padded = AESGCM(key).decrypt(iv, ciphertext, header)
    if len(padded) < 4:
        raise ValueError("Decrypted payload is truncated.")
    (gzip_len,) = struct.unpack_from(">I", padded, 0)
    if gzip_len < 2 or 4 + gzip_len > len(padded):
        raise ValueError("Invalid compressed length in decrypted payload.")
    raw_json = gzip.decompress(padded[4 : 4 + gzip_len])
    return json.loads(raw_json.decode("utf-8"))


def render_index_html():
    """Embed ui.html inside a <template> behind the client-side Web Crypto unlock gate."""
    ui_html = (HERE / "ui.html").read_text(encoding="utf-8")
    body_match = re.search(r"<body[^>]*>(.*?)</body>", ui_html, flags=re.DOTALL)
    if not body_match:
        raise ValueError("Could not parse dashboard/ui.html body")
    body_inner = body_match.group(1)
    # Strip the live server boot & script tags; mirror-boot.js loads them after decryption.
    body_inner = re.sub(r"<script>.*?</script>", "", body_inner, flags=re.DOTALL)
    body_inner = re.sub(r'<script\s+src="[^"]+"></script>', "", body_inner)
    # Rewrite root-relative asset paths so the site works on GitHub Pages subpaths (/gantumoote/).
    body_inner = body_inner.replace('"/assets/', '"./assets/').replace('"/icon.svg"', '"./icon.svg"')
    # Escape closing template tags if any ever existed inside ui.html.
    body_inner = body_inner.replace("</template>", "<\\/template>")

    return f"""<!doctype html>
<html lang="en" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
  <meta name="theme-color" content="#f6efe1">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex,nofollow">
  <link rel="icon" href="./icon.svg" type="image/svg+xml">
  <link rel="apple-touch-icon" href="./icon.svg">
  <link rel="stylesheet" href="./assets/maplibre.css">
  <link rel="stylesheet" href="./assets/ui.css">
  <link rel="stylesheet" href="./assets/map-modes.css">
  <title>Gantumoote · Cached mirror</title>
  <style>
    body.mirror-locked {{
      min-height: 100dvh;
      margin: 0;
      display: grid;
      place-items: center;
      padding: 22px;
      overflow: auto;
      background: radial-gradient(ellipse at 50% 12%, color-mix(in srgb, #93420c 14%, #f0e9e2), #f0e9e2 67%);
      color: #271f20;
      font: 16px/1.5 system-ui, -apple-system, sans-serif;
    }}
    @media (prefers-color-scheme: dark) {{
      body.mirror-locked {{
        background: radial-gradient(ellipse at 50% 12%, color-mix(in srgb, #ffba80 14%, #17121c), #17121c 67%);
        color: #f5eef5;
      }}
      #mirrorGate {{
        background: #221c28;
        border-color: #4a3b4e;
      }}
      #mirrorGate p {{ color: #c0b3c5; }}
      #mirrorGate input {{
        background: #17121c;
        border-color: #4a3b4e;
        color: #f5eef5;
      }}
    }}
    #mirrorGate {{
      width: min(100%, 440px);
      padding: clamp(24px, 6vw, 36px);
      border: 1px solid #ded7cf;
      border-radius: 22px;
      background: #fdfcf9;
      box-shadow: 0 16px 55px #130a1a21;
    }}
    #mirrorGate img {{ display: block; border-radius: 12px; }}
    #mirrorGate h1 {{ font-size: 28px; letter-spacing: -.03em; line-height: 1.15; margin: 16px 0 8px; }}
    #mirrorGate p {{ margin: 0; color: #60565a; font-size: 14px; }}
    #mirrorGate form {{ margin-top: 22px; }}
    #mirrorGate label {{ display: block; font-size: 14px; font-weight: 650; color: inherit; margin-bottom: 0; }}
    #mirrorGate input, #mirrorGate button {{
      font: inherit;
      width: 100%;
      min-height: 48px;
      padding: 10px 13px;
      border: 1px solid #ded7cf;
      border-radius: 9px;
    }}
    #mirrorGate input {{ display: block; margin-top: 7px; color: #271f20; background: #f0e9e2; }}
    #mirrorGate button {{
      margin-top: 12px;
      color: #28170f;
      background: #ffbf8b;
      border-color: transparent;
      font-weight: 700;
      cursor: pointer;
    }}
    #mirrorGate button:disabled {{ opacity: .7; cursor: wait; }}
    #mirrorStatus:empty {{ display: none; }}
    #mirrorStatus {{ margin-top: 14px; font-size: 14px; }}
    .mirror-live-link {{ text-decoration: none; color: inherit; display: inline-flex; align-items: center; padding: 8px 12px; border-radius: 9px; }}
  </style>
</head>
<body class="mirror-locked">
  <section id="mirrorGate" aria-labelledby="mirrorTitle">
    <img src="./icon.svg" width="46" height="46" alt="">
    <h1 id="mirrorTitle">Gantumoote · Mirror</h1>
    <p>Encrypted read-only cache of your historical sightings. Decryption happens locally in your browser with your dashboard access code.</p>
    <form id="mirrorLogin">
      <label for="mirrorCode">Dashboard access code</label>
      <input id="mirrorCode" type="password" autocomplete="current-password" spellcheck="false" required>
      <button id="mirrorSubmit" type="submit">Unlock cached history</button>
    </form>
    <p id="mirrorStatus" role="status"></p>
  </section>
  <template id="mirrorAppTemplate">{body_inner}</template>
  <script src="./assets/mirror-boot.js"></script>
</body>
</html>
"""


def build_site(output_dir, encrypted_blob):
    """Write the complete static GitHub Pages bundle (public shell + encrypted snapshot.bin)."""
    output = Path(output_dir)
    assets_dir = output / "assets"
    assets_dir.mkdir(parents=True, exist_ok=True)
    (output / ".nojekyll").write_text("", encoding="utf-8")
    (output / "icon.svg").write_text(ICON, encoding="utf-8")
    (output / "index.html").write_text(render_index_html(), encoding="utf-8")
    (output / "snapshot.bin").write_bytes(encrypted_blob)
    for name in MIRROR_ASSETS:
        shutil.copyfile(HERE / "assets" / name, assets_dir / name)


def ssh_env(root):
    key = root / "secrets/mirror-key"
    known = root / "secrets/github-known-hosts"
    env = dict(os.environ)
    if key.is_file():
        env["GIT_SSH_COMMAND"] = (
            f"ssh -i {key} -o IdentitiesOnly=yes -o BatchMode=yes"
            f" -o UserKnownHostsFile={known} -o StrictHostKeyChecking=yes"
        )
    return env


def site_digest(content_hash):
    """Combine data digest with static asset hashes so UI updates also republish cleanly."""
    h = hashlib.sha256()
    h.update(content_hash.encode("utf-8"))
    h.update(render_index_html().encode("utf-8"))
    for name in MIRROR_ASSETS:
        h.update(name.encode("utf-8") + b"\0")
        h.update((HERE / "assets" / name).read_bytes())
    return h.hexdigest()


def publish(root=DATA, *, push=True, force=False, output_dir=None, iterations=PBKDF2_ITERATIONS):
    """Encrypt current history and push a single orphan commit to the configured gh-pages branch."""
    root = Path(root)
    access_path = root / "secrets/access-code.txt"
    if not access_path.is_file():
        raise SystemExit(f"Missing {access_path}; start the dashboard once first.")
    access_code = access_path.read_text(encoding="utf-8").strip()
    snapshot = build_snapshot(root)
    combined_digest = site_digest(content_digest(snapshot))
    digest_file = root / "mirror/last-digest.txt"

    if output_dir is not None:
        encrypted = encrypt_snapshot(snapshot, access_code, iterations=iterations)
        build_site(output_dir, encrypted)
        print(f"Mirror site written to {output_dir} ({len(encrypted) // 1024} KiB encrypted).")
        return True

    config_path = root / CONFIG
    if not config_path.is_file():
        raise SystemExit(f"No {config_path}; create it with repo and branch first.")
    config = json.loads(config_path.read_text(encoding="utf-8"))
    repo = config["repo"]
    branch = config.get("branch", DEFAULT_BRANCH)

    if not force and digest_file.is_file() and digest_file.read_text(encoding="utf-8").strip() == combined_digest:
        print("Encrypted mirror unchanged; nothing to push.")
        return False

    encrypted = encrypt_snapshot(snapshot, access_code, iterations=iterations)
    env = ssh_env(root)
    mirror_dir = root / "mirror"
    mirror_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

    with tempfile.TemporaryDirectory(dir=mirror_dir) as tmp:
        stage = Path(tmp) / "site"
        build_site(stage, encrypted)
        subprocess.run(["git", "init", "--quiet", "-b", branch, str(stage)], check=True)
        subprocess.run(["git", "-C", str(stage), "add", "-A"], check=True)
        subprocess.run(
            [
                "git", "-C", str(stage),
                "-c", "user.name=Gantumoote mirror",
                "-c", f"user.email=gantumoote@{socket.gethostname()}.local",
                "commit", "--quiet", "-m", "Update encrypted snapshot",
            ],
            check=True,
        )
        if push:
            subprocess.run(
                ["git", "-C", str(stage), "push", "--quiet", "--force", repo, f"HEAD:refs/heads/{branch}"],
                check=True,
                env=env,
            )

    write_private(digest_file, (combined_digest + "\n").encode("utf-8"))
    print(f"Encrypted mirror {'pushed' if push else 'built locally'} ({len(encrypted) // 1024} KiB ciphertext).")
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--no-push", action="store_true", help="build without pushing to the remote")
    parser.add_argument("--force", action="store_true", help="re-encrypt and publish even if unchanged")
    parser.add_argument("--output", type=Path, help="write the static mirror bundle to a local directory")
    args = parser.parse_args()
    os.umask(0o077)
    publish(push=not args.no_push, force=args.force, output_dir=args.output)


if __name__ == "__main__":
    main()
