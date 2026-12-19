"""Dry-run owner nudges for expiring registry items (JOSA-1042). Never writes unless --write-state."""
import argparse
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path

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
    # Reuse the Hub expiry projection; it lists credentials, connections and renewals only.
    expiries = build.hub_checks({"agents": [], **registry})["expiries"]
    owners = {
        f"{category}:{item['id']}": item.get("owner")
        for category in ("credentials", "connections", "renewals") for item in registry.get(category, [])
    }
    current, nudges, unassigned = {}, [], []
    for entry in expiries:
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
    args = parser.parse_args()
    if args.write_state and args.state is None:
        parser.error("--write-state requires --state")
    try:
        state = build.read_json(args.state) if args.state and args.state.exists() else {}
        report = build_nudges(build.load_registry(), args.as_of, state)
        if args.write_state:
            args.state.write_text(json.dumps(record(report, state, args.as_of), indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, f"nudge: {exc}\n")


if __name__ == "__main__":
    main()
