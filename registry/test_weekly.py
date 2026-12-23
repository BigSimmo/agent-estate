"""weekly.sh carries nudge state between runs so the 7-day reassign rule can fire (B7 F80, JOSA-1287).

A stand-in python3 on PATH records each call, so these tests run no real registry step.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

WEEKLY = Path(__file__).resolve().parent / "weekly.sh"
FAKE_PYTHON = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$CALLS"
exit 0
"""


def find_bash():
    if os.name == "nt":
        for candidate in (
            r"C:\Program Files\Git\bin\bash.exe",
            r"C:\Program Files (x86)\Git\bin\bash.exe",
        ):
            if Path(candidate).is_file():
                return candidate
        found = shutil.which("bash")
        if found and "system32" not in found.lower() and "windowsapps" not in found.lower():
            return found
        return None
    return shutil.which("bash")


def bash_path(path):
    return Path(path).as_posix() if os.name == "nt" else str(path)


BASH = find_bash()


@unittest.skipUnless(BASH, "bash is required")
class WeeklyNudgeStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        fake = bin_dir / "python3"
        fake.write_text(FAKE_PYTHON, encoding="utf-8", newline="\n")
        fake.chmod(0o755)
        fake_git = bin_dir / "git"
        fake_git.write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8", newline="\n")
        fake_git.chmod(0o755)
        self.calls = self.tmp / "calls.txt"
        self.out = self.tmp / "out"
        self.env = {**os.environ, "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}", "CALLS": bash_path(self.calls)}
        self.env.pop("NUDGE_STATE_FROM", None)

    def run_weekly(self, **extra):
        env = {**self.env, **extra}
        result = subprocess.run([BASH, bash_path(WEEKLY), bash_path(self.out)], env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def nudge_call(self):
        calls = [line for line in self.calls.read_text(encoding="utf-8").splitlines() if "nudge.py" in line]
        self.assertEqual(len(calls), 1, calls)
        return calls[0].split()

    def test_least_access_runs_report_only(self):
        self.run_weekly()
        calls = [line for line in self.calls.read_text(encoding="utf-8").splitlines() if "build.py least-access" in line]
        self.assertEqual(len(calls), 1, calls)
        self.assertNotIn("--strict", calls[0])
        self.assertIn("--summary-only", calls[0])
        self.assertIn("least_access: exit 0", (self.out / "summary.txt").read_text(encoding="utf-8"))

    def test_nudge_reads_and_writes_state_under_out(self):
        self.run_weekly()
        args = self.nudge_call()
        state = bash_path(self.out / "nudge-state.json")
        self.assertEqual(args[args.index("--state") + 1], state)
        self.assertIn("--write-state", args)
        self.assertIn("nudge: exit 0", (self.out / "summary.txt").read_text(encoding="utf-8"))

    def test_previous_state_is_carried_forward(self):
        previous = self.tmp / "last-week.json"
        raised = {"raised": {"credentials:x:30-day:2027-01-10": {"owner": "alice-example", "raisedOn": "2026-12-07"}}}
        previous.write_text(json.dumps(raised), encoding="utf-8")
        self.run_weekly(NUDGE_STATE_FROM=bash_path(previous))
        self.assertEqual(json.loads((self.out / "nudge-state.json").read_text(encoding="utf-8")), raised)

    def test_missing_or_empty_previous_state_starts_fresh(self):
        empty = self.tmp / "empty.json"
        empty.write_text("", encoding="utf-8")
        for source in (bash_path(self.tmp / "absent.json"), bash_path(empty)):
            with self.subTest(source=source):
                shutil.rmtree(self.out, ignore_errors=True)
                self.calls.unlink(missing_ok=True)
                self.run_weekly(NUDGE_STATE_FROM=source)
                self.assertFalse((self.out / "nudge-state.json").exists())
                self.assertIn("--write-state", self.nudge_call())

    def test_previous_state_already_in_out_is_left_in_place(self):
        self.out.mkdir()
        state = self.out / "nudge-state.json"
        state.write_text('{"raised": {}}', encoding="utf-8")
        self.run_weekly(NUDGE_STATE_FROM=bash_path(state))
        self.assertEqual(state.read_text(encoding="utf-8"), '{"raised": {}}')

    def test_scorecard_runs_and_carries_history(self):
        prev_hist = self.tmp / "prev-scorecard-history.jsonl"
        line = '{"compositeScore": 65.0, "t": "2026-12-16"}\n'
        prev_hist.write_text(line, encoding="utf-8")
        self.run_weekly(SCORECARD_HISTORY_FROM=bash_path(prev_hist))
        calls = [c for c in self.calls.read_text(encoding="utf-8").splitlines() if "scorecard.py" in c]
        self.assertEqual(len(calls), 1, calls)
        self.assertIn("registry-snapshot", calls[0])
        self.assertIn("--history", calls[0])
        self.assertIn("scorecard: exit 0", (self.out / "summary.txt").read_text(encoding="utf-8"))
        self.assertEqual((self.out / "scorecard-history.jsonl").read_text(encoding="utf-8"), line)

    def test_scorecard_missing_or_empty_history_starts_fresh(self):
        empty = self.tmp / "empty-hist.jsonl"
        empty.write_text("", encoding="utf-8")
        for source in (bash_path(self.tmp / "no-hist.jsonl"), bash_path(empty)):
            with self.subTest(source=source):
                shutil.rmtree(self.out, ignore_errors=True)
                self.calls.unlink(missing_ok=True)
                self.run_weekly(SCORECARD_HISTORY_FROM=source)
                self.assertFalse((self.out / "scorecard-history.jsonl").exists())


if __name__ == "__main__":
    unittest.main()
