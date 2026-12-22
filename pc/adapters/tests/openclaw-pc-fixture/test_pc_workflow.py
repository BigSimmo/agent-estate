import unittest
from pc_workflow import branch_slug

class BranchSlugTests(unittest.TestCase):
    def test_simple_title(self):
        self.assertEqual(branch_slug("Repair PC Tools"), "repair-pc-tools")

    def test_runs_of_symbols_collapse(self):
        self.assertEqual(branch_slug("Fix: PC / Tools!!  now"), "fix-pc-tools-now")

    def test_trims_edges(self):
        self.assertEqual(branch_slug("  --Hello, World!--  "), "hello-world")

    def test_non_ascii_is_separator(self):
        self.assertEqual(branch_slug("café über 2"), "caf-ber-2")

    def test_fallback_to_task(self):
        for value in ("", "   ", "!!!", "日本語"):
            self.assertEqual(branch_slug(value), "task")
