#!/usr/bin/env python3
"""Synthetic Windows/Linux test against a disposable, pinned upstream checkout."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import cast
import unittest
from unittest.mock import patch

INSTALLER = Path(__file__).resolve().with_name("patient-mask.py")
MANAGER = "agent/memory_manager.py"
FILTER = "agent/memory_patient_filter.py"
BACKUP = "refs/agent-estate/josa-985/preinstall"
SYNTHETIC = "SYNTHETIC_PERSON_OMEGA SYNTHETIC_RECORD_782634"
MASK = "[patient details removed]"
UNAVAILABLE = "[patient-filter-unavailable]"


def egress_suite():
    # This process runs from the disposable upstream checkout, not the estate repo.
    sys.path.insert(0, str(Path.cwd()))
    with patch("socket.socket.connect", side_effect=AssertionError("network disabled")), patch(
        "socket.getaddrinfo", side_effect=AssertionError("DNS disabled")
    ):
        from agent import memory_manager as module

        class Egress(unittest.TestCase):
            def setUp(self):
                self.tmp = tempfile.TemporaryDirectory(dir=os.environ["HERMES_HOME"])
                self.addCleanup(self.tmp.cleanup)
                self.fake = Path(self.tmp.name) / "patient_filter.py"
                filter_env = patch.dict(os.environ, {"HERMES_PATIENT_FILTER": str(self.fake)})
                filter_env.start()
                self.addCleanup(filter_env.stop)

            def test_actual_provider_mirror_and_session_end(self):
                self.fake.write_text(
                    "def redact_object_patient_data(value):\n"
                    f"    return dict(blocked=False, value=value.replace({SYNTHETIC!r}, {MASK!r}))\n",
                    encoding="utf-8",
                )

                class Capture:
                    name = "synthetic-provider"

                    def on_memory_write(self, action, target, content, metadata):
                        self.write = content, metadata

                    def on_session_end(self, messages):
                        self.messages = messages

                provider = Capture()
                manager = module.MemoryManager()
                manager._providers = [cast(module.MemoryProvider, provider)]
                metadata = {"nested": [SYNTHETIC, "benign"]}
                # Stub only the unrelated owner-scope gate, not the scrub or dispatch.
                with patch.object(manager, "_owner_allows", return_value=True):
                    manager.on_memory_write("add", "memory", SYNTHETIC, metadata)
                    manager.on_session_end([{"role": "user", "content": SYNTHETIC}])
                self.assertEqual(provider.write, (MASK, {"nested": [MASK, "benign"]}))
                self.assertEqual(provider.messages[0]["content"], MASK)
                self.assertEqual(metadata["nested"][0], SYNTHETIC)

            def test_unset_is_opt_in(self):
                del os.environ["HERMES_PATIENT_FILTER"]
                self.assertEqual(module._scrub(SYNTHETIC), SYNTHETIC)

            def test_missing_filter_fails_closed(self):
                self.assertEqual(module._scrub(SYNTHETIC), UNAVAILABLE)

            def test_blocked_path_does_not_trust_returned_value(self):
                self.fake.write_text(
                    "def redact_object_patient_data(value):\n    return dict(blocked=True, value=value)\n",
                    encoding="utf-8",
                )
                self.assertEqual(module._scrub(SYNTHETIC), MASK)

            def test_runtime_exception_fails_closed(self):
                self.fake.write_text(
                    "def redact_object_patient_data(value):\n    raise RuntimeError('synthetic fault')\n",
                    encoding="utf-8",
                )
                self.assertEqual(module._scrub(SYNTHETIC), UNAVAILABLE)

            def test_malformed_results_fail_closed(self):
                for i, value in enumerate(("None", "{}", "dict(blocked=False)", "dict(blocked=False, value=1)",
                                           "dict(blocked='no', value=value)")):
                    with self.subTest(value=value):
                        fake = self.fake.with_name(f"filter_{i}.py")
                        fake.write_text(f"def redact_object_patient_data(value):\n    return {value}\n",
                                        encoding="utf-8")
                        os.environ["HERMES_PATIENT_FILTER"] = str(fake)
                        self.assertEqual(module._scrub(SYNTHETIC), UNAVAILABLE)

            def test_secret_scrub_and_upstream_url_option_are_preserved(self):
                with patch.object(module, "redact_for_egress", return_value="already redacted") as redact, patch.object(
                    module, "mask_patient_details", return_value=MASK
                ) as mask:
                    self.assertEqual(module._redact_for_provider(SYNTHETIC, urls=False), MASK)
                    redact.assert_called_once_with(SYNTHETIC, urls=False)
                    mask.assert_called_once_with("already redacted")

        result = unittest.TextTestRunner(stream=sys.stdout, verbosity=2).run(
            unittest.defaultTestLoader.loadTestsFromTestCase(Egress)
        )
    return not result.wasSuccessful()


def verify_checkout(root):
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "LD_LIBRARY_PATH",
    }}
    with tempfile.TemporaryDirectory(prefix="josa985-test-", dir=root.parent) as temp:
        env.update({k: temp for k in ("HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "HERMES_HOME",
                                      "TMP", "TEMP", "TMPDIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME")})

        def run(*command, expected=0):
            result = subprocess.run(command, cwd=root, env=env, capture_output=True, check=False)
            if result.returncode != expected:
                details = (result.stdout + result.stderr).decode(errors="replace")
                raise AssertionError(f"unexpected test exit {result.returncode}: {details}")
            return result.stdout

        def install(action, expected=0):
            return run(sys.executable, "-B", str(INSTALLER), action, str(root), expected=expected)

        def require(condition, message):
            if not condition:
                raise AssertionError(message)

        start = run("git", "rev-parse", "HEAD")
        require(run("git", "status", "--porcelain") == b"", "test needs a clean disposable checkout")
        run("git", "rev-parse", "--verify", "--quiet", BACKUP, expected=1)
        require(not (root / FILTER).exists(), "patch already present")
        original = (root / MANAGER).read_bytes()
        untracked = root / "josa-985-concurrent-synthetic.txt"
        with untracked.open("xb") as handle:
            handle.write(b"keep me")
        try:
            install("apply", expected=1)
            require(untracked.read_bytes() == b"keep me", "refusal modified untracked data")
            run("git", "rev-parse", "--verify", "--quiet", BACKUP, expected=1)
        finally:
            untracked.unlink()

        require(b"patch staged" in install("apply"), "installer did not stage the patch")
        require(b"already staged" in install("apply"), "reapply was not a no-op")
        require(run("git", "rev-parse", BACKUP) == start, "backup commit differs from original HEAD")
        require(run("git", "diff", "--cached", "--name-only").decode().splitlines() == [MANAGER, FILTER],
                "unexpected staged paths")
        print(run(sys.executable, "-B", str(Path(__file__).resolve()), "--egress").decode(), end="")

        patched = (root / MANAGER).read_bytes()
        modified = patched + b"\n# synthetic concurrent edit\n"
        (root / MANAGER).write_bytes(modified)
        install("undo", expected=1)
        require((root / MANAGER).read_bytes() == modified, "refused undo overwrote the concurrent edit")
        (root / MANAGER).write_bytes(patched)
        run("git", "update-index", "--refresh")
        install("undo")
        require((root / MANAGER).read_bytes() == original, "undo did not restore original file bytes")
        require(not (root / FILTER).exists(), "undo did not remove the new patch file")
        require(run("git", "status", "--porcelain") == b"", "undo did not restore a clean checkout")
        require(run("git", "rev-parse", BACKUP) == start, "undo removed the backup")
        print("PASS: clean apply, idempotence, backup, dirty apply/undo refusals, and byte-exact undo")


if __name__ == "__main__":
    if sys.argv[1:] == ["--egress"] and os.environ.get("HERMES_HOME"):
        sys.exit(egress_suite())
    if len(sys.argv) != 2:
        sys.exit("usage: python test-patient-mask.py DISPOSABLE_UPSTREAM_CHECKOUT")
    verify_checkout(Path(sys.argv[1]).resolve(strict=True))
