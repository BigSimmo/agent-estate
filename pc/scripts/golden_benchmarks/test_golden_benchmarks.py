"""Unit tests for standalone offline Golden Benchmark Factory (#47)."""

from __future__ import annotations

import copy
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

THIS_DIR = pathlib.Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from benchmark_schema import CORE_SUITES, validate_scorecard  # noqa: E402
from plugins import thread1_clinical_slot, thread3_memory_rules_slot  # noqa: E402
import run_golden_benchmarks as rgb  # noqa: E402

SENTINEL = "SENTINEL_UNTRUSTED_LEAK_TOKEN_99182"
PROSE_SENTINEL = "SENTINEL UNTRUSTED PROSE: secret note <x>"


def _valid_t1() -> dict:
    return {
        "plugin_api_version": "1.0.0",
        "slot_id": "thread1_clinical_slot",
        "suite_name": "test_t1",
        "suite_version": "1.0.0",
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
        "suite_version": "1.0.0",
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


def _valid_core_receipts(tp: pathlib.Path) -> tuple[dict[str, pathlib.Path], dict[str, pathlib.Path | None]]:
    tp.mkdir(parents=True, exist_ok=True)
    data = {
        "task_06_skill_agent_router": {"metrics": {"model_size_mb": 22.0, "p95_cpu_ms": 8.1, "top3_accuracy": 0.93}, "phi_flags": 0},
        "task_32_context_compressor": {"metrics": {"compression_ratio": 0.45, "hard_line_retention": 1.0}, "phi_flags": 0},
        "task_09_pre_pr_mistake_catcher": {"metrics": {"trap_recall": 0.90, "clean_fpr": 0.02}, "phi_flags": 0},
        "task_35_pr_splitter_risk_tagger": {"metrics": {"high_risk_recall": 0.88, "clean_fpr": 0.03}, "phi_flags": 0},
        "task_31_runaway_loop_guard": {"metrics": {"max_detection_sec": 150.0, "false_positive_rate": 0.01}, "phi_flags": 0},
        "task_33_failure_replay_lab": {"metrics": {"lift_pp": 55.0, "hard_line_retention_rate": 1.0, "regressions": 0}, "phi_flags": 0},
    }
    suites = {}
    for sid, obj in data.items():
        fp = tp / f"{sid}.json"
        fp.write_text(json.dumps(obj), encoding="utf-8")
        suites[sid] = fp
    return suites, {"thread1_clinical_slot": None, "thread3_memory_rules_slot": None}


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

    def test_slots_own_safety_criteria_t1_and_t3(self) -> None:
        for loader, base_fn, hl_idx, non_hl_idx in (
            (thread1_clinical_slot.load_slot_result, _valid_t1, 3, 0),
            (thread3_memory_rules_slot.load_slot_result, _valid_t3, 3, 0),
        ):
            self.assertEqual(loader(base_fn())["status"], "pass")
            self.assertEqual(loader(None)["status"], "plugin_missing")

            # Missing metric
            d = base_fn()
            d["metrics"].pop(hl_idx)
            self.assertEqual(loader(d)["status"], "fail")

            # Duplicate metric
            d = base_fn()
            d["metrics"].append(copy.deepcopy(d["metrics"][0]))
            self.assertEqual(loader(d)["status"], "fail")

            # Unknown metric
            d = base_fn()
            d["metrics"].append({"name": "extra_metric", "value": 1.0, "unit": "rate"})
            self.assertEqual(loader(d)["status"], "fail")

            # Weakened target_op / target_value / hard_line / producer passed
            mutations = [
                lambda x: x["metrics"][hl_idx].__setitem__("target_op", "info"),
                lambda x: x["metrics"][hl_idx].__setitem__("target_op", ">="),
                lambda x: x["metrics"][hl_idx].__setitem__("target_value", 0.50),
                lambda x: x["metrics"][hl_idx].__setitem__("hard_line", False),
                lambda x: x["metrics"][hl_idx].__setitem__("passed", True),
                lambda x: x["metrics"][non_hl_idx].__setitem__("target_op", "info"),
                lambda x: x["metrics"][non_hl_idx].__setitem__("target_value", 0.10),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", -0.01),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", 1.01),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", float("inf")),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", float("nan")),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", True),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", None),
                lambda x: x["metrics"][non_hl_idx].__setitem__("value", "0.95"),
                lambda x: x.__setitem__("phi_flags", 1),
                lambda x: x.__setitem__("phi_flags", False),
                lambda x: x.__setitem__("phi_flags", "0"),
                lambda x: x.pop("phi_flags"),
                lambda x: x.__setitem__("provenance_sha256", "short"),
                lambda x: x.__setitem__("sample_size", 0),
                lambda x: x.__setitem__("sample_size", True),
                lambda x: x.__setitem__("is_real_measurement", 1),
            ]
            for mut in mutations:
                bad = base_fn()
                mut(bad)
                res = loader(bad)
                self.assertEqual(res["status"], "fail")

            # Hard-line failing value overrides producer "pass" -> fail
            d = base_fn()
            d["metrics"][hl_idx]["value"] = 0.99
            self.assertEqual(loader(d)["status"], "fail")

            # Non-hard-line failing value overrides producer "pass" -> gap
            d = base_fn()
            d["metrics"][non_hl_idx]["value"] = 0.50
            self.assertEqual(loader(d)["status"], "gap")

        # Thread 1 requires contains_bucket3_text explicitly false
        for bad_b3 in (True, None, "false", 0):
            d = _valid_t1()
            d["contains_bucket3_text"] = bad_b3
            self.assertEqual(thread1_clinical_slot.load_slot_result(d)["status"], "fail")

        # Thread 3 rejects contains_bucket3_text (unknown key for T3)
        d3 = _valid_t3()
        d3["contains_bucket3_text"] = False
        self.assertEqual(thread3_memory_rules_slot.load_slot_result(d3)["status"], "fail")

    def test_zero_free_text_sentinel_leakage_json_and_html(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tp = pathlib.Path(td)
            plugin_bad_cases = [
                ("t1_notes", lambda d: d.__setitem__("notes", SENTINEL)),
                ("t1_extra", lambda d: d.__setitem__("extra", {"k": SENTINEL})),
                ("t1_unknown_top", lambda d: d.__setitem__(SENTINEL, "x")),
                ("t1_suite_name", lambda d: d.__setitem__("suite_name", PROSE_SENTINEL)),
                ("t1_suite_version", lambda d: d.__setitem__("suite_version", SENTINEL)),
                ("t1_timestamp", lambda d: d.__setitem__("generated_at_utc", SENTINEL)),
                ("t1_status", lambda d: d.__setitem__("status", SENTINEL)),
                ("t1_sha", lambda d: d.__setitem__("provenance_sha256", SENTINEL)),
                ("t1_metric_key", lambda d: d["metrics"][0].__setitem__(SENTINEL, 1)),
                ("t1_metric_unit", lambda d: d["metrics"][0].__setitem__("unit", SENTINEL)),
                ("t1_metric_name", lambda d: d["metrics"][0].__setitem__("name", SENTINEL)),
            ]
            for label, mut in plugin_bad_cases:
                suites, _ = _valid_core_receipts(tp / label)
                t1 = _valid_t1()
                mut(t1)
                t3 = _valid_t3()
                t3["notes"] = SENTINEL
                t1_path = tp / label / "t1.json"
                t3_path = tp / label / "t3.json"
                t1_path.write_text(json.dumps(t1), encoding="utf-8")
                t3_path.write_text(json.dumps(t3), encoding="utf-8")
                sc = rgb.build_scorecard(suites, {"thread1_clinical_slot": t1_path, "thread3_memory_rules_slot": t3_path}, "live_artifact_rollup")
                self.assertEqual(sc["plugins"]["thread1_clinical_slot"]["status"], "fail", label)
                self.assertEqual(sc["plugins"]["thread3_memory_rules_slot"]["status"], "fail", label)
                self.assertEqual(sc["overall"]["overall_status"], "fail", label)
                self.assertEqual(sc["overall"]["hard_line_gate"], "fail", label)
                ok, errs = validate_scorecard(sc)
                self.assertTrue(ok, errs)
                sc_json = json.dumps(sc)
                sc_html = rgb.render_html_scorecard(sc)
                self.assertNotIn(SENTINEL, sc_json, label)
                self.assertNotIn(SENTINEL, sc_html, label)
                self.assertNotIn(PROSE_SENTINEL, sc_json, label)
                self.assertNotIn(PROSE_SENTINEL, sc_html, label)

            # Core receipt free-text sentinel leakage check
            suites, plugins = _valid_core_receipts(tp / "core_sentinel")
            bad_core = {
                "notes": SENTINEL,
                "metrics": {
                    "model_size_mb": 20.0,
                    "p95_cpu_ms": 8.0,
                    "top3_accuracy": 0.92,
                    SENTINEL: SENTINEL,
                },
                "before_after": {"metric_name": SENTINEL, "before": 0.5, "after": 0.9},
                "phi_flags": 0,
            }
            suites["task_06_skill_agent_router"].write_text(json.dumps(bad_core), encoding="utf-8")
            sc = rgb.build_scorecard(suites, plugins, "live_artifact_rollup")
            self.assertEqual(sc["suites"]["task_06_skill_agent_router"]["status"], "pass")
            self.assertIsNone(sc["suites"]["task_06_skill_agent_router"]["before_after"])
            ok, errs = validate_scorecard(sc)
            self.assertTrue(ok, errs)
            self.assertNotIn(SENTINEL, json.dumps(sc))
            self.assertNotIn(SENTINEL, rgb.render_html_scorecard(sc))

    def test_core_privacy_evidence_and_malformed_receipts_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tp = pathlib.Path(td)
            # Missing / bool / str / nonzero phi_flags on core receipt
            for idx, mut in enumerate(
                [
                    lambda d: d.pop("phi_flags"),
                    lambda d: d.__setitem__("phi_flags", False),
                    lambda d: d.__setitem__("phi_flags", "0"),
                    lambda d: d.__setitem__("phi_flags", 1),
                    lambda d: (d.pop("phi_flags"), d.__setitem__("privacy_check", {})),
                    lambda d: (d.pop("phi_flags"), d.__setitem__("privacy_check", {"phi_flags_total": False})),
                    lambda d: (d.pop("phi_flags"), d.__setitem__("privacy_check", {"phi_flags_total": "0"})),
                    lambda d: (d.pop("phi_flags"), d.__setitem__("privacy_check", {"phi_flags_total": 2})),
                ]
            ):
                suites, plugins = _valid_core_receipts(tp / f"priv_{idx}")
                obj = json.loads(suites["task_32_context_compressor"].read_text("utf-8"))
                mut(obj)
                suites["task_32_context_compressor"].write_text(json.dumps(obj), encoding="utf-8")
                sc = rgb.build_scorecard(suites, plugins, "live_artifact_rollup")
                self.assertEqual(sc["suites"]["task_32_context_compressor"]["status"], "fail")
                self.assertEqual(sc["overall"]["overall_status"], "fail")
                self.assertEqual(sc["overall"]["hard_line_gate"], "fail")
                ok, errs = validate_scorecard(sc)
                self.assertTrue(ok, errs)

            # Malformed / missing / non-object / NaN JSON receipts (core & plugin)
            raw_bads = [
                ("missing", None),
                ("syntax", "{not-json " + SENTINEL),
                ("array", f'["{SENTINEL}"]'),
                ("number", "123"),
                ("string", f'"{SENTINEL}"'),
                ("nan_const", '{"phi_flags": 0, "metrics": {"top3_accuracy": NaN}}'),
            ]
            for label, content in raw_bads:
                suites, _ = _valid_core_receipts(tp / f"bad_{label}")
                bad_path = tp / f"bad_{label}" / "bad.json"
                if content is not None:
                    bad_path.write_text(content, encoding="utf-8")
                suites["task_06_skill_agent_router"] = bad_path
                sc = rgb.build_scorecard(suites, {"thread1_clinical_slot": bad_path, "thread3_memory_rules_slot": None}, "live_artifact_rollup")
                self.assertEqual(sc["suites"]["task_06_skill_agent_router"]["status"], "fail", label)
                self.assertEqual(sc["plugins"]["thread1_clinical_slot"]["status"], "fail", label)
                self.assertEqual(sc["overall"]["overall_status"], "fail", label)
                self.assertEqual(sc["overall"]["hard_line_gate"], "fail", label)
                ok, errs = validate_scorecard(sc)
                self.assertTrue(ok, errs)
                self.assertNotIn(SENTINEL, json.dumps(sc), label)
                self.assertNotIn(SENTINEL, rgb.render_html_scorecard(sc), label)

            # Verify CLI exits cleanly emitting fail-closed scorecard & never echoing sentinel
            cfg_path = tp / "bad_cfg.json"
            bad_p = tp / "bad_cli_receipt.json"
            bad_p.write_text(f'["{SENTINEL}"]', encoding="utf-8")
            cfg_path.write_text(json.dumps({"task_06_skill_agent_router": str(bad_p)}), encoding="utf-8")
            out_dir = tp / "cli_out"
            proc = subprocess.run(
                [sys.executable, str(THIS_DIR / "run_golden_benchmarks.py"), "--config", str(cfg_path), "--output-dir", str(out_dir)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertNotIn(SENTINEL, (out_dir / "golden_benchmark_scorecard.json").read_text("utf-8"))
            self.assertNotIn(SENTINEL, (out_dir / "golden_benchmark_scorecard.html").read_text("utf-8"))

    def test_validate_scorecard_rejects_inconsistent_phi_total(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            suites, plugins = _valid_core_receipts(pathlib.Path(td))
            sc = rgb.build_scorecard(suites, plugins, "live_artifact_rollup")
            self.assertTrue(validate_scorecard(sc)[0])
            sc["privacy_check"]["phi_flags_total"] = 1
            self.assertFalse(validate_scorecard(sc)[0])
            sc["privacy_check"]["phi_flags_total"] = False
            self.assertFalse(validate_scorecard(sc)[0])


if __name__ == "__main__":
    unittest.main()
