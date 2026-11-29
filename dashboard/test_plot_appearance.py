# SPDX-License-Identifier: AGPL-3.0-or-later

from datetime import date
from pathlib import Path
from unittest import TestCase

from .ble_day import day_plot_path
from .ble_day_web import page


class PlotAppearanceTests(TestCase):
    def test_day_and_diagnostics_appearance_use_separate_cache_paths(self):
        day = date(2026, 11, 29)
        self.assertIn('data-mode="watercolor"', page(day, (), day, appearance="watercolor"))
        self.assertIn('data-mode="street"', page(day, (), day, appearance="street"))
        for diagnostics in (False, True):
            street = day_plot_path(Path("blelog"), day, diagnostics=diagnostics)
            watercolor = day_plot_path(Path("blelog"), day, diagnostics=diagnostics, appearance="watercolor")
            self.assertEqual(watercolor.stem, street.stem + "-watercolor")
