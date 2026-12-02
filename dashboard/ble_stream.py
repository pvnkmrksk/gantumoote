# SPDX-License-Identifier: AGPL-3.0-or-later
"""List the Pi's known tags or stream their BLE advertisements."""

import argparse
import csv
import json
import math
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import textwrap
import time
from collections import deque
from contextlib import closing, nullcontext
from dataclasses import dataclass
from datetime import date, datetime
from functools import cached_property
from itertools import zip_longest
from pathlib import Path
from statistics import fmean, median

from . import ble
from .ble_plot import PlotUpdates, latest_recording, render_recording
from .diagnostics import Heartbeat
from .flash import NETWORK, TAG, read_json, records
from .hubble_ble import TEMP_UNIT, parse_sensors
from .phyphox import LightClient, LightFeed, timestamp
from .settings import DATA, REGISTRY

SHORT_TAG = re.compile(r"([hi])0*([0-9]+)", re.IGNORECASE)


def short_name(tag):
    family, number = tag.split("-")
    return f"{family[0].lower()}{int(number):02d}"


def resolve(value):
    value = value.strip()
    if match := SHORT_TAG.fullmatch(value):
        family = "Hagalu" if match[1].lower() == "h" else "Irulu"
        return f"{family}-{int(match[2]):03d}"
    return value.replace("_", "-").capitalize()


def inventory(root):
    tags = {}
    registry = root / REGISTRY
    if registry.is_file():
        with closing(sqlite3.connect(f"{registry.as_uri()}?mode=ro", uri=True)) as db:
            for name, provider, config in db.execute("SELECT name, provider, config FROM devices WHERE deleted=0"):
                tag = resolve(name)
                if TAG.fullmatch(tag):
                    entry = tags.setdefault(tag, {})
                    settings = json.loads(config)
                    if provider == "openhaystack":
                        entry.update(findmy_temp=settings.get("status_format") == "temp_half_c")
                    elif provider == "hubble":
                        entry.update(hubble_unit=settings.get("temp_unit") or 0.01)
    for tag, plan in read_json(root / "flash-plan.json", {}).items():
        tags.setdefault(tag, {}).update(plan)
    for tag, entry in records(root).items():
        tags.setdefault(tag, {}).update(entry)
    keys = root / "secrets/tag-keys"
    for tag in set(ble.findmy_addresses(keys).values()):
        tags.setdefault(tag, {}).setdefault("network", "findmy")
    for identities in ble.hubble_identities(keys).values():
        for tag, _key, _counter in identities:
            tags.setdefault(tag, {}).setdefault("network", "hubble")
    return dict(sorted(tags.items()))


def temperature(entry, network, payload):
    if network == "findmy" and (entry.get("findmy_temp") or entry.get("telemetry") == "findmy-temperature"):
        return int.from_bytes(payload[2:3], signed=True) / 2
    if network == "hubble" and len(payload) == 7:
        return parse_sensors(payload, entry.get("hubble_unit", TEMP_UNIT))["temp_c"]
    return None


@dataclass(frozen=True)
class Sample:
    network: str
    epoch: float
    interval: float | None
    rssi: int | None
    temp: float | None
    raw: bytes
    vcc: float | None = None
    adv_count: int | None = None


def interval_between(previous, current):
    if previous is not None and current >= previous:
        return current - previous
    return None


def value_text(value, unit, decimals):
    return "—" if value is None else f"{value:.{decimals}f} {unit}"


METRICS = (
    ("interval", "Interval", "s", 3, 1.0, "33"),
    ("rssi", "RSSI", "dBm", 0, 15.0, "36"),
    ("temp", "Temp", "°C", 1, 4.0, "35"),
)
TICK_WIDTH = 7
CHART_MARGIN = TICK_WIDTH + 2
DASHES = "▔⎻━⎼▁"
TIME_GUIDE = "┊"
VALUE_GUIDE = "┄"
GUIDE_CROSSING = "┼"
PLOT_RUN = re.compile(f"[{TIME_GUIDE}{VALUE_GUIDE}{GUIDE_CROSSING}]+|[{DASHES}]+")


@dataclass(frozen=True)
class TimeGrid:
    window: int
    now: float
    width: int

    def bucket(self, epoch):
        return math.floor(epoch * self.width / self.window)

    def readings(self, points):
        # Subtract bucket indices so a tick translates the entire history by the same amount.
        first = self.bucket(self.now) - self.width + 1
        values = [None] * self.width
        for epoch, value in points:
            column = self.bucket(epoch) - first
            if 0 <= column < self.width and epoch <= self.now:
                values[column] = value
        return values

    @cached_property
    def ticks(self):
        if self.width < 3:
            return []
        # Place labels by age so the guides stay put as timestamp buckets scroll.
        target = self.window / max(1, min(6, (self.width - 1) // 7))
        magnitude = 10 ** math.floor(math.log10(target))
        step = next(factor * magnitude for factor in (1, 2, 3, 5, 6, 10) if factor * magnitude >= target)
        ticks = []
        next_label = self.width + 1
        for age in range(0, self.window + 1, step):
            label = f"−{age}s" if age else "now"
            column = max(0, self.width - 1 - round(age * self.width / self.window))
            start = max(0, min(column - len(label) // 2, self.width - len(label)))
            if start + len(label) < next_label:
                ticks.append((column, start, label))
                next_label = start
        return ticks

    def background(self):
        cells = [" "] * self.width
        for column, _, _ in self.ticks:
            cells[column] = TIME_GUIDE
        return cells

    def labels(self):
        cells = [" "] * self.width
        for _, start, label in self.ticks:
            cells[start:start + len(label)] = label
        return " " * CHART_MARGIN + "".join(cells)


def metric_scale(values, min_span, name, previous=None):
    if previous:
        if not values or (min(values) >= previous[0] and max(values) <= previous[1]):
            return previous
        values = [*values, *previous]
    lo, hi = min(values), max(values)
    padding = max(min_span - (hi - lo), 0.0) / 2
    lo, hi = lo - padding, hi + padding
    if name == "interval":
        lo, hi = math.floor(lo), math.ceil(hi)
        # An even exponent span gives an exact power of two on the middle row of a tall pane.
        return lo, hi + (hi - lo) % 2
    half_span = (hi - lo) / 2
    magnitude = 10 ** math.floor(math.log10(half_span))
    step = next(magnitude * factor for factor in (1, 2, 2.5, 5, 10) if magnitude * factor >= half_span)
    return math.floor(lo / step) * step, math.ceil(hi / step) * step


def chart_scale(scales, name, values, min_span):
    if name == "interval":
        values = [math.log2(value) for value in values if value > 0]
    if not values:
        return scales.get(name)
    bounds = metric_scale(values, min_span, name, scales.get(name))
    scales[name] = bounds
    return bounds


class TerminalScreen:
    """Update changed rows on the alternate screen without moving the scrollback."""

    def __init__(self, out):
        self.out = out
        self.size = None
        self.rows = []

    def __enter__(self):
        self.out.write("\x1b[?1049h\x1b[?7l\x1b[?25l")
        self.out.flush()
        return self

    def __exit__(self, *_):
        self.out.write("\x1b[?25h\x1b[?7h\x1b[?1049l")
        self.out.flush()

    def dimensions(self):
        try:
            size = os.get_terminal_size(self.out.fileno())
            if size.columns and size.lines:
                return size
        except OSError:
            pass
        return shutil.get_terminal_size((120, 25))

    def update(self, rows, size):
        resized = size != self.size
        previous = [] if resized else self.rows
        changes = ["\x1b[2J"] if resized else []
        for index, (old, new) in enumerate(zip_longest(previous, rows, fillvalue=""), 1):
            if old != new:
                changes.append(f"\x1b[{index};1H{new}\x1b[K")
        if changes:
            self.out.write("\x1b[?2026h" + "".join(changes) + "\x1b[?2026l")
            self.out.flush()
        self.size, self.rows = size, rows


def chart_rows(points, grid, bounds, height, *, log2=False):
    background = grid.background()
    if bounds is None:
        row = " " * (TICK_WIDTH + 1) + "│" + "".join(background)
        return [row] * height
    if log2:
        points = ((epoch, math.log2(value)) for epoch, value in points if value > 0)
    lo, hi = bounds
    levels = (height - 1) * len(DASHES)
    center = len(DASHES) // 2
    guide_row = [GUIDE_CROSSING if cell == TIME_GUIDE else VALUE_GUIDE for cell in background]
    canvas = [guide_row.copy() for _ in range(height)]
    for column, value in enumerate(grid.readings(points)):
        if value is not None:
            level = round(levels * (hi - value) / (hi - lo))
            row, dash = divmod(center + max(0, min(levels, level)), len(DASHES))
            canvas[row][column] = DASHES[dash]
    ticks = (hi - (hi - lo) * row / (height - 1) for row in range(height))
    rows = []
    for value, cells in zip(ticks, canvas):
        label = f"{2.0 ** value:.7g}" if log2 else f"{value:g}"
        if len(label) > TICK_WIDTH:
            label = f"2^{value:.0f}" if log2 else f"{value:.0e}"
        rows.append(f"{label:>{TICK_WIDTH}} │" + "".join(cells))
    return rows


def tag_panel(tag, latest, count, points, scale, grid, width, height, *, hubble=None):
    now = grid.now
    age = f"{max(0, int(now - latest.epoch))}s ago" if latest else "Waiting"
    hubble_line = None
    if hubble:
        elapsed = max(0, int(now - hubble.epoch))
        hubble_line = f"Hubble {hubble.vcc:.3f} V · {hubble.temp:.1f} °C · #{hubble.adv_count} · {elapsed}s ago"
    content_height = height - bool(hubble_line)
    if content_height < 4:
        if hubble_line and height == 1:
            return [(f"{short_name(tag)}  {hubble_line}", "1")]
        values = (value_text(getattr(latest, metric), unit, decimals)
                  for metric, _, unit, decimals, _, _ in METRICS) if latest else ()
        panel = [("  ".join((short_name(tag), age, *values)), "1")]
        if hubble_line:
            panel.append((hubble_line, "32"))
        return panel

    label = f"{short_name(tag)}  {tag}"
    chart_height = (3 if height >= 14 else 2 if height >= 11 else 0) if grid.ticks else 0
    combined_header = hubble_line and chart_height and height == 2 + len(METRICS) * (1 + chart_height)
    if combined_header:
        hubble_line, label = None, f"{short_name(tag)}  {hubble_line}"
        content_height = height
    separate_age = content_height >= 5 and (not chart_height or content_height >= 3 + len(METRICS) * (1 + chart_height))
    panel = [(label if separate_age or combined_header else f"{short_name(tag)}  ·  {age}  ·  {count} heard", "1")]
    if separate_age:
        when = f"{datetime.fromtimestamp(latest.epoch):%H:%M:%S}  " if latest else ""
        panel.append((f"{when}{age}  ·  {count} heard", ""))
    if hubble_line:
        panel.append((hubble_line, "32"))
    for name, title, unit, decimals, _, color in METRICS:
        shown = value_text(getattr(latest, name) if latest else None, unit, decimals)
        text = f"{title:<8} {shown}"
        series = points[name]
        if series:
            values = [value for _, value in series]
            precision = 2 if name == "interval" else 1
            average = fmean(values)
            summary = f"  mean {average:.{precision}f}"
            if len(text) + len(summary) > width:
                summary = f" μ{average:.{precision}f}"
            if len(text) + len(summary) <= width:
                text += summary
            detail = (f"  med {median(values):.2f}" if name == "interval" else
                      f"  range {min(values):.{precision}f}–{max(values):.{precision}f}")
            if len(text) + len(detail) <= width:
                text += detail
        panel.append((text, color))
        if chart_height:
            rows = chart_rows(series, grid, scale[name], chart_height, log2=name == "interval")
            panel.extend((row, color) for row in rows)
    if chart_height:
        panel.append((grid.labels(), ""))
    if latest and height - len(panel) >= 2:
        panel.append((f"{NETWORK[latest.network]} raw AD · {len(latest.raw)} B", "2"))
        raw = textwrap.wrap(latest.raw.hex(" ").upper(), width=width, break_long_words=False)
        panel.extend((row, "2") for row in raw[:height - len(panel)])
    return panel


def live_rows(selected, history, received_counts, log_path, window, now, size, *, light=None, scales=None):
    start = now - window
    scales = {} if scales is None else scales
    # Leave the terminal's last column clear, including during a window resize.
    width, height = max(0, size.columns - 1), size.lines
    heading = f"GANTU BLE  ·  −{window}s → now  ·  {datetime.fromtimestamp(now):%H:%M:%S}"
    if not width or not height:
        return []
    stop = "Ctrl-C to stop"
    if log_path:
        path_label = f"{stop}   ·   Pi log: ~/blelog/{log_path.name}"
        stop = path_label if len(path_label) <= width else f"{stop}   ·   Recording"
    footer = [stop] if height >= 8 else []
    available = max(0, height - 1 - len(footer))
    max_columns = max(1, (width + 3) // 37)
    bands = math.ceil(len(selected) / max_columns)
    light_height = 0
    if light and available > bands:
        light_height = 4 if width >= CHART_MARGIN + 3 and available >= 11 * bands + 4 else 1
    available -= light_height
    if not available:
        return [heading[:width]]
    visible = selected[:available * max_columns]
    hidden = len(selected) - len(visible)
    if hidden:
        heading = f"GANTU BLE  ·  +{hidden} tags off screen"
    bands = math.ceil(len(visible) / max_columns)
    columns = math.ceil(len(visible) / bands)
    panel_width = (width - 3 * (columns - 1)) // columns
    grid = TimeGrid(window, now, max(0, panel_width - CHART_MARGIN))
    panel_height, separators = divmod(available, bands)
    panel_height = min(panel_height, 19)
    points = {}
    for tag in selected:
        recent = [sample for sample in history[tag] if start <= sample.epoch <= now]
        points[tag] = {name: [(sample.epoch, value) for sample in recent
                             if (value := getattr(sample, name)) is not None]
                       for name, *_ in METRICS}
    scale = {name: chart_scale(scales, name, [value for tag in selected for _, value in points[tag][name]], min_span)
             for name, _, _, _, min_span, _ in METRICS}
    color = "NO_COLOR" not in os.environ

    def format_cell(cell):
        value, style = cell
        value = value[:panel_width].ljust(panel_width)
        return f"\x1b[{style}m{value}\x1b[0m" if color and style else value

    rows = [heading[:width]]
    for index in range(0, len(visible), columns):
        band = []
        for tag in visible[index:index + columns]:
            samples = history[tag]
            hubble = next((sample for sample in reversed(samples)
                           if sample.network == "hubble" and sample.vcc is not None), None)
            band.append(tag_panel(tag, samples[-1] if samples else None, received_counts[tag],
                                  points[tag], scale, grid, panel_width, panel_height, hubble=hubble))
        rows.extend(" │ ".join(map(format_cell, cells)).rstrip()
                    for cells in zip_longest(*band, fillvalue=("", "")))
        # Reserve every band's rows before its first packets arrive.
        if panel_height >= 4:
            rows.extend([""] * (panel_height - max(map(len, band))))
        if index // columns < separators:
            rows.append("")
    light_lines = draw_light(light, grid, scales, light_height) if light_height else []
    rows.extend(line[:width] for line in (*light_lines, *footer))
    if color:
        def style_plot_run(match):
            text = match[0]
            intensity = 1 if text[0] in DASHES else 2
            return f"\x1b[{intensity}m{text}\x1b[22m"

        rows = [PLOT_RUN.sub(style_plot_run, row) for row in rows]
    return rows


def draw_light(feed, grid, scales, height):
    status, samples = feed.snapshot()
    value = f"{samples[-1][2]:,.1f} lx" if samples else "—"
    observed = datetime.fromtimestamp(samples[-1][0]).strftime("%H:%M:%S.%f")[:-3] if samples else ""
    title = f"Phone light   {value}   {observed}   ·   {status}"
    if height == 1 or not grid.ticks:
        return [title]
    points = [(epoch, lux) for epoch, _, lux in samples if grid.now - grid.window <= epoch <= grid.now]
    bounds = chart_scale(scales, "illuminance", [lux for _, lux in points], 100.0)
    return [title, *chart_rows(points, grid, bounds, height - 2), grid.labels()]


def create_recording(directory, selected):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    names = "-".join(short_name(tag) for tag in selected) or "known"
    date = datetime.now().strftime("%Y%m%d_%H%M%S")
    fd, path = tempfile.mkstemp(prefix=f"{names}-{date}-", suffix=".tsv", dir=directory)
    return os.fdopen(fd, "w", encoding="utf-8", newline=""), Path(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("-l", "--list", action="store_true", help="list known tags and their short names")
    mode.add_argument("-d", "--devices", nargs="+", metavar="TAG", help="stream tag names, e.g. -d h03 h04")
    mode.add_argument("--plot", metavar="TSV|latest", help="render a saved or latest recording as a private PNG")
    mode.add_argument("--plot-day", type=date.fromisoformat, metavar="YYYY-MM-DD", help="plot the full day of local BLE and Find My reports")
    mode.add_argument("--record-known", action="store_true", help="record all tags matched by the Pi’s tag keys")
    parser.add_argument("--tags", nargs="+", metavar="TAG", help="select tags for --plot-day")
    parser.add_argument("--appearance", choices=("street", "watercolor"), default="street",
                        help="colour style for --plot-day")
    parser.add_argument("--diagnostics", action="store_true", help="plot recorder uptime and Find My polls with --plot-day")
    parser.add_argument("--plain", action="store_true", help="one line per advert, suitable for a file or pipe")
    parser.add_argument("--record", action="store_true", help="save a private TSV and PNG in ~/blelog on the Pi")
    parser.add_argument("--window", type=int, default=120, help="seconds shown in the live plots (default: 120)")
    parser.add_argument("--phyphox", metavar="URL", help="show and log the phone’s live Phyphox Light readings")
    parser.add_argument("--adapter", default="hci0")
    args = parser.parse_args()
    if args.plot_day:
        if args.diagnostics:
            from .ble_day_health import render_diagnostics as render
        else:
            from .ble_day import render_day as render
        try:
            print(render(args.plot_day, tuple(dict.fromkeys(resolve(tag) for tag in args.tags or ())),
                         appearance=args.appearance))
        except (ImportError, OSError, ValueError, sqlite3.Error) as error:
            parser.exit(1, f"Could not plot day: {error}\n")
        return
    if args.tags or args.diagnostics:
        parser.error("--tags and --diagnostics require --plot-day")
    if args.plot:
        try:
            recording = latest_recording(Path.home() / "blelog") if args.plot == "latest" else Path(args.plot).expanduser()
            print(render_recording(recording))
        except ImportError:
            parser.exit(1, "BLE plot requires Matplotlib. Install python3-matplotlib on the Pi.\n")
        except (OSError, ValueError) as error:
            parser.exit(1, f"Could not plot recording: {error}\n")
        return
    if not 15 <= args.window <= 3600:
        parser.error("--window must be between 15 and 3600 seconds")
    try:
        client = LightClient(args.phyphox) if args.phyphox else None
    except ValueError as error:
        parser.error(str(error))
    tags = inventory(DATA)
    if args.list:
        for tag, entry in tags.items():
            state = "OTP" if entry.get("burned_at") else "prepared"
            print(f"{short_name(tag):<6} {tag:<15} {entry.get('board', '—'):<7} "
                  f"{NETWORK.get(entry.get('network'), '—'):<17} {state}")
        return
    selected = list(dict.fromkeys(resolve(name) for name in args.devices or ()))
    unknown = [name for name in selected if name not in tags]
    if unknown:
        parser.error(f"unknown tags: {', '.join(unknown)}. Use -l to list your tags.")
    history = {tag: deque(maxlen=4096) for tag in selected}
    received_counts = dict.fromkeys(selected, 0)
    previous = {}
    scales = {}
    plain = args.record_known or args.plain or not sys.stdout.isatty() or os.environ.get("TERM") == "dumb"
    screen = TerminalScreen(sys.stdout) if not plain else None
    log_file = log_path = writer = None
    opened_at = None

    def begin_recording():
        nonlocal log_file, log_path, writer, opened_at
        if log_file is not None:
            log_file.close()
        log_file, log_path = create_recording(Path.home() / "blelog", selected)
        opened_at = time.monotonic()
        writer = csv.writer(log_file, delimiter="\t")
        writer.writerow(("timestamp", "tag", "network", "rssi_dbm", "temp_c", "raw_ad_hex", "interval_s"))
        log_file.flush()
        if plain:
            print(f"Recording to {log_path} on the Pi", file=sys.stderr)
            if not args.record_known:
                print(f"Plot: {log_path.with_suffix('.png')}", file=sys.stderr)

    if args.record or args.record_known:
        begin_recording()

    health = Heartbeat(DATA, "recorder") if args.record_known else None

    def maintain_recording():
        if time.monotonic() - opened_at >= 86400:
            begin_recording()
        ble.notify_watchdog()
        health.tick()

    plots = PlotUpdates(log_path, [short_name(tag) for tag in selected]) if log_path and not args.record_known else nullcontext()
    light_path = log_path.with_suffix(".lux.tsv") if client and log_path else None
    light = LightFeed(client, light_path, plain=plain) if client else None

    def packet(tag, network, epoch, rssi, raw, payload):
        if not args.record_known and tag not in selected:
            return
        if tag not in tags:
            tags.update(inventory(DATA))
            tags.setdefault(tag, {})
        sensors = (parse_sensors(payload, tags[tag].get("hubble_unit", TEMP_UNIT))
                   if network == "hubble" and len(payload) == 7 else {})
        temp = sensors["temp_c"] if sensors else temperature(tags[tag], network, payload)
        interval = interval_between(previous.get((tag, network)), epoch)
        previous[tag, network] = epoch
        if plain or writer is not None:
            observed = timestamp(epoch)
        if writer is not None:
            writer.writerow((observed, short_name(tag), network, rssi, temp, raw.hex().upper(),
                             f"{interval:.3f}" if interval is not None else ""))
            log_file.flush()
        if args.record_known:
            return
        if plain:
            extra = f"  VCC {sensors['vcc_v']:.3f} V  adv count {sensors['adv_count']}" if sensors else ""
            print(f"{observed}  {short_name(tag)}  {NETWORK[network]}  "
                  f"interval {value_text(interval, 's', 3)}  RSSI {value_text(rssi, 'dBm', 0)}  "
                  f"temp {value_text(temp, '°C', 1)}{extra}  raw={raw.hex().upper()}", flush=True)
        else:
            history[tag].append(Sample(network, epoch, interval, rssi, temp, raw,
                                       sensors.get("vcc_v"), sensors.get("adv_count")))
            received_counts[tag] += 1

    def refresh():
        size = screen.dimensions()
        rows = live_rows(selected, history, received_counts, log_path, args.window,
                         time.time(), size, light=light, scales=scales)
        screen.update(rows, size)

    if plain:
        watched = "tags matched by the Pi’s local keys" if args.record_known else ", ".join(selected)
        print(f"Watching {watched}", file=sys.stderr)
    try:
        with screen or nullcontext(), plots, light or nullcontext():
            tick = maintain_recording if args.record_known else (None if plain else refresh)
            ble.scan(args.adapter, packet, on_tick=tick, refresh_seconds=10 if args.record_known else 0.25)
    finally:
        if log_file is not None:
            log_file.close()
        if not plain and log_path:
            print(f"Saved on the Pi at {log_path}")
            if log_path.with_suffix(".png").is_file():
                print(f"Plot: {log_path.with_suffix('.png')}")
            if light_path:
                print(f"Phone log: {light_path}")


if __name__ == "__main__":
    main()
