# SPDX-License-Identifier: AGPL-3.0-or-later

import fcntl
import io
import os
import pty
import re
import struct
import termios
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from . import ble_stream

CURSOR_ROW = re.compile(r"\x1b\[(\d+);1H")
CSI = re.compile(r"\x1b\[[?\d;]*[A-Za-z]")
READING = re.compile(f"[{ble_stream.DASHES}]")


class TerminalStreamTests(unittest.TestCase):
    def test_hubble_sensors_stay_visible_after_find_my_packet(self):
        tag = "Irulu-003"
        hubble = SimpleNamespace(network="hubble", epoch=980, interval=19.1, rssi=-50,
                                 temp=21.5, raw=b"", vcc=3.375, adv_count=12)
        findmy = ble_stream.Sample("findmy", 999, 3.02, -49, 21, b"")
        for size in (os.terminal_size((97, 24)), os.terminal_size((38, 5))):
            rows = ble_stream.live_rows([tag], {tag: [hubble, findmy]}, {tag: 2}, None, 120, 1000, size)
            rendered = "\n".join(CSI.sub("", row) for row in rows)
            self.assertIn("Hubble 3.375 V · 21.5 °C · #12", rendered)
            self.assertLessEqual(len(rows), size.lines)

    def test_chart_scrolls_all_readings_together(self):
        tag = "Hagalu-002"
        epochs = (945.913, 957.417, 974.019, 992.675)
        history = {tag: [ble_stream.Sample("hubble", epoch, 4 + i, -56 + i, 24 + i, b"")
                         for i, epoch in enumerate(epochs)]}

        def signal(now):
            rows = ble_stream.live_rows([tag], history, {tag: 4}, None, 120, now,
                                       os.terminal_size((97, 24)))
            rows = [CSI.sub("", row) for row in rows]
            index = next(i for i, row in enumerate(rows) if row.startswith("RSSI"))
            return sorted((match.start(), match[0]) for row in rows[index + 1:index + 4]
                          for match in READING.finditer(row))

        start = signal(1000.0)
        self.assertEqual(len(start), 4)
        moved = False
        for tick in (1000.625, 1001.625, 1003.625):
            shifted = signal(tick)
            self.assertEqual(len(shifted), len(start))
            distances = [x - next_x for (x, _), (next_x, _) in zip(start, shifted)]
            self.assertEqual(len(set(distances)), 1, f"Uneven horizontal movement {distances}")
            moved |= distances[0] > 0
        self.assertTrue(moved)

    def test_interval_axis_spaces_doublings_evenly_and_labels_seconds(self):
        tag = "Hagalu-002"
        history = {tag: [ble_stream.Sample("hubble", epoch, gap, -55, 24, b"")
                         for epoch, gap in ((920, 2), (960, 4), (1000, 8), (1000, 0))]}
        scales = {}

        def draw(now):
            rows = ble_stream.live_rows([tag], history, {tag: 4}, None, 120, now,
                                       os.terminal_size((97, 24)), scales=scales)
            rows = [CSI.sub("", row) for row in rows]
            index = next(i for i, row in enumerate(rows) if row.startswith("Interval"))
            return rows[index:index + 4]

        summary, *rows = draw(1000)
        self.assertIn("mean 3.50", summary)
        self.assertEqual([row.split("│")[0].strip() for row in rows], ["8", "4", "2"])
        positions = [row.split("│")[1].index("━") for row in rows]
        self.assertEqual(positions[0] - positions[1], positions[1] - positions[2])
        self.assertEqual([row.count("━") for row in rows], [1, 1, 1])
        self.assertEqual(scales["interval"], (1, 3))

        history[tag].append(ble_stream.Sample("hubble", 1002, 0.5, -55, 24, b""))
        draw(1002)
        self.assertEqual(scales["interval"], (-1, 3))
        draw(1200)
        self.assertEqual(scales["interval"], (-1, 3))
        history[tag].append(ble_stream.Sample("hubble", 1201, 16, -55, 24, b""))
        _, *rows = draw(1201)
        self.assertEqual([row.split("│")[0].strip() for row in rows], ["32", "4", "0.5"])
        self.assertIsNone(ble_stream.chart_scale({}, "interval", [0], 1))

    def test_light_and_ble_share_time_columns_and_axes_hold_as_samples_expire(self):
        tag = "Hagalu-002"
        history = {tag: [ble_stream.Sample("hubble", 910, 4, -100, 24, b""),
                         ble_stream.Sample("hubble", 988, 5, -50, 25, b"")]}
        light = Mock()
        light.snapshot.return_value = ("measuring", [(988, "phone", 1000)])
        scales = {}

        def draw(now):
            rows = ble_stream.live_rows([tag], history, {tag: 2}, None, 120, now,
                                       os.terminal_size((89, 30)), light=light, scales=scales)
            return [CSI.sub("", row) for row in rows]

        rows = draw(1000)
        def plot_x(label, height):
            i = next(i for i, row in enumerate(rows) if row.startswith(label))
            return sorted(match.start() for line in rows[i + 1:i + 1 + height] for match in READING.finditer(line))

        self.assertEqual(plot_x("RSSI", 3)[-1:], plot_x("Phone light", 2))
        self.assertEqual(plot_x("Temp", 3), plot_x("RSSI", 3))
        light_title = next(i for i, row in enumerate(rows) if row.startswith("Phone light"))
        for line in rows[light_title + 1:light_title + 3]:
            self.assertIn("┄", line)
            self.assertIn("┼", line)
        before = scales["rssi"]
        draw(1031)
        self.assertEqual(before, scales["rssi"])
        history[tag].append(ble_stream.Sample("hubble", 1031, 5, -115, 25, b""))
        draw(1031)
        self.assertLessEqual(scales["rssi"][0], -115)
        self.assertGreaterEqual(scales["rssi"][1], before[1])

    def test_time_guides_and_labels_stay_fixed_while_bold_readings_scroll(self):
        tag = "Hagalu-002"
        history = {tag: [ble_stream.Sample("hubble", 980, 4, -50, 24, b"")]}
        light = Mock()
        light.snapshot.return_value = ("waiting", [])

        def draw(now):
            with patch.dict(os.environ):
                os.environ.pop("NO_COLOR", None)
                rows = ble_stream.live_rows([tag], history, {tag: 1}, None, 120, now,
                                           os.terminal_size((90, 30)), light=light)
            self.assertTrue(any("\x1b[2m┊\x1b[22m" in row for row in rows))
            rssi = next(i for i, row in enumerate(rows) if "RSSI" in row)
            self.assertRegex(rows[rssi + 2], r"\x1b\[2m[┄┼]+\x1b\[22m\x1b\[1m━\x1b\[22m")
            rows = [CSI.sub("", row) for row in rows]
            light_title = next(i for i, row in enumerate(rows) if row.startswith("Phone light"))
            guides = [match.start() for match in re.finditer("┊", rows[light_title + 1])]
            self.assertEqual(len(guides), 7)
            self.assertEqual(guides, [match.start() for match in re.finditer("┊", rows[light_title + 2])])
            axis = rows[light_title + 3]
            temp = next(i for i, row in enumerate(rows) if row.startswith("Temp"))
            self.assertEqual(rows[temp + 4].rstrip(), axis.rstrip())
            self.assertEqual(axis.index("−120s"), guides[0])
            self.assertEqual(axis.index("−60s") + 2, guides[3])
            self.assertEqual(axis.index("now") + 2, guides[-1])
            chart = rows[rssi + 1:rssi + 4]
            sample = chart[1].index("━")
            for line in chart:
                crossings = [i for i, cell in enumerate(line) if cell == "┼"]
                self.assertEqual(crossings, [i for i in guides if line[i] != "━"])
                self.assertIn("┄", line)
            return guides, axis, sample

        guides, axis, sample = draw(1000)
        self.assertEqual(sample, guides[-2])  # At 1000, reading 980 sits on the 20-second guide.
        next_guides, next_axis, next_sample = draw(1004)
        self.assertEqual(next_guides, guides)
        self.assertEqual(next_axis, axis)
        self.assertLess(next_sample, sample)

    def test_live_screen_repaints_in_place_when_ssh_pty_resizes(self):
        tags = ["Hagalu-002", "Hagalu-003", "Hagalu-004", "Hagalu-006"]
        frames = []
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)

        class Terminal(io.StringIO):
            def fileno(self):
                return slave

            def isatty(self):
                return os.isatty(slave)

        with Terminal() as terminal:
            def resize(columns, lines):
                fcntl.ioctl(terminal.fileno(), termios.TIOCSWINSZ, struct.pack("HHHH", lines, columns, 0, 0))

            def read_output():
                result = terminal.getvalue()
                terminal.seek(0)
                terminal.truncate()
                return result

            def scan(_adapter, packet, *, on_tick, refresh_seconds):
                for i, tag in enumerate(tags):
                    for epoch in (990.0, 994.0, 998.0):
                        packet(tag, "hubble", epoch, -50 - i, b"\x00" * 30, b"\x00" * 7)
                for columns, lines in ((132, 30), (132, 30), (47, 19), (91, 24), (132, 30)):
                    resize(columns, lines)
                    on_tick()
                    frames.append((columns, lines, read_output()))

            resize(132, 30)
            args = ["gantu-ble", "-d", "h02", "h03", "h04", "h06"]
            with (patch("sys.argv", args), patch("sys.stdout", terminal),
                  patch.dict(os.environ, {"TERM": "xterm-256color", "COLUMNS": "100", "LINES": "22"}),
                  patch.object(ble_stream, "inventory", return_value=dict.fromkeys(tags, {})),
                  patch.object(ble_stream.ble, "scan", side_effect=scan),
                  patch.object(ble_stream.time, "time", return_value=1000.0)):
                ble_stream.main()
            close = read_output()

        self.assertIn("\x1b[?1049h", frames[0][2])
        self.assertIn("\x1b[?1049l", close)
        self.assertIn("\x1b[?25h", close)
        self.assertEqual(frames[1][2], "", "An unchanged frame should not repaint")
        for columns, lines, frame in (frames[0], *frames[2:]):
            self.assertNotIn("\n", frame, "Newlines can scroll the terminal during a resize")
            parts = CURSOR_ROW.split(frame)
            self.assertGreater(len(parts), 1)
            for row, text in zip(parts[1::2], parts[2::2]):
                self.assertLessEqual(int(row), lines)
                self.assertLessEqual(len(CSI.sub("", text)), columns - 1)
            for tag in ("h02", "h03", "h04", "h06"):
                self.assertIn(tag, frame)
        self.assertIn("mean", frames[0][2])
        self.assertIn("dBm", frames[0][2])
        self.assertRegex(frames[3][2], r"−\d+s +now")
