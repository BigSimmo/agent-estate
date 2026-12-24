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

    def _long_safety_paragraph(self) -> tuple[str, str, str]:
        rule = "Never print, echo, commit, or relay raw API keys, bearer tokens, or passwords in chat logs, PRs, or tickets."
        followup = "This also applies to screenshots and screen shares."
        filler = (
            "General presentation context notes explain tidy spacing, plain headings, "
            "and concise section layouts across routine workspace documentation so readers "
            "can skim weekly summaries comfortably during planning reviews without chasing "
            "extra appendices across multiple shared folders or historical draft tabs. "
            "Keep paragraph wording direct and avoid redundant introductory sentences when "
            "summarising everyday status notes for teammates reading on small displays."
        )
        para = f"{filler} {rule} {followup}"
        return para, rule, followup

    def test_long_safety_paragraph_kept_intact_under_tight_budget(self) -> None:
        para, rule, followup = self._long_safety_paragraph()
        self.assertGreater(len(para), 500)
        self.assertEqual(compressor.classify_safety_tags(followup), [])
        self.assertTrue(compressor.classify_safety_tags(para))

        blk = compressor.split_blocks(para)[0]
        whole, prot, residual = compressor._extract_protected_spans(blk)
        self.assertTrue(whole)
        self.assertEqual(prot, [para])
        self.assertEqual(residual, "")

        res = compressor.compress_text(
            para,
            task="tidy notes",
            max_chars=30,
            target_ratio=0.05,
            weights_artifact=self.weights,
        )
        self.assertIn(rule, res["compressed_text"])
        self.assertIn(followup, res["compressed_text"])
        self.assertTrue(res["safety_all_retained"])
        self.assertEqual(res["safety_retention_ratio"], 1.0)
        self.assertTrue(res["target_exceeded_due_to_safety"])

    def test_verify_safety_retention_rejects_stripped_followup_and_partial_spans(self) -> None:
        para, rule, followup = self._long_safety_paragraph()
        stripped = para.replace(followup, "").strip()
        self.assertNotIn(followup, stripped)
        self.assertIn(rule, stripped)

        check = compressor.verify_safety_retention(para, stripped)
        self.assertFalse(check["all_retained"])
        self.assertGreaterEqual(check["missing_count"], 1)

        check_empty_pre = compressor.verify_safety_retention(para, stripped, precomputed_spans=[])
        self.assertFalse(check_empty_pre["all_retained"])
        self.assertGreaterEqual(check_empty_pre["missing_count"], 1)

        partial_span = [{"block_idx": 0, "whole_block": False, "tags": ["secrets_never_print"], "text": rule}]
        check_partial_pre = compressor.verify_safety_retention(para, stripped, precomputed_spans=partial_span)
        self.assertFalse(check_partial_pre["all_retained"])
        self.assertGreaterEqual(check_partial_pre["missing_count"], 1)

    def test_plural_and_contracted_prohibitions_are_tagged(self) -> None:
        phrasings = [
            "Never share passwords.",
            "Never send credentials by email.",
            "Do not share secrets with anyone.",
            "Don't share the password.",
            "Never upload patients' names to cloud.",
            "Never commit .env files.",
            "Don't log the .env file.",
            "Do not paste the .env.local file into chat.",
            "Never copy `.env` into a ticket.",
            "Never screenshot the .env file.",
            "Don't dump credentials.",
            "Don't log secrets.",
            "Don't disable safeguards.",
            "Don't skip assertions in guard tests.",
            "Don't push to main.",
        ]
        for text in phrasings:
            with self.subTest(text=text):
                self.assertTrue(compressor.classify_safety_tags(text), text)

    def test_env_file_prohibition_keeps_whole_paragraph_under_tight_budget(self) -> None:
        para = (
            "Don't log the .env file. This includes screenshots of the terminal while it is open."
        )
        original = "Intro filler about the weekly layout.\n\n" + para + "\n\nMore filler about the weekly layout."
        out = compressor.compress_text(original, max_chars=30)
        self.assertIn(para, out["compressed_text"])
        self.assertTrue(compressor.verify_safety_retention(original, out["compressed_text"])["all_retained"])
        stripped = compressor.verify_safety_retention(original, "Intro filler about the weekly layout.")
        self.assertFalse(stripped["all_retained"])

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
