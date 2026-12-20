import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import fact_check

CONFIG = {"facts": [
    {"id": "brief", "owner": "docs/rhythm.md", "regexes": ["(?i)brief at (\\d{1,2}:\\d{2})"]},
    {"id": "quiet", "owner": "docs/rhythm.md",
     "owner_regexes": ["(?i)contract: (\\d{1,2}:\\d{2}\\s*(?:to|-)\\s*\\d{1,2}:\\d{2})"],
     "regexes": ["(?i)quiet hours (\\d{1,2}:\\d{2}\\s*(?:to|-)\\s*\\d{1,2}:\\d{2})"]},
]}


class FactCheckTests(unittest.TestCase):
    def make(self, files):
        root = Path(tempfile.mkdtemp())
        for rel, text in files.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")
        return root

    def kinds(self, files, config=CONFIG):
        return sorted((f["fact"], f["kind"], f["file"]) for f in fact_check.check(self.make(files), config))

    OWNER = "The brief at 07:30.\nContract: 21:00 to 07:00.\n"

    def test_clean_when_value_matches_and_points_to_owner(self):
        files = {"docs/rhythm.md": self.OWNER, "docs/other.md": "See docs/rhythm.md: brief at 07:30."}
        self.assertEqual(self.kinds(files), [])

    def test_conflict_when_value_differs(self):
        files = {"docs/rhythm.md": self.OWNER, "docs/other.md": "The brief at 08:00. docs/rhythm.md"}
        self.assertEqual(self.kinds(files), [("brief", "conflict", "docs/other.md")])

    def test_unpointed_when_same_value_without_owner_name(self):
        files = {"docs/rhythm.md": self.OWNER, "README.md": "Brief at 07:30."}
        self.assertEqual(self.kinds(files), [("brief", "unpointed", "README.md")])

    def test_range_wording_is_normalised(self):
        files = {"docs/rhythm.md": self.OWNER, "a.md": "Quiet hours 21:00-07:00 (rhythm.md)"}
        self.assertEqual(self.kinds(files), [])
        files["a.md"] = "Quiet hours 22:00 to 07:00 (rhythm.md)"
        self.assertEqual(self.kinds(files), [("quiet", "conflict", "a.md")])

    def test_owner_unresolved(self):
        self.assertEqual(self.kinds({"x.md": "nothing"}),
                         [("brief", "owner-unresolved", "docs/rhythm.md"), ("quiet", "owner-unresolved", "docs/rhythm.md")])

    def test_skips_git_and_node_modules(self):
        files = {"docs/rhythm.md": self.OWNER, "node_modules/p/r.md": "brief at 09:00", ".git/x.md": "brief at 09:00"}
        self.assertEqual(self.kinds(files), [])

    def test_strict_exit_codes(self):
        root = self.make({"docs/rhythm.md": self.OWNER, "o.md": "brief at 09:00"})
        cfg = Path(tempfile.mkdtemp()) / "facts.json"
        cfg.write_text(json.dumps(CONFIG))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(fact_check.main(["--root", str(root), "--config", str(cfg)]), 0)
            self.assertEqual(fact_check.main(["--root", str(root), "--config", str(cfg), "--strict"]), 1)


class RepoConfigTests(unittest.TestCase):
    def test_real_config_has_no_conflicts_or_unresolved_owners(self):
        here = Path(fact_check.__file__).resolve().parent
        config = json.loads((here / "facts.json").read_text(encoding="utf-8"))
        bad = [f for f in fact_check.check(here.parent, config) if f["kind"] in ("conflict", "owner-unresolved")]
        self.assertEqual(bad, [])


if __name__ == "__main__":
    unittest.main()
