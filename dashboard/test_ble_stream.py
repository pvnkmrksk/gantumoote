# SPDX-License-Identifier: AGPL-3.0-or-later

import fcntl
import io
import os
import pty
import re
import struct
import termios
import unittest
from unittest.mock import patch

from . import ble_stream

CURSOR_ROW = re.compile(r"\x1b\[(\d+);1H")
CSI = re.compile(r"\x1b\[[?\d;]*[A-Za-z]")


class TerminalStreamTests(unittest.TestCase):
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
