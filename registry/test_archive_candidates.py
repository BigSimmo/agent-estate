import json
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

import archive_candidates as ac

AS_OF = date(2026, 12, 20)


def pr(ref, number, state="closed", merged="2026-11-01T00:00:00Z", closed=None, labels=()):
    return {"number": number, "state": state, "merged_at": merged, "closed_at": closed or merged,
            "head": {"ref": ref}, "labels": [{"name": n} for n in labels]}


class BranchTests(unittest.TestCase):
    def run_branches(self, names, prs, **kw):
        return ac.branch_candidates([{"name": n} for n in names], prs, AS_OF, **kw)

    def test_old_merged_branch_is_listed(self):
        out, _ = self.run_branches(["feat-a"], [pr("feat-a", 7)])
        self.assertEqual([b["branch"] for b in out], ["feat-a"])
        self.assertEqual(out[0]["outcome"], "merged")

    def test_closed_unmerged_counts(self):
        out, _ = self.run_branches(["x"], [pr("x", 1, merged=None, closed="2026-10-01T00:00:00Z")])
        self.assertEqual(out[0]["outcome"], "closed")

    def test_reserved_and_protected_never_listed(self):
        names = ["main", "review-base", "phaseA-estop", "live", "dflt", "prot"]
        branches = [{"name": n, "protected": n == "prot"} for n in names]
        prs = [pr(n, i) for i, n in enumerate(names)]
        out, skipped = ac.branch_candidates(branches, prs, AS_OF, default_branch="dflt")
        self.assertEqual(out, [])
        self.assertEqual(len(skipped), 6)

    def test_open_pr_hold_label_recent_and_no_pr_excluded(self):
        prs = [pr("open1", 1, state="open", merged=None),
               pr("open1", 2),  # an older closed PR does not override the open one
               pr("held", 3, labels=["Hold"]),
               pr("recent", 4, merged="2026-12-10T00:00:00Z")]
        out, skipped = self.run_branches(["open1", "held", "recent", "nopr"], prs)
        self.assertEqual(out, [])
        reasons = {s["branch"]: s["reason"] for s in skipped}
        self.assertEqual(reasons["open1"], "open pull request")
        self.assertEqual(reasons["held"], "labelled hold")
        self.assertEqual(reasons["recent"], "newer than 14 days")
        self.assertEqual(reasons["nopr"], "no pull request")

    def test_exactly_14_days_is_not_old_enough(self):
        out, _ = self.run_branches(["b"], [pr("b", 1, merged="2026-12-06T00:00:00Z")])
        self.assertEqual(out, [])
        out, _ = self.run_branches(["b"], [pr("b", 1, merged="2026-12-05T23:59:59Z")])
        self.assertEqual(len(out), 1)

    def test_recent_commit_blocks(self):
        branches = [{"name": "b", "lastCommitDate": "2026-12-18T00:00:00Z"}]
        out, _ = ac.branch_candidates(branches, [pr("b", 1)], AS_OF)
        self.assertEqual(out, [])


    def test_fork_pr_with_same_branch_name_is_ignored(self):
        fork_open = pr("feat-a", 20, state="open", merged=None)
        fork_open["head"]["repo"] = {"full_name": "someone/agent-estate"}
        ours = pr("feat-a", 7)
        ours["head"]["repo"] = {"full_name": "BigSimmo/agent-estate"}
        out, _ = ac.branch_candidates([{"name": "feat-a"}], [fork_open, ours], AS_OF, repo="BigSimmo/agent-estate")
        self.assertEqual([b["pr"] for b in out], [7])
        # a fork-only PR means no PR of ours for that branch
        out, skipped = ac.branch_candidates([{"name": "feat-a"}], [fork_open], AS_OF, repo="BigSimmo/agent-estate")
        self.assertEqual(out, [])
        self.assertEqual(skipped[0]["reason"], "no pull request")

    def test_deleted_fork_head_repo_is_ignored(self):
        gone = pr("b", 3)
        gone["head"]["repo"] = None
        out, _ = ac.branch_candidates([{"name": "b"}], [gone], AS_OF, repo="BigSimmo/agent-estate")
        self.assertEqual(out, [])

    def test_unreadable_tip_date_blocks_when_field_present(self):
        out, skipped = ac.branch_candidates([{"name": "b", "lastCommitDate": None}], [pr("b", 1)], AS_OF)
        self.assertEqual(out, [])
        self.assertEqual(skipped[0]["reason"], "no usable tip commit date")

    def test_old_tip_commit_still_listed(self):
        out, _ = ac.branch_candidates([{"name": "b", "lastCommitDate": "2026-10-01T00:00:00Z"}], [pr("b", 1)], AS_OF)
        self.assertEqual(len(out), 1)


class TaskTests(unittest.TestCase):
    def test_done_and_cancelled_idle_listed(self):
        tasks = [
            {"id": "1", "identifier": "JOSA-1", "status": "done", "updatedAt": "2026-11-01T00:00:00Z"},
            {"id": "2", "status": "cancelled", "completedAt": "2026-10-01T00:00:00Z"},
            {"id": "3", "status": "done", "updatedAt": "2026-12-15T00:00:00Z"},
            {"id": "4", "status": "in_progress", "updatedAt": "2026-01-01T00:00:00Z"},
            {"id": "5", "status": "done", "updatedAt": "2026-01-01T00:00:00Z", "labels": ["hold"]},
            {"id": "6", "status": "done"},
        ]
        out = ac.task_candidates(tasks, AS_OF)
        self.assertEqual([t["id"] for t in out], ["2", "1"])


class CliTests(unittest.TestCase):
    def run_cli(self, *extra):
        tmp = Path(tempfile.mkdtemp())
        (tmp / "b.json").write_text(json.dumps([{"name": "feat; rm -rf x"}]))
        (tmp / "p.json").write_text(json.dumps([pr("feat; rm -rf x", 9)]))
        (tmp / "t.json").write_text(json.dumps([{"id": "1", "status": "done", "updatedAt": "2026-01-01T00:00:00Z"}]))
        cmd = [sys.executable, "-B", str(Path(ac.__file__)), "--branches", str(tmp / "b.json"),
               "--prs", str(tmp / "p.json"), "--tasks", str(tmp / "t.json"), "--as-of", "2026-12-20", *extra]
        return subprocess.run(cmd, capture_output=True, text=True, check=True).stdout

    def test_default_is_dry_run_with_no_commands(self):
        report = json.loads(self.run_cli())
        self.assertEqual(report["mode"], "dry-run")
        self.assertNotIn("commands", report)
        self.assertEqual(len(report["branches"]), 1)

    def test_apply_only_prints_quoted_commands(self):
        report = json.loads(self.run_cli("--apply"))
        self.assertEqual(report["mode"], "apply-print-only")
        self.assertEqual(report["commands"][0],
                         "gh api -X DELETE repos/BigSimmo/agent-estate/git/refs/heads/feat%3B%20rm%20-rf%20x")
        self.assertTrue(report["commands"][1].startswith("# Paperclip task 1"))

    def test_apply_percent_encodes_and_strips_control_chars(self):
        report = {"branches": [{"branch": "a b%c?d/e"}], "tasks": [{"identifier": "T-1\nrm -rf x", "id": "1"}]}
        cmds = ac.apply_commands(report, "BigSimmo/agent-estate")
        self.assertEqual(cmds[0], "gh api -X DELETE repos/BigSimmo/agent-estate/git/refs/heads/a%20b%25c%3Fd/e")
        self.assertNotIn("\n", cmds[1])

    def test_markdown_escapes_backticks(self):
        report = {"asOf": "2026-12-20", "ageDays": 14,
                  "branches": [{"branch": "a`b", "pr": 1, "outcome": "merged", "lastActivity": "2026-01-01T00:00:00"}],
                  "tasks": [{"identifier": "T`1\n", "status": "done", "lastTouched": "2026-01-01T00:00:00"}]}
        md = ac.to_markdown(report)
        self.assertIn("`` a`b ``", md)
        self.assertIn("T\\`1", md)

    def test_markdown(self):
        out = self.run_cli("--format", "markdown")
        self.assertIn("Report only", out)


if __name__ == "__main__":
    unittest.main()
