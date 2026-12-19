"""Propose registry items unused for 30+ days (JOSA-1103). Propose only: never edits the registry."""
import argparse
from datetime import date, datetime, timezone
import json

import build

THRESHOLD_DAYS = 30


def parse_seen(value):
    """Return a UTC date for an ISO timestamp, or None when it is unusable."""
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return stamp.astimezone(timezone.utc).date()


def retired_ids(registry_root=None):
    folder = (registry_root or build.REGISTRY) / "retired-agents"
    return {path.stem for path in folder.glob("*.json")}


def build_proposals(registry, last_seen, as_of, retired=frozenset()):
    propose, no_data = [], []
    for category in sorted(registry):
        for item in registry[category]:
            if item.get("status") == "retired" or (category == "agents" and item["id"] in retired):
                continue
            key = f"{category}:{item['id']}"
            raw = last_seen.get(key)
            seen = parse_seen(raw)
            if seen is None:
                no_data.append(key)
                continue
            days = (as_of - seen).days
            if days >= THRESHOLD_DAYS:
                propose.append({"id": key, "owner": item.get("owner"), "lastSeen": raw, "daysUnused": days})
    propose.sort(key=lambda entry: entry["id"])
    return {"generatedAt": as_of.isoformat(), "propose": propose, "noData": sorted(no_data)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--last-seen", required=True, help='JSON file {"<category>:<id>": "ISO time"}')
    parser.add_argument("--as-of", help="YYYY-MM-DD (default: today UTC)")
    args = parser.parse_args()
    try:
        as_of = date.fromisoformat(args.as_of) if args.as_of else datetime.now(timezone.utc).date()
        with open(args.last_seen, encoding="utf-8") as handle:
            last_seen = json.load(handle)
        if not isinstance(last_seen, dict):
            raise ValueError("last-seen file must be a JSON object")
        report = build_proposals(build.load_registry(), last_seen, as_of, retired_ids())
    except (OSError, ValueError) as exc:
        parser.exit(1, f"retire_proposals: {exc}\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
