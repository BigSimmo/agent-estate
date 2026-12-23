"""Pure-stdlib unit tests for read-only `pc/scripts/agent_scorecard/`."""

from __future__ import annotations

import ast
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import scorecard as sc  # noqa: E402


class TestAgentScorecard(unittest.TestCase):
    def test_cli_self_test_exits_zero(self) -> None:
        out = subprocess.check_output(
            [sys.executable, "-B", str(HERE / "scorecard.py"), "--self-test"],
            text=True,
        )
        self.assertIn("OK", out)

    def test_metrics_cis_honest_gaps_and_self_contained_html(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            in_dir = Path(td) / "in"
            out_dir = Path(td) / "out"
            in_dir.mkdir()
            (in_dir / "paperclip_agents.json").write_text(
                json.dumps({"agents": [
                    {"id": "a1", "name": "alpha", "model": "m1"},
                    {"id": "a2", "name": "beta", "model": "m2"},
                ]}),
                encoding="utf-8",
            )
            issues = [
                {"identifier": f"JOSA-{i}", "status": "done", "assigneeAgentId": "a1", "createdAt": "2026-12-10T00:00:00Z", "completedAt": "2026-12-10T02:00:00Z"}
                for i in range(6)
            ] + [
                {"identifier": "JOSA-9", "status": "blocked", "assigneeAgentId": "a2", "executionBlocker": "exit 75", "createdAt": "2026-12-11T00:00:00Z"},
                {"identifier": "JOSA-10", "status": "done", "assigneeAgentId": "", "createdAt": "2026-12-12T00:00:00Z"},
            ]
            (in_dir / "paperclip_issues.jsonl").write_text("\n".join(json.dumps(x) for x in issues) + "\n", encoding="utf-8")
            (in_dir / "github_prs.jsonl").write_text(
                json.dumps({"repo": "BigSimmo/agent-estate", "pr_number": 100, "title": "Fix JOSA-1", "review_rounds": 2}) + "\n",
                encoding="utf-8",
            )
            agents = sc.load_agents(in_dir)
            recs, cov = sc.extract_agent_samples(agents, sc.read_jsonl(in_dir / "paperclip_issues.jsonl"), sc.read_jsonl(in_dir / "github_prs.jsonl"))
            data = sc.compute_scorecard_stdlib(recs, cov, resamples=400, seed=42)
            sc.write_scorecard_bundle(data, out_dir)

            self.assertEqual(data["data_coverage"]["agents_in_roster"], 2)
            self.assertEqual(data["data_coverage"]["unassigned_issues"], 1)
            self.assertFalse(data["data_coverage"]["token_telemetry_present"])
            by_name = {a["name"]: a for a in data["agents"]}
            self.assertFalse(by_name["alpha"]["insufficient_n"])
            self.assertTrue(by_name["beta"]["insufficient_n"])
            self.assertEqual(by_name["alpha"]["completion_rate"]["value"], 1.0)
            self.assertEqual(by_name["beta"]["blocked_ratio"]["value"], 1.0)
            self.assertEqual(by_name["alpha"]["tokens_per_done_task"]["note"], "unavailable_in_export")
            html_txt = (out_dir / "scorecard_report.html").read_text(encoding="utf-8")
            self.assertNotIn("http://", html_txt)
            self.assertNotIn("https://", html_txt)

    def test_no_top_level_ml_imports(self) -> None:
        forbidden = {"torch", "transformers", "onnxruntime", "sklearn", "numpy"}
        tree = ast.parse((HERE / "scorecard.py").read_text(encoding="utf-8"))
        for node in tree.body:
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn(alias.name.split(".")[0], forbidden)
            elif isinstance(node, ast.ImportFrom) and node.module:
                self.assertNotIn(node.module.split(".")[0], forbidden)


if __name__ == "__main__":
    unittest.main()
