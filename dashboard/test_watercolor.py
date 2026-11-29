# SPDX-License-Identifier: AGPL-3.0-or-later

from email.message import Message
from io import BytesIO
from unittest import TestCase
from unittest.mock import patch

from . import watercolor


class WatercolorTilesTests(TestCase):
    def test_coordinates_are_limited_to_the_archive_grid(self):
        self.assertEqual((15, 23450, 15192), watercolor.coordinates("/map/watercolor/15/23450/15192.jpg"))
        for path in ("/map/watercolor/17/0/0.jpg", "/map/watercolor/0/1/0.jpg",
                     "/map/watercolor/1/-1/0.jpg", "/map/watercolor/1/0/0.png",
                     "/map/watercolor/https://example.org/0.jpg"):
            self.assertIsNone(watercolor.coordinates(path))

    def test_archive_images_are_cached_and_invalid_responses_are_rejected(self):
        self.addCleanup(watercolor.load_tile.cache_clear)
        image = BytesIO(b"\xff\xd8example")
        image.headers = Message()
        image.headers["Content-Type"] = "image/jpeg"
        with patch.object(watercolor, "urlopen", return_value=image) as urlopen:
            for _ in range(2):
                self.assertEqual(b"\xff\xd8example", watercolor.load_tile(15, 23450, 15192))
            urlopen.assert_called_once_with(watercolor.ARCHIVE + "15/23450/15192.jpg", timeout=8)
        bad_response = BytesIO(b"<html>Unavailable</html>")
        bad_response.headers = Message()
        bad_response.headers["Content-Type"] = "image/jpeg"
        with patch.object(watercolor, "urlopen", return_value=bad_response):
            with self.assertRaises(ValueError):
                watercolor.load_tile(15, 23450, 15193)
