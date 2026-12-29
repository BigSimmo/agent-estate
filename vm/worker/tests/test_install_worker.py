"""Exercise install-worker.sh with stubbed system commands into a temporary root. No root or network."""

import os
from pathlib import Path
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

    def test_etc_dir_uses_paperclip_worker_group_traversal_permissions(self):
        install_log = self.root / "install-args.log"
        install_stub = self.bin_dir / "install"
        install_stub.write_text(
            "#!/bin/bash\n"
            f'printf "%s\\n" "$*" >> "{install_log}"\n'
            "args=()\n"
            "while [ $# -gt 0 ]; do\n"
            '  case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac\n'
            "done\n"
            'exec /usr/bin/install "${args[@]}"\n'
        )
        install_stub.chmod(0o755)
        res = self.run_install()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(f"-d -m 0750 -o root -g paperclip-worker {self.etc_dir}", install_log.read_text())


if __name__ == "__main__":
    unittest.main()
