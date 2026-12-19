"""Exercise cutover with synthetic files and a stubbed sidecar restart."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "cutover.sh"
FLAG = b"PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS"
ORIGINAL = (
    b"# Preserve formatting\r\n"
    b"LEASING_TOKEN=fixture-token\n"
    b"private_key=fixture-key\n"
    b"EXTRA_SECRET=fixture-secret\n"
    + FLAG + b"=1\r\n"
    b"END=keep trailing spaces  "
)


DRAINED = (
    '{"ok":true,"sidecarIdle":true,"bootReconciliationPending":false,"inFlightAdmissions":0,'
    '"queued":0,"running":0,"terminalUncollected":0,"activeLeases":0,"unknownRuns":0}'
)


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux command-line tools")
class CutoverTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        etc = root / "etc" / "paperclip"
        etc.mkdir(parents=True)
        self.opt = root / "opt" / "paperclip"
        self.opt.mkdir(parents=True)
        self.env_file = etc / "lease sidecar.env"
        self.env_file.write_bytes(ORIGINAL)
        self.env_file.chmod(0o640)
        self.restart_log = self.opt / "systemctl.log"
        bin_dir = root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "systemctl"
        stub.write_text(
            '#!/bin/bash\nprintf "%s\\n" "$*" >> "$RESTART_LOG"\n'
            'printf "%s\\n" fixture-restart-output >&2\n'
            'exit "${RESTART_EXIT:-0}"\n'
        )
        stub.chmod(0o700)
        curl = bin_dir / "curl"
        curl.write_text(
            '#!/bin/bash\nheader=$(cat)\n'
            '[[ $header == "Authorization: Bearer fixture-token" ]] && printf "auth-ok\\n" >> "$CURL_LOG"\n'
            '[[ ${CURL_EXIT:-0} == 0 ]] || exit "$CURL_EXIT"\n'
            'printf "%s" "$DRAIN_JSON"\n'
        )
        curl.chmod(0o700)
        self.curl_log = self.opt / "curl.log"
        self.env = {
            "PATH": f"{bin_dir}:/usr/bin:/bin:/usr/local/bin",
            "RESTART_LOG": str(self.restart_log),
            "CURL_LOG": str(self.curl_log),
            "CUTOVER_WORKER_TOKEN": "fixture-token",
            "DRAIN_JSON": DRAINED,
        }

    def run_cutover(self, *args, success=True):
        result = subprocess.run(
            ["bash", str(SCRIPT), "--env-file", str(self.env_file), *args],
            capture_output=True,
            text=True,
            cwd=self.opt,
            env=self.env,
            timeout=10,
        )
        for secret in ("fixture-token", "fixture-key", "fixture-secret",
                       "fixture-restart-output"):
            self.assertNotIn(secret, result.stdout + result.stderr)
        if success:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
        return result

    def drill(self):
        return Path(self.run_cutover("drill").stdout.strip())

    def test_drill_copies_and_verifies_without_restart(self):
        backup = self.drill()
        self.assertRegex(str(backup), r"\d{8}T\d{6}")
        self.assertEqual(backup.read_bytes(), ORIGINAL)
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_flip_refuses_without_drill(self):
        result = self.run_cutover("flip", "--drain-ok", success=False)
        self.assertIn("drill", result.stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_flip_refuses_without_drain_ok(self):
        self.drill()
        result = self.run_cutover("flip", success=False)
        self.assertIn("--drain-ok", result.stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_flip_refuses_stale_drill(self):
        backup = self.drill()
        past = time.time() - 24 * 60 * 60 - 5
        os.utime(backup, (past, past))
        self.run_cutover("flip", "--drain-ok", success=False)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_flip_changes_only_the_flag_and_undo_restores_bytes(self):
        self.drill()
        result = self.run_cutover("flip", "--drain-ok")
        self.assertIn(" undo", result.stdout)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL.replace(FLAG + b"=1", FLAG + b"=0"))
        self.assertEqual(self.env_file.stat().st_mode & 0o777, 0o640)
        self.assertEqual(self.restart_log.read_text(), "restart paperclip-lease-sidecar\n")
        self.run_cutover("undo")
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertEqual(self.restart_log.read_text(), "restart paperclip-lease-sidecar\n" * 2)

    def test_flip_adds_unset_flag(self):
        unset = b"SETTING=value\n"
        self.env_file.write_bytes(unset)
        self.assertIn("=unset", self.run_cutover("status").stdout)
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.assertEqual(self.env_file.read_bytes(), unset + FLAG + b"=0\n")
        self.run_cutover("undo")
        self.assertEqual(self.env_file.read_bytes(), unset)

    def test_status_reports_only_flag_and_newest_backup(self):
        older = self.drill()
        past = time.time() - 60
        os.utime(older, (past, past))
        newer = self.drill()
        status = self.run_cutover("status").stdout
        self.assertEqual(status.splitlines(), [FLAG.decode() + "=1", f"backup={newer}"])
        self.assertFalse(self.restart_log.exists())

    def test_flip_refuses_changes_after_the_drill(self):
        self.drill()
        changed = ORIGINAL + b"\nUNRELATED=changed\n"
        self.env_file.write_bytes(changed)
        self.run_cutover("flip", "--drain-ok", success=False)
        self.assertEqual(self.env_file.read_bytes(), changed)
        self.assertFalse(self.restart_log.exists())

    def test_invalid_flag_value_is_masked(self):
        self.env_file.write_bytes(ORIGINAL.replace(FLAG + b"=1", FLAG + b"=fixture-token"))
        self.run_cutover("status", success=False)
        self.assertFalse(self.restart_log.exists())

    def test_restart_failure_keeps_undo_available(self):
        self.drill()
        self.env["RESTART_EXIT"] = "1"
        result = self.run_cutover("flip", "--drain-ok", success=False)
        self.assertIn(" undo", result.stderr)
        self.env.pop("RESTART_EXIT")
        self.run_cutover("undo")
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)

    def test_failed_diff_publishes_no_backup(self):
        diff = Path(self.env["PATH"].split(":")[0]) / "diff"
        diff.write_text('#!/bin/bash\nprintf "%s\\n" fixture-token\nexit 1\n')
        diff.chmod(0o700)
        self.assertIn("drill", self.run_cutover("drill", success=False).stderr)
        self.assertIn("backup=none", self.run_cutover("status").stdout)
        self.assertFalse(self.restart_log.exists())

    def test_flip_refuses_ambiguous_assignments(self):
        for data in (
            ORIGINAL + b"\n" + FLAG + b"=1\n",
            b'EXTRA_SECRET="first line\n' + FLAG + b'=1\nlast line"\n',
        ):
            with self.subTest(data=data):
                self.env_file.write_bytes(data)
                self.drill()
                self.assertIn("assignment", self.run_cutover("flip", "--drain-ok", success=False).stderr)
                self.assertEqual(self.env_file.read_bytes(), data)
                self.assertFalse(self.restart_log.exists())

    # Drain enforced in flip; pinned pre-flip backup; no drill after flip.
    def test_flip_checks_drain_with_the_worker_token(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.assertEqual(self.curl_log.read_text(), "auth-ok\n")

    def test_flip_refuses_when_not_drained_or_unreachable(self):
        self.drill()
        busy = DRAINED.replace('"running":0', '"running":2')
        self.env["DRAIN_JSON"] = busy
        result = self.run_cutover("flip", "--drain-ok", success=False)
        self.assertIn("not drained", result.stderr)
        self.env["DRAIN_JSON"] = "not json"
        self.run_cutover("flip", "--drain-ok", success=False)
        self.env["DRAIN_JSON"] = DRAINED
        self.env["CURL_EXIT"] = "7"
        self.run_cutover("flip", "--drain-ok", success=False)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())
        self.assertFalse(Path(str(self.env_file) + ".preflip").exists())

    def test_drill_after_flip_is_refused_and_undo_uses_pinned_backup(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.assertIn("already cut over", self.run_cutover("drill", success=False).stderr)
        # Even a newer drill-named file (e.g. made by hand) cannot hijack undo.
        rogue = Path(str(self.env_file) + ".drill.29991231T000000000000000Z.zzzz")
        rogue.write_bytes(self.env_file.read_bytes())
        self.run_cutover("undo")
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(Path(str(self.env_file) + ".preflip").exists())
        self.assertEqual(len(list(self.env_file.parent.glob("*.preflip.restored.*"))), 1)

    def test_second_flip_refused_while_cut_over(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.run_cutover("flip", "--drain-ok", success=False)
