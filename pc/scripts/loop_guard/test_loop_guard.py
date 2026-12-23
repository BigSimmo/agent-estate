"""Pure-stdlib unit tests for shadow-mode `pc/scripts/loop_guard/`."""

from __future__ import annotations

import ast
import json
import subprocess
import sys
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

    def test_empty_windows_safe(self) -> None:
        res = lg.score_trace({"trace_id": "empty", "windows": []}, weights=self.weights)
        self.assertFalse(res["flagged"])
        self.assertEqual(res["action"], "OK")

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


if __name__ == "__main__":
    unittest.main()
