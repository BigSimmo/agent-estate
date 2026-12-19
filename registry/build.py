"""Build the registry views with Python's standard library."""
import argparse
from datetime import date
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = ROOT / "registry"
KINDS = ("agents", "automations", "connections", "servers", "mailboxes", "projects", "browser-routes", "credentials", "renewals")
ITEM_ID = re.compile(r"[a-z0-9][a-z0-9_-]*")
EXPECTED_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+:/-]{0,63}")
RENEWAL_KIND = {"card", "subscription", "renewal"}
PAPERCLIP_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def read_json(path):
    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"{path}: duplicate key {key}")
            result[key] = value
        return result

    return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_keys)


def load_registry():
    registry = {}
    for kind in KINDS:
        items = []
        paperclip_ids = set()
        checker_orders = set()
        category = REGISTRY / kind
        paths = [] if kind == "renewals" and not category.exists() else sorted(category.iterdir())
        for path in paths:
            if path.suffix != ".json" or not ITEM_ID.fullmatch(path.stem):
                raise ValueError(f"{path}: expected a JSON file with a stable ID")
            item = read_json(path)
            if not isinstance(item, dict) or not all(
                isinstance(item.get(key), str) and item[key].strip()
                for key in ("name", "source")
            ):
                raise ValueError(f"{path}: missing name or source")
            allowed = {"name", "source"}
            allowed |= {
                "agents": {"paperclipId", "status", "recovery", "expectedVersion"},
                "projects": {"paperclipId"},
                "connections": {"owner", "signInMethod", "expiresOn", "clients"},
                "credentials": {"owner", "signInMethod", "expiresOn"},
                "renewals": {"kind", "owner", "expiresOn"},
                "browser-routes": {"order", "testCadence", "lastTest"},
                "mailboxes": {"dashboard", "owner", "backupCandidate", "backup", "checkedOn"},
                "automations": {"checker", "checkerOrder", "host", "cadence", "dashboard"},
            }.get(kind, set())
            if item.keys() - allowed:
                raise ValueError(f"{path}: unknown fields")
            if "expectedVersion" in item and (
                not isinstance(item["expectedVersion"], str) or not EXPECTED_VERSION.fullmatch(item["expectedVersion"])
            ):
                raise ValueError(f"{path}: invalid expected version")
            if kind == "renewals":
                if item.get("kind") not in RENEWAL_KIND or not item.get("owner") or "expiresOn" not in item:
                    raise ValueError(f"{path}: missing renewal metadata")
                if item["kind"] == "card" and any(
                    not re.fullmatch(r"[A-Za-z _-]+", value) for value in (path.stem, item["name"], item["owner"])
                ):
                    raise ValueError(f"{path}: card metadata must use labels without digits")
            if "paperclipId" in item:
                value = item["paperclipId"]
                if not isinstance(value, str) or not PAPERCLIP_ID.fullmatch(value) or value in paperclip_ids:
                    raise ValueError(f"{path}: invalid or duplicate Paperclip ID")
                paperclip_ids.add(value)
            if (kind == "mailboxes" or "dashboard" in item) and not isinstance(item.get("dashboard"), bool):
                raise ValueError(f"{path}: explicitly set dashboard visibility")
            if kind == "mailboxes":
                checked = item.get("checkedOn")
                if (item.get("owner") != "hermes-cloud" or item.get("backupCandidate") != "dot"
                        or "backup" not in item or item["backup"] is not None
                        or not isinstance(checked, str) or date.fromisoformat(checked).isoformat() != checked
                        or (path.stem == "wa-health" and item["dashboard"])):
                    raise ValueError(f"{path}: invalid mail routing or privacy; Dot test pending")
            if "checker" in item:
                job = item["checker"]
                if not isinstance(job, dict) or job.get("id") != path.stem:
                    raise ValueError(f"{path}: automation checker ID differs from filename")
                order = item.get("checkerOrder")
                if type(order) is not int or order < 0 or order in checker_orders:
                    raise ValueError(f"{path}: invalid or duplicate checker order")
                checker_orders.add(order)
            if kind in ("connections", "credentials"):
                if not item.get("owner") or not item.get("signInMethod") or "expiresOn" not in item:
                    raise ValueError(f"{path}: missing connection or credential metadata")
            expires = item.get("expiresOn")
            if expires is not None and (not isinstance(expires, str) or date.fromisoformat(expires).isoformat() != expires):
                raise ValueError(f"{path}: expiry must be YYYY-MM-DD")
            items.append({"id": path.stem, **item})
        if not items and kind != "renewals":
            raise ValueError(f"Empty registry category: {kind}")
        if kind == "browser-routes":
            items.sort(key=lambda item: item["order"])
            if [item["order"] for item in items] != list(range(1, len(items) + 1)):
                raise ValueError("Browser route order must be consecutive")
        registry[kind] = items
    return registry


def fingerprints(rules_root):
    config = read_json(REGISTRY / "rules.json")
    files = config["files"]
    if not isinstance(files, list) or not 1 <= len(files) <= 24 or len(set(files)) != len(files):
        raise ValueError("Expected 1 to 24 distinct rule files")
    rules = {}
    for name in sorted(files):
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,47}", name):
            raise ValueError(f"Invalid rule filename: {name}")
        content = (rules_root / name).read_bytes().replace(b"\r\n", b"\n")
        rules[name] = hashlib.sha256(content).hexdigest()
    return {"agent": config["source"], "kind": "source", "rules": rules}


def credential_alerts(records, as_of):
    alerts = []
    for item in records:
        if item["expiresOn"] is None:
            continue
        remaining = (date.fromisoformat(item["expiresOn"]) - as_of).days
        if remaining <= 14:
            alerts.append({
                "key": f"credential-expiry:{item['id']}:{item['expiresOn']}",
                "title": f"Credential expiry: {item['name']}",
                "owner": item["owner"],
                "expiresOn": item["expiresOn"],
            })
    return alerts


def hub_checks(registry):
    # Only metadata needed by the Hub scheduler crosses the repository boundary.
    return {
        "agents": [
            {"id": agent["id"], "expectedVersion": agent["expectedVersion"]}
            for agent in registry["agents"] if "expectedVersion" in agent
        ],
        "connections": [connection["id"] for connection in registry["connections"]],
        "expiries": [
            {"id": f"{category}:{item['id']}", "expiresOn": item["expiresOn"]}
            for category in ("credentials", "connections", "renewals")
            for item in registry[category] if item["expiresOn"] is not None
        ],
    }


def dashboard_item(kind, item):
    fields = ["id", "name"]
    if kind == "agents":
        fields.append("status")
    if kind == "connections":
        fields.extend(("signInMethod", "expiresOn"))
    if kind == "browser-routes":
        fields.extend(("testCadence", "lastTest"))
    return {key: item[key] for key in fields if key in item}


def build(view, registry, rules_root=None, as_of=None):
    if view == "hub-checks":
        return hub_checks(registry)
    if view == "credential-expiries":
        return credential_alerts(registry["credentials"], as_of)
    if view == "fingerprints":
        return fingerprints(rules_root)
    if view == "automation-register":
        monitored = (item for item in registry["automations"] if "checker" in item)
        jobs = [item["checker"] for item in sorted(monitored, key=lambda item: item["checkerOrder"])]
        if not jobs:
            raise ValueError("No automation checker jobs")
        return {"version": 1, "source": "registry/automations/", "hubIssue": "JOSA-770", "jobs": jobs}
    if view == "dashboard":
        return {
            kind: [
                dashboard_item(kind, item)
                for item in items
                if item.get("dashboard", True)
            ]
            for kind, items in registry.items() if kind not in ("credentials", "renewals")
        }
    return registry


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("view", choices=("dashboard", "paperclip", "fingerprints", "automation-register", "credential-expiries", "hub-checks"))
    parser.add_argument("--rules-root", type=Path, help="path to the ai-rules checkout")
    parser.add_argument("--output", type=Path, help="write the JSON to a file")
    parser.add_argument("--as-of", type=date.fromisoformat, help="date in Perth (YYYY-MM-DD)")
    args = parser.parse_args()
    if args.view == "fingerprints" and args.rules_root is None:
        parser.error("fingerprints requires --rules-root pointing at ai-rules")
    if args.view == "credential-expiries" and args.as_of is None:
        parser.error("credential-expiries requires --as-of")
    try:
        payload = build(args.view, load_registry(), args.rules_root, args.as_of)
        content = json.dumps(payload, indent=2) + "\n"
        if args.output:
            args.output.write_bytes(content.encode("utf-8"))
        else:
            print(content, end="")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, f"registry: {exc}\n")


if __name__ == "__main__":
    main()
