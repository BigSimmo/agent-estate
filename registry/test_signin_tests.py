import contextlib
import datetime
import io
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import census
import signin_tests

NOW = datetime.datetime(2026, 12, 27, 2, 40, tzinfo=datetime.timezone.utc)
KNOWN = {"mail": "whoami", "files": "whoami", "pc-only": "list"}
LAST = {"version": 1, "readAt": "2026-12-20T02:40:00Z", "connectors": [
    {"id": "files", "result": "worked", "lastWorkedAt": "2026-12-20T02:40:00Z"}, {"id": "gone", "result": "worked", "lastWorkedAt": "2026-12-20T02:40:00Z"}]}


class SigninTests(unittest.TestCase):
    def test_rows_cover_every_known_connector_and_carry_the_last_working_time(self):
        data = signin_tests.payload({"mail": "worked", "files": "failed"}, LAST, KNOWN, NOW)
        self.assertEqual(data["connectors"], [
            {"id": "files", "result": "failed", "lastWorkedAt": "2026-12-20T02:40:00Z", "untestedSince": None},
            {"id": "mail", "result": "worked", "lastWorkedAt": "2026-12-27T02:40:00Z", "untestedSince": None},
            {"id": "pc-only", "result": "could not test", "lastWorkedAt": None, "untestedSince": "2026-12-27T02:40:00Z"}])
        self.assertEqual(census.read(signin_tests.render(data)), data)

    def test_a_refused_connector_stays_failed_until_it_works(self):
        def after(results, previous, days):
            return signin_tests.payload(results, previous, KNOWN, NOW + datetime.timedelta(days=days))

        def row(data, name="files"):
            return next(item for item in data["connectors"] if item["id"] == name)
        refused = after({"files": "failed"}, LAST, 0)
        untested = after({"mail": "worked"}, refused, 7)
        self.assertEqual(row(untested), {"id": "files", "result": "failed", "lastWorkedAt": "2026-12-20T02:40:00Z", "untestedSince": None})
        self.assertEqual(row(after({"files": "worked"}, untested, 14))["result"], "worked")

    def test_untested_since_marks_the_first_untested_run_and_clears(self):
        def since(data):
            return next(item["untestedSince"] for item in data["connectors"] if item["id"] == "files")
        first = signin_tests.payload({"mail": "worked"}, LAST, KNOWN, NOW)
        second = signin_tests.payload({"mail": "worked"}, first, KNOWN, NOW + datetime.timedelta(days=7))
        self.assertEqual((since(first), since(second)), ("2026-12-27T02:40:00Z", "2026-12-27T02:40:00Z"))
        self.assertIsNone(since(signin_tests.payload({"files": "worked"}, second, KNOWN, NOW + datetime.timedelta(days=14))))

    def test_build_needs_the_last_document_or_an_explicit_first_run(self):
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            signin_tests.main(["build", "--results", "results.json"])

    def test_bad_results_are_refused(self):
        for bad in ({"unknown": "worked"}, {"mail": "fine"}, {}, {"mail": "could not test"}, ["mail"]):
            with self.assertRaises(ValueError, msg=bad):
                signin_tests.payload(bad, None, KNOWN, NOW)

    def test_registry_names_connectors_to_test(self):
        self.assertIn("notion", signin_tests.connectors())


if __name__ == "__main__":
    unittest.main()
