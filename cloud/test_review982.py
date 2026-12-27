"""review982.doc: a missing spend note is allowed only where asked, and only on a 404."""
import importlib.util
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path

ORG = "org"
ANSWER = {}


def load():
    names = {
        "tools": {}, "tools.mcp": {},
        "tools.mcp.manager": {"discover_mcp_tools": lambda servers: None},
        "tools.registry": {"registry": types.SimpleNamespace(
            dispatch=lambda op, kw: {"result": ANSWER["value"]})},
        "paperclip_reports771": {"ORG": ORG, "JOSH": "josh", "IDENTIFIER": None},
    }
    for name, values in names.items():
        module = types.ModuleType(name)
        module.__dict__.update(values)
        sys.modules[name] = module
    spec = importlib.util.spec_from_file_location(
        "review982", Path(__file__).with_name("review982.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


review = load()
GOOD = {"key": "k", "companyId": ORG, "latestRevisionId": "r", "body": "b"}


class DocTests(unittest.TestCase):
    def ask(self, value, **kw):
        ANSWER["value"] = value
        return review.doc("JOSA-770", "k", **kw)

    def test_found(self):
        self.assertEqual(self.ask(GOOD, missing_ok=True), GOOD)

    def test_missing_only_where_allowed(self):
        self.assertIsNone(self.ask({"status": 404}, missing_ok=True))
        with self.assertRaises(ValueError):
            self.ask({"status": 404})

    def test_other_failures_still_stop(self):
        for bad in ({"status": 500}, {"status": 403}, [], None,
                    dict(GOOD, companyId="other"), dict(GOOD, latestRevisionId=None)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.ask(bad, missing_ok=True)


class ScorecardLineTests(unittest.TestCase):
    def test_valid_and_invalid_scorecard_lines(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "scorecard.json"
            self.assertIsNone(review.scorecard_line(p))
            line = "Estate score: 90.2/100 (+1.4) | Confidence 96% | Vetoes: 0 P0, 0 P1, 0 P2"
            p.write_text(json.dumps({"sundayReviewLine": line}), encoding="utf-8")
            self.assertEqual(review.scorecard_line(p), line)
            for bad in (
                "{not-json",
                json.dumps({"sundayReviewLine": "x" * 79}),
                json.dumps({"sundayReviewLine": "line1\nline2"}),
                json.dumps({"sundayReviewLine": "   "}),
                json.dumps({"sundayReviewLine": 123}),
                json.dumps({}),
            ):
                with self.subTest(bad=bad):
                    p.write_text(bad, encoding="utf-8")
                    self.assertIsNone(review.scorecard_line(p))


class HardeningTests(unittest.TestCase):
    def test_protected_topic_regex(self):
        for protected in (
            "- **Patient filter.** Keep PHI and UMRN redacted.",
            "- **Token handling.** Rotate OAuth keys safely.",
            "- **WA Health mail.** Draft-only until sign-off.",
            "- **Rollback plan.** Restore from encrypted backup.",
            "- **Guard proxy.** Fail-closed on ESTOP.",
            "- **Budget cap.** Stop before spending past quota.",
            "- **1Password vault.** Never echo passphrase.",
            "- **SSH access.** Pin host key over Tailscale.",
        ):
            with self.subTest(line=protected):
                self.assertIsNotNone(review.PROTECTED_TOPIC_RE.search(protected))
        self.assertIsNone(review.PROTECTED_TOPIC_RE.search("- **Short headings.** Use concise titles."))

    def test_failed_job_statuses_include_blocked_config(self):
        self.assertIn("blocked_config", review.FAILED_JOB_STATUSES)
        self.assertIn("delivery_failed", review.FAILED_JOB_STATUSES)

    def test_parse_spend_total(self):
        cases = [
            ("", None),
            ("# Spend meter\n\nNo verified spend total available.\n", None),
            ("# Spend meter\n\nPartial month-to-date total **AUD 12.34**. Month-end forecast **AUD 20.00 / AUD 60.00**.\n", "12.34"),
            ("# Spend meter\n\nMonth to date **AUD 45.67**. Month-end forecast **AUD 50.00 / AUD 60.00**.\n", "45.67"),
            ("# Spend meter\n\ntotal **AUD 8.90**\n", "8.90"),
            ("# Spend meter\n\nTotal: AUD 12\n", "12"),
            ("<!-- spend-reading {\"v\":1,\"aud\":19.5,\"cap_aud\":60} -->\n", "19.50"),
            ("<!-- spend-reading {\"v\":1,\"aud\":0,\"cap_aud\":60} -->\n", "0.00"),
            ("<!-- spend-reading {\"v\":1,\"aud\":null,\"cap_aud\":60} -->\nNo total.", None),
            ("Month-end forecast for measured spend **AUD 20.00 / AUD 60.00**.", None),
        ]
        for body, expected in cases:
            with self.subTest(body=body):
                self.assertEqual(review.parse_spend_total(body), expected)

    def test_fit_page_truncates_instead_of_overflowing(self):
        lines = [
            "Sunday review | 10 minutes | 2026-12-27 Perth",
            "Estate score: 90/100 | Confidence 95%",
            "Changed in seven days: " + "very-long-topic " * 40,
            "What broke: 1 latest Cloud job errors; 2 blocked tasks.",
            "Cost: AUD 12.34 / AUD 60 cap.",
            "Decisions waiting: 12. " + ", ".join(f"JOSA-{i}" for i in range(100, 140)),
        ]
        fitted = review.fit_page(lines, 24, drop_index=1)
        self.assertLessEqual(review._page_height(fitted), 24)
        self.assertEqual(fitted[0], lines[0])
        self.assertNotIn(lines[1], fitted)

    def test_list_documents_pagination(self):
        orig_call = review.call
        try:
            calls = []
            pages = {
                None: {"documents": [{"key": "a"}], "nextCursor": "c1"},
                "c1": {"documents": [{"key": "b"}], "nextCursor": None},
            }
            def fake_call(op, **kw):
                calls.append((op, kw))
                return pages[kw.get("cursor")]
            review.call = fake_call
            self.assertEqual(review.list_documents("JOSA-839"), [{"key": "a"}, {"key": "b"}])
            self.assertEqual(len(calls), 2)

            # Loop detection on repeated cursor.
            review.call = lambda op, **kw: {"documents": [{"key": "a"}], "nextCursor": "same"}
            with self.assertRaises(ValueError):
                review.list_documents("JOSA-839")

            # List-style response ignores duplicate pages safely.
            review.call = lambda op, **kw: [{"key": f"k{i}"} for i in range(100)]
            docs = review.list_documents("JOSA-839")
            self.assertEqual(len(docs), 100)
        finally:
            review.call = orig_call

    def test_beat_anchored_and_preserves_retired_codex_rows(self):
        orig_doc, orig_update = review.doc, review.update
        try:
            saved = {}
            codex_row = "| Codex f03cd94b7614f305 | old | Mon | Keep exact text | — | KEEP |"
            body = "\n".join([
                "# Schedule directory",
                "| Owner | Job | Schedule | State | Last | Note |",
                "| --- | --- | --- | --- | --- | --- |",
                "| Hermes Cloud | cloud-sunday-review | Sun 10:00 Perth | old | 2026-01-01 10:00 | — |",
                codex_row,
                "",
                "## Second table",
                "| A | B |",
                "|---|---|",
                "| Hermes Cloud | cloud-sunday-review | leave-alone | x | y | z |",
            ]) + "\n"
            review.doc = lambda issue, key, missing_ok=False: {"body": body, "title": "Agents", "latestRevisionId": "r1", "lockedAt": None}
            review.update = lambda issue, key, d, new_body, title: saved.update({"body": new_body})
            review.beat(review.weekly, "Daily brief verified")
            out = saved["body"]
            self.assertIn(codex_row, out)
            self.assertIn("leave-alone", out)
            self.assertEqual(out.count("Daily brief verified"), 1)
            self.assertNotIn("2026-01-01 10:00", out)
        finally:
            review.doc, review.update = orig_doc, orig_update

    def test_cmd_includes_sanitized_stderr_tail(self):
        with self.assertRaises(RuntimeError) as ctx:
            review.cmd(
                sys.executable, "-c",
                "import sys; sys.stderr.write('boom https://secret@example.com/repo'); sys.exit(2)",
            )
        msg = str(ctx.exception)
        self.assertIn("exit 2", msg)
        self.assertIn("https://***@example.com/repo", msg)
        self.assertNotIn("secret@", msg)


if __name__ == "__main__":
    unittest.main()
