# SPDX-License-Identifier: AGPL-3.0-or-later
"""Allowlisted tiles from the Smithsonian's original Stamen Watercolor archive."""

import re
from functools import lru_cache
from urllib.request import urlopen

PREFIX = "/map/watercolor/"
ARCHIVE = "https://watercolormaps.collection.cooperhewitt.org/tile/watercolor/"
MAX_ZOOM = 16
MAX_BYTES = 1024 * 1024


def coordinates(path):
    match = re.fullmatch(PREFIX + r"([0-9]{1,2})/([0-9]{1,5})/([0-9]{1,5})\.jpg", path)
    if match:
        z, x, y = map(int, match.groups())
        if z <= MAX_ZOOM and x < 2 ** z and y < 2 ** z:
            return z, x, y
    return None


@lru_cache(maxsize=128)
def load_tile(z, x, y):
    with urlopen(f"{ARCHIVE}{z}/{x}/{y}.jpg", timeout=8) as response:
        if response.headers.get_content_type() != "image/jpeg":
            raise ValueError("Expected a JPEG tile")
        tile = response.read(MAX_BYTES + 1)
        if len(tile) > MAX_BYTES or not tile.startswith(b"\xff\xd8"):
            raise ValueError("Invalid JPEG tile")
        return tile
