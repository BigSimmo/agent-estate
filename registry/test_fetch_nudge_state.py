"""fetch-nudge-state.sh recovers the last usable nudge state instead of silently resetting it (JOSA-1435).

A stand-in gh on PATH serves synthetic runs: FAKE_RUNS lists run ids newest-first, and FAKE_STATE_<id> holds the
nudge-state.json body for a run (absent = that run's artifact has no state file; FAKE_NO_ARTIFACT_<id> = download fails).
"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "fetch-nudge-state.sh"
FAKE_GH = """#!/usr/bin/env bash
if [ "$1 $2" = "run list" ]; then
  [ "${FAKE_LIST_FAIL:-}" = 1 ] && exit 1
  for id in $FAKE_RUNS; do echo "$id"; done
  exit 0
fi
if [ "$1 $2" = "run download" ]; then
  id="$3"
  while [ $# -gt 0 ]; do [ "$1" = "--dir" ] && dir="$2"; shift; done
  v="FAKE_NO_ARTIFACT_$id"; [ -n "${!v:-}" ] && exit 1
  mkdir -p "$dir"
  s="FAKE_STATE_$id"; [ -n "${!s+x}" ] && printf '%s' "${!s}" > "$dir/nudge-state.json"
  exit 0
fi
exit 2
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


@unittest.skipUnless(BASH and shutil.which("jq"), "bash and jq are required")
class FetchNudgeStateTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp)
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        gh = bin_dir / "gh"
        gh.write_text(FAKE_GH, encoding="utf-8", newline="\n")
        gh.chmod(0o755)
        self.gh_env = self.tmp / "github-env"
        self.env = {
            **{k: v for k, v in os.environ.items() if not k.startswith("FAKE_")},
            "PATH": f"{bin_dir}{os.pathsep}{os.environ['PATH']}",
            "GITHUB_REPOSITORY": "example/repo",
            "DEST_DIR": bash_path(self.tmp / "dl"),
            "GITHUB_ENV": bash_path(self.gh_env),
        }

    def run_script(self, **extra):
        return subprocess.run([BASH, bash_path(SCRIPT)], env={**self.env, **extra}, capture_output=True, text=True)

    def chosen(self):
        return self.gh_env.read_text(encoding="utf-8").strip() if self.gh_env.exists() else ""

    def test_uses_newest_run_when_usable(self):
        r = self.run_script(FAKE_RUNS="30 20", FAKE_STATE_30='{"a": 1}', FAKE_STATE_20='{"a": 0}')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.chosen().endswith("/30/nudge-state.json"), self.chosen())

    def test_falls_back_past_runs_without_usable_state(self):
        r = self.run_script(
            FAKE_RUNS="40 30 20 10",
            FAKE_NO_ARTIFACT_40="1",   # download fails
            FAKE_STATE_30="",           # empty file
            FAKE_STATE_20="not json",   # corrupt
            FAKE_STATE_10='{"a": 1}',
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(self.chosen().endswith("/10/nudge-state.json"), self.chosen())

    def test_failed_run_listing_stops_the_job(self):
        r = self.run_script(FAKE_LIST_FAIL="1", FAKE_RUNS="10", FAKE_STATE_10="{}")
        self.assertEqual(r.returncode, 1)
        self.assertIn("::error::", r.stdout)
        self.assertEqual(self.chosen(), "")

    def test_first_run_with_no_history_starts_fresh(self):
        r = self.run_script(FAKE_RUNS="")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.chosen(), "")

    def test_history_exists_but_none_usable_fails_closed(self):
        r = self.run_script(FAKE_RUNS="20 10", FAKE_NO_ARTIFACT_20="1", FAKE_STATE_10="")
        self.assertEqual(r.returncode, 1)
        self.assertIn("::error::", r.stdout)
        self.assertEqual(self.chosen(), "")

    def test_explicit_allow_fresh_overrides_with_warning(self):
        r = self.run_script(FAKE_RUNS="20", FAKE_NO_ARTIFACT_20="1", ALLOW_FRESH_NUDGE_STATE="1")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("::warning::", r.stdout)
        self.assertEqual(self.chosen(), "")


if __name__ == "__main__":
    unittest.main()
