from datetime import date
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import build
import nudge
import retired

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "nudge" / "root"
AS_OF = date(2026, 12, 20)


def item(id_, expires, owner="alice-example"):
    return {"id": id_, "name": id_, "owner": owner, "expiresOn": expires}


def registry(**kinds):
    base = {kind: [] for kind in ("credentials", "connections", "renewals")}
    base.update(kinds)
    return base


class NudgeTests(unittest.TestCase):
    def stages(self, expires, as_of=AS_OF):
        result = nudge.build_nudges(registry(credentials=[item("c", expires)]), as_of)
        return [n["stage"] for n in result["nudges"]]

    def test_stage_boundaries(self):
        self.assertEqual(self.stages("2027-01-19"), ["30-day"])  # 30 days
        self.assertEqual(self.stages("2027-01-20"), [])  # 31 days
        self.assertEqual(self.stages("2027-01-03"), ["14-day"])  # 14 days replaces 30-day
        self.assertEqual(self.stages("2026-12-20"), ["14-day"])
        self.assertEqual(self.stages("2026-12-19"), ["expired"])

    def test_items_without_expiry_are_skipped_and_categories_covered(self):
        reg = registry(
            credentials=[item("a", "2027-01-01"), item("n", None)],
            connections=[item("b", "2027-01-01")],
            renewals=[item("c", "2027-01-01")],
        )
        result = nudge.build_nudges(reg, AS_OF)
        self.assertEqual(
            [n["key"] for n in result["nudges"]],
            ["credentials:a:14-day:2027-01-01", "connections:b:14-day:2027-01-01", "renewals:c:14-day:2027-01-01"],
        )
        self.assertEqual(set(result["nudges"][0]), {"key", "category", "id", "owner", "stage", "expiresOn"})

    def test_unknown_or_missing_owner_is_unassigned(self):
        missing = {"id": "m", "name": "m", "expiresOn": "2027-01-01"}
        reg = registry(credentials=[item("u", "2027-01-01", "unknown"), missing])
        result = nudge.build_nudges(reg, AS_OF)
        self.assertEqual({n["owner"] for n in result["nudges"]}, {"unassigned"})
        self.assertEqual(result["unassigned"], ["credentials:u", "credentials:m"])

    def test_state_prevents_duplicates_and_stage_change_is_new(self):
        reg = registry(credentials=[item("c", "2027-01-15")])
        first = nudge.build_nudges(reg, AS_OF)
        state = nudge.record(first, {}, AS_OF)
        self.assertEqual(nudge.build_nudges(reg, AS_OF, state)["nudges"], [])
        later = nudge.build_nudges(reg, date(2027, 1, 5), state)
        self.assertEqual([n["stage"] for n in later["nudges"]], ["14-day"])

    def test_reassign_after_age_limit(self):
        reg = registry(credentials=[item("c", "2027-01-15")])
        state = nudge.record(nudge.build_nudges(reg, AS_OF), {}, AS_OF)
        key = "credentials:c:30-day:2027-01-15"
        self.assertEqual(nudge.build_nudges(reg, date(2026, 12, 27), state)["reassign"], [])
        out = nudge.build_nudges(reg, date(2026, 12, 28), state)
        self.assertEqual(out["reassign"], [{"key": key, "owner": "alice-example", "raisedOn": "2026-12-20"}])

    def test_retired_register_lists_files_and_is_never_nudged(self):
        records = retired.load_retired(FIXTURE)
        self.assertEqual([r["id"] for r in records], ["old-tool"])
        self.assertEqual(records[0]["reason"], "superseded")
        self.assertEqual(records[0]["recovery"], "restore from archive")
        keys = " ".join(n["key"] for n in nudge.build_nudges(self.fixture_registry(), AS_OF)["nudges"])
        self.assertNotIn("old-tool", keys)

    def fixture_registry(self):
        saved = build.REGISTRY
        build.REGISTRY = FIXTURE
        try:
            return build.load_registry()
        finally:
            build.REGISTRY = saved

    def test_fixture_registry_end_to_end(self):
        result = nudge.build_nudges(self.fixture_registry(), AS_OF)
        self.assertEqual(sorted(n["key"] for n in result["nudges"]), [
            "connections:soon-connection:14-day:2027-01-03",
            "credentials:past-credential:expired:2026-12-01",
            "renewals:monthly-plan:30-day:2027-01-15",
        ])
        self.assertEqual(result["unassigned"], ["credentials:past-credential"])

    def test_cli_is_dry_run_unless_write_state(self):
        script = str(Path(nudge.__file__))
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "state.json"
            cmd = [sys.executable, "-B", script, "--as-of", "2026-12-20", "--state", str(state)]
            out = json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True).stdout)
            self.assertEqual(set(out), {"generatedAt", "asOf", "nudges", "reassign", "unassigned"})
            self.assertFalse(state.exists())
            subprocess.run(cmd + ["--write-state"], check=True, capture_output=True)
            self.assertTrue(state.exists())
            again = json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True).stdout)
            self.assertEqual(again["nudges"], [])
            self.assertNotIn("--apply", subprocess.run(
                [sys.executable, "-B", script, "--help"], capture_output=True, text=True).stdout)


if __name__ == "__main__":
    unittest.main()
