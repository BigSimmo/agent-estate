#!/usr/bin/env python3
"""Deliver the alerts that notify-josh.ps1 held overnight or during calm and ward time.

notify-josh.ps1 writes them to alerts/morning-queue.jsonl, and nothing read that file. This turns everything waiting
into one summary on the normal alert route, between 7 am and 9 pm Perth, once every hold in the file has ended. The
queue is renamed rather than deleted, so nothing is lost. Minor alerts in the same file (reason "list", written by
alert-triage.ps1) stay there for the 7 am summary that send-morning-queue.ps1 sends. Run hourly by openclaw-health-probe.py.
Usage: python held-alerts-digest.py [--dry-run]
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

PERTH = timezone(timedelta(hours=8))
HERMES = Path(os.environ.get("LOCALAPPDATA", r"C:\Users\joshs\AppData\Local")) / "hermes"
MODE_FILE, CALM_FILE = HERMES / "pc-control" / "context-mode.json", HERMES / "run" / "calm-mute.json"
MAX_LINES, MAX_CHARS = 12, 160
RANK = {"RED": 0, "ESTOP": 0, "AMBER": 1}


def _held_until(entry: dict) -> datetime | None:
    try:
        until = datetime.fromisoformat(str(entry.get("until")))
    except ValueError:
        return None
    return until if until.tzinfo else until.replace(tzinfo=PERTH)


def _summary(entries: list[dict], damaged: int) -> str:
    counts: dict[tuple[str, str], int] = {}
    for entry in entries:
        lines = str(entry.get("text") or "").strip().splitlines() or ["(no text)"]
        key = (str(entry.get("severity") or "AMBER"), lines[0][:MAX_CHARS])
        counts[key] = counts.get(key, 0) + 1
    ordered = sorted(counts.items(), key=lambda item: RANK.get(item[0][0], 2))
    body = [f"[PC] {len(entries)} alert(s) were held while you were off duty."]
    body += [f"- {severity}: {text}" + (f" (x{n})" if n > 1 else "") for (severity, text), n in ordered[:MAX_LINES]]
    if len(ordered) > MAX_LINES:
        body.append(f"- and {len(ordered) - MAX_LINES} more, in the held alerts file on the PC")
    if damaged:
        body.append(f"- {damaged} held alert(s) could not be read")
    return "\n".join(body)


def _read(path: Path) -> tuple[list[dict], int]:
    entries, damaged = [], 0
    for line in path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            entry = None
        if isinstance(entry, dict):
            entries.append(entry)
        else:
            damaged += 1
    return entries, damaged


def _is_minor(entry: dict) -> bool:
    return entry.get("reason") == "list"


def _mode(path: Path) -> str:
    """The current mode, read as notify-josh.ps1 reads it: anything missing or odd means the ordinary "build"."""
    try:
        return str(json.loads(path.read_text(encoding="utf-8-sig"))["mode"]).strip().lower()
    except (OSError, ValueError, KeyError, TypeError):
        return "build"


def _calm_until(path: Path) -> datetime | None:
    """When the current calm time ends, read as notify-josh.ps1 reads it: anything missing or odd means no calm time."""
    try:
        state = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None
    return _held_until(state) if isinstance(state, dict) else None


def _on_hold(entries: list[dict], now: datetime, mode_file: Path, calm_file: Path) -> bool:
    # Alerts held for ward, off or clinic time carry no end time, so the current mode decides. Calm time may have been
    # started or extended since an alert was held, so the current state counts as well as each alert's own end time.
    mode = _mode(mode_file)
    if mode in ("ward", "off") or (mode == "clinic" and any("mode-clinic" in str(e.get("reason")) for e in entries)):
        return True
    ends = [_calm_until(calm_file)] + [_held_until(entry) for entry in entries]
    return any(end and end > now for end in ends)


def _put_back(sent: Path, queue: Path) -> None:
    if not queue.exists():
        os.rename(sent, queue)
        return
    with queue.open("a", encoding="utf-8") as fh:  # new alerts arrived meanwhile: keep both
        fh.write(sent.read_text(encoding="utf-8-sig", errors="replace").rstrip("\n") + "\n")
    os.rename(sent, sent.with_suffix(".returned"))


def deliver(alerts: Path, now: datetime | None = None, dry_run: bool = False, mode_file: Path = MODE_FILE,
            calm_file: Path = CALM_FILE) -> str:
    now = (now or datetime.now(PERTH)).astimezone(PERTH)
    queue = alerts / "morning-queue.jsonl"
    if not queue.exists() or not 7 <= now.hour < 21:
        return "no held alerts due"
    entries, damaged = _read(queue)
    entries = [e for e in entries if not _is_minor(e)]
    if not entries and not damaged:
        return "no held alerts due"
    if _on_hold(entries, now, mode_file, calm_file):
        return "held alerts still on hold"
    if dry_run:
        return f"dry-run: {len(entries)} held alert(s) due"
    stamp = now.strftime("%Y%m%d-%H%M%S")
    # Rename, then read again: an alert written since the look above is in the renamed file, and a later one starts a
    # new file. If a writer has it open, Windows refuses the rename and the next hour tries.
    sent = alerts / f"morning-queue-{stamp}.jsonl"
    os.rename(queue, sent)
    try:
        entries, damaged = _read(sent)
        minor = [e for e in entries if _is_minor(e)]
        entries = [e for e in entries if not _is_minor(e)]
        if _on_hold(entries, now, mode_file, calm_file):  # the late alert may itself be held
            _put_back(sent, queue)
            return "held alerts still on hold"
        (alerts / "new").mkdir(parents=True, exist_ok=True)
        tmp = alerts / "new" / f"{stamp}-AMBER-held.tmp"
        tmp.write_text(_summary(entries, damaged), encoding="utf-8")
        os.replace(tmp, tmp.with_suffix(".txt"))
    except BaseException:
        _put_back(sent, queue)
        raise
    if minor:
        with queue.open("a", encoding="utf-8") as fh:
            fh.writelines(json.dumps(e, ensure_ascii=False) + "\n" for e in minor)
    return f"delivered {len(entries)} held alert(s)"


if __name__ == "__main__":
    folder = Path(os.environ.get("HERMES_ALERTS_DIR", r"C:\Users\joshs\hermes-cloud-inbox\alerts"))
    print(deliver(folder, dry_run="--dry-run" in sys.argv[1:]))
