"""Exercise install-worker.sh with stubbed system commands into a temporary root. No root or network."""

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[3]
SCRIPT = REPO / "vm" / "worker" / "install-worker.sh"


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux command-line tools")
class InstallWorkerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.worker_dir = self.root / "opt" / "paperclip" / "worker"
        self.services_dir = self.root / "opt" / "paperclip" / "services"
        self.control_dir = self.root / "var" / "lib" / "paperclip-control"
        self.state_dir = self.root / "var" / "lib" / "paperclip-worker"
        self.log_dir = self.root / "var" / "log" / "paperclip-worker"
        self.systemd_dir = self.root / "etc" / "systemd" / "system"
        self.etc_dir = self.root / "etc" / "paperclip"
        self.ai_rules_dir = self.root / "ai-rules"
        self.ai_rules_dir.mkdir(parents=True)
        (self.ai_rules_dir / "cloud-intake.mjs").write_text("// stub cloud-intake\n")

        self.bin_dir = self.root / "bin"
        self.bin_dir.mkdir()
        for name, body in [
            ("id", "#!/bin/sh\nexit 0\n"),
            ("useradd", "#!/bin/sh\nexit 0\n"),
            ("chown", "#!/bin/sh\nexit 0\n"),
            ("su", "#!/bin/sh\nexit 0\n"),
            ("systemctl", "#!/bin/sh\nexit 0\n"),
            ("python3", "#!/bin/sh\nexit 0\n"),
            (
                "install",
                "#!/bin/bash\n"
                "args=()\n"
                "while [ $# -gt 0 ]; do\n"
                '  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac\n'
                "done\n"
                'exec /usr/bin/install "${args[@]}"\n',
            ),
        ]:
            stub = self.bin_dir / name
            stub.write_text(body)
            stub.chmod(0o755)

        self.env = {
            "PATH": f"{self.bin_dir}:{os.environ['PATH']}",
            "WORKER_INSTALL_DIR": str(self.worker_dir),
            "SERVICES_INSTALL_DIR": str(self.services_dir),
            "CONTROL_INSTALL_DIR": str(self.control_dir),
            "WORKER_STATE_DIR": str(self.state_dir),
            "WORKER_LOG_DIR": str(self.log_dir),
            "SYSTEMD_INSTALL_DIR": str(self.systemd_dir),
            "ETC_PAPERCLIP_DIR": str(self.etc_dir),
            "AI_RULES_DIR": str(self.ai_rules_dir),
        }

    def run_install(self, *args, **over):
        return subprocess.run(
            ["bash", str(SCRIPT), *args],
            env={**self.env, **over},
            capture_output=True,
            text=True,
            timeout=15,
        )

    def test_fresh_install_populates_phi_and_vendor_files_and_idempotent_rerun_warns_nothing(self):
        first = self.run_install()
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertEqual(first.stderr, "")
        for rel, src in [
            ("paperclip-lease-sidecar.mjs", REPO / "vm/services/paperclip-lease-sidecar.mjs"),
            ("paperclip-ops-common.mjs", REPO / "vm/services/paperclip-ops-common.mjs"),
            ("paperclip-phi.mjs", REPO / "vm/services/paperclip-phi.mjs"),
            ("filter-switches.mjs", REPO / "vm/services/filter-switches.mjs"),
            ("vendor/patient-filter.mjs", REPO / "pc/worker/vendor/patient-filter.mjs"),
            ("vendor/sensitive-patterns.json", REPO / "pc/worker/vendor/sensitive-patterns.json"),
        ]:
            dst = self.services_dir / rel
            self.assertTrue(dst.is_file(), f"missing {rel}")
            self.assertEqual(dst.read_bytes(), src.read_bytes(), f"content mismatch for {rel}")

        second = self.run_install()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(second.stderr, "")

    @unittest.skipUnless(shutil.which("node"), "requires node")
    def test_installed_run_helper_follows_the_server_filter_switches(self):
        self.assertEqual(self.run_install().returncode, 0)
        switches = self.root / "switches.json"
        helper = (self.worker_dir / "adapters" / "paperclip-run-helper.mjs").as_uri()
        script = (
            f"const m = await import({json.dumps(helper)});"
            "console.log(JSON.stringify(['paperclip_secret_filter', 'paperclip_privacy_filter'].map(m.paperclipFilterEnabled)));"
        )
        for secret, privacy in [(True, True), (True, False), (False, True), (False, False)]:
            switches.write_text(json.dumps({"paperclip_secret_filter": secret, "paperclip_privacy_filter": privacy}))
            res = subprocess.run(
                ["node", "--input-type=module", "-e", script],
                env={"PATH": os.environ["PATH"], "HOME": str(self.root), "JOSH_FILTER_SWITCHES_PATH": str(switches)},
                capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(json.loads(res.stdout), [secret, privacy])

    def test_divergent_phi_safeguards_and_vendored_filter_files_are_never_overwritten(self):
        first = self.run_install()
        self.assertEqual(first.returncode, 0, first.stderr)

        protected = {
            "paperclip-phi.mjs": b"// newer live paperclip-phi safeguard\n",
            "filter-switches.mjs": b"// newer live filter-switches safeguard\n",
            "vendor/patient-filter.mjs": b"// newer live patient-filter\n",
            "vendor/sensitive-patterns.json": b'{"live": true}\n',
        }
        for rel, content in protected.items():
            (self.services_dir / rel).write_bytes(content)

        # Non-PHI shared service modules SHOULD still be updated on routine install.
        non_phi = self.services_dir / "paperclip-ops-common.mjs"
        non_phi.write_bytes(b"// old non-phi copy\n")

        rerun = self.run_install()
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        for rel, expected in protected.items():
            dst = self.services_dir / rel
            self.assertEqual(dst.read_bytes(), expected, f"{rel} was overwritten!")
            self.assertIn(f"WARNING: {dst} differs from", rerun.stderr)
        self.assertEqual(
            non_phi.read_bytes(),
            (REPO / "vm/services/paperclip-ops-common.mjs").read_bytes(),
        )

    def test_symlinked_phi_safeguard_is_left_untouched_with_warning(self):
        first = self.run_install()
        self.assertEqual(first.returncode, 0, first.stderr)

        external = self.root / "external-phi.mjs"
        external.write_bytes(b"// external live phi\n")
        target = self.services_dir / "paperclip-phi.mjs"
        target.unlink()
        target.symlink_to(external)

        rerun = self.run_install()
        self.assertEqual(rerun.returncode, 0, rerun.stderr)
        self.assertTrue(target.is_symlink())
        self.assertEqual(external.read_bytes(), b"// external live phi\n")
        self.assertIn(f"WARNING: {target} is a symlink; left untouched", rerun.stderr)

    def test_etc_dir_uses_shared_traversal_permissions_for_worker_and_auto(self):
        self.etc_dir.mkdir(parents=True, mode=0o750)
        self.etc_dir.chmod(0o750)
        res = self.run_install()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(stat.S_IMODE(self.etc_dir.stat().st_mode), 0o755)
        self.assertEqual(stat.S_IMODE((self.etc_dir / "cloud-worker.env").stat().st_mode), 0o640)


if __name__ == "__main__":
    unittest.main()
