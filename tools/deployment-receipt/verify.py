#!/usr/bin/env python3
"""Compare reviewed Git blobs with named files in a detached local staging tree."""

import argparse
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import PurePosixPath
import re
import stat
import subprocess
import sys


CODE_EXTENSIONS = {".cjs", ".js", ".mjs", ".ps1", ".py", ".service", ".sh", ".timer", ".vbs"}
RESERVED = {"aux", "con", "nul", "prn"} | {
    f"{prefix}{number}" for prefix in ("com", "lpt") for number in range(1, 10)
}
SENSITIVE_PATH = re.compile(
    r"(?:^|[._-])(?:backups?|config|credentials?|db|env|logs?|patients?|"
    r"phi|private|runtime|secrets?|state|tokens?|vault)(?:[._-]|$)", re.I
)
SENSITIVE_TEXT = re.compile(
    rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\.ts\.net\b|login\.tailscale\.com/admin/funnel\b"
    rb"|[a-z][a-z0-9+.-]*://[^\s/@]+:[^\s/@]+@"
    rb"|\b(?:\w*[_-])?(?:api[_-]?key|password|secret|token)\s*[:=]\s*['\"][^'\"]+['\"]",
    re.I,
)


def path_parts(name, *, code=False):
    parts = name.split("/")
    if any(
        not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]*", part)
        or part.endswith(".")
        or part.lower().split(".")[0] in RESERVED
        or SENSITIVE_PATH.search(part)
        for part in parts
    ) or (code and PurePosixPath(name).suffix.lower() not in CODE_EXTENSIONS):
        raise ValueError("unsafe or excluded path")
    return parts


def git(*args):
    # Disable lazy fetching, even when the local clone is missing an object.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
    result = subprocess.run(
        ["git", "--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", *args],
        capture_output=True, env=env, check=False,
    )
    if result.returncode:
        raise ValueError("Git lookup failed in the local checkout")
    return result.stdout


def source_bytes(commit, source):
    entry = git("ls-tree", "-z", commit, "--", source)
    metadata, _, name = entry.partition(b"\t")
    if name != source.encode("ascii") + b"\0":
        raise ValueError(f"source is absent from commit: {source}")
    mode, kind, oid = metadata.split()
    if mode not in {b"100644", b"100755"} or kind != b"blob":
        raise ValueError(f"source is not a regular Git file: {source}")
    contents = git("cat-file", "blob", oid.decode("ascii"))
    if b"\0" in contents or SENSITIVE_TEXT.search(contents):
        raise ValueError(f"source appears to contain excluded content: {source}")
    try:
        contents.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError(f"source is not UTF-8 text: {source}") from None
    return contents


def open_directories(parent, parts, stack):
    for part in parts:
        parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        stack.callback(os.close, parent)
    return parent


def staged_status(root, path, size, digest):
    *folders, name = path_parts(path, code=True)
    try:
        with ExitStack() as stack:
            parent = open_directories(root, folders, stack)
            entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
                return "unsafe"
            # Recheck the opened file before reading if the directory entry was replaced.
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(fd, "rb") as stream:
                opened = os.fstat(stream.fileno())
                if not os.path.samestat(entry, opened) or opened.st_nlink != 1:
                    return "unsafe"
                if opened.st_size != size:
                    return "changed"
                actual = hashlib.sha256(stream.read(size + 1)).hexdigest()
                return "match" if actual == digest else "changed"
    except FileNotFoundError:
        return "missing"
    except OSError:
        return "unsafe"


def verify(commit, stage, mappings):
    if os.name != "posix":
        raise ValueError("verification requires a POSIX checkout")
    if not re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", commit):
        raise ValueError("use a full Git commit ID")
    stage_parts = path_parts(stage)
    files = {}
    for mapping in mappings:
        source, sep, dest = mapping.partition("=")
        source_parts = path_parts(source, code=True)
        path_parts(dest, code=True)
        if not sep or len(source_parts) < 2 or source_parts[0] not in {"pc", "vm"}:
            raise ValueError("use explicit pc/ or vm/ source paths and relative staging paths")
        if dest.lower() in files:
            raise ValueError("duplicate staging path")
        files[dest.lower()] = (source, dest)

    if git("rev-parse", "--is-inside-work-tree", "--show-prefix") != b"true\n\n":
        raise ValueError("run from the local checkout root")
    if git("rev-parse", "--verify", commit) != commit.encode("ascii") + b"\n" or (
        git("cat-file", "-t", commit) != b"commit\n"
    ):
        raise ValueError("the Git object is not the specified commit")
    if git("ls-tree", "-z", commit, "--", stage):
        raise ValueError("the staging root must be outside the pinned commit's tracked tree")

    entries = []
    with ExitStack() as stack:
        try:
            staged_root = open_directories(None, [".", *stage_parts], stack)
        except OSError:
            raise ValueError("staging root must be an existing directory without symlinks") from None
        for source, dest in sorted(files.values(), key=lambda mapping: mapping[1]):
            contents = source_bytes(commit, source)
            digest = hashlib.sha256(contents).hexdigest()
            status = staged_status(staged_root, dest, len(contents), digest)
            entries.append(dict(source=source, staged=dest, sha256=digest, status=status))

    return dict(commit=commit, verified=all(entry["status"] == "match" for entry in entries), files=entries)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit", help="full local Git commit ID")
    parser.add_argument("stage", help="detached staging directory relative to the checkout")
    parser.add_argument("mappings", metavar="SOURCE=STAGED", nargs="+")
    args = parser.parse_args()
    try:
        receipt = verify(args.commit, args.stage, args.mappings)
    except (ValueError, OSError) as exc:
        parser.exit(2, f"verification refused: {exc}\n")
    print(json.dumps(receipt, indent=2))
    return 0 if receipt["verified"] else 1


if __name__ == "__main__":
    sys.exit(main())
