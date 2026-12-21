import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import archive_execute as runner


NOW = datetime(2026, 12, 21, 6, tzinfo=timezone.utc)
OLD = (NOW - timedelta(days=15)).isoformat()
COMPANY = "9ce3e1b6-321c-44a2-9d62-f9a2956dbf01"
ISSUE = "518ab311-44dc-421a-afbf-e2eb92727076"
USER = "test-user"
BRANCH = "feature/old"
REF = f"refs/heads/{BRANCH}"


class TestArchive(runner.Archive):
    def __init__(self, workspace):
        super().__init__(COMPANY)
        self.paperclip_url = "https://paperclip.invalid"
        self.workspace = workspace
        self.backup = workspace / "undo.jsonl"
        self.events = []
        self.writes = []
        self.receipt_id = None
        self.undone = set()
        self.issue = {"id": ISSUE, "companyId": COMPANY, "status": "done", "identifier": "TEST-1",
                      "hiddenAt": None, "updatedAt": OLD, "completedAt": OLD}
        self.bound_scope = self.scope()

    def paperclip(self, method, path, body=None):
        if path == "/api/cli-auth/me":
            return {"userId": USER, "source": "board_key", "companyIds": [COMPANY]}
        if method == "GET":
            if path.endswith("/activity"):
                return self.events.copy()
            if "/comments?" in path:
                return []
            return self.issue.copy()
        assert method == "POST" and path == f"/api/issues/{ISSUE}/inbox-archive/f114"
        self.writes.append(body["operation"])
        receipt_id = body["receiptId"]
        if self.receipt_id and self.receipt_id != receipt_id:
            raise runner.Refuse("Inbox archive belongs to another action")
        if body["operation"] == "archive":
            # The exact receipt must already be durably available.
            assert json.loads(self.backup.read_text().splitlines()[-1])["receiptId"] == receipt_id
            if receipt_id in self.undone or self.issue["status"] != body["status"]:
                raise runner.Refuse("Issue changed or operation was undone")
            self.receipt_id = receipt_id
            self.issue["archivedAt"] = NOW.isoformat()
        else:
            self.receipt_id = None
            self.undone.add(receipt_id)
            self.issue.pop("archivedAt", None)
        return {"operation": body["operation"], "issueId": ISSUE, "companyId": COMPANY, "userId": USER,
                "receiptId": receipt_id, "archivedAt": self.issue.get("archivedAt")}

    def plan(self, branches=(), tasks=()):
        return {"scope": self.bound_scope, "branches": list(branches), "tasks": list(tasks)}

    def undo(self):
        runner.undo(self, [json.loads(line) for line in self.backup.read_text().splitlines()])


class TaskTests(unittest.TestCase):
    def setUp(self):
        workspace = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(workspace)
        marker = self.path / "ESTOP"
        self.enterContext(patch.object(runner, "ESTOP_MARKER", marker))
        self.enterContext(patch.object(runner, "now", return_value=NOW))
        self.archive = TestArchive(self.path)

    def test_task_apply_then_repeatable_undo_preserves_status(self):
        a = self.archive
        plan = a.plan(tasks=[a.task_snapshot(ISSUE)])
        runner.apply(a, plan, a.backup)
        self.assertEqual(a.issue["archivedAt"], NOW.isoformat())
        self.assertEqual(a.issue["status"], "done")
        with self.assertRaises(FileExistsError):
            runner.apply(a, plan, a.backup)
        a.undo()
        a.undo()
        self.assertEqual(a.writes, ["archive", "undo", "undo"])
        self.assertEqual(a.issue["status"], "done")

    def test_recent_activity_hold_and_cutoff_are_refused(self):
        a = self.archive
        a.events.append({"action": "issue.updated", "createdAt": NOW.isoformat()})
        with self.assertRaises(runner.Refuse):
            a.task_snapshot(ISSUE)
        a.events.clear()
        a.issue["labels"] = [{"name": "Hold"}]
        with self.assertRaises(runner.Refuse):
            a.task_snapshot(ISSUE)
        a.issue.pop("labels")
        a.issue["updatedAt"] = (NOW - timedelta(days=14)).isoformat()
        with self.assertRaises(runner.Refuse):
            a.task_snapshot(ISSUE)
        self.assertEqual(a.writes, [])

    def test_preview_staleness_and_estop_block_writes(self):
        a = self.archive
        plan = a.plan(tasks=[a.task_snapshot(ISSUE)])
        a.issue["status"] = "in_progress"
        with self.assertRaises(runner.Refuse):
            runner.apply(a, plan, a.backup)
        a.issue["status"] = "done"
        a.backup = self.path / "estop.jsonl"
        (self.path / "ESTOP").touch()
        with self.assertRaisesRegex(runner.Refuse, "ESTOP"):
            runner.apply(a, plan, a.backup)
        self.assertEqual(a.writes, [])

    def test_undo_preserves_newer_archive(self):
        a = self.archive
        runner.apply(a, a.plan(tasks=[a.task_snapshot(ISSUE)]), a.backup)
        a.issue["archivedAt"] = (NOW + timedelta(minutes=1)).isoformat()
        a.receipt_id = "c38aa25e-122e-4683-a201-bd79994275ba"
        with self.assertRaisesRegex(runner.Refuse, "another action"):
            a.undo()
        self.assertEqual(a.writes, ["archive", "undo"])
        self.assertEqual(a.issue["archivedAt"], (NOW + timedelta(minutes=1)).isoformat())

    def test_concurrent_reopen_is_detected_and_reversed(self):
        a = self.archive
        post = a.paperclip

        def racing(method, path, body=None):
            result = post(method, path, body)
            if method == "POST" and body["operation"] == "archive":
                a.issue["status"] = "in_progress"
            return result

        plan = a.plan(tasks=[a.task_snapshot(ISSUE)])
        with patch.object(a, "paperclip", side_effect=racing):
            with self.assertRaisesRegex(runner.Refuse, "undone"):
                runner.apply(a, plan, a.backup)
        self.assertNotIn("archivedAt", a.issue)
        self.assertEqual(a.issue["status"], "in_progress")

    def test_lost_archive_response_can_be_undone_with_its_journaled_receipt(self):
        a = self.archive
        post = a.paperclip

        def interrupted(method, path, body=None):
            result = post(method, path, body)
            if method == "POST" and body["operation"] == "archive":
                raise OSError("connection interrupted")
            return result

        plan = a.plan(tasks=[a.task_snapshot(ISSUE)])
        with patch.object(a, "paperclip", side_effect=interrupted):
            with self.assertRaises(OSError):
                runner.apply(a, plan, a.backup)
        a.undo()
        self.assertEqual(a.writes, ["archive", "undo"])
        self.assertNotIn("archivedAt", a.issue)


    def test_stock_server_never_receives_legacy_fallback(self):
        a = self.archive
        request = a.paperclip
        def stock(method, path, body=None):
            if method == "POST":
                self.assertTrue(path.endswith("/inbox-archive/f114"))
                raise runner.Refuse("HTTP 404")
            return request(method, path, body)

        plan = a.plan(tasks=[a.task_snapshot(ISSUE)])
        with patch.object(a, "paperclip", side_effect=stock) as api:
            with self.assertRaisesRegex(runner.Refuse, "HTTP 404"):
                runner.apply(a, plan, a.backup)
        self.assertEqual(sum(call.args[0] == "POST" for call in api.call_args_list), 1)

    def test_estop_path_cannot_be_overridden(self):
        (self.path / "ESTOP").touch()
        with patch.dict(os.environ, {"PAPERCLIP_ESTOP_FILE": str(self.path / "absent")}):
            with self.assertRaisesRegex(runner.Refuse, "ESTOP"):
                self.archive.check_stop()

    def test_old_journal_requires_manual_reconciliation(self):
        with self.assertRaisesRegex(runner.Refuse, "Legacy inbox journal"):
            self.archive.undo_task({"item": self.archive.task_snapshot(ISSUE), "archivedAt": OLD})
        self.assertEqual(self.archive.writes, [])


class BranchTests(unittest.TestCase):
    def git(self, *args):
        return subprocess.run(["git", *args], check=True, capture_output=True, text=True,
                              cwd=self.local).stdout.strip()

    def setUp(self):
        workspace = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.local = workspace / "local"
        self.local.mkdir()
        remote = workspace / "remote.git"
        self.remote = str(remote)
        self.git("init", str(self.local))
        self.git("init", "--bare", self.remote)
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--allow-empty", "-m", "first")
        self.sha = self.git("rev-parse", "HEAD")
        self.git("push", self.remote, f"{self.sha}:{REF}")
        self.git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                 "commit", "--allow-empty", "-m", "newer")
        self.new_sha = self.git("rev-parse", "HEAD")
        self.enterContext(patch.object(runner, "REPO_URL", self.remote))
        self.enterContext(patch.object(runner, "now", return_value=NOW))
        self.enterContext(patch.object(runner, "ESTOP_MARKER", workspace / "ESTOP"))
        original = runner.git
        self.enterContext(patch.object(runner, "git",
                                        side_effect=lambda *args: original("-C", str(self.local), *args)))
        self.archive = runner.Archive()
        self.archive.bound_scope = self.archive.scope()
        self.pr = {"number": 10, "state": "closed", "merged_at": OLD, "updated_at": OLD,
                   "head": {"repo": {"full_name": runner.REPO}, "ref": BRANCH}}
        self.base_prs = []
        self.created = []
        self.enterContext(patch.object(self.archive, "github", side_effect=self.github))
        self.records = []

    def github(self, method, path, body=None):
        if method == "POST":
            ref, sha = body["ref"], body["sha"]
            self.assertIsNone(self.archive.ref(ref))
            self.assertTrue(self.records, "undo intent must precede remote backup")
            self.git("push", self.remote, f"{sha}:{ref}")
            self.created.append(ref)
            return {}
        if path == "":
            return {"default_branch": "review-base"}
        if path.startswith("/branches/"):
            return {"name": BRANCH, "protected": False, "commit": {"sha": self.sha,
                    "commit": {"committer": {"date": OLD}}}}
        if "base=" in path:
            return self.base_prs
        if "head=" in path:
            return [self.pr.copy()]
        raise AssertionError(path)

    def test_backup_delete_and_undo_use_real_git_refs(self):
        a = self.archive
        a.apply_branch(a.branch(BRANCH), self.records.append)
        self.assertIsNone(a.ref(REF))
        self.assertEqual(a.ref(self.created[0]), self.sha)
        a.undo_branch(self.records[0])
        a.undo_branch(self.records[0])
        self.assertEqual(a.ref(REF), self.sha)

    def test_stale_remote_tip_survives_even_when_github_snapshot_is_stale(self):
        a = self.archive
        snapshot = a.branch(BRANCH)
        self.git("push", self.remote, f"{self.new_sha}:{REF}")
        with self.assertRaises(runner.Refuse):
            a.apply_branch(snapshot, self.records.append)
        self.assertEqual(a.ref(REF), self.new_sha)
        self.assertEqual(a.ref(self.created[0]), self.sha)
        with self.assertRaisesRegex(runner.Refuse, "different tip"):
            a.undo_branch(self.records[0])

    def test_reserves_protected_names_and_pr_292_and_open_base(self):
        a = self.archive
        for name in ("main", "review-base", "phaseA-estop"):
            with self.assertRaisesRegex(runner.Refuse, "Reserved"):
                a.branch(name)
        self.pr["number"] = 292
        with self.assertRaisesRegex(runner.Refuse, "excluded"):
            a.branch(BRANCH)
        self.pr["number"] = 10
        self.base_prs = [{"number": 12, "state": "open"}]
        with self.assertRaisesRegex(runner.Refuse, "open"):
            a.branch(BRANCH)
        self.assertEqual(self.created, [])


if __name__ == "__main__":
    unittest.main()
