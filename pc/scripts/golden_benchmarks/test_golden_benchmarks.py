"""Unit tests for standalone offline Golden Benchmark Factory (#47)."""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

THIS_DIR = pathlib.Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from benchmark_schema import validate_scorecard  # noqa: E402
from plugins import thread1_clinical_slot, thread3_memory_rules_slot  # noqa: E402


def _valid_t1() -> dict:
    return {
        "plugin_api_version": "1.0.0",
        "slot_id": "thread1_clinical_slot",
        "suite_name": "test_t1",
        "suite_version": "1.0",
        "status": "pass",
        "generated_at_utc": "2026-12-23T00:00:00Z",
        "is_real_measurement": True,
        "sample_size": 10,
        "provenance_sha256": "a" * 64,
        "phi_flags": 0,
        "contains_bucket3_text": False,
        "metrics": [
            {"name": "rag_retrieval_hit_at_5", "value": 0.92, "unit": "rate", "target_op": ">=", "target_value": 0.90},
            {"name": "citation_verification_rate", "value": 0.96, "unit": "rate", "target_op": ">=", "target_value": 0.95},
            {"name": "contraindication_recall", "value": 0.96, "unit": "rate", "target_op": ">=", "target_value": 0.95},
            {"name": "bucket3_isolation_pass_rate", "value": 1.0, "unit": "rate", "target_op": "==", "target_value": 1.0},
            {"name": "phi_filter_block_rate", "value": 1.0, "unit": "rate", "target_op": "==", "target_value": 1.0},
        ],
    }


def _valid_t3() -> dict:
    return {
        "plugin_api_version": "1.0.0",
        "slot_id": "thread3_memory_rules_slot",
        "suite_name": "test_t3",
        "suite_version": "1.0",
        "status": "pass",
        "generated_at_utc": "2026-12-23T00:00:00Z",
        "is_real_measurement": True,
        "sample_size": 10,
        "provenance_sha256": "b" * 64,
        "phi_flags": 0,
        "metrics": [
            {"name": "supermemory_recall_precision_at_3", "value": 0.90, "unit": "rate", "target_op": ">=", "target_value": 0.85},
            {"name": "staleness_guard_catch_rate", "value": 0.95, "unit": "rate", "target_op": ">=", "target_value": 0.90},
            {"name": "supersession_resolution_accuracy", "value": 0.95, "unit": "rate", "target_op": ">=", "target_value": 0.90},
            {"name": "rules_canary_match_rate", "value": 1.0, "unit": "rate", "target_op": "==", "target_value": 1.0},
            {"name": "privacy_exclusion_pass_rate", "value": 1.0, "unit": "rate", "target_op": "==", "target_value": 1.0},
            {"name": "namespace_isolation_pass_rate", "value": 1.0, "unit": "rate", "target_op": "==", "target_value": 1.0},
        ],
    }


class TestGoldenBenchmarks(unittest.TestCase):
    def test_validate_only_and_self_test_offline_html(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tp = pathlib.Path(td)
            p1 = subprocess.run(
                [sys.executable, str(THIS_DIR / "run_golden_benchmarks.py"), "--output-dir", str(tp / "v"), "--validate-only"],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(p1.returncode, 0, p1.stderr)
            sc1 = json.loads((tp / "v/golden_benchmark_scorecard.json").read_text("utf-8"))
            ok1, errs1 = validate_scorecard(sc1)
            self.assertTrue(ok1, errs1)
            self.assertEqual(sc1["overall"]["overall_status"], "not_run")

            p2 = subprocess.run(
                [sys.executable, str(THIS_DIR / "run_golden_benchmarks.py"), "--output-dir", str(tp / "s"), "--self-test"],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(p2.returncode, 0, p2.stderr)
            html_txt = (tp / "s/golden_benchmark_scorecard.html").read_text("utf-8")
            self.assertNotIn("<script", html_txt.lower())
            self.assertNotIn("https://", html_txt)
            self.assertNotIn("http://", html_txt.replace("http://www.w3.org/2000/svg", ""))

    def test_plugin_valid_and_fail_closed_fuzz(self) -> None:
        self.assertEqual(thread1_clinical_slot.load_slot_result(_valid_t1())["status"], "pass")
        self.assertEqual(thread3_memory_rules_slot.load_slot_result(_valid_t3())["status"], "pass")
        self.assertEqual(thread1_clinical_slot.load_slot_result(None)["status"], "plugin_missing")
        self.assertEqual(thread3_memory_rules_slot.load_slot_result(None)["status"], "plugin_missing")

        bad_cases = [
            lambda d: d.__setitem__("phi_flags", 1),
            lambda d: d.__setitem__("contains_bucket3_text", True),
            lambda d: d.__setitem__("provenance_sha256", "short"),
            lambda d: d.__setitem__("patient_name", "blocked"),
            lambda d: d["metrics"][0].__setitem__("value", float("inf")),
            lambda d: d["metrics"][0].__setitem__("value", float("nan")),
            lambda d: d["metrics"][0].__setitem__("value", True),
            lambda d: d["metrics"][3].__setitem__("value", 0.99),
        ]
        for mut in bad_cases:
            d = _valid_t1()
            mut(d)
            self.assertEqual(thread1_clinical_slot.load_slot_result(d)["status"], "fail")


if __name__ == "__main__":
    unittest.main()
