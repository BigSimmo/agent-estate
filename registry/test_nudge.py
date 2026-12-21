from argparse import Namespace
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import build
import nudge
import nudge_live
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
            gated = subprocess.run(cmd + ["--apply", "credentials:test:14-day:2027-01-01"],
                                   capture_output=True, text=True)
            self.assertEqual(gated.returncode, 2)
            self.assertIn("cannot use simulated state", gated.stderr)


class LiveNudgeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.company, self.issue_id, self.alice, self.bob = [str(uuid4()) for _ in range(4)]
        env = patch.dict(os.environ, {"PAPERCLIP_COMPANY_ID": self.company, "PAPERCLIP_REGISTRY_NUDGE_LIVE": "1"})
        env.start()
        self.addCleanup(env.stop)
        today = datetime.now(timezone(timedelta(hours=8))).date()
        expires = (today + timedelta(days=10)).isoformat()
        self.key = f"credentials:fake-key:14-day:{expires}"
        self.args = Namespace(journal=Path(tmp.name) / "live.sqlite", as_of=today, apply=None, to=None, undo=None)
        self.registry = registry(credentials=[item("fake-key", expires)], agents=[
            {"id": "alice-example", "paperclipId": self.alice}, {"id": "bob", "paperclipId": self.bob},
        ])
        self.issue = None
        self.writes = []
        self.comments = []
        self.lose_response = False

    def request(self, method, path, body=None):
        if method == "GET":
            if path.endswith("/agents"):
                return [{"id": id_, "status": "idle"} for id_ in (self.alice, self.bob)]
            if path.endswith("/comments"):
                return self.comments
            if path.endswith("/live-runs"):
                return []
            return dict(self.issue)
        self.writes.append((method, path, body))
        if method == "POST":
            self.issue = {"id": self.issue_id, "companyId": self.company, "statusVersion": 0,
                          **{field: body[field] for field in ("title", "status", "assigneeAgentId")}}
        else:
            self.issue.update({field: body[field] for field in ("status", "assigneeAgentId") if field in body})
        self.issue["statusVersion"] += 1
        self.issue["updatedAt"] = str(self.issue["statusVersion"])
        if self.lose_response:
            raise RuntimeError("simulated lost response")
        return dict(self.issue)

    def invoke(self, apply=None, to=None, undo=None):
        self.args.apply, self.args.to, self.args.undo = apply, to, undo
        return nudge_live.run(self.args, self.registry, nudge.build_nudges, self.request)

    def test_create_reassign_and_undo_with_audit(self):
        self.assertEqual(self.invoke()["nudges"][0]["key"], self.key)
        self.assertFalse(self.args.journal.exists())
        with patch.dict(os.environ, {"PAPERCLIP_REGISTRY_NUDGE_LIVE": "0"}):
            with self.assertRaisesRegex(ValueError, "LIVE=1"):
                self.invoke(apply=self.key)
        self.assertEqual(self.invoke(apply=self.key)["action"], "create")
        self.assertEqual(self.issue["assigneeAgentId"], self.alice)
        with self.assertRaisesRegex(ValueError, "new nudge"):
            self.invoke(apply=self.key)
        with self.assertRaisesRegex(ValueError, "reassignment"):
            self.invoke(apply=self.key, to="bob")
        with closing(sqlite3.connect(self.args.journal)) as db, db:
            db.execute("UPDATE operations SET raised_on=?", ((self.args.as_of - timedelta(days=8)).isoformat(),))
        self.comments = [{"body": "acknowledged"}]
        with self.assertRaisesRegex(ValueError, "response"):
            self.invoke(apply=self.key, to="bob")
        self.comments = []
        self.assertEqual(self.invoke(apply=self.key, to="bob")["action"], "reassign")
        self.assertEqual(self.issue["assigneeAgentId"], self.bob)
        self.assertEqual(self.invoke(undo=self.key)["action"], "undo-reassign")
        self.assertEqual(self.issue["assigneeAgentId"], self.alice)
        self.assertEqual(self.invoke(undo=self.key)["action"], "undo-create")
        self.assertEqual(self.issue["status"], "cancelled")
        with closing(sqlite3.connect(self.args.journal)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM operations WHERE after IS NOT NULL").fetchone()[0], 4)
        self.assertEqual(len(self.writes), 4)

    def test_lost_write_response_blocks_replay(self):
        self.lose_response = True
        with self.assertRaisesRegex(RuntimeError, "write unconfirmed"):
            self.invoke(apply=self.key)
        with self.assertRaisesRegex(ValueError, "unconfirmed write"):
            self.invoke(apply=self.key)
        self.assertEqual(len(self.writes), 1)


if __name__ == "__main__":
    unittest.main()
