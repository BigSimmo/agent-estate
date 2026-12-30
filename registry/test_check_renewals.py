"""Tests for registry/check_renewals.py and its weekly.sh wiring."""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import check_renewals  # noqa: E402

SCRIPT = HERE / "check_renewals.py"
WEEKLY = HERE / "weekly.sh"


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")


class CheckRenewalsTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        for cat in ("connections", "credentials", "renewals"):
            (self.tmp / cat).mkdir()

    def test_classifies_overdue_due_today_due_soon_ok_and_skips_retired_and_missing(self):
        write_json(self.tmp / "connections" / "old-conn.json", {"name": "old", "owner": "alice", "renewOn": "2026-12-20"})
        write_json(self.tmp / "connections" / "today-conn.json", {"name": "today", "owner": "alice", "renewOn": "2026-12-30"})
        write_json(self.tmp / "connections" / "soon-conn.json", {"name": "soon", "owner": "bob", "renewOn": "2027-01-13"})
        write_json(self.tmp / "connections" / "later-conn.json", {"name": "later", "owner": "bob", "renewOn": "2027-01-14"})
        write_json(self.tmp / "connections" / "retired-conn.json", {"name": "ret", "owner": "bob", "renewOn": "2025-01-01", "retired": True})
        write_json(self.tmp / "credentials" / "cred-1.json", {"name": "Secret API Key label", "owner": "ops", "renewOn": "2026-12-29"})
        write_json(self.tmp / "credentials" / "cred-bad.json", {"name": "Bad date", "owner": "ops", "renewOn": "not-a-date"})
        write_json(self.tmp / "renewals" / "plan-1.json", {"name": "Sub", "owner": "josh", "expiresOn": "2026-12-29"})
        write_json(self.tmp / "renewals" / "plan-2.json", {"name": "Sub with renewOn", "owner": "josh", "renewOn": "2027-01-02"})

        report = check_renewals.check_renewals(root=self.tmp, as_of=date(2026, 12, 30), warn_days=14)
        self.assertEqual(report["counts"]["overdue"], 2)
        self.assertEqual(report["counts"]["due_today"], 1)
        self.assertEqual(report["counts"]["due_soon"], 2)
        self.assertEqual(report["counts"]["ok"], 1)
        self.assertEqual(report["counts"]["no_renew_on"], 1)
        self.assertEqual(report["counts"]["skipped_retired"], 1)
        self.assertEqual(report["counts"]["invalid_renew_on"], 1)
        self.assertEqual([e["id"] for e in report["overdue"]], ["old-conn", "cred-1"])
        self.assertNotIn("name", report["overdue"][1])

        md = check_renewals.render_markdown(report)
        self.assertIn("Overdue: **2**", md)
        self.assertIn("`old-conn`", md)
        self.assertIn("Overdue credentials (aggregate count only: 1)", md)
        self.assertNotIn("Secret API Key label", md)
        self.assertNotIn("cred-1", md)

    def test_cli_fail_on_overdue_exit_codes_and_repo_root_detection(self):
        repo_root = self.tmp / "repo"
        write_json(repo_root / "registry" / "connections" / "expired.json", {"owner": "ops", "renewOn": "2026-12-01"})

        fail_run = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--root", str(repo_root), "--as-of", "2026-12-30", "--format", "json", "--fail-on-overdue"],
            capture_output=True, text=True,
        )
        self.assertEqual(fail_run.returncode, 1)
        self.assertEqual(json.loads(fail_run.stdout)["counts"]["overdue"], 1)

        ok_run = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--root", str(repo_root), "--as-of", "2026-11-30", "--format", "markdown", "--fail-on-overdue"],
            capture_output=True, text=True,
        )
        self.assertEqual(ok_run.returncode, 0)
        self.assertIn("Overdue: **0**", ok_run.stdout)

    def test_weekly_sh_writes_renewals_outputs_and_honours_fail_env(self):
        bash = shutil.which("bash")
        if not bash:
            self.skipTest("bash not available")
        out = self.tmp / "weekly-out"
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        fake_py = bin_dir / "python3"
        # Delegate check_renewals.py calls to the real python; stub all other weekly scripts to exit 0 cleanly.
        fake_py.write_text(
            f"""#!/usr/bin/env bash
if [[ "$*" == *"check_renewals.py"* ]]; then
  exec "{sys.executable}" "$@"
fi
if [[ "$*" == *"import json,sys"* ]]; then
  exec "{sys.executable}" "$@"
fi
exit 0
""",
            encoding="utf-8",
        )
        fake_py.chmod(0o755)
        fake_git = bin_dir / "git"
        fake_git.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        fake_git.chmod(0o755)

        env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}"}
        env.pop("FAIL_ON_OVERDUE_RENEWALS", None)
        soft = subprocess.run([bash, str(WEEKLY), str(out)], env=env, capture_output=True, text=True)
        self.assertEqual(soft.returncode, 0, soft.stderr)
        self.assertTrue((out / "renewals_overdue.json").is_file())
        self.assertTrue((out / "renewals_overdue.md").is_file())
        summary = (out / "summary.txt").read_text(encoding="utf-8")
        self.assertIn("renewals_overdue: exit ", summary)
        self.assertIn("renewals_overdue_count: ", summary)

        data = json.loads((out / "renewals_overdue.json").read_text(encoding="utf-8"))
        if data["counts"]["overdue"] > 0:
            strict = subprocess.run(
                [bash, str(WEEKLY), str(out)],
                env={**env, "FAIL_ON_OVERDUE_RENEWALS": "1"},
                capture_output=True, text=True,
            )
            self.assertEqual(strict.returncode, 1)


if __name__ == "__main__":
    unittest.main()
