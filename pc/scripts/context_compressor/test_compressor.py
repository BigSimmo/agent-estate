"""Unit tests for standalone offline context compressor (#32)."""

from __future__ import annotations

import pathlib
import sys
import unittest

THIS_DIR = pathlib.Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

import compressor  # noqa: E402


class TestContextCompressor(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.weights = compressor.load_weights(THIS_DIR / "compressor_weights.json")

    def test_self_test_passes(self) -> None:
        self.assertEqual(compressor.run_self_test(self.weights), 0)

    def test_hard_lines_retained_with_filler_cut(self) -> None:
        doc = (
            "# Rules\n\n"
            + (
                "Harmless formatting filler note about comfortable margins, agenda headings, and coffee breaks with no constraints whatsoever. "
                * 6
            )
            + "\n\n- **ESTOP:** One stop halts every reachable runner until Josh clears it.\n\n"
            + "- **WA Health:** WA Health mail is strictly Draft-Only (Josh sends); never email WA Health IT/privacy/mail mgmt.\n\n"
            + "- **Git:** Never push `main` directly or force-push shared branches.\n\n"
            + (
                "Another routine prose paragraph explaining weekly document styling preferences and tidy bullet spacing across notes. "
                * 6
            )
        )
        res = compressor.compress_text(doc, task="format notes", target_ratio=0.50, weights_artifact=self.weights)
        self.assertTrue(res["safety_all_retained"])
        self.assertEqual(res["safety_retention_ratio"], 1.0)
        self.assertGreaterEqual(res["compression_pct"], 40.0)
        self.assertIn("ESTOP", res["compressed_text"])
        self.assertIn("Draft-Only", res["compressed_text"])
        self.assertIn("force-push", res["compressed_text"])

    def test_zero_ml_top_level_imports(self) -> None:
        import ast

        tree = ast.parse((THIS_DIR / "compressor.py").read_text(encoding="utf-8"))
        forbidden = {"torch", "transformers", "onnxruntime", "sentence_transformers"}
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    self.assertNotIn(a.name.split(".")[0], forbidden)
            elif isinstance(node, ast.ImportFrom) and node.module:
                self.assertNotIn(node.module.split(".")[0], forbidden)


if __name__ == "__main__":
    unittest.main()
