"""python -B -m unittest discover -s pc/scripts/hermes-folder-check -p 'test_*.py'"""
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import hermes_folder_check as check


def git(folder, *args):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false",
                           "-C", str(folder), *args], check=True, capture_output=True, text=True).stdout.strip()


class FolderCheck(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name) / "hermes"
        (self.home / "gateway-service").mkdir(parents=True)
        self.first, self.spare = self.home / "hermes-agent", Path(temp.name) / "hermes-new"
        self.first.mkdir()
        git(self.first, "init", "-q", "-b", "local")
        self.write("hermes_cli/main.py", "v1")
        self.commit("upstream v1")
        self.upstream = git(self.first, "rev-parse", "HEAD")
        for name in check.SAFETY_FILES:
            self.write(name, "fix")
        self.commit("fixes")
        self.fixes = git(self.first, "rev-parse", "HEAD")
        git(self.first, "clone", "-q", str(self.first), str(self.spare))
        self.launcher(f'gwRoot = ResolveGatewayRoot("{self.first}", "{self.spare}", 180, 5)')
        self.running = str(self.first)

    def write(self, name, text):
        path = self.first / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def commit(self, message):
        git(self.first, "add", "-A")
        git(self.first, "commit", "-qm", message)

    def launcher(self, line):
        (self.home / "gateway-service" / "Hermes_Gateway.vbs").write_text(line + "\n")

    def run_check(self):
        with mock.patch.object(check, "running_folder", return_value=self.running):
            return check.check(self.home, self.fixes)

    def test_either_folder_with_the_fixes_is_ok(self):
        self.assertEqual(self.run_check()[0], 0)
        self.running = str(self.spare)
        self.assertEqual(self.run_check()[0], 0)

    def test_old_style_launcher_still_works(self):
        self.launcher(f'env.Item("PYTHONPATH") = "{self.spare};C:\\other"')
        self.assertEqual(self.run_check()[0], 0)

    def test_update_that_merges_keeps_the_fixes(self):
        git(self.first, "checkout", "-qb", "up", self.upstream)
        self.write("hermes_cli/main.py", "v2")
        self.commit("upstream v2")
        git(self.first, "checkout", "-q", "local")
        git(self.first, "merge", "-q", "--no-edit", "up")
        self.assertEqual(self.run_check()[0], 0)

    def test_update_that_resets_is_caught(self):
        git(self.first, "reset", "-q", "--hard", self.upstream)
        code, message, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("running without them now", message)
        self.assertIn("start without them next time", message)

    def test_files_put_back_without_the_history_are_caught(self):
        git(self.first, "reset", "-q", "--soft", self.upstream)
        self.commit("same files, not the fixes")
        self.assertEqual(self.run_check()[0], 1)

    def test_fresh_download_that_never_had_the_fixes_is_caught(self):
        subprocess.run(["git", "-C", str(self.first), "checkout", "-q", "--orphan", "x"], check=True)
        self.commit("copy")
        fresh = self.home / "fresh"
        git(self.first, "clone", "-q", "--single-branch", "--no-local", "-b", "x", str(self.first), str(fresh))
        git(self.first, "checkout", "-q", "local")
        self.running = str(fresh)
        code, message, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("running without them now", message)
        self.assertNotIn("next time", message)

    def test_each_safety_file_edited_or_deleted_is_caught(self):
        for name in check.SAFETY_FILES:
            for damage in (lambda p: p.write_text("off"), lambda p: p.unlink()):
                with self.subTest(name=name):
                    damage(self.first / name)
                    self.assertEqual(self.run_check()[0], 1)
                    git(self.first, "checkout", "-q", "--", ".")

    def test_committed_edit_is_caught(self):
        self.write(check.SAFETY_FILES[0], "off")
        self.commit("gutted")
        self.assertEqual(self.run_check()[0], 1)

    def test_deletion_committed_by_an_update_is_caught(self):
        git(self.first, "rm", "-q", check.SAFETY_FILES[0])
        git(self.first, "commit", "-qm", "upstream drops it")
        self.assertEqual(self.run_check()[0], 1)

    def test_fallback_without_the_fixes_is_caught(self):
        git(self.spare, "reset", "-q", "--hard", self.upstream)
        code, message, _ = self.run_check()
        self.assertEqual(code, 1)
        self.assertIn("fallback copy lacks them", message)

    def test_missing_folders(self):
        self.launcher(f'gwRoot = ResolveGatewayRoot("{self.home / "gone"}", "{self.spare}", 180, 5)')
        self.running = None
        code, _, notes = self.run_check()
        self.assertEqual(code, 0)
        self.assertIn("first-choice folder is missing, so the fallback starts next", notes)
        self.launcher(f'gwRoot = ResolveGatewayRoot("{self.home / "gone"}", "{self.home / "gone2"}", 180, 5)')
        self.assertEqual(self.run_check()[0], 1)

    def test_cannot_tell_is_never_ok(self):
        self.launcher("' gwRoot = ResolveGatewayRoot(\"C:\\a\", \"C:\\b\", 180, 5)")
        self.assertEqual(self.run_check()[0], 2)
        (self.home / "gateway-service" / "Hermes_Gateway.vbs").unlink()
        self.assertEqual(self.run_check()[0], 2)
        self.launcher(f'gwRoot = ResolveGatewayRoot("{self.first}", "{self.spare}", 180, 5)')
        with mock.patch.object(check.subprocess, "run", side_effect=FileNotFoundError):
            self.assertEqual(self.run_check()[0], 2)
        self.running = ""
        self.assertEqual(self.run_check()[0], 2)

    def test_folder_whose_git_data_is_gone_is_not_ok(self):
        (self.first / ".git").rename(self.first / "git-gone")
        self.assertEqual(self.run_check()[0], 2)


if __name__ == "__main__":
    unittest.main()
