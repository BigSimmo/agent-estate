from datetime import date
import json
import shutil
import tempfile
import unittest
from pathlib import Path

import build
import drift
import gate

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "gate"
AS_OF = date(2026, 12, 19)


class DriftTests(unittest.TestCase):
    def setUp(self):
        self.registry = drift.load_registry_at(FIXTURES)
        self.observed = build.read_json(FIXTURES / "observed.json")

    def test_wrong_version_is_drift_and_missing_is_unknown(self):
        result = drift.check(self.registry, self.observed, checked_at="2026-12-19T00:00:00Z")
        self.assertEqual(result["checkedAt"], "2026-12-19T00:00:00Z")
        self.assertEqual(result["ok"], ["alpha-agent"])
        self.assertEqual(result["drift"], [{"id": "beta-agent", "expected": "2.0.0", "observed": "1.9.9"}])
        self.assertEqual(result["unknown"], ["gamma-agent"])

    def test_retired_and_unregistered_agents_are_ignored(self):
        result = drift.check(self.registry, self.observed)
        everything = result["ok"] + result["unknown"] + [d["id"] for d in result["drift"]]
        self.assertNotIn("old-agent", everything)
        self.assertNotIn("unlisted-agent", everything)
        self.assertNotIn("delta-agent", everything)  # no expectation

    def test_expectation_for_retired_id_is_dropped(self):
        stale = {"agents": [{"id": "old-agent", "expectedVersion": "0.1.0"}]}
        result = drift.check(self.registry, {"old-agent": "0.0.1"}, hub=stale)
        self.assertEqual(result["drift"], [])
        self.assertEqual(result["unknown"], [])


class RadarTests(unittest.TestCase):
    def test_buckets(self):
        registry = drift.load_registry_at(FIXTURES)
        radar = gate.radar(registry, AS_OF)
        self.assertEqual(radar["overdue"], ["credentials:expired-key"])
        self.assertEqual(radar["within14"], ["credentials:soon-key", "connections:example-link"])
        self.assertEqual(radar["within30"], ["credentials:month-key"])


class GateTests(unittest.TestCase):
    def test_passes_when_bad_fixtures_are_caught(self):
        self.assertEqual(gate.main(FIXTURES, as_of=AS_OF), 0)

    def test_fails_when_expired_fixture_not_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "gate"
            shutil.copytree(FIXTURES, root)
            path = root / "credentials" / "expired-key.json"
            data = json.loads(path.read_text())
            data["expiresOn"] = "2030-01-01"
            path.write_text(json.dumps(data))
            self.assertNotEqual(gate.main(root, as_of=AS_OF), 0)

    def test_fails_when_drift_not_flagged(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "gate"
            shutil.copytree(FIXTURES, root)
            observed = json.loads((root / "observed.json").read_text())
            observed["beta-agent"] = "2.0.0"
            (root / "observed.json").write_text(json.dumps(observed))
            self.assertNotEqual(gate.main(root, as_of=AS_OF), 0)

    def test_fails_when_registry_does_not_load(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertNotEqual(gate.main(Path(tmp), as_of=AS_OF), 0)


if __name__ == "__main__":
    unittest.main()
