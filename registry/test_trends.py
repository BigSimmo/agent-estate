from datetime import date
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import trends


def rising(n=5, start=50, step=2, day0=1):
    return [{"t": f"2026-12-{day0 + i:02d}", "v": start + step * i} for i in range(n)]


class ProjectTests(unittest.TestCase):
    def test_rising_series_crosses_within_horizon(self):
        # 50,52,54,56,58 on Dec 1-5; slope 2/day; reaches 70 on Dec 11 = 6 days after Dec 5.
        out = trends.project(rising(), 70)
        self.assertEqual(out["daysAway"], 6)
        self.assertEqual(out["crossesOn"], "2026-12-11")
        self.assertAlmostEqual(out["slope"], 2.0)

    def test_crossing_beyond_horizon_is_none(self):
        self.assertIsNone(trends.project(rising(), 200))
        self.assertIsNotNone(trends.project(rising(), 200, horizonDays=100))

    def test_flat_series_does_not_cross(self):
        flat = [{"t": f"2026-12-0{i}", "v": 50} for i in range(1, 6)]
        self.assertIsNone(trends.project(flat, 70))

    def test_fewer_than_three_points_is_none(self):
        self.assertIsNone(trends.project(rising(2), 70))
        self.assertIsNone(trends.project([], 70))

    def test_already_past_threshold_is_zero_days(self):
        out = trends.project(rising(), 55)  # latest 58 >= 55 and still rising
        self.assertEqual(out["daysAway"], 0)
        self.assertEqual(out["crossesOn"], "2026-12-05")

    def test_falling_series_toward_lower_threshold(self):
        falling = [{"t": f"2026-12-0{i + 1}", "v": 60 - 3 * i} for i in range(5)]  # latest 48
        out = trends.project(falling, 30)
        self.assertEqual(out["daysAway"], 6)
        self.assertLess(out["slope"], 0)
        self.assertEqual(trends.project(falling, 50)["daysAway"], 0)  # latest 48 already below 50
        self.assertIsNone(trends.project(falling, 70, horizonDays=-1))  # past on the lower side: 0 days, outside a negative horizon

    def test_rising_series_moving_away_from_lower_threshold_is_none(self):
        # latest 58 is already beyond 10 and the line keeps rising away from it: reported as past (0)
        self.assertEqual(trends.project(rising(), 10)["daysAway"], 0)

    def test_identical_timestamps_is_none(self):
        same = [{"t": "2026-12-01", "v": v} for v in (1, 2, 3)]
        self.assertIsNone(trends.project(same, 10))

    def test_as_of_overrides_last_point_date(self):
        out = trends.project(rising(), 70, asOf="2026-12-08")
        self.assertEqual(out["daysAway"], 3)
        self.assertEqual(out["crossesOn"], "2026-12-11")
        self.assertEqual(trends.project(rising(), 70, asOf=date(2026, 12, 20))["daysAway"], 0)


class CliTests(unittest.TestCase):
    def run_cli(self, payload, *extra):
        script = str(Path(__file__).with_name("trends.py"))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "metrics.json"
            path.write_text(json.dumps(payload))
            return subprocess.run([sys.executable, "-B", script, str(path), *extra],
                                  capture_output=True, text=True)

    def test_cli_reports_only_crossing_metrics(self):
        payload = {"metrics": [
            {"id": "disk:vm", "kind": "disk", "threshold": 70, "series": rising()},
            {"id": "cost:api", "kind": "cost", "threshold": 1000, "series": rising()},
            {"id": "expiry:cert", "kind": "expiry", "threshold": 0,
             "series": [{"t": f"2026-12-0{i + 1}", "v": 10 - i} for i in range(5)]},
        ]}
        done = self.run_cli(payload)
        self.assertEqual(done.returncode, 0, done.stderr)
        out = json.loads(done.stdout)
        self.assertEqual(set(out), {"generatedAt", "warnings"})
        self.assertEqual([w["id"] for w in out["warnings"]], ["disk:vm", "expiry:cert"])
        self.assertEqual(out["warnings"][0], {"id": "disk:vm", "kind": "disk",
                                              "crossesOn": "2026-12-11", "daysAway": 6})
        self.assertEqual(out["warnings"][1]["daysAway"], 6)  # 10..6 falls to 0 six days after Dec 5

    def test_cli_as_of_option(self):
        payload = {"metrics": [{"id": "d", "kind": "disk", "threshold": 70, "series": rising()}]}
        out = json.loads(self.run_cli(payload, "--as-of", "2026-12-08").stdout)
        self.assertEqual(out["warnings"][0]["daysAway"], 3)

    def test_cli_rejects_unknown_kind(self):
        payload = {"metrics": [{"id": "x", "kind": "memory", "threshold": 1, "series": rising()}]}
        done = self.run_cli(payload)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("kind", done.stderr)

    def test_score_kind_forecasts_falling_maturity_threshold(self):
        falling = [{"t": f"2026-12-{10 + i * 3:02d}", "v": 90 - 3 * i} for i in range(4)]  # 90,87,84,81 on Dec 10,13,16,19
        warnings = trends.build_warnings(
            [{"id": "score:composite-green", "kind": "score", "threshold": 80, "series": falling}],
            horizon_days=14,
            as_of=date(2026, 12, 19),
        )
        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0]["kind"], "score")
        self.assertEqual(warnings[0]["daysAway"], 1)
        cli = self.run_cli({"metrics": [{"id": "score:c1", "kind": "score", "threshold": 70, "series": falling}]})
        self.assertEqual(cli.returncode, 0, cli.stderr)
        self.assertEqual(json.loads(cli.stdout)["warnings"][0]["kind"], "score")


if __name__ == "__main__":
    unittest.main()
