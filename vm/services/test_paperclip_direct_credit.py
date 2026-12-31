import hashlib
import io
import json
from pathlib import Path
import runpy
import tempfile
import unittest

repo = Path(__file__).resolve().parents[2]
sample = runpy.run_path(str(repo / "pc/scripts/codex-credit-sample.py"))["sample"]
vm = runpy.run_path(str(repo / "vm/services/paperclip-direct-credit.py"))
pin = hashlib.sha256(b"account").hexdigest()


def reply(amount):
    return {"accountId": "account", "rateLimitsByLimitId": {"codex": {
        "limitId": "codex", "credits": {"hasCredits": True, "unlimited": False, "balance": amount}}}}


class Tests(unittest.TestCase):
    def test_minimal(self):
        self.assertEqual(sample(reply("2.4"), pin, 100), {"credits": 2.4, "observed": 100})

    def test_pinned(self):
        with self.assertRaises(ValueError):
            sample(reply("3"), "incorrect", 100)

    def test_refuse(self):
        for val in (True, None, "NaN", -3, "Infinity", "0"):
            with self.assertRaises(ValueError):
                sample(reply(val), pin, 100)

    def test_zero(self):
        r = reply("0")
        r["rateLimitsByLimitId"]["codex"]["credits"]["hasCredits"] = False
        self.assertEqual(sample(r, pin, 100)["credits"], 0)

    def test_invalid(self):
        for values in ({"observed": 101}, {"credits": True}, {"credits": -1}, {"extra": 1}):
            with self.assertRaises(ValueError):
                vm["validate"]({"observed": 99, "credits": 1, **values}, 100)

    def test_handoff(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            run = vm["run"]
            wire = json.dumps(sample(reply("2.4"), pin, 100))
            self.assertEqual(run("publish", root, 100, None), 3)
            self.assertEqual(run("receive", root, 102, io.StringIO(wire)), 0)
            with self.assertRaises(ValueError):
                run("receive", root, 103, io.StringIO(wire))
            self.assertEqual(run("publish", root, 250, None), 0)
            out = root / "balance.json"
            self.assertEqual(json.loads(out.read_text()), {"credits": 2.4, "at": "1970-01-01T00:01:40+00:00"})
            self.assertEqual(run("publish", root, 371, None), 3)
            self.assertNotIn("credits", json.loads(out.read_text()))


if __name__ == "__main__":
    unittest.main()
