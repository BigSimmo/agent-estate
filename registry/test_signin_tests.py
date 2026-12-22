import datetime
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
            {"id": "files", "result": "failed", "lastWorkedAt": "2026-12-20T02:40:00Z"},
            {"id": "mail", "result": "worked", "lastWorkedAt": "2026-12-27T02:40:00Z"},
            {"id": "pc-only", "result": "could not test", "lastWorkedAt": None}])
        self.assertEqual(census.read(signin_tests.render(data)), data)

    def test_bad_results_are_refused(self):
        for bad in ({"unknown": "worked"}, {"mail": "fine"}, {}, {"mail": "could not test"}, ["mail"]):
            with self.assertRaises(ValueError, msg=bad):
                signin_tests.payload(bad, None, KNOWN, NOW)

    def test_registry_names_connectors_to_test(self):
        self.assertIn("notion", signin_tests.connectors())


if __name__ == "__main__":
    unittest.main()
