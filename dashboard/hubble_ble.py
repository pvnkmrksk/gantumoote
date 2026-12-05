# SPDX-License-Identifier: AGPL-3.0-or-later
"""Authenticate Hubble v2 BLE advertisements using their device keys.

The Hubble EID and AES-EAX calculations follow the Gantu NanoBeacon decoder
(gantu-tag/tools/hubble_decode.py, Pavan Kumar Kaushik).
"""

import hmac
import logging
from functools import lru_cache

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.cmac import CMAC


# The gantu sensor payload, as in gantu-tag's tools/hubble_decode.py and configs/hubble-template.cfg.
VCC_UNIT, TEMP_UNIT = 0.03125, 0.01  # V and degC per count


def parse_sensors(payload: bytes, temp_unit: float = TEMP_UNIT) -> dict:
    """7-byte gantu sensor payload: VCC (1), temperature (2, signed), advertising count (4); little-endian."""
    if len(payload) != 7:
        raise ValueError(f"expected 7 bytes, got {len(payload)}")
    return {"vcc_v": round(payload[0] * VCC_UNIT, 3),
            "temp_c": round(int.from_bytes(payload[1:3], "little", signed=True) * temp_unit, 2),
            "adv_count": int.from_bytes(payload[3:7], "little")}


def aes_block(key, block):
    return Cipher(algorithms.AES(key), modes.ECB()).encryptor().update(block)


def eax_mac(key, label, content):
    mac = CMAC(algorithms.AES(key))
    mac.update(bytes(15) + bytes((label,)) + content)
    return mac.finalize()


@lru_cache(maxsize=64)
def rotating_ids(key, exponent):
    ids = {}
    for period in range(min(128, 1 << (32 - exponent))):
        counter = (period << exponent).to_bytes(4, "big")
        derived = aes_block(key, bytes(11) + b"\xff\x00\x00" + counter[:2])
        eid = aes_block(derived, bytes(11) + bytes((exponent,)) + counter)[:8]
        ids[eid[::-1]] = counter
    return ids


def hubble_identities(directory):
    identities = {}
    for path in directory.glob("*.hubble.key"):
        tag = path.name.split(".", 1)[0].replace("_", "-").capitalize()
        if not (tag.startswith("Hagalu-") or tag.startswith("Irulu-")):
            continue
        try:
            values = dict(line.split(": ", 1) for line in path.read_text().splitlines()
                          if ": " in line and not line.startswith("#"))
            key = bytes.fromhex(values["key_hex"])
            exponent = int(values["period_exponent"])
            if len(key) != 16 or not 0 <= exponent <= 31:
                raise ValueError("Invalid key or period exponent")
        except (OSError, KeyError, ValueError):
            logging.warning("Invalid Hubble identity for %s", tag)
            continue
        for eid, counter in rotating_ids(key, exponent).items():
            identities.setdefault(eid, []).append((tag, key, counter))
    return identities


def authenticate_hubble(identities, data):
    if len(data) < 15 or data[0] >> 2 != 2:
        return None
    for tag, key, counter in identities.get(data[3:11], ()):
        nonce = eax_mac(key, 0, counter + data[1:3])
        header = eax_mac(key, 1, b"")
        message = eax_mac(key, 2, data[11:-4])
        expected = bytes(a ^ b ^ c for a, b, c in zip(nonce[:4], header[:4], message[:4]))
        if hmac.compare_digest(expected, data[-4:]):
            return tag, key, nonce
    return None


def match_hubble(identities, data):
    matched = authenticate_hubble(identities, data)
    return matched[0] if matched else None


def decode_hubble(identities, data):
    matched = authenticate_hubble(identities, data)
    if matched:
        tag, key, nonce = matched
        cipher = Cipher(algorithms.AES(key), modes.CTR(nonce)).decryptor()
        return tag, cipher.update(data[11:-4]) + cipher.finalize()
    return None
