import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import w5_restore_drill as drill


class RestoreDrillTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)

    def invoke(self, *args):
        return subprocess.run(
            [sys.executable, "-I", "-B", str(Path(drill.__file__).resolve()), *args],
            cwd=self.scratch, capture_output=True, text=True, timeout=20, check=False,
        )

    def fault(self, blob, *, after_checksum=False):
        # After-checksum tests deliberately pin a test digest, not a CLI option.
        pin = patch.object(drill, "ARCHIVE_SHA256", drill.sha256(blob).hexdigest())
        output = io.StringIO()
        with (
            pin if after_checksum else contextlib.nullcontext(),
            patch.object(drill, "build_fixture", return_value=blob),
            patch.object(drill.sys, "argv", ["w5_restore_drill.py"]),
            patch.object(drill.Path, "cwd", return_value=self.scratch),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(drill.main(), 1)
        self.assertEqual(list(self.scratch.iterdir()), [])
        return json.loads(output.getvalue())

    def test_cli_reaches_l3_and_leaves_existing_file_alone(self):
        sentinel = self.scratch / "snapshot.csv"
        sentinel.write_bytes(b"do not overwrite")
        for _ in range(2):
            result = self.invoke()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, "")
            report = json.loads(result.stdout)
            self.assertEqual(report["status"], "passed")
            self.assertEqual(report["scope"], "synthetic_only")
            self.assertEqual(report["reached_level"], "L3")
            self.assertEqual(report["archive_sha256"], drill.ARCHIVE_SHA256)
            self.assertIs(report["archive_hash_match"], True)
            self.assertIs(report["restored_hash_match"], True)
            self.assertEqual(report["matched_members"], 2)
            self.assertEqual(report["decryption"], "not_applicable_unencrypted_fixture")
            self.assertEqual(report["service_start"], "not_attempted")
            self.assertEqual(report["production_backups"], "not_tested")
            self.assertEqual(sentinel.read_bytes(), b"do not overwrite")
            self.assertEqual(list(self.scratch.iterdir()), [sentinel])

    def test_rejects_cli_paths_without_echoing_them(self):
        result = self.invoke("--input", "not-a-synthetic-input.zip")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("not-a-synthetic-input.zip", result.stdout + result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report["error"], "no_arguments_accepted")
        self.assertEqual(report["reached_level"], "L0")
        self.assertEqual(list(self.scratch.iterdir()), [])

    def test_archive_hash_mismatch_never_reaches_l1(self):
        report = self.fault(drill.build_fixture() + b"broken")
        self.assertEqual(report["error"], "archive_hash_mismatch")
        self.assertEqual(report["reached_level"], "L0")
        self.assertIs(report["archive_hash_match"], False)
        self.assertIsNone(report["restored_hash_match"])

    def test_invalid_zip_does_not_reach_l3_even_with_hash_match(self):
        report = self.fault(b"not a zip", after_checksum=True)
        self.assertEqual(report["error"], "restore_or_cleanup_failed")
        self.assertEqual(report["reached_level"], "L1")
        self.assertIs(report["archive_hash_match"], True)
        self.assertIsNone(report["restored_hash_match"])

    def test_incomplete_archive_does_not_reach_l3(self):
        stream = io.BytesIO()
        with ZipFile(stream, "w") as archive:
            archive.writestr("snapshot.csv", drill.FIXTURE["snapshot.csv"])
        report = self.fault(stream.getvalue(), after_checksum=True)
        self.assertEqual(report["error"], "unexpected_archive_members")
        self.assertEqual(report["reached_level"], "L1")
        self.assertEqual(report["matched_members"], 0)

    def test_restored_hash_mismatch_does_not_reach_l3(self):
        stream = io.BytesIO()
        with ZipFile(stream, "w") as archive:
            archive.writestr("snapshot.csv", drill.FIXTURE["snapshot.csv"])
            archive.writestr("version.txt", drill.FIXTURE["version.txt"].upper())
        report = self.fault(stream.getvalue(), after_checksum=True)
        self.assertEqual(report["error"], "restored_hash_mismatch")
        self.assertEqual(report["reached_level"], "L1")
        self.assertIs(report["restored_hash_match"], False)
        self.assertEqual(report["matched_members"], 1)


if __name__ == "__main__":
    unittest.main()
