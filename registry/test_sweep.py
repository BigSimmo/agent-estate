import json
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

import sweep


def put(root, rel, data):
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")
    return path


def snapshot(root):
    return {p.relative_to(root).as_posix(): p.read_bytes() for p in root.rglob("*") if p.is_file()}


class SweepTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        put(self.root, "connections/gmail.json", {"name": "Gmail", "source": "s", "owner": "josh", "expiresOn": "2027-01-01"})
        put(self.root, "connections/mail2.json", {"name": " gmail ", "source": "s", "owner": "unknown", "expiresOn": None})
        put(self.root, "credentials/key.json", {"name": "Key", "source": "s", "owner": "", "expiresOn": None})
        put(self.root, "renewals/card.json", {"name": "Card", "source": "s", "owner": "josh"})
        put(self.root, "renewals/sub.json", {"name": "Sub", "source": "s", "owner": "josh", "expiresOn": "2027-02-02"})
        put(self.root, "agents/a1.json", {"name": "GMAIL", "source": "s"})
        put(self.root, "retired-agents/old.json", {"name": "Old", "source": "s"})
        put(self.root, "views/status.json", {})
        put(self.root, "fixtures/x/y.json", {})
        put(self.root, "incidents/i.md", "x")
        put(self.root, "data-map/m.json", {})
        put(self.root, "build.py", "")
        put(self.root, "test_x.py", "")
        put(self.root, "README.md", "")
        put(self.root, "rules.json", {})
        put(self.root, "notes.txt", "stray")
        put(self.root, "scratch/z.json", {})
        put(self.root, "agents/readme.md", "stray")
        put(self.root, "agents/__pycache__/c.pyc", "")

    def test_report(self):
        report = sweep.sweep(self.root, date(2026, 12, 19))
        self.assertEqual(set(report), {"generatedAt", "counts", "unknownOwner", "duplicateNames", "strayFiles", "missingExpiry"})
        self.assertEqual(report["generatedAt"], "2026-12-19")
        self.assertEqual(report["counts"]["connections"], 2)
        self.assertEqual(report["counts"]["renewals"], 2)
        self.assertEqual(report["counts"]["servers"], 0)
        self.assertEqual(report["unknownOwner"], ["connections:mail2", "credentials:key"])
        self.assertEqual(report["duplicateNames"], [["agents:a1", "connections:gmail", "connections:mail2"]])
        self.assertEqual(report["strayFiles"], ["agents/readme.md", "notes.txt", "scratch/z.json"])
        self.assertEqual(report["missingExpiry"], ["connections:mail2", "renewals:card"])

    def test_read_only(self):
        before = snapshot(self.root)
        sweep.sweep(self.root, date(2026, 12, 19))
        self.assertEqual(snapshot(self.root), before)

    def test_bad_json_tolerated(self):
        put(self.root, "connections/bad.json", "{nope")
        report = sweep.sweep(self.root, date(2026, 12, 19))
        self.assertEqual(report["counts"]["connections"], 2)

    def test_cli(self):
        out = subprocess.run([sys.executable, str(Path(sweep.__file__)), "--root", str(self.root), "--as-of", "2026-12-19"],
                             capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(out)["generatedAt"], "2026-12-19")


if __name__ == "__main__":
    unittest.main()
