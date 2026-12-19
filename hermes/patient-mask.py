#!/usr/bin/env python3
"""Stage or undo the estate memory mask in an offline upstream Hermes checkout."""

import argparse
import os
from pathlib import Path
import subprocess
import sys

UPSTREAM = "a978188dac9f6c1aa49a06240ff8620cb5215672"
BASE_TREE = "5768b374be5e70609f7b2d2377113997f7b9364e"
PATCHED_TREE = "ddd2425026d6a1f9f2ad115d654f55dc0e1c0466"
BACKUP = "refs/agent-estate/josa-985/preinstall"
PATCH = Path(__file__).resolve().with_name("josa-985-memory-patient-mask.patch")
FILES = ("agent/memory_manager.py", "agent/memory_patient_filter.py")


def install(action, root):
    # Ignore inherited Git index/worktree overrides. All mutations target this clone only.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}

    def git(*args, allowed=(0,)):
        proc = subprocess.run(
            ["git", *args], cwd=root, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        if proc.returncode not in allowed:
            # Do not dump paths, diffs, or other environment details on failure.
            raise ValueError(f"git {args[0]} refused the operation (exit {proc.returncode})")
        return proc.returncode, proc.stdout

    def verify(expected_tree):
        if git("rev-parse", "HEAD")[1].strip().decode("ascii") != UPSTREAM:
            raise ValueError("unsupported HEAD; use the pinned upstream checkout")
        if git("write-tree")[1].strip().decode("ascii") != expected_tree:
            raise ValueError("unexpected index; preserve and resolve staged changes separately")
        expected_files = FILES if expected_tree == PATCHED_TREE else FILES[:1]
        normal = [f"H {name}".encode() for name in expected_files]
        if git("ls-files", "-v", "--", *FILES)[1].splitlines() != normal:
            raise ValueError("patch paths must be normally tracked (no sparse or assume-unchanged flags)")
        if git("diff-files", "--quiet", allowed=(0, 1))[0] or git(
            "ls-files", "--others", "--exclude-standard", "-z"
        )[1]:
            raise ValueError("checkout has unstaged or untracked changes; use a clean staging clone")

    # Reject linked worktrees, nested paths, and symlinked patch targets.
    if not (root / ".git").is_dir() or (root / ".git").resolve() != root / ".git":
        raise ValueError("expected the root of a standalone Git clone")
    if root != Path(os.fsdecode(git("rev-parse", "--show-toplevel")[1].rstrip(b"\r\n"))).resolve():
        raise ValueError("expected the checkout root")
    for name in FILES:
        target = root / name
        if target.resolve() != target or target.is_symlink():
            raise ValueError("patch targets must not use links or junctions")
    for state in ("MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"):
        if (root / ".git" / state).exists():
            raise ValueError("another Git operation is in progress")

    existing = git("rev-parse", "--verify", "--quiet", BACKUP, allowed=(0, 1))[1].strip()
    if existing and existing != UPSTREAM.encode():
        raise ValueError("backup ref differs from the pinned upstream commit; it was not overwritten")
    tree = git("write-tree")[1].strip().decode("ascii")
    if action == "undo" or tree == PATCHED_TREE:
        if existing != UPSTREAM.encode():
            raise ValueError("backup ref missing; refusing to adopt or undo a patch this tool did not stage")
        verify(PATCHED_TREE)
        git("apply", "--reverse", "--check", "--index", str(PATCH))
        if action == "apply":
            return "already staged; backup retained"
        git("apply", "--reverse", "--index", str(PATCH))
        verify(BASE_TREE)
        return "patch undone; upstream checkout restored and backup retained"

    verify(BASE_TREE)
    if (root / FILES[1]).exists():
        raise ValueError("the new patch path already exists; it was not overwritten")
    git("apply", "--check", "--index", str(PATCH))
    if not existing:
        git("update-ref", BACKUP, UPSTREAM, "0" * 40)
    git("apply", "--index", str(PATCH))
    verify(PATCHED_TREE)
    return "patch staged in index and worktree; backup recorded"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("apply", "undo"))
    parser.add_argument("checkout", type=Path)
    args = parser.parse_args()
    try:
        print(install(args.action, args.checkout.resolve(strict=True)))
    except (OSError, ValueError) as exc:
        message = str(exc) if isinstance(exc, ValueError) else "filesystem or Git executable error"
        print(f"JOSA-985: {message}; do not activate the checkout", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
