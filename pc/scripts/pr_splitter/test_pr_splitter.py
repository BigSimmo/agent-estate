"""Unit tests for advisory one-concern PR splitter (pure Python stdlib)."""
from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import pr_splitter as ps  # noqa: E402


class TestPrSplitter(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.model_path = HERE / "splitter_model.json"
        cls.model = json.loads(cls.model_path.read_text(encoding="utf-8"))

    def test_v2_model_runs_directly_without_inversion_fallback(self) -> None:
        res = ps.analyze_pr(["guards/g1.mjs"], 30, 20, "agent-estate", self.model)
        self.assertTrue(res["advisory_only"])
        self.assertFalse(res["blocking"])
        self.assertFalse(res["raw_model_collinear_inversion_detected"])
        self.assertEqual(res["effective_calibration_mode"], "gpu_trained_monotonic_logistic_v2")

    def test_monotonicity_and_plural_guards(self) -> None:
        ord1 = ps.analyze_pr(["src/helper.py"], 30, 20, "agent-estate", self.model)
        g1 = ps.analyze_pr(["guards/g1.mjs"], 30, 20, "agent-estate", self.model)
        g10 = ps.analyze_pr([f"guards/g{i}.mjs" for i in range(10)], 30, 20, "agent-estate", self.model)
        self.assertEqual(ord1["overall_risk_tier"], "low")
        self.assertEqual(g1["overall_risk_tier"], "top")
        self.assertLess(ord1["review_loop_risk_score"], g1["review_loop_risk_score"])
        self.assertLessEqual(g1["review_loop_risk_score"], g10["review_loop_risk_score"])

    def test_dotdir_preservation(self) -> None:
        res = ps.analyze_pr([".github/workflows/check.yml", "docs/notes.md"], 20, 5, "agent-estate", self.model)
        self.assertIn("ci_workflows_hooks", res["concerns"])
        self.assertEqual(res["overall_risk_tier"], "high")

    def test_pure_delete_diff_preserved(self) -> None:
        diff = (
            "diff --git a/global-rules.md b/global-rules.md\n"
            "deleted file mode 100644\n"
            "--- a/global-rules.md\n"
            "+++ /dev/null\n"
            "@@ -1,2 +0,0 @@\n"
            "-line 1\n"
            "-line 2\n"
        )
        files, adds, dels = ps.parse_diff_summary(diff)
        self.assertEqual(files, ["global-rules.md"])
        self.assertEqual((adds, dels), (0, 2))
        res = ps.analyze_pr(files, adds, dels, "ai-rules", self.model)
        self.assertEqual(res["overall_risk_tier"], "high")

    def test_rename_without_plusplus_preserved(self) -> None:
        diff = (
            "diff --git a/docs/a.md b/global-rules.md\n"
            "similarity index 100%\n"
            "rename from docs/a.md\n"
            "rename to global-rules.md\n"
        )
        files, adds, dels = ps.parse_diff_summary(diff)
        self.assertEqual(files, ["global-rules.md"])
        res = ps.analyze_pr(files, adds, dels, "ai-rules", self.model)
        self.assertEqual(res["overall_risk_tier"], "high")

    def test_clean_single_concern_does_not_split(self) -> None:
        res = ps.analyze_pr(["docs/runbook.md"], 25, 5, "agent-estate", self.model)
        self.assertFalse(res["should_split"])
        self.assertEqual(res["overall_risk_tier"], "low")
        self.assertEqual(len(res["split_plan"]), 1)

    def test_multi_concern_mixed_pr_splits_with_top_first(self) -> None:
        res = ps.analyze_pr(
            ["hardstops.mjs", "patient_filter.py", "scripts/skill_ledger.py", "docs/guide.md", "tests/test_x.py"],
            420,
            120,
            "ai-rules",
            self.model,
        )
        self.assertTrue(res["should_split"])
        self.assertEqual(res["overall_risk_tier"], "top")
        self.assertGreaterEqual(len(res["split_plan"]), 3)
        self.assertEqual(res["split_plan"][0]["risk_tier"], "top")
        self.assertIsNone(res["split_plan"][0]["merge_after"])

    def test_collinear_inversion_safeguard_triggers_on_bad_model(self) -> None:
        bad = dict(self.model)
        bad["weights"] = dict(self.model["weights"], file_count_log=-1.5)
        res = ps.analyze_pr(["guards/g1.mjs"], 30, 20, "agent-estate", bad)
        self.assertTrue(res["raw_model_collinear_inversion_detected"])
        self.assertEqual(res["effective_calibration_mode"], "monotonic_prior_safeguard_collinear_inversion")

    def test_cli_json_and_text_default_model_exit_zero(self) -> None:
        r_json = subprocess.run(
            [sys.executable, "-B", str(HERE / "pr_splitter.py"), "--files", "docs/a.md", "--format", "json"],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(r_json.returncode, 0, r_json.stderr)
        obj = json.loads(r_json.stdout)
        self.assertTrue(obj["advisory_only"])
        self.assertEqual(obj["effective_calibration_mode"], "gpu_trained_monotonic_logistic_v2")

        r_txt = subprocess.run(
            [sys.executable, "-B", str(HERE / "pr_splitter.py"), "--files", "hardstops.mjs", "docs/a.md", "scripts/x.py", "--format", "text"],
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(r_txt.returncode, 0, r_txt.stderr)
        self.assertIn("ADVISORY", r_txt.stdout)


if __name__ == "__main__":
    unittest.main()
