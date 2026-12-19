"""Unit tests for paperclip-review-autoclose review and proof guards."""
from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

MOD_PATH = Path(__file__).resolve().parent / "paperclip-review-autoclose.py"
SPEC = importlib.util.spec_from_file_location("paperclip_review_autoclose", MOD_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class ReviewAutocloseGuardTests(unittest.TestCase):
    def test_closes_routine_task_with_valid_proof(self) -> None:
        issue = {"title": "Update README wording", "description": "Minor typo fix", "kvLabels": {}}
        comments = [{"body": "[PROOF] command=npm-test exit_code=0 verified_at=2026-12-18T00:00:00Z"}]
        d = MOD.decide(issue, comments)
        self.assertEqual(d["action"], "close")
        self.assertEqual(d["reasons"], [])

    def test_blocks_on_unresolved_review_changes(self) -> None:
        issue = {"title": "Update README wording", "description": "Minor typo fix", "kvLabels": {}}
        comments = [
            {"body": "[PROOF] command=npm-test exit_code=0"},
            {"body": "REVIEW: CHANGES — missing edge case test"},
        ]
        d = MOD.decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("unresolved review changes requested", d["reasons"])

    def test_allows_after_subsequent_review_approve(self) -> None:
        issue = {"title": "Update README wording", "description": "Minor typo fix", "kvLabels": {}}
        comments = [
            {"body": "REVIEW: CHANGES — fix typo"},
            {"body": "[PROOF] command=pytest exit_code=0"},
            {"body": "REVIEW: APPROVE abc1234"},
        ]
        d = MOD.decide(issue, comments)
        self.assertEqual(d["action"], "close")

    def test_blocks_owner_only_label(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {"owner_only": "true"}}
        comments = [{"body": "[PROOF] command=pytest exit_code=0"}]
        d = MOD.decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("owner_only task", d["reasons"])

    def test_scans_all_comments_for_vital_patterns(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        comments = [
            {"body": "Note: this will DROP TABLE audit_log"},
            {"body": "follow-up 1"},
            {"body": "follow-up 2"},
            {"body": "follow-up 3"},
            {"body": "follow-up 4"},
            {"body": "follow-up 5"},
            {"body": "[PROOF] command=pytest exit_code=0"},
        ]
        d = MOD.decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("irreversible delete", d["reasons"])

    def test_merge_deploy_guard_and_token_work_is_not_vital(self) -> None:
        issue = {"title": "Merge guard PR and deploy to production", "description": "Rotate the hook token, run migration", "kvLabels": {}}
        self.assertEqual([
            n for n, p in MOD.VITAL_PATTERNS if p.search(issue["title"] + " " + issue["description"])], [])

    def test_rejects_placeholder_or_self_proof(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        comments = [
            {"body": "[auto-review] Closed\n[PROOF] command=paperclip-review-autoclose exit_code=0"},
            {"body": "[PROOF] command=none exit_code=0"},
        ]
        d = MOD.decide(issue, comments)
        self.assertEqual(d["action"], "escalate")
        self.assertIn("no valid [PROOF] line", d["reasons"])

    def test_rejects_failed_or_unverified_proof(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        for body in (
            "[PROOF] command=pytest exit_code=1 verified_at=2026-12-18T00:00:00Z",
            "[PROOF] command=pytest verified_at=unknown",
            "[PROOF] command=pytest exit_code=10",
            "[PROOF] command=pytest exit_code=unknown verified_at=2026-12-18",
            "[PROOF] command=pytest verified_at=2026-99-99",
        ):
            d = MOD.decide(issue, [{"body": body}])
            self.assertEqual(d["action"], "escalate", body)
            self.assertIn("no valid [PROOF] line", d["reasons"])

    def test_accepts_dated_proof_without_exit_code(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        d = MOD.decide(issue, [{"body": "[PROOF] command=health-check verified_at=2026-12-19"}])
        self.assertEqual(d["action"], "close")

    def test_full_comment_page_escalates(self) -> None:
        issue = {"title": "Routine check", "description": "Simple check", "kvLabels": {}}
        comments = [{"body": "[PROOF] command=pytest exit_code=0"}]
        d = MOD.decide(issue, comments, truncated=True)
        self.assertEqual(d["action"], "escalate")


if __name__ == "__main__":
    unittest.main()
