import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


VERIFY = Path(__file__).with_name("verify.py").resolve()
SOURCE = "pc/adapters/example.mjs"
DEST = "windows/adapters/example.mjs"
MAPPING = f"{SOURCE}={DEST}"
REVIEWED = b"export const version = 1;\n"
CHANGED = b"export const version = 2;\n"


@unittest.skipUnless(os.name == "posix", "requires POSIX filesystem operations")
class VerificationTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.git("init", "--quiet")
        self.git("config", "core.autocrlf", "false")
        self.git("config", "core.symlinks", "true")
        self.git("config", "user.name", "Synthetic")
        self.git("config", "user.email", "fixture@example.invalid")
        self.source = self.root / SOURCE
        self.source.parent.mkdir(parents=True)
        self.source.write_bytes(REVIEWED)
        (self.source.parent / "link.mjs").symlink_to("example.mjs")
        (self.source.parent / "contains-literal.mjs").write_text("const token = 'SYNTHETIC_LITERAL';")
        self.commit = self.save_commit()
        self.stage = self.root / "staged"
        self.dest = self.stage / DEST
        self.dest.parent.mkdir(parents=True)
        self.dest.write_bytes(REVIEWED)

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root).decode().strip()

    def save_commit(self):
        self.git("add", "pc")
        self.git("commit", "--quiet", "-m", "Synthetic revision")
        return self.git("rev-parse", "HEAD")

    def run_cli(self, *mappings, commit=None, stage="staged"):
        return subprocess.run(
            [sys.executable, str(VERIFY), commit or self.commit, stage, *(mappings or (MAPPING,))],
            cwd=self.root, capture_output=True, text=True, timeout=8, check=False,
        )

    def assert_status(self, status, **options):
        result = self.run_cli(**options)
        self.assertEqual(result.returncode, int(status != "match"), result.stderr)
        receipt = json.loads(result.stdout)
        self.assertEqual(receipt, {
            "commit": options.get("commit", self.commit),
            "verified": status == "match",
            "files": [{
                "source": SOURCE, "staged": DEST, "sha256": hashlib.sha256(REVIEWED).hexdigest(),
                "status": status,
            }],
        })

    def test_pinned_commit_and_exact_byte_drift(self):
        self.source.write_bytes(CHANGED)
        (self.stage / "unlisted.mjs").symlink_to("nowhere")
        self.assert_status("match")
        latest = self.save_commit()
        revised = self.run_cli(commit=latest)
        self.assertEqual(revised.returncode, 1, revised.stderr)
        self.assertEqual(json.loads(revised.stdout)["files"][0]["sha256"], hashlib.sha256(CHANGED).hexdigest())

        for staged_bytes in (CHANGED, REVIEWED.replace(b"\n", b"\r\n")):
            self.dest.write_bytes(staged_bytes)
            self.assert_status("changed")
            self.assertEqual(self.dest.read_bytes(), staged_bytes)
        self.dest.unlink()
        self.assert_status("missing")

    def test_one_missing_file_fails_the_whole_pc_and_vm_receipt(self):
        vm = "vm/services/example.timer"
        (self.root / vm).parent.mkdir(parents=True)
        (self.root / vm).write_bytes(b"[Timer]\nOnBootSec=5min\n")
        self.git("add", vm)
        commit = self.save_commit()
        result = self.run_cli(MAPPING, f"{vm}=example.timer", commit=commit)
        self.assertEqual(result.returncode, 1, result.stderr)
        receipt = json.loads(result.stdout)
        self.assertFalse(receipt["verified"])
        self.assertEqual({f["source"]: f["status"] for f in receipt["files"]},
                         {SOURCE: "match", vm: "missing"})

    def test_staged_links_and_special_files_are_unsafe(self):
        self.dest.unlink()
        self.dest.symlink_to(self.source)
        self.assert_status("unsafe")
        self.dest.unlink()
        os.link(self.source, self.dest)
        self.assert_status("unsafe")
        self.dest.unlink()
        os.mkfifo(self.dest)
        self.assert_status("unsafe")
        self.dest.unlink()
        detached = self.root / "detached"
        self.dest.parent.rename(detached)
        self.dest.parent.symlink_to(detached, target_is_directory=True)
        self.assert_status("unsafe")

    def test_invalid_input_is_refused_without_a_receipt(self):
        (self.root / "linked-stage").symlink_to(self.stage, target_is_directory=True)
        cases = (
            ((MAPPING,), {"stage": "linked-stage"}),
            ((MAPPING,), {"stage": "pc"}),
            ((MAPPING,), {"stage": "../staged"}),
            ((MAPPING,), {"commit": "HEAD"}),
            ((MAPPING,), {"commit": self.git("rev-parse", "HEAD^{tree}")}),
            ((f"{SOURCE}=../escape.mjs",), {}),
            ((rf"{SOURCE}=C:\escape.mjs",), {}),
            ((f"{SOURCE}=windows/NUL.mjs",), {}),
            ((f"{SOURCE}=patients.mjs",), {}),
            ((MAPPING, f"{SOURCE}={DEST.upper()}"), {}),
            (("pc/adapters/untracked.mjs=example.mjs",), {}),
            (("pc/adapters/link.mjs=example.mjs",), {}),
            (("pc/adapters/contains-literal.mjs=example.mjs",), {}),
        )
        for mappings, options in cases:
            with self.subTest(mappings=mappings, options=options):
                result = self.run_cli(*mappings, **options)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertNotIn("SYNTHETIC_LITERAL", result.stderr)


if __name__ == "__main__":
    unittest.main()
