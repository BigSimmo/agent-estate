"""Preview registry expiry nudges or apply one reviewed Paperclip operation."""
import argparse
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import sqlite3

import build

AGE_LIMIT_DAYS = 7
UNASSIGNED = "unassigned"


def stage_for(remaining):
    if remaining < 0:
        return "expired"
    if remaining <= 14:
        return "14-day"
    if remaining <= 30:
        return "30-day"
    return None


def build_nudges(registry, as_of, state=None):
    """Return the nudge report. `state` is {"raised": {key: {"owner", "raisedOn"}}}."""
    raised = (state or {}).get("raised", {})
    # Reuse the Hub expiry projection; excludes personal/billing renewals (Todoist + Calendar, 29 Dec 2026).
    expiries = build.hub_checks({"agents": [], **registry})["expiries"]
    owners = {
        f"{category}:{item['id']}": item.get("owner")
        for category in ("credentials", "connections") for item in registry.get(category, [])
        if not item.get("retired")
    }
    current, nudges, unassigned = {}, [], []
    for entry in expiries:
        if entry["id"] not in owners:
            continue
        stage = stage_for((date.fromisoformat(entry["expiresOn"]) - as_of).days)
        if stage is None:
            continue
        category, _, id_ = entry["id"].partition(":")
        owner = owners[entry["id"]]
        if not owner or owner == "unknown":
            owner = UNASSIGNED
            unassigned.append(entry["id"])
        key = f"{category}:{id_}:{stage}:{entry['expiresOn']}"
        current[key] = owner
        if key not in raised:
            nudges.append({"key": key, "category": category, "id": id_, "owner": owner,
                           "stage": stage, "expiresOn": entry["expiresOn"]})
    reassign = [
        {"key": key, "owner": raised[key]["owner"], "raisedOn": raised[key]["raisedOn"]}
        for key in current if key in raised
        and current[key] == raised[key]["owner"]
        and (as_of - date.fromisoformat(raised[key]["raisedOn"])).days > AGE_LIMIT_DAYS
    ]
    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "asOf": as_of.isoformat(),
        "nudges": nudges,
        "reassign": reassign,
        "unassigned": unassigned,
    }


def record(report, state, as_of):
    """Return a new state with the report's nudges marked as raised."""
    raised = dict((state or {}).get("raised", {}))
    for n in report["nudges"]:
        raised[n["key"]] = {"owner": n["owner"], "raisedOn": as_of.isoformat()}
    return {"raised": raised}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--as-of", type=date.fromisoformat, required=True, help="date in Perth (YYYY-MM-DD)")
    parser.add_argument("--state", type=Path, help="JSON state file of nudges already raised")
    parser.add_argument("--write-state", action="store_true", help="record new nudges in the state file")
    parser.add_argument("--journal", type=Path, help="private SQLite live journal outside this checkout")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--apply", metavar="KEY", help="create one backlog nudge")
    operation.add_argument("--undo", metavar="KEY", help="restore the previous assignee of one confirmed reassignment")
    operation.add_argument("--reconcile", metavar="KEY", help="verify a pending nudge receipt without a Paperclip write")
    parser.add_argument("--to", metavar="AGENT", help="reassign one eligible backlog nudge to this registry agent")
    args = parser.parse_args()
    if args.write_state and args.state is None:
        parser.error("--write-state requires --state")
    if args.to and not args.apply:
        parser.error("--to requires --apply")
    if (args.apply or args.undo or args.reconcile) and (args.journal is None or args.state or args.write_state):
        parser.error("live operations require --journal and cannot use simulated state")
    if args.journal and (args.state or args.write_state):
        parser.error("--journal cannot be combined with simulated state")
    try:
        if args.journal:
            import nudge_live

            print(json.dumps(nudge_live.run(args, build.load_registry(), build_nudges), indent=2))
            return
        state = build.read_json(args.state) if args.state and args.state.exists() else {}
        report = build_nudges(build.load_registry(), args.as_of, state)
        if args.write_state:
            args.state.write_text(json.dumps(record(report, state, args.as_of), indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
    except (OSError, ValueError, KeyError, TypeError, RuntimeError, sqlite3.Error) as exc:
        parser.exit(1, f"nudge: {exc}\n")


if __name__ == "__main__":
    main()
