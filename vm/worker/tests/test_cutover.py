"""Exercise cutover with synthetic files and a stubbed sidecar restart."""

import os
from pathlib import Path
import shutil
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
    b"PAPERCLIP_SIDECAR_STATE_FILE=/nonexistent/fixture-state.json\n"
    b"END=keep trailing spaces  "
)


DRAINED = (
    '{"ok":true,"sidecarIdle":true,"bootReconciliationPending":false,"inFlightAdmissions":0,'
    '"queued":0,"running":0,"terminalUncollected":0,"activeLeases":0,"unknownRuns":0,"unadoptableRuns":0}'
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
            '#!/bin/bash\n'
            'case "$1" in\n'
            '  is-enabled) exit "${WORKER_ENABLED:-0}";;\n'
            '  is-active) [[ -f "$RESTART_LOG.worker_stopped" ]] && { printf "%s\\n" inactive; exit 3; }; printf "%s\\n" "${WORKER_ACTIVE_STATE:-active}"; exit "${WORKER_ACTIVE:-0}";;\n'
            '  show) case "$*" in *FragmentPath*) printf "%s\\n" "$UNIT_FILE";; *MainPID*) printf "%s\\n" "${PAPERCLIP_PID:-42}";;\n'
            '        *) printf "%s\\n" "${SIDECAR_DEPS:-}";; esac; exit 0;; esac\n'
            'printf "%s\\n" "$*" >> "$RESTART_LOG"\n'
            'printf "%s\\n" fixture-restart-output >&2\n'
            'if [[ $1 == disable ]]; then\n'
            '  code="${DISABLE_EXIT:-${STOP_EXIT:-0}}"\n'
            '  [[ $code == 0 && $* == *--now* ]] && : > "$RESTART_LOG.worker_stopped"\n'
            '  exit "$code"\n'
            'fi\n'
            'if [[ $1 == stop ]]; then\n'
            '  code="${STOP_EXIT:-0}"\n'
            '  [[ $code == 0 ]] && : > "$RESTART_LOG.worker_stopped"\n'
            '  exit "$code"\n'
            'fi\n'
            'exit "${RESTART_EXIT:-0}"\n'
        )
        stub.chmod(0o700)
        curl = bin_dir / "curl"
        curl.write_text(
            '#!/bin/bash\nheader=$(cat)\n'
            '[[ $header == "Authorization: Bearer fixture-token" ]] || exit 22\n'
            'url=${!#}\n'
            'if [[ $url == */worker-leases/status ]]; then\n'
            '  [[ -n ${STATUS_JSON:-} ]] && { printf "%s" "$STATUS_JSON"; exit 0; }\n'
            '  claims=true; grep -q "^PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS=0" "$ENV_FILE" && claims=false\n'
            '  now=$(( $(date +%s%N) / 1000000 ))\n'
            '  printf \'{"ok":true,"pcClaimsCloudAgents":%s,"lastPoll":{"cloud:cloud":{"at":%s}}}\' "$claims" "$now"; exit 0\n'
            'fi\n'
            'printf "auth-ok\\n" >> "$CURL_LOG"\n'
            '[[ ${CURL_EXIT:-0} == 0 ]] || exit "$CURL_EXIT"\n'
            'printf "%s" "$DRAIN_JSON"\n'
        )
        curl.chmod(0o700)
        self.curl_log = self.opt / "curl.log"
        analyze = bin_dir / "systemd-analyze"
        analyze.write_text('#!/bin/bash\nexit "${ANALYZE_EXIT:-0}"\n')
        analyze.chmod(0o700)
        self.unit_file = self.opt / "paperclip-lease-sidecar.service"
        self.unit_file.write_text("[Service]\nExecStart=/bin/true\n")
        path_parts = [str(bin_dir), "/usr/bin", "/bin", "/usr/local/bin"]
        for extra_bin in (shutil.which("node"), sys.executable):
            if extra_bin:
                extra_dir = str(Path(extra_bin).parent)
                if extra_dir not in path_parts:
                    path_parts.append(extra_dir)
        self.env = {
            "PATH": ":".join(path_parts),
            "RESTART_LOG": str(self.restart_log),
            "CURL_LOG": str(self.curl_log),
            "CUTOVER_WORKER_TOKEN": "fixture-token",
            "DRAIN_JSON": DRAINED,
            "ENV_FILE": str(self.env_file),
            "UNIT_FILE": str(self.unit_file),
            "CUTOVER_VERIFY_SEC": "0",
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
        undo = self.run_cutover("undo")
        self.assertIn(FLAG.decode() + "=1", undo.stdout)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertEqual(self.restart_log.read_text(),
                         "restart paperclip-lease-sidecar\ndisable --now paperclip-cloud-worker\nrestart paperclip-lease-sidecar\n")

    def test_flip_adds_unset_flag(self):
        unset = b"SETTING=value\nPAPERCLIP_SIDECAR_STATE_FILE=/nonexistent/fixture-state.json\n"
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
            b'EXTRA_SECRET="first line\n' + FLAG + b'=1\nlast line"\nPAPERCLIP_SIDECAR_STATE_FILE=/nonexistent/fixture-state.json\n',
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

    def test_flip_refuses_unless_cloud_worker_enabled_and_active(self):
        self.drill()
        self.env["WORKER_ENABLED"] = "1"
        self.assertIn("enable", self.run_cutover("flip", "--drain-ok", success=False).stderr)
        self.env["WORKER_ENABLED"] = "0"
        self.env["WORKER_ACTIVE"] = "3"
        self.assertIn("start", self.run_cutover("flip", "--drain-ok", success=False).stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_missing_state_file_setting_fails_drill_and_flip_without_changes(self):
        missing = ORIGINAL.replace(b"PAPERCLIP_SIDECAR_STATE_FILE=/nonexistent/fixture-state.json\n", b"")
        for data in (missing, missing + b"\nPAPERCLIP_SIDECAR_STATE_FILE=\n"):
            with self.subTest(data=data[-40:]):
                self.env_file.write_bytes(data)
                before = sorted(os.listdir(self.env_file.parent))
                result = self.run_cutover("drill", success=False)
                self.assertIn("PAPERCLIP_SIDECAR_STATE_FILE", result.stderr)
                self.assertEqual(sorted(os.listdir(self.env_file.parent)), before)
                # A drill backup left by the older script must not let flip through.
                Path(str(self.env_file) + ".drill.old").write_bytes(data)
                result = self.run_cutover("flip", "--drain-ok", success=False)
                self.assertIn("PAPERCLIP_SIDECAR_STATE_FILE", result.stderr)
                self.assertEqual(self.env_file.read_bytes(), data)
                self.assertFalse(self.restart_log.exists())
                self.assertFalse(self.preflip().exists())
                Path(str(self.env_file) + ".drill.old").unlink()

    # Review fixes (Antigravity JOSA-1233, Duet JOSA-1172).
    def preflip(self):
        return Path(str(self.env_file) + ".preflip")

    def test_worker_token_is_read_from_the_env_file(self):
        self.env.pop("CUTOVER_WORKER_TOKEN")
        data = ORIGINAL + b'\nPAPERCLIP_WORKER_TOKEN="fixture-token"\n'
        self.env_file.write_bytes(data)
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.assertEqual(self.curl_log.read_text(), "auth-ok\n")

    def test_missing_worker_token_refuses_flip(self):
        self.env.pop("CUTOVER_WORKER_TOKEN")
        self.drill()
        self.assertIn("worker token", self.run_cutover("flip", "--drain-ok", success=False).stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.preflip().exists())

    def test_non_loopback_sidecar_urls_are_refused(self):
        for key in ("CUTOVER_DRAIN_URL", "CUTOVER_STATUS_URL"):
            with self.subTest(key=key):
                self.env[key] = "http://example.com/worker-leases/x"
                self.assertIn("loopback", self.run_cutover("status", success=False).stderr)
                self.env.pop(key)

    def test_status_shows_the_pinned_preflip(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.assertIn(f"preflip={self.preflip()}", self.run_cutover("status").stdout)
        self.assertEqual(self.preflip().read_bytes(), ORIGINAL)

    def test_flip_auto_undoes_when_the_sidecar_does_not_confirm(self):
        self.drill()
        self.env["STATUS_JSON"] = '{"ok":true,"pcClaimsCloudAgents":true,"lastPoll":{}}'
        self.assertIn("undoing", self.run_cutover("flip", "--drain-ok", success=False).stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.preflip().exists())
        self.assertIn("disable --now paperclip-cloud-worker", self.restart_log.read_text())

    def test_flip_needs_a_fresh_cloud_poll(self):
        self.drill()
        self.env["STATUS_JSON"] = '{"ok":true,"pcClaimsCloudAgents":false,"lastPoll":{"cloud:cloud":{"at":1}}}'
        self.run_cutover("flip", "--drain-ok", success=False)

    def test_undo_keeps_preflip_when_pc_route_not_confirmed(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.env["STATUS_JSON"] = '{"ok":true,"pcClaimsCloudAgents":false,"lastPoll":{}}'
        self.run_cutover("undo", success=False)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertTrue(self.preflip().exists())

    def test_undo_refuses_symlinked_preflip_without_fallback(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        flipped = self.env_file.read_bytes()
        real = self.preflip()
        moved = Path(str(real) + ".moved")
        real.rename(moved)
        real.symlink_to(moved)
        self.assertIn("regular", self.run_cutover("undo", success=False).stderr)
        self.assertEqual(self.env_file.read_bytes(), flipped)

    def test_undo_refuses_a_backup_that_is_cut_over(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.preflip().write_bytes(self.env_file.read_bytes())
        self.assertIn("cut over", self.run_cutover("undo", success=False).stderr)

    def test_undo_warns_when_disable_fails_but_stop_renders_worker_inactive(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.env["DISABLE_EXIT"] = "5"
        self.assertIn("cloud worker", self.run_cutover("undo", success=False).stderr)
        self.assertIn("stop paperclip-cloud-worker", self.restart_log.read_text())
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)

    def test_undo_refuses_to_restore_pc_claims_while_cloud_worker_remains_active(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        flipped = self.env_file.read_bytes()
        self.env["STOP_EXIT"] = "5"
        stderr = self.run_cutover("undo", success=False).stderr
        self.assertIn("cloud worker", stderr)
        self.assertIn("stop paperclip-cloud-worker", self.restart_log.read_text())
        self.assertEqual(self.env_file.read_bytes(), flipped)
        self.assertTrue(self.preflip().exists())

    def test_undo_refuses_to_restore_pc_claims_when_worker_status_check_errors(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        flipped = self.env_file.read_bytes()
        self.env["STOP_EXIT"] = "5"
        self.env["WORKER_ACTIVE"] = "1"
        stderr = self.run_cutover("undo", success=False).stderr
        self.assertIn("cloud worker", stderr)
        self.assertEqual(self.env_file.read_bytes(), flipped)
        self.assertTrue(self.preflip().exists())

    def test_undo_refuses_to_restore_pc_claims_when_worker_is_activating(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        flipped = self.env_file.read_bytes()
        self.env["STOP_EXIT"] = "5"
        self.env["WORKER_ACTIVE"] = "3"
        self.env["WORKER_ACTIVE_STATE"] = "activating"
        stderr = self.run_cutover("undo", success=False).stderr
        self.assertIn("activating", stderr)
        self.assertEqual(self.env_file.read_bytes(), flipped)
        self.assertTrue(self.preflip().exists())

    def test_dependency_on_paperclip_blocks_drill_and_flip(self):
        self.env["SIDECAR_DEPS"] = "paperclip.service"
        self.assertIn("paperclip.service", self.run_cutover("drill", success=False).stderr)
        self.env.pop("SIDECAR_DEPS")
        self.drill()
        self.env["SIDECAR_DEPS"] = "multi-user.target paperclip.service"
        self.run_cutover("flip", "--drain-ok", success=False)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_drill_requires_a_verified_unit(self):
        self.env["ANALYZE_EXIT"] = "1"
        self.assertIn("verify", self.run_cutover("drill", success=False).stderr)
        self.assertIn("backup=none", self.run_cutover("status").stdout)

    def test_drill_tars_state_and_keeps_two_backups(self):
        import sqlite3
        state = self.opt / "state.json"
        state.write_text("{}")
        db = self.opt / "state.json.runs.sqlite"
        conn = sqlite3.connect(db)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT)")
        conn.execute("INSERT INTO runs VALUES ('r1', 'done')")
        conn.commit()
        self.env_file.write_bytes(ORIGINAL + f"\nPAPERCLIP_SIDECAR_STATE_FILE={state}\n".encode())
        for i in range(3):
            backup = self.drill()
            past = time.time() - 60 * (3 - i)
            os.utime(backup, (past, past))
            for tar in self.env_file.parent.glob("*.drillstate.*.tar"):
                if backup.name.split(".drill.")[1] in tar.name:
                    os.utime(tar, (past, past))
        conn.close()
        self.assertEqual(len(list(self.env_file.parent.glob("*.drill.*"))), 2)
        tars = list(self.env_file.parent.glob("*.drillstate.*.tar"))
        self.assertEqual(len(tars), 2)
        listing = subprocess.run(["tar", "-tf", str(tars[0])], capture_output=True, text=True).stdout
        self.assertIn("state.json.runs.sqlite", listing)
        self.assertNotIn("runs.sqlite-wal", listing)
        self.assertNotIn("runs.sqlite-shm", listing)
        self.assertIn("paperclip-lease-sidecar.service", listing)
        self.assertEqual(tars[0].stat().st_mode & 0o777, 0o600)
        with tempfile.TemporaryDirectory() as extract_dir:
            subprocess.run(["tar", "-xf", str(tars[0]), "-C", extract_dir, "state.json.runs.sqlite"], check=True)
            snap = sqlite3.connect(Path(extract_dir) / "state.json.runs.sqlite")
            try:
                self.assertEqual(snap.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                self.assertEqual(snap.execute("SELECT id, status FROM runs").fetchall(), [("r1", "done")])
            finally:
                snap.close()

    def test_flip_refuses_nonzero_or_missing_unadoptable_runs(self):
        self.drill()
        for bad in (
            DRAINED.replace('"unadoptableRuns":0', '"unadoptableRuns":1'),
            DRAINED.replace(',"unadoptableRuns":0', ''),
        ):
            with self.subTest(bad=bad):
                self.env["DRAIN_JSON"] = bad
                result = self.run_cutover("flip", "--drain-ok", success=False)
                self.assertIn("not drained", result.stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    # Independent review (456803bc) fixes.
    def test_undo_changes_only_the_flag_and_keeps_later_edits(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        edited = self.env_file.read_bytes() + b"\nROTATED=later\n"
        self.env_file.write_bytes(edited)
        self.run_cutover("undo")
        self.assertEqual(self.env_file.read_bytes(), edited.replace(FLAG + b"=0", FLAG + b"=1"))

    def test_undo_when_not_cut_over_is_a_no_op(self):
        self.drill()
        self.assertIn("nothing to undo", self.run_cutover("undo").stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertFalse(self.restart_log.exists())

    def test_pc_cloud_lane_poll_does_not_prove_the_cloud_worker(self):
        self.drill()
        self.env["STATUS_JSON"] = (
            '{"ok":true,"pcClaimsCloudAgents":false,"lastPoll":{"pc:cloud":{"at":%d}}}' % int(time.time() * 1000))
        self.run_cutover("flip", "--drain-ok", success=False)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)

    def test_worker_token_falls_back_to_process_env(self):
        self.env.pop("CUTOVER_WORKER_TOKEN")
        self.env["PAPERCLIP_WORKER_TOKEN"] = "fixture-token"
        self.drill()
        self.run_cutover("flip", "--drain-ok")

    def test_verify_seconds_with_leading_zero(self):
        self.env["CUTOVER_VERIFY_SEC"] = "000"
        self.run_cutover("status")

    def test_flip_prints_undo_before_restart(self):
        self.drill()
        self.env["RESTART_EXIT"] = "1"
        err = self.run_cutover("flip", "--drain-ok", success=False).stderr
        self.assertLess(err.index("if this session drops"), err.index("restart failed"))

    def test_undo_retry_redoes_restart_while_pin_remains(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.env["RESTART_EXIT"] = "1"
        self.run_cutover("undo", success=False)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
        self.assertTrue(self.preflip().exists())
        self.env.pop("RESTART_EXIT")
        before = self.restart_log.read_text().count("restart paperclip-lease-sidecar")
        self.assertIn("retrying", self.run_cutover("undo").stderr)
        self.assertEqual(self.restart_log.read_text().count("restart paperclip-lease-sidecar"), before + 1)
        self.assertFalse(self.preflip().exists())

    # Duet JOSA-1252 follow-ups.
    def test_drill_reports_state_backup_and_warns_before_the_state_file_exists(self):
        result = self.run_cutover("drill")
        self.assertIn("state file does not exist yet", result.stderr)
        self.assertRegex(result.stderr, r"state backup: .*\.drillstate\..*\.tar sha256=[0-9a-f]{64}")

    def test_undo_records_drain_state_first(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        err = self.run_cutover("undo").stderr
        self.assertIn("drain before undo: inFlightAdmissions=0", err)

    def test_undo_still_runs_when_drain_is_unreadable(self):
        self.drill()
        self.run_cutover("flip", "--drain-ok")
        self.env["CURL_EXIT"] = "7"
        self.assertIn("drain before undo: unreadable", self.run_cutover("undo").stderr)
        self.assertEqual(self.env_file.read_bytes(), ORIGINAL)
