"""Tells the Hub once a day how many minor alerts the 7 am summary listed: fixed labels and counts, never alert text.

Runs as its own scheduled task, Hermes_MinorAlertsToHub, every 10 minutes from 7:05 to 8:05 am, and stops after one success.
Kept apart from Hermes_MorningQueue so its result can't hide a failed summary. Sends no message to Josh.
"""
import collections
import datetime as dt
import importlib.util
import json
import re
import sys
import urllib.request
from pathlib import Path

ALERTS = Path.home() / "hermes-cloud-inbox" / "alerts"
HUB_URL = "https://edge.joshsimpson.me/api/checkin"
HUB_CRED = "HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN"
DAILY_BACKUP = Path.home() / "Tools/OpenClaw/BrowserNode/daily_backup.py"
# The only labels that may leave the PC, copied from alert-triage.ps1. Its other labels can be an alert's own
# heading, so they are counted, never sent.
LABELS = {
    "A PC background check missed its turn",
    "A PC history file has grown large",
    "A connector may need signing in again",
    "A connector needs signing in again",
    "Agent documents or skills are out of step",
    "Dot didn't pick up a job in time",
    "Hermes Cloud had a background job problem",
    "Hermes Cloud was short of memory",
    "Hermes Cloud was slow to answer a test",
    "PC disk space is getting low",
    "PC health checks ran a repair",
    "Paperclip has blocked, waiting or overdue tasks",
    "The Paperclip server needs a restart to finish its updates",
    "Some Paperclip agent jobs failed",
    "The PC was short of memory for a while",
    "The PC's local AI model stopped",
    "The Paperclip watch couldn't read the task board",
    "The agents' rules check found a mismatch",
}
BRIEF = {"Paperclip isn't answering": "Paperclip was down briefly", "OpenClaw isn't answering": "OpenClaw was down briefly"}
OTHER = "Other minor alerts"
LIMIT = 200


def build_note(lines):
    """The exact format the Hub accepts. Anything that doesn't fit is counted under OTHER."""
    counts = collections.Counter()
    for line in lines:
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get("reason") != "list":
            continue  # alerts held overnight are not minor
        label = re.split(r"[:.]", str(row.get("label") or ""))[0].strip()
        if str(row.get("label") or "").endswith("(brief, fixed itself)"):
            label = next((text for start, text in BRIEF.items() if label.startswith(start)), OTHER)
        elif label not in LABELS:
            label = OTHER
        counts[label] += 1
    total = sum(counts.values())
    if not total:
        return "No minor alerts"
    head = f"{total} minor alert{'' if total == 1 else 's'}: "
    other = counts.pop(OTHER, 0)
    ranked = counts.most_common()
    for keep in range(len(ranked), -1, -1):
        rest = other + sum(n for _, n in ranked[keep:])
        items = ranked[:keep] + ([(OTHER, rest)] if rest else [])
        note = head + "; ".join(f"{label} ({n})" for label, n in items)
        if len(note) <= LIMIT:
            return note
    raise AssertionError("unreachable: the last try holds one short item")


def todays_note(alerts, today):
    """None means the summary hasn't gone yet, so try again on the task's next turn."""
    sent = sorted((alerts / "morning-sent").glob(f"{today:%Y%m%d}-*.jsonl"))
    if sent:
        return build_note(line for f in sent for line in f.read_text(encoding="utf-8-sig").splitlines())
    if any((alerts / name).exists() for name in ("morning-queue.jsonl", "morning-queue.sending.jsonl")):
        return None
    return "No minor alerts"


def post(note):
    spec = importlib.util.spec_from_file_location("openclaw_daily_backup", DAILY_BACKUP)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    token = mod._read_credman_token(HUB_CRED)
    if not token:
        raise RuntimeError("no Hub key")
    body = {"agent": "pc-minor-alerts", "kind": "timer", "host": "windows-pc", "status": "ok", "interval_min": 1440, "note": note}
    req = urllib.request.Request(HUB_URL, data=json.dumps(body).encode(), method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "pc-minor-alerts"})
    with urllib.request.urlopen(req, timeout=20) as res:
        if res.status != 200:
            raise RuntimeError(f"Hub answered {res.status}")


def main(argv):
    now = dt.datetime.now(dt.timezone(dt.timedelta(hours=8)))
    marker = ALERTS / "minor-alerts-told.txt"
    if "--dry-run" in argv:
        print(todays_note(ALERTS, now))
        return 0
    if now.hour < 7 or (marker.exists() and marker.read_text().strip() == f"{now:%Y-%m-%d}"):
        return 0
    note = todays_note(ALERTS, now)
    if note is None:
        return 0
    try:
        post(note)
    except Exception as err:  # the next turn tries again; the type only, so no address or key is logged
        print(f"Hub check-in failed ({type(err).__name__})")
        return 1
    marker.write_text(f"{now:%Y-%m-%d}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
