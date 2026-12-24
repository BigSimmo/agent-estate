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


class ApiClientTests(unittest.TestCase):
    def test_sends_its_own_client_name(self):
        with patch.dict(os.environ, {"PAPERCLIP_API_KEY": "synthetic"}), patch.object(nudge_live, "build_opener") as opener:
            opener.return_value.open.side_effect = TimeoutError
            with self.assertRaises(RuntimeError):
                nudge_live.api_client()("GET", "/agents")
        request = opener.return_value.open.call_args.args[0]
        self.assertEqual(request.get_header("User-agent"), "estate-registry")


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
        self.args = Namespace(journal=Path(tmp.name) / "live.sqlite", as_of=today,
                              apply=None, to=None, undo=None, reconcile=None)
        self.registry = registry(credentials=[item("fake-key", expires), item("other-key", expires)], agents=[
            {"id": "alice-example", "paperclipId": self.alice}, {"id": "bob", "paperclipId": self.bob},
        ])
        self.issue = None
        self.writes = []
        self.lose_response = False
        self.fail_read = False
        self.refuse_write = False
        self.title_collision = False
        self.receipts = {}
        self.legacy = False
        self.mutate_after_commit = False

    def request(self, method, path, body=None):
        if method == "GET":
            with closing(sqlite3.connect(self.args.journal, timeout=0)) as db:
                db.execute("BEGIN IMMEDIATE")  # HTTP reads must not hold the journal writer lock.
            if path.endswith("/agents"):
                return [{"id": id_, "status": "idle"} for id_ in (self.alice, self.bob)]
            if "/registry-nudge-assignment/" in path:
                return self.receipts[path]
            if self.fail_read:
                raise RuntimeError("simulated issue read failure")
            return dict(self.issue)
        self.assertEqual(method, "POST")
        self.writes.append((method, path, body))
        if self.refuse_write:
            raise nudge_live.WriteRefused(423)
        if "/registry-nudge-assignment/" in path:
            if self.legacy:
                raise nudge_live.WriteRefused(404)
            if (self.issue["assigneeAgentId"] != body["fromAgentId"]
                    or self.issue["statusVersion"] != body["expectedVersion"]
                    or self.issue["updatedAt"] != body["expectedUpdatedAt"]):
                raise nudge_live.WriteRefused(409)
            self.issue.update(assigneeAgentId=body["toAgentId"], statusVersion=body["expectedVersion"] + 1,
                              updatedAt=f"change-{body['expectedVersion'] + 1}")
            self.receipts[path] = {**body, "operationId": path.rsplit("/", 1)[1], "id": self.issue_id,
                                   "companyId": self.company, "status": "backlog",
                                   "statusVersion": self.issue["statusVersion"], "updatedAt": self.issue["updatedAt"]}
            if self.mutate_after_commit:
                self.issue["updatedAt"] = "edited-after-assignment"
            if self.lose_response:
                raise RuntimeError("simulated lost response")
            return self.receipts[path]
        self.issue = {"id": self.issue_id, "companyId": self.company, "statusVersion": 0,
                      "updatedAt": "created", **{field: body[field] for field in ("title", "status", "assigneeAgentId")}}
        if self.lose_response:
            raise RuntimeError("simulated lost response")
        response = dict(self.issue)
        if self.title_collision:
            response["deduplicationReason"] = "recent_open_title"
        elif not self.legacy:
            response["registryNudgeReceipt"] = {**self.issue, "creationId": body["idempotencyKey"]}
        if self.mutate_after_commit:
            self.issue["updatedAt"] = "edited-after-create"
        return response

    def invoke(self, apply=None, to=None, undo=None, reconcile=None):
        self.args.apply, self.args.to, self.args.undo, self.args.reconcile = apply, to, undo, reconcile
        return nudge_live.run(self.args, self.registry, nudge.build_nudges, self.request)

    def age_nudge(self):
        with closing(sqlite3.connect(self.args.journal)) as db, db:
            db.execute("UPDATE operations SET raised_on=?", ((self.args.as_of - timedelta(days=8)).isoformat(),))

    def test_create_reassign_and_undo_preserve_backlog(self):
        self.assertEqual(self.invoke()["nudges"][0]["key"], self.key)
        self.assertFalse(self.args.journal.exists())
        with patch.dict(os.environ, {"PAPERCLIP_REGISTRY_NUDGE_LIVE": "0"}):
            with self.assertRaisesRegex(ValueError, "LIVE=1"):
                self.invoke(apply=self.key)
        self.assertEqual(self.invoke(apply=self.key)["action"], "create")
        self.assertEqual(self.issue["assigneeAgentId"], self.alice)
        body = self.writes[0][2]
        self.assertEqual(body["status"], "backlog")
        self.assertNotIn("clientRequestId", body)
        self.assertTrue(body["idempotencyKey"])
        with self.assertRaisesRegex(ValueError, "new nudge"):
            self.invoke(apply=self.key)
        self.age_nudge()
        self.assertEqual(self.invoke()["reassign"][0]["key"], self.key)
        forward = self.invoke(apply=self.key, to="bob")
        self.assertEqual(forward["action"], "reassign")
        self.assertEqual(self.issue["assigneeAgentId"], self.bob)
        self.assertEqual(self.invoke(undo=self.key)["action"], "undo-reassign")
        self.assertEqual((self.issue["assigneeAgentId"], self.issue["status"], self.issue["statusVersion"]),
                         (self.alice, "backlog", 2))
        self.assertEqual(self.writes[-1][2]["expectedVersion"], 1)
        self.assertEqual(self.writes[-1][2]["fromAgentId"], self.bob)
        self.assertEqual(self.writes[-1][2]["undoOf"], forward["operationId"])
        self.assertEqual(self.writes[-1][2]["creationId"], body["idempotencyKey"])
        self.assertEqual(len(self.writes), 3)
        self.args.journal = self.args.journal.with_name("second.sqlite")
        self.invoke(apply=self.key)
        self.assertEqual(self.writes[3][2]["idempotencyKey"], body["idempotencyKey"])

    def test_assignment_lost_response_reconciles_without_replay(self):
        self.invoke(apply=self.key)
        self.age_nudge()
        self.lose_response = True
        with self.assertRaisesRegex(RuntimeError, "write unconfirmed for reassign"):
            self.invoke(apply=self.key, to="bob")
        with self.assertRaisesRegex(ValueError, "unconfirmed write"):
            self.invoke(undo=self.key)
        self.assertEqual(self.invoke(reconcile=self.key)["action"], "reassign")
        self.assertEqual(len(self.writes), 2)

    def test_assignment_legacy_refusal_and_stale_undo(self):
        self.invoke(apply=self.key)
        self.age_nudge()
        self.legacy = True
        with self.assertRaisesRegex(nudge_live.WriteRefused, "404"):
            self.invoke(apply=self.key, to="bob")
        self.assertEqual(self.issue["assigneeAgentId"], self.alice)
        self.assertEqual(self.invoke()["pending"], [])
        self.legacy = False
        self.invoke(apply=self.key, to="bob")
        self.issue["statusVersion"] += 1
        with self.assertRaisesRegex(nudge_live.WriteRefused, "409"):
            self.invoke(undo=self.key)
        self.assertEqual(self.issue["assigneeAgentId"], self.bob)

    def test_lost_write_response_blocks_only_its_key(self):
        self.lose_response = True
        with self.assertRaisesRegex(RuntimeError, "write unconfirmed"):
            self.invoke(apply=self.key)
        report = self.invoke()
        self.assertEqual(report["pending"], [{"key": self.key, "action": "create", "issueId": None}])
        with self.assertRaisesRegex(ValueError, "unconfirmed write"):
            self.invoke(apply=self.key)
        with self.assertRaisesRegex(ValueError, "no pending create response"):
            self.invoke(reconcile=self.key)
        self.lose_response = False
        self.invoke(apply=report["nudges"][0]["key"])
        self.assertEqual(len(self.writes), 2)

    def test_definite_refusal_is_audited_and_can_be_retried(self):
        self.refuse_write = True
        with self.assertRaisesRegex(nudge_live.WriteRefused, "HTTP 423"):
            self.invoke(apply=self.key)
        self.assertEqual(self.invoke()["pending"], [])
        with closing(sqlite3.connect(self.args.journal)) as db:
            self.assertEqual(db.execute("SELECT key, http_status FROM refusals").fetchone(), (self.key, 423))
        self.refuse_write = False
        self.invoke(apply=self.key)
        self.assertEqual(self.writes[0][2], self.writes[1][2])

    def test_known_create_closes_when_current_issue_cannot_be_read(self):
        self.fail_read = True
        self.assertEqual(self.invoke(apply=self.key)["currentState"], "unverified")
        self.assertEqual(self.invoke()["pending"], [])
        self.age_nudge()
        self.assertEqual(self.invoke()["reassign"], [])
        self.assertEqual(len(self.writes), 1)

    def test_known_create_closes_when_issue_changed_after_commit(self):
        self.mutate_after_commit = True
        result = self.invoke(apply=self.key)
        self.assertEqual(result["currentState"], "changed")
        self.assertEqual(result["creationId"], self.writes[0][2]["idempotencyKey"])
        self.age_nudge()
        self.assertEqual(self.invoke()["pending"], [])
        self.assertEqual(self.invoke()["reassign"], [])
        with self.assertRaisesRegex(ValueError, "new nudge"):
            self.invoke(apply=self.key)
        self.assertEqual(len(self.writes), 1)

    def test_known_assignment_closes_when_issue_changed_and_disables_undo(self):
        self.invoke(apply=self.key)
        self.age_nudge()
        self.mutate_after_commit = True
        self.lose_response = True
        with self.assertRaisesRegex(RuntimeError, "write unconfirmed for reassign"):
            self.invoke(apply=self.key, to="bob")
        self.assertEqual(self.invoke(reconcile=self.key)["currentState"], "changed")
        self.assertEqual(self.invoke()["pending"], [])
        with self.assertRaisesRegex(ValueError, "unchanged, verified revision"):
            self.invoke(undo=self.key)
        self.assertEqual(len(self.writes), 2)

    def test_legacy_create_closes_but_can_never_be_reassigned(self):
        self.legacy = True
        self.assertEqual(self.invoke(apply=self.key)["currentState"], "matched")
        self.age_nudge()
        self.assertEqual(self.invoke()["reassign"], [])
        with self.assertRaisesRegex(ValueError, "not eligible"):
            self.invoke(apply=self.key, to="bob")
        self.assertEqual(len(self.writes), 1)

    def test_title_collision_remains_visible_without_confirming_ownership(self):
        self.title_collision = True
        with self.assertRaisesRegex(RuntimeError, self.issue_id):
            self.invoke(apply=self.key)
        with self.assertRaisesRegex(ValueError, "different request by title"):
            self.invoke(reconcile=self.key)
        self.assertEqual(self.invoke()["pending"][0]["issueId"], self.issue_id)


if __name__ == "__main__":
    unittest.main()
