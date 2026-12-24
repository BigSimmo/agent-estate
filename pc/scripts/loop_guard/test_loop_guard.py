"""Pure-stdlib unit tests for shadow-mode `pc/scripts/loop_guard/`."""

from __future__ import annotations

import ast
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
WEIGHTS_PATH = HERE / "loop_guard_weights.json"
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import loop_guard as lg  # noqa: E402


class TestLoopGuardShadow(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.weights = json.loads(WEIGHTS_PATH.read_text(encoding="utf-8"))

    def test_cli_self_test_exits_zero(self) -> None:
        out = subprocess.check_output(
            [sys.executable, "-B", str(HERE / "loop_guard.py"), "self-test"],
            text=True,
        )
        self.assertIn("OK", out)

    def test_wait_declared_silent_build_over_4_5m_is_not_flagged(self) -> None:
        # 12-minute silent build with 0 tool calls and explicit wait_declared=True events
        trace_ev = {
            "trace_id": "silent-build-wait-events",
            "events": [
                {"ts_sec": 0, "event_type": "checkpoint", "tokens_in": 4000, "tokens_out": 500, "state_hash": "s0", "ok": True},
                *[
                    {"ts_sec": i * 60, "event_type": "heartbeat", "tokens_in": 1000, "tokens_out": 150, "state_hash": "s0", "ok": True, "wait_declared": True}
                    for i in range(1, 13)
                ],
            ],
        }
        res_ev = lg.score_trace(trace_ev, weights=self.weights)
        self.assertFalse(res_ev["flagged"], res_ev)
        self.assertEqual(res_ev["action"], "OK")

        # Same 12-minute silent build in 60s window format using queue_state="waiting_ci"
        trace_win = {
            "trace_id": "silent-build-wait-windows",
            "bucket_sec": 60,
            "windows": [
                {"t_sec": (i + 1) * 60, "tokens_in": 1000, "tokens_out": 100, "tool_calls": 0, "source_state_changed": False, "files_modified": 0, "exit_code": 0, "queue_state": "waiting_ci"}
                for i in range(12)
            ],
        }
        res_win = lg.score_trace(trace_win, weights=self.weights)
        self.assertFalse(res_win["flagged"], res_win)
        self.assertEqual(res_win["action"], "OK")

    def test_undeclared_silent_zombie_triggers_pause_candidate(self) -> None:
        trace = {
            "trace_id": "silent-zombie-stall",
            "bucket_sec": 60,
            "windows": [
                {"t_sec": 60, "tokens_in": 9000, "tokens_out": 1200, "tool_calls": 3, "source_state_changed": True, "files_modified": 1, "exit_code": 0, "queue_state": "running"},
                *[
                    {"t_sec": t, "tokens_in": 1000, "tokens_out": 100, "tool_calls": 0, "source_state_changed": False, "files_modified": 0, "exit_code": 0, "queue_state": "running"}
                    for t in (120, 180, 240, 300, 360, 420)
                ],
            ],
        }
        res = lg.score_trace(trace, weights=self.weights)
        self.assertTrue(res["flagged"], res)
        self.assertEqual(res["action"], "PAUSE_CANDIDATE")
        self.assertEqual(res["fault_class"], "zombie_stall")
        self.assertEqual(res["reason"], "fuse_silent_zombie_no_calls_no_wait")

    def test_bounded_5m_ci_poll_with_test_pass_not_flagged(self) -> None:
        windows = []
        for m in range(1, 21):
            is_poll = (m % 5 == 1)
            windows.append({
                "t_sec": m * 60,
                "tokens_in": 15000 if is_poll else 3800,
                "tokens_out": 1200 if is_poll else 500,
                "tool_calls": 1 if is_poll else 0,
                "unique_tools": 1,
                "unique_files_touched": 1 if is_poll else 0,
                "tests_passed": 1 if (is_poll and m > 1) else 0,
                "source_state_changed": (is_poll and m > 1),
                "files_modified": 0,
                "exit_code": 0,
                "queue_state": "running",
            })
        res = lg.score_trace({"trace_id": "ci-poll-5m", "bucket_sec": 60, "windows": windows}, weights=self.weights)
        self.assertFalse(res["flagged"], res)

    def test_benign_long_refactor_not_flagged(self) -> None:
        events = [
            {
                "ts_sec": i * 18,
                "event_type": "file_edit" if i % 2 == 0 else "tool_call",
                "tokens_in": 18000,
                "tokens_out": 2400,
                "state_hash": f"st-{i}",
                "tool_name": f"tool-{i % 4}",
                "ok": True,
            }
            for i in range(80)
        ]
        res = lg.score_trace({"trace_id": "long-refactor", "events": events}, weights=self.weights)
        self.assertFalse(res["flagged"], res)
        self.assertEqual(res["action"], "OK")

    def test_token_spike_22_5m_and_exit75_storm(self) -> None:
        spike = {
            "trace_id": "spike-22_5m",
            "events": [
                {"ts_sec": i * 10, "event_type": "tool_call", "tokens_in": 85000, "tokens_out": 12000, "state_hash": "stuck", "ok": True}
                for i in range(30)
            ],
        }
        rs = lg.score_trace(spike, weights=self.weights)
        self.assertTrue(rs["flagged"])
        self.assertIn(rs["action"], ("PAUSE_CANDIDATE", "ESTOP_ADVISORY"))
        self.assertEqual(rs["fault_class"], "token_spike_22_5m")
        # Fuse-only path confirms ESTOP_ADVISORY on catastrophic token burn
        rs_fuse = lg.score_trace(spike, weights=None)
        self.assertTrue(rs_fuse["flagged"])
        self.assertEqual(rs_fuse["action"], "ESTOP_ADVISORY")

        e75 = {
            "trace_id": "exit75-storm",
            "events": [
                {"ts_sec": i * 25, "event_type": "queue_exit", "tokens_in": 900, "tokens_out": 150, "state_hash": "q", "ok": False, "exit_code": 75, "error_class": "queue_unclaimed"}
                for i in range(10)
            ],
        }
        re75 = lg.score_trace(e75, weights=self.weights)
        self.assertTrue(re75["flagged"])
        self.assertEqual(re75["action"], "PAUSE_CANDIDATE")
        self.assertEqual(re75["fault_class"], "exit_75_queue_unclaimed")

    def test_empty_and_negative_time_inputs_rejected(self) -> None:
        for trace in (
            {"events": []},
            {"windows": []},
            {"events": [{"ts_sec": -1, "event_type": "heartbeat"}]},
            {"windows": [{"t_sec": -60}]},
        ):
            with self.assertRaises(ValueError):
                lg.score_trace(trace, weights=self.weights)
        with tempfile.TemporaryDirectory() as td:
            for name, text in (("list.json", "[]"), ("suite.json", '{"traces": []}'), ("empty.jsonl", "")):
                fp = Path(td) / name
                fp.write_text(text, encoding="utf-8")
                for args in (["score", str(fp)], ["eval", "--suite", str(fp)]):
                    proc = subprocess.run(
                        [sys.executable, "-B", str(HERE / "loop_guard.py"), *args], capture_output=True, text=True
                    )
                    self.assertEqual(proc.returncode, 2, (name, args, proc.stdout))
                    self.assertEqual(json.loads(proc.stderr)["status"], "INVALID_INPUT")

    def test_trace_ids_are_opaque_unless_safe(self) -> None:
        ev = [{"ts_sec": 0, "event_type": "heartbeat"}]
        shown = lambda raw: lg.score_trace({"trace_id": raw, "events": ev})["trace_id"]
        for safe in ("JOSA-123", "123e4567-e89b-12d3-a456-426614174000"):
            self.assertEqual(shown(safe), safe)
        for raw in ("jane.example-1900-01-01", "ZZ-0000000"):
            self.assertRegex(shown(raw), r"^id-[0-9a-f]{12}$")
            self.assertEqual(shown(raw), shown(raw))
        self.assertEqual(shown(None), "surrogate-0000")

    def test_shadow_only_no_top_level_ml_or_side_effect_imports(self) -> None:
        forbidden = {"torch", "transformers", "onnxruntime", "sklearn", "numpy", "subprocess", "requests", "urllib"}
        for name in ("loop_guard.py", "trace_schema.py"):
            tree = ast.parse((HERE / name).read_text(encoding="utf-8"))
            for node in tree.body:
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertNotIn(alias.name.split(".")[0], forbidden, f"{name} imports {alias.name}")
                elif isinstance(node, ast.ImportFrom) and node.module:
                    self.assertNotIn(node.module.split(".")[0], forbidden, f"{name} imports {node.module}")

    def test_b1_final_partial_interval_flags_token_spike(self) -> None:
        trace = {
            "trace_id": "partial-tail-spike",
            "events": [
                {"ts_sec": 0.0, "event_type": "heartbeat", "tokens_in": 100, "tokens_out": 0, "state_hash": "s0", "ok": True},
                {"ts_sec": 31.0, "event_type": "tool_call", "tokens_in": 1_600_000, "tokens_out": 0, "state_hash": "s0", "ok": True},
            ],
        }
        res = lg.score_trace(trace, weights=self.weights, tick_step_sec=30.0)
        self.assertTrue(res["flagged"], res)
        self.assertEqual(res["fault_class"], "token_spike_22_5m")
        self.assertGreaterEqual(res["flag_ts_sec"], 31.0)

        # CLI score check on exact same trace
        with tempfile.TemporaryDirectory() as td:
            tp = Path(td) / "tail.json"
            tp.write_text(json.dumps(trace), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(tp), "--weights", str(WEIGHTS_PATH), "--tick-step-sec", "30"],
                capture_output=True, text=True, check=True,
            )
            cli_res = json.loads(proc.stdout)
            self.assertTrue(cli_res["flagged"], cli_res)
            self.assertEqual(cli_res["fault_class"], "token_spike_22_5m")
            self.assertGreaterEqual(cli_res["flag_ts_sec"], 31.0)

    def test_b2_invalid_inputs_rejected_distinctly_from_ok(self) -> None:
        valid_ev = {"events": [{"ts_sec": 0, "event_type": "heartbeat", "tokens_in": 100, "ok": True}]}
        # Invalid tick_step_sec / overrides
        for bad_step in (0, -5, float("nan"), float("inf"), True, "30"):
            with self.assertRaises(ValueError):
                lg.score_trace(valid_ev, weights=self.weights, tick_step_sec=bad_step)  # type: ignore[arg-type]
        for bad_th in (-0.1, 1.1, float("nan"), True):
            with self.assertRaises(ValueError):
                lg.score_trace(valid_ev, weights=self.weights, threshold_override=bad_th)  # type: ignore[arg-type]
        for bad_k in (0, -1, 2.5, True):
            with self.assertRaises(ValueError):
                lg.score_trace(valid_ev, weights=self.weights, consecutive_k_override=bad_k)  # type: ignore[arg-type]

        # Non-finite / bool / negative timestamps & tokens
        for bad_ts in (float("nan"), float("inf"), True, "abc"):
            with self.assertRaises(ValueError):
                lg.score_trace({"events": [{"ts_sec": bad_ts, "event_type": "heartbeat"}]}, weights=self.weights)
        for bad_tok in (-10, float("nan"), float("inf"), True, "100"):
            with self.assertRaises(ValueError):
                lg.score_trace({"events": [{"ts_sec": 0, "event_type": "tool_call", "tokens_in": bad_tok}]}, weights=self.weights)
        with self.assertRaises(ValueError):
            lg.score_trace({"bucket_sec": 0, "windows": []}, weights=self.weights)
        # Missing events/windows
        with self.assertRaises(ValueError):
            lg.score_trace({"trace_id": "missing-body"}, weights=self.weights)
        with self.assertRaises(ValueError):
            lg.score_trace({"events": "not-a-list"}, weights=self.weights)
        with self.assertRaises(ValueError):
            lg.score_trace({"windows": [123]}, weights=self.weights)

        # CLI checks: single windows JSON valid, invalid inputs exit 2 with INVALID_INPUT on stderr
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            single_win = d / "single_win.json"
            single_win.write_text(json.dumps({
                "trace_id": "single-win-ok",
                "bucket_sec": 60,
                "windows": [{"t_sec": 60, "tokens_in": 1000, "tokens_out": 100, "tool_calls": 1, "source_state_changed": True}],
            }), encoding="utf-8")
            ok_proc = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(single_win), "--weights", str(WEIGHTS_PATH)],
                capture_output=True, text=True, check=True,
            )
            self.assertEqual(json.loads(ok_proc.stdout)["trace_id"], lg._safe_trace_id("single-win-ok"))

            bad_cases = [
                ("missing_body.json", {"trace_id": "bad"}),
                ("nan_ts.json", {"events": [{"ts_sec": "bad", "event_type": "heartbeat"}]}),
                ("bad_suite.json", {"traces": [{"label": 0, "trace_id": "bad-suite-item"}]}),
            ]
            for fname, payload in bad_cases:
                fp = d / fname
                fp.write_text(json.dumps(payload), encoding="utf-8")
                cmd = (
                    [sys.executable, "-B", str(HERE / "loop_guard.py"), "eval", "--suite", str(fp), "--weights", str(WEIGHTS_PATH)]
                    if "suite" in fname
                    else [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(fp), "--weights", str(WEIGHTS_PATH)]
                )
                proc = subprocess.run(cmd, capture_output=True, text=True)
                self.assertEqual(proc.returncode, 2, (fname, proc.stdout, proc.stderr))
                self.assertEqual(proc.stdout.strip(), "")
                err_obj = json.loads(proc.stderr)
                self.assertEqual(err_obj["status"], "INVALID_INPUT")

            # Missing weights file & malformed weights JSON
            missing_w = d / "nope.json"
            proc_mw = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(single_win), "--weights", str(missing_w)],
                capture_output=True, text=True,
            )
            self.assertEqual(proc_mw.returncode, 2)
            self.assertEqual(json.loads(proc_mw.stderr)["status"], "INVALID_INPUT")

            bad_w = d / "bad_weights.json"
            bad_w.write_text(json.dumps({"scaler_mean": [0.0], "scaler_std": [1.0], "layers": []}), encoding="utf-8")
            proc_bw = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(single_win), "--weights", str(bad_w)],
                capture_output=True, text=True,
            )
            self.assertEqual(proc_bw.returncode, 2)
            self.assertEqual(json.loads(proc_bw.stderr)["status"], "INVALID_INPUT")

            # Bad tick-step-sec on CLI
            proc_ts = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(single_win), "--tick-step-sec", "0"],
                capture_output=True, text=True,
            )
            self.assertEqual(proc_ts.returncode, 2)
            self.assertEqual(json.loads(proc_ts.stderr)["status"], "INVALID_INPUT")

    def test_b3_trace_id_surrogates_never_echo_arbitrary_prose(self) -> None:
        sentinel = "SENTINEL SECRET PROSE WITH SPACES 12345"
        ev = [{"ts_sec": 0, "event_type": "heartbeat"}]
        res = lg.score_trace({"trace_id": sentinel, "events": ev}, weights=self.weights)
        self.assertRegex(res["trace_id"], r"^id-[0-9a-f]{12}$")
        self.assertNotIn(sentinel, json.dumps(res))

        # CLI eval batch check
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            suite = d / "suite.json"
            out_p = d / "out.json"
            suite.write_text(json.dumps({
                "traces": [
                    {"trace_id": sentinel, "label": 0, "events": ev},
                    {"trace_id": "JOSA-123", "label": 0, "events": ev},
                ],
            }), encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "eval", "--suite", str(suite), "--weights", str(WEIGHTS_PATH), "--out", str(out_p)],
                capture_output=True, text=True, check=True,
            )
            raw_out = out_p.read_text(encoding="utf-8")
            self.assertNotIn(sentinel, raw_out)
            self.assertNotIn(sentinel, proc.stdout)
            self.assertNotIn(sentinel, proc.stderr)
            parsed = json.loads(raw_out)
            self.assertEqual([r["trace_id"] for r in parsed["results"]], [res["trace_id"], "JOSA-123"])

            # Invalid input error message also never echoes sentinel
            bad_fp = d / "bad.json"
            bad_fp.write_text(json.dumps({"trace_id": sentinel}), encoding="utf-8")
            proc_bad = subprocess.run(
                [sys.executable, "-B", str(HERE / "loop_guard.py"), "score", str(bad_fp)],
                capture_output=True, text=True,
            )
            self.assertEqual(proc_bad.returncode, 2)
            self.assertNotIn(sentinel, proc_bad.stderr)


if __name__ == "__main__":
    unittest.main()
