"""review982.doc: a missing spend note is allowed only where asked, and only on a 404."""
import importlib.util
import sys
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


if __name__ == "__main__":
    unittest.main()
