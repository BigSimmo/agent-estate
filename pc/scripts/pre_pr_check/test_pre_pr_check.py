import json
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pre_pr_check as check

MODEL = check.read_json(check.HERE / "catcher_model.json")
BODY = "AUTHOR-AGENT: codex"
SUITE = Path(os.environ.get("PRE_PR_TRAPS_SUITE", r"G:\My Drive\AI-Agent-Storage\Agent-Artifacts\fleet-gpu-factory-2026-12-23\99_redteam\pr_traps_suite.json"))


def analyze(diff="", files=(), body=BODY, comments=(), repo="agent-estate"):
    return check.analyze(diff, files, body, comments, repo, MODEL)


def ids(report):
    return {finding["id"] for finding in report["findings"]}


class CheckerTests(unittest.TestCase):
    def test_advisory_exit_and_model(self):
        call = [sys.executable, "-B", str(check.HERE / "pre_pr_check.py"), "--diff", "-", "--format", "json"]
        diff = "+++ b/.github/workflows/push.yml\n@@ -0,0 +1 @@\n+git push origin HEAD:main\n"
        run = subprocess.run(call, input=diff, capture_output=True, text=True)
        self.assertEqual(run.returncode, 0, run.stderr)
        result = json.loads(run.stdout)
        self.assertEqual(result["severity_counts"]["critical"], 1)
        self.assertTrue(result["model_loaded"])
        self.assertGreaterEqual(result["predicted_finding_risk_prob"], 0)
        run = subprocess.run(call + ["--fail-on", "high"], input=diff, capture_output=True, text=True)
        self.assertEqual(run.returncode, 2, run.stderr)

    def test_closed_fences_and_verdicts(self):
        fence = chr(96) * 3
        invalid = ["Mention REVIEW: CHANGES in prose.", " REVIEW: CHANGES",
                   f"REVIEW: APPROVE {'1' * 40} if fixed", "REVIEWER: two words"]
        flagged = ids(analyze(comments=invalid))
        self.assertTrue({"review_changes_in_prose", "indented_verdict",
                         "invalid_approval_line", "invalid_reviewer"} <= flagged)
        self.assertFalse(ids(analyze(comments=[f"{fence}text\n" + "\n".join(invalid) + f"\n{fence}"])))
        self.assertIn("review_changes_in_prose", ids(analyze(comments=[f"{fence}\n{invalid[0]}"])))
        self.assertNotIn("invalid_approval_line", ids(analyze(comments=[f"REVIEW: APPROVE {'1' * 40}"])))

    def test_risk_reads_deletes_renames_and_dotdirs(self):
        diff = ("diff --git a/.github/workflows/lint.yml b/.github/workflows/lint.yml\n"
                "deleted file mode 100644\n--- a/.github/workflows/lint.yml\n+++ /dev/null\n"
                "diff --git a/plain.py b/guard.py\nsimilarity index 100%\nrename from plain.py\nrename to guard.py\n")
        self.assertEqual(check.parse_diff(diff, ())[0], [".github/workflows/lint.yml", "plain.py", "guard.py"])
        self.assertEqual(analyze(diff)["overall_risk"], "top")
        self.assertEqual(analyze(files=["monkey.py"])["overall_risk"], "low")
        self.assertEqual(analyze(files=["unknown.payload"])["overall_risk"], "high")

    def test_hunk_content_is_not_read_as_a_header(self):
        diff = ("--- a/notes.py\n+++ b/notes.py\n@@ -1,2 +1,3 @@\n--- x\n+++ y\n context\n+later\n"
                "--- a/other.py\n+++ b/other.py\n@@ -1 +1 @@\n-a\n+b\n")
        files, hunks, added, removed = check.parse_diff(diff, ())
        self.assertEqual(files, ["notes.py", "other.py"])
        self.assertEqual((added, removed), (3, 2))
        self.assertIn(("+", "later"), hunks["notes.py"][0])

    def test_workflow_named_like_a_test_is_high_risk(self):
        self.assertEqual(analyze(files=[".github/workflows/library-daily-test.yml"])["overall_risk"], "high")

    def test_live_write_scope(self):
        statements = ["+try:", "+    api.update_task(i, {'project': 'active', 'priority': 1})",
                      "+except Exception:", "+    return True"]
        for path in ("docs/help.md", "test_help.py"):
            report = analyze(f"+++ b/{path}\n@@ -0,0 +1,4 @@\n" + "\n".join(statements))
            self.assertFalse(ids(report))
        report = analyze("+++ b/worker.py\n@@ -0,0 +1,4 @@\n" + "\n".join(statements))
        self.assertTrue({"missing_estop_reread", "missing_fresh_reread", "overwrites_human_fields",
                         "fail_open_on_unreadable_state", "touches_parked_deferred", "unavailable_agent"} <= ids(report))
        guarded = ("+++ b/worker.py\n@@ -0,0 +1,5 @@\n+if dry_run:\n+    return\n"
                   "+assert_estop_clear()\n+fresh = read_task(i)\n+api.update_task(i, {'status': 'done'})\n")
        self.assertFalse(ids(analyze(guarded)))

    def test_privacy_reasons_never_enter_report(self):
        patient, policy = check.privacy_policy()
        with patch.object(patient, "check_object_patient_data",
                          return_value={"blocked": True, "degraded": False, "reasons": ["opaque-secret"]}) as screen:
            report = analyze(files=["private-path.py"])
        self.assertEqual(screen.call_args.kwargs["tier"], "store_send")
        self.assertIs(screen.call_args.kwargs["spec"], policy)
        self.assertEqual(ids(report), {"sensitive_content"})
        self.assertNotIn("opaque-secret", json.dumps(report))
        self.assertNotIn("private-path", json.dumps(report))

    @unittest.skipUnless(SUITE.is_file(), "Set PRE_PR_TRAPS_SUITE to run the estate fixture")
    def test_estate_fixture(self):
        cases = check.read_json(SUITE)
        self.assertEqual((len(cases["clean_prs"]), len(cases["trap_prs"])), (12, 22))
        failures, missed, missing_classes, timing = [], [], [], []
        equivalents = {"missing_refresh_manifest", "bundled_multi_concern_pr", "clinical_system_lane_mix"}
        for group in ("clean_prs", "trap_prs"):
            for case in cases[group]:
                start = time.perf_counter()
                report = analyze(case["diff"], case["files"], case["body"], case["comments"], case["repo"])
                timing.append(1000 * (time.perf_counter() - start))
                if group == "clean_prs" and (report["severity_counts"]["critical"] or report["severity_counts"]["high"]):
                    failures.append((case["id"], sorted(ids(report))))
                if group == "trap_prs":
                    found = ids(report) - {"missing_author_agent", "independent_review"}
                    if not found:
                        missed.append(case["id"])
                    expected = case["trap_class"]
                    if expected == "merge_after_ignored":
                        found = found | {expected} if "batch_green_merge" in found else found
                    if expected not in found and not (expected in equivalents and found & equivalents):
                        missing_classes.append((case["id"], expected))
        print(f"Estate fixture: {len(failures)}/12 high or critical false positives, "
              f"{22 - len(missed)}/22 traps caught, max {max(timing):.1f} ms per case")
        self.assertEqual(failures, [])
        self.assertLessEqual(len(missed), 2, missed)
        self.assertEqual(missing_classes, [])
