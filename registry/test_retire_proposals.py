from datetime import date
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import retire_proposals as rp

AS_OF = date(2026, 12, 19)
REGISTRY = {
    "agents": [
        {"id": "zeta", "name": "Zeta", "owner": "josh"},
        {"id": "old", "name": "Old", "status": "retired"},
        {"id": "gone", "name": "Gone"},
    ],
    "connections": [{"id": "alpha", "name": "Alpha", "owner": "ann"}, {"id": "beta", "name": "Beta"}],
}


def run(last_seen, retired=("gone",), registry=REGISTRY):
    return rp.build_proposals(registry, last_seen, AS_OF, set(retired))


class RetireProposalTests(unittest.TestCase):
    def test_thirty_days_proposed_twenty_nine_not(self):
        out = run({"agents:zeta": "2026-11-19T00:00:00Z", "connections:alpha": "2026-11-20T00:00:00Z"})
        self.assertEqual(out["propose"], [
            {"id": "agents:zeta", "owner": "josh", "lastSeen": "2026-11-19T00:00:00Z", "daysUnused": 30}])

    def test_missing_entries_are_no_data_never_proposed(self):
        out = run({})
        self.assertEqual(out["propose"], [])
        self.assertEqual(out["noData"], ["agents:zeta", "connections:alpha", "connections:beta"])

    def test_retired_items_skipped_even_with_old_last_seen(self):
        old = "2020-01-01T00:00:00Z"
        out = run({"agents:old": old, "agents:gone": old, "agents:zeta": old})
        self.assertEqual([p["id"] for p in out["propose"]], ["agents:zeta"])
        self.assertNotIn("agents:old", out["noData"])
        self.assertNotIn("agents:gone", out["noData"])

    def test_bad_timestamps_go_to_no_data(self):
        out = run({"agents:zeta": "yesterday", "connections:alpha": 5, "connections:beta": None})
        self.assertEqual(out["propose"], [])
        self.assertEqual(out["noData"], ["agents:zeta", "connections:alpha", "connections:beta"])

    def test_offset_and_naive_timestamps_and_future(self):
        out = run({"agents:zeta": "2026-11-20T04:00:00+08:00", "connections:alpha": "2026-11-01T00:00:00",
                   "connections:beta": "2027-01-01T00:00:00Z"})
        self.assertEqual([p["id"] for p in out["propose"]], ["agents:zeta", "connections:alpha"])
        self.assertEqual(out["propose"][0]["daysUnused"], 30)

    def test_sorted_output_and_null_owner(self):
        old = "2026-01-01T00:00:00Z"
        out = run({"connections:beta": old, "connections:alpha": old, "agents:zeta": old})
        ids = [p["id"] for p in out["propose"]]
        self.assertEqual(ids, sorted(ids))
        self.assertIsNone(out["propose"][-1]["owner"])
        self.assertEqual(out["generatedAt"], "2026-12-19")

    def test_cli_reads_only_and_prints_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "seen.json"
            path.write_text("{}", encoding="utf-8")
            result = subprocess.run(
                [sys.executable, "-B", str(Path(rp.__file__)), "--last-seen", str(path), "--as-of", "2026-12-19"],
                capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(result.stdout)["propose"], [])
            self.assertEqual(list(Path(tmp).iterdir()), [path])


if __name__ == "__main__":
    unittest.main()
