import json
import subprocess
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from spend_reading import evaluate  # noqa: E402

NOW = datetime(2026, 12, 20, 0, 0, tzinfo=timezone.utc)
BASE = {"v": 1, "month": "2026-12", "aud": 12.34, "cap_aud": 60, "complete": True,
        "as_of": "2026-12-19T23:00:00.000Z"}


def doc(**changes):
    return f"# Spend meter\n\nsummary\n<!-- spend-reading {json.dumps({**BASE, **changes})} -->\n"


def visible(prefix="Month to date", aud="50.00", read_at="2026-12-19T23:00:00.000Z"):
    return (f"# Spend meter · 2026-12-20 Perth\n\n{prefix} **AUD {aud}**. Month-end forecast for measured "
            f"spend **AUD 70.00 / AUD 60.00**.\n\nRead at {read_at}.\n")


class SpendReading(unittest.TestCase):
    def check(self, document, status, reason, now=NOW):
        result = evaluate(document, now)
        self.assertEqual((result["status"], result["reason"]), (status, reason), result)
        return result

    def test_thresholds(self):
        for aud, status, reason in [(0, "ok", "within_cap"), (44.99, "ok", "within_cap"),
                                    (45, "warning", "warning_threshold"), (59.99, "warning", "warning_threshold"),
                                    (60, "over", "cap_reached"), (90, "over", "cap_reached")]:
            self.check(doc(aud=aud), status, reason)

    def test_partial_total_is_a_lower_bound(self):
        self.assertEqual(self.check(doc(complete=False), "unavailable", "incomplete")["aud"], 12.34)
        self.check(doc(complete=False, aud=45), "warning", "warning_threshold")
        self.check(doc(complete=False, aud=61), "over", "cap_reached")

    def test_unknown_amount_is_not_zero(self):
        self.assertIsNone(self.check(doc(aud=None, complete=False), "unavailable", "no_amount")["aud"])

    def test_age_and_month(self):
        as_of = datetime(2026, 12, 19, 23, 0, tzinfo=timezone.utc)
        self.check(doc(), "ok", "within_cap", as_of + timedelta(hours=36))
        self.check(doc(), "unavailable", "stale", as_of + timedelta(hours=36, seconds=1))
        self.check(doc(), "unavailable", "future", as_of - timedelta(hours=1))
        self.check(doc(month="2026-11"), "unavailable", "wrong_month")
        # 16:00 UTC on 31 December is already January in Perth.
        self.check(doc(as_of="2026-12-31T15:00:00Z"), "unavailable", "wrong_month",
                   datetime(2026, 12, 31, 16, 0, tzinfo=timezone.utc))

    def test_malformed_comment_never_falls_back(self):
        for line in ["<!-- spend-reading {oops -->", "<!-- spend-reading {\"v\":1", "<!-- spend-reading  -->",
                     "<!-- spend-reading {\"aud\":NaN} -->", "<!-- spend-reading " + "[" * 100000 + " -->"]:
            self.check(visible() + line + "\n", "unavailable", "bad_json")

    def test_wrong_shapes(self):
        for changes in [{"v": 2}, {"v": True}, {"aud": "12"}, {"aud": True}, {"cap_aud": 0}, {"cap_aud": None},
                        {"complete": "yes"}, {"month": 12}, {"as_of": "yesterday"},
                        {"as_of": "2026-12-19T23:00:00"}, {"aud": 10 ** 400}]:
            self.check(doc(**changes), "unavailable", "bad_reading")
        self.check("<!-- spend-reading [] -->", "unavailable", "bad_reading")
        self.check("<!-- spend-reading {\"v\":1,\"cap_aud\":60} -->", "unavailable", "bad_reading")
        self.check(doc() + doc(), "unavailable", "bad_reading")

    def test_missing(self):
        for document in ["", "nothing here", None, b"bytes", "Spend was AUD 12.00",
                         "No verified spend total available.\n\nRead at 2026-12-19T23:00:00.000Z."]:
            self.check(document, "unavailable", "missing_line")

    def test_visible_fallback(self):
        result = self.check(visible(), "warning", "warning_threshold")
        self.assertEqual((result["source"], result["aud"], result["cap_aud"]), ("visible", 50.0, 60.0))
        self.check(visible(aud="1.00").replace("\n", "\r\n"), "ok", "within_cap")
        self.check(visible("Partial month-to-date total", "1.00"), "unavailable", "incomplete")
        self.check(visible(read_at="2026-12-01T00:00:00Z"), "unavailable", "stale")
        self.check(visible() + visible(), "unavailable", "missing_line")
        self.check(visible().replace("Read at", "Seen at"), "unavailable", "missing_line")

    def test_naive_now_is_a_caller_error(self):
        with self.assertRaises(ValueError):
            evaluate(doc(), datetime(2026, 12, 20))

    def test_reads_the_document_the_meter_writes(self):
        script = ("import {spendPeriod,summarizeSpend,spendDocument} from './paperclip-spend-meter.mjs';"
                  f"const p=spendPeriod({int(NOW.timestamp() * 1000)});"
                  "process.stdout.write(spendDocument(summarizeSpend(p,"
                  "{Railway:{amounts:[{amount:50,currency:'AUD'}]}},null,60)));")
        text = subprocess.run(["node", "--input-type=module", "-e", script], check=True, capture_output=True,
                              encoding="utf-8", cwd=HERE.parents[1] / "vm" / "services").stdout
        result = self.check(text, "warning", "warning_threshold")
        self.assertEqual((result["source"], result["aud"], result["complete"]), ("comment", 50, False))
        older = "\n".join(line for line in text.split("\n") if not line.startswith("<!-- spend-reading"))
        self.assertEqual(self.check(older, "warning", "warning_threshold")["source"], "visible")

    def test_command_line_exits_zero_on_a_missing_file(self):
        done = subprocess.run([sys.executable, str(HERE / "spend_reading.py"), str(HERE / "no-such-file")],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 0)
        self.assertEqual(json.loads(done.stdout)["status"], "unavailable")


if __name__ == "__main__":
    unittest.main()
