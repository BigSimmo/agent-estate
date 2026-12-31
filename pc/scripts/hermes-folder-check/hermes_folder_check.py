"""Look-only daily check: does the Hermes that runs, and the one that starts next, hold the safety fixes?

Reads the gateway launcher (.vbs) and gateway.pid, where the running gateway records the program file
it really loaded. (Its PYTHONPATH is no proof: the worker runs with Python's -I, which ignores it.) It never starts, stops or
repairs anything. The only file it writes is its small state file, so one fault alerts once a day.

The folder's name proves nothing, because a Hermes update can rewrite the folder. A folder holds the fixes when its
history contains FIXES_COMMIT and every SAFETY_FILES entry is still exactly as in that commit. An update that merges keeps
that history; one that resets to the new version drops it. After an approved change to a safety file, set FIXES_COMMIT to
the commit that made it.

  exit 0  fixes in place (or the gateway is not running: the other watchdogs own that)
  exit 1  fixes missing, or the folder is: the email, patient filter and stop fixes are not in use, or won't be after a restart
  exit 2  could not tell

Usage: hermes_folder_check.py [--fixes COMMIT] [--home ...\\hermes] [--alert]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import ntpath
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

FIXES_COMMIT = "37938fba99a"
SAFETY_FILES = ("agent/estop.py", "agent/outbound_guard.py", "agent/wa_health_mail.py",
                "agent/memory_patient_filter.py", "agent/vendor/ai_rules/patient_filter.py")
# Every live PYTHONPATH assignment in the launcher; commented-out lines don't count.
_PYTHONPATH = re.compile(r'^\s*env\.Item\("PYTHONPATH"\)\s*=\s*"([^"]*)"', re.I | re.M)
# The launcher since 28 Dec: gwRoot = ResolveGatewayRoot(first choice, fallback, seconds to wait, step)
_RESOLVED = re.compile(r'^\s*gwRoot\s*=\s*ResolveGatewayRoot\(\s*"([^"]+)"\s*,\s*"([^"]+)"', re.I | re.M)


def norm(path: str) -> str:
    return ntpath.normcase(ntpath.normpath(path.strip()))


def first_entry(value: str) -> str:
    return next((part for part in value.split(";") if part.strip()), "")


def launcher_folders(vbs: Path) -> list[str]:
    """The folders the launcher can start from, first choice first."""
    raw = vbs.read_bytes()
    text = raw.decode("utf-16") if raw[:2] in (b"\xff\xfe", b"\xfe\xff") else raw.decode("utf-8-sig", "replace")
    found = [folder for pair in _RESOLVED.findall(text) for folder in pair]
    found += [first_entry(value) for value in _PYTHONPATH.findall(text)]
    return list(dict.fromkeys(folder for folder in found if folder))


def git(folder: str, *args: str) -> int:
    """Exit code of a look-only git command in the folder."""
    return subprocess.run(["git", "--no-optional-locks", "-C", folder, *args], check=False, timeout=60, stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)).returncode


def fixes_missing(folder: str, fixes: str) -> str | None:
    """Why the folder doesn't hold the fixes, None when it does. Raises when git can't say."""
    if any(not (Path(folder) / name).is_file() for name in SAFETY_FILES):
        return "safety files are missing"
    if not (Path(folder) / ".git").exists():  # else git would answer for a parent folder
        raise OSError("not a git folder")
    if git(folder, "cat-file", "-e", "HEAD^{commit}"):
        raise OSError("git can't read the folder")
    # A folder that never had the fixes doesn't know the commit (128); one that was reset past them does (1).
    if git(folder, "cat-file", "-e", fixes + "^{commit}") or git(folder, "merge-base", "--is-ancestor", fixes, "HEAD"):
        return "its code no longer includes the fixes"
    changed = git(folder, "diff", "--quiet", fixes, "--", *SAFETY_FILES)
    if changed > 1:
        raise OSError("git can't compare the safety files")
    return "safety files differ from the approved ones" if changed else None


def start_time(pid: int) -> int | None:
    """A process's start time as Hermes records it (gateway/status.py); None when it is gone."""
    import psutil

    try:
        return int(Path(f"/proc/{pid}/stat").read_bytes().rsplit(b")", 1)[1].split()[19])
    except (OSError, IndexError, ValueError):
        pass
    try:
        return round(psutil.Process(pid).create_time() * 100)
    except psutil.NoSuchProcess:
        return None


def running_folder(home: Path) -> str | None:
    """The folder the live gateway loaded its code from, "" when its record doesn't say, None when it isn't running."""
    try:
        record = json.loads((home / "gateway.pid").read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None
    if record["kind"] != "hermes-gateway":
        return ""
    live = start_time(record["pid"])
    # Same process only: another program may have been given the number since. 200 = 2 s, Hermes's own allowance.
    if live is None or abs(live - int(record["start_time"])) > 200:
        return None
    folder, _, tail = norm(record["argv"][0]).rpartition(r"\hermes_cli" + "\\")
    return folder if tail == "main.py" else ""


_QC_TARGET = re.compile(r"[A-Za-z]:\\[^\"'\s]+?\.(?:exe|py|ps1|cmd|bat)", re.I)


def missing_quick_command_targets(home: Path) -> list[str]:
    """Look-only: quick_commands executables/scripts (default + joshmail) that no longer exist. Notes only, never an alert."""
    missing: list[str] = []
    for cfg in (home / "config.yaml", home / "profiles" / "joshmail" / "config.yaml"):
        try:
            lines = cfg.read_text(encoding="utf-8-sig", errors="replace").splitlines()
        except OSError:
            continue
        inside = False
        for line in lines:
            if re.match(r"^quick_commands:", line):
                inside = True
                continue
            if inside and re.match(r"^\S", line) and not line.startswith("#"):
                inside = False
            if inside:
                for target in _QC_TARGET.findall(line):
                    if not os.path.exists(target) and target not in missing:
                        missing.append(target)
    return missing


def check(home: Path, fixes: str = FIXES_COMMIT) -> tuple[int, str, list[str]]:
    """(exit code, plain message, notes)"""
    wrong, unsure, notes = [], [], []

    def look(folder: str, fault: str, doubt: str) -> bool:
        try:
            why = fixes_missing(folder, fixes)
        except Exception as exc:  # look-only: anything unreadable is "can't tell", never a crash
            unsure.append(f"{doubt} ({type(exc).__name__})")
            return False
        if why:
            wrong.append(f"{fault} ({why})")
        return not why

    vbs = home / "gateway-service" / "Hermes_Gateway.vbs"
    try:
        folders = launcher_folders(vbs)
        if vbs.stat().st_mode & stat.S_IWRITE:
            notes.append("startup file is not read-only")
    except (OSError, UnicodeError) as exc:
        folders = None
        unsure.append(f"the startup file can't be read ({type(exc).__name__})")
    if folders == []:
        unsure.append("the startup file names no folder")
    elif folders:
        there = [folder for folder in folders if (Path(folder) / "hermes_cli" / "main.py").is_file()]
        if not there:  # D: is a virtual drive: it was missing after the 25 Dec restart
            return 1, ("AMBER Hermes can't start with its safety fixes: its program folder is missing. "
                       "Don't open Hermes, because an older copy without the fixes could start. "
                       "Tell Claude: \"bring back the Hermes folder\"."), ["folder missing"]
        if there[0] != folders[0]:
            notes.append("first-choice folder is missing, so the fallback starts next")
        look(there[0], "Hermes will start without them next time", "the folder Hermes starts from can't be checked")
        for spare in there[1:]:
            look(spare, "the fallback copy lacks them", "the fallback copy can't be checked")
    try:
        folder = running_folder(home)
        if folder is None:
            notes.append("gateway not running")
        elif not folder:
            unsure.append("the running Hermes doesn't show its folder")
        elif look(folder, "Hermes is running without them now", "the running Hermes can't be checked"):
            notes.append("running Hermes confirmed")
    except Exception as exc:  # look-only: anything unreadable is "can't tell", never a crash
        unsure.append(f"the running Hermes can't be checked ({type(exc).__name__})")
    try:
        gone = missing_quick_command_targets(home)
        if gone:
            notes.append("quick command target missing: " + ", ".join(gone[:5]))
    except Exception:  # look-only
        pass
    if wrong:
        return 1, ("AMBER Hermes's email, patient filter and stop fixes are not all in place. Probably a Hermes update. "
                   + "; ".join(wrong) + ". Tell Claude: \"put the Hermes fixes back\"."), notes
    if unsure:
        return 2, "AMBER Could not confirm Hermes is using its safety fixes: " + "; ".join(unsure) + ".", notes
    return 0, "OK Hermes has its safety fixes.", notes


def alert(home: Path, code: int, message: str, today: str) -> bool:
    """Send through the PC's own alert helper, once a day for the same result."""
    state = home / "run" / "hermes-folder-check.json"
    try:
        last = json.loads(state.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        last = {}
    if last == {"code": code, "day": today}:
        return False
    if code:
        sent = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
                               str(home / "pc-control" / "notify-josh.ps1"), message], check=False, timeout=60)
        if sent.returncode:
            print(f"alert not sent (exit {sent.returncode})", file=sys.stderr)
            return False  # not recorded, so the next run tries again
    state.parent.mkdir(parents=True, exist_ok=True)
    state.write_text(json.dumps({"code": code, "day": today}), encoding="utf-8")
    return bool(code)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Look-only: does Hermes hold its safety fixes?")
    parser.add_argument("--fixes", default=FIXES_COMMIT)
    parser.add_argument("--home", type=Path, default=Path(os.environ.get("LOCALAPPDATA", ".")) / "hermes")
    parser.add_argument("--alert", action="store_true")
    args = parser.parse_args(argv)
    code, message, notes = check(args.home, args.fixes)
    print(message + (f" [{'; '.join(notes)}]" if notes else ""))
    if args.alert:
        alert(args.home, code, message, dt.date.today().isoformat())
    return code


if __name__ == "__main__":
    raise SystemExit(main())
