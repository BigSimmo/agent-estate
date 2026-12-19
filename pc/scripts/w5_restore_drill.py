"""Offline monthly restore rehearsal for a fixed, unencrypted synthetic ZIP."""

from datetime import datetime, timezone
from hashlib import sha256
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import BadZipFile, ZIP_STORED, ZipFile, ZipInfo


FIXTURE = {
    "snapshot.csv": b"id,label\n1,synthetic\n2,fixture\n",
    "version.txt": b"w5-synthetic-v1\n",
}
# Pinned independently of the archive being checked. Bump the fixture version
# and rebaseline these values only in a reviewed synthetic-fixture change.
ARCHIVE_SHA256 = "cd6eb416926beb9137175050ec9b402de58baf9bb03de94d5fea6ad71ea6b38e"
MEMBER_SHA256 = {
    "snapshot.csv": "b30c0dc8c3f5f5ce1bfb896952a996d79be1ff6c8e3249e6aecc0c051f300c0a",
    "version.txt": "30cb97eff8d15330d8ee7ebf632245a429c266870ee54522d8cd8c17ebf90f57",
}


def build_fixture():
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        for name, data in FIXTURE.items():
            info = ZipInfo(name)
            info.create_system = 0  # Same ZIP bytes on Windows and CI.
            archive.writestr(info, data)
    return stream.getvalue()


def restore_fixture(blob, scratch_parent, report):
    digest = sha256(blob).hexdigest()
    report["archive_sha256"] = digest
    report["archive_hash_match"] = digest == ARCHIVE_SHA256
    if not report["archive_hash_match"]:
        return "archive_hash_mismatch"
    report["reached_level"] = "L1"

    try:
        with ZipFile(io.BytesIO(blob)) as archive:
            members = archive.infolist()
            if len(members) != len(MEMBER_SHA256) or {m.filename for m in members} != set(MEMBER_SHA256):
                return "unexpected_archive_members"
            if any(m.compress_type != ZIP_STORED or m.file_size != len(FIXTURE[m.filename]) for m in members):
                return "unexpected_archive_member_metadata"
            # Neither member names nor output paths come from CLI/config. Do
            # not use extractall or restore over an existing path.
            with TemporaryDirectory(prefix="w5-run-", dir=scratch_parent) as directory:
                for name, expected in MEMBER_SHA256.items():
                    target = Path(directory) / name
                    with target.open("xb") as restored:
                        restored.write(archive.read(name))  # Also checks ZIP CRC.
                    if sha256(target.read_bytes()).hexdigest() != expected:
                        report["restored_hash_match"] = False
                        return "restored_hash_mismatch"
                    report["matched_members"] += 1
    except (BadZipFile, EOFError, OSError, RuntimeError):
        return "restore_or_cleanup_failed"

    report["reached_level"] = "L3"
    report["restored_hash_match"] = True
    return None


def main():
    report = {
        "schema_version": 1,
        "timestamp_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "fixture": "w5-synthetic-v1",
        "scope": "synthetic_only",
        "reached_level": "L0",
        "archive_sha256": None,
        "archive_hash_match": None,
        "restored_hash_match": None,
        "matched_members": 0,
        "expected_members": len(MEMBER_SHA256),
        "decryption": "not_applicable_unencrypted_fixture",
        "service_start": "not_attempted",
        "production_backups": "not_tested",
    }
    if len(sys.argv) != 1:
        error = "no_arguments_accepted"
    else:
        try:
            error = restore_fixture(build_fixture(), Path.cwd(), report)
        except (OSError, RuntimeError):
            error = "fixture_or_working_directory_failed"
    report["status"] = "failed" if error else "passed"
    report["error"] = error
    print(json.dumps(report), flush=True)
    return int(error is not None)


if __name__ == "__main__":
    sys.exit(main())
