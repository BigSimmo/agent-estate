"""Build the registry views with Python's standard library."""
import argparse
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = ROOT / "registry"
KINDS = ("agents", "automations", "connections", "servers", "mailboxes", "projects", "browser-routes", "credentials", "renewals", "incidents", "data-map")
OPTIONAL_KINDS = ("renewals", "incidents", "data-map")
# Registers that are views of their own: never part of status, dashboard or Paperclip inventories.
SEPARATE_KINDS = ("incidents", "data-map")
PRIVACY_CLASSES = ("public", "internal", "private", "work-mail", "patient")
PLACES = ("PC", "VM", "Cloud")
MONITORING_MODES = ("live", "paused", "on-demand", "passive", "paid-unprobed", "sensitive")
SYSTEM_MAP_KINDS = ("agents", "servers", "connections", "browser-routes")
DIGIT_RUN = re.compile(r"\d{6,}")
ITEM_ID = re.compile(r"[a-z0-9][a-z0-9_-]*")
EXPECTED_VERSION = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+:/-]{0,63}")
INCIDENT_STATUS = ("open", "closed")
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


def check_label(path, key, value):
    # Coarse labels only: a connection id or service label. No digit runs, "@", URLs or vault references.
    if not isinstance(value, str) or not ITEM_ID.fullmatch(value) or DIGIT_RUN.search(value):
        raise ValueError(f"{path}: {key} must be a lowercase service label or connection id without long numbers")


def check_label_list(path, key, values):
    if not isinstance(values, list) or len(set(map(str, values))) != len(values):
        raise ValueError(f"{path}: {key} must be a list of distinct labels")
    for value in values:
        check_label(path, key, value)


def check_incident(path, item):
    if not isinstance(item.get("owner"), str) or not item["owner"].strip():
        raise ValueError(f"{path}: incident needs an owner")
    if item.get("status") not in INCIDENT_STATUS:
        raise ValueError(f"{path}: incident status must be open or closed")
    for key in ("openedOn", "closedOn"):
        value = item.get(key)
        if key in item or key == "openedOn":
            if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
                raise ValueError(f"{path}: {key} must be YYYY-MM-DD")
    if item["status"] == "closed" and "closedOn" not in item:
        raise ValueError(f"{path}: closed incident needs closedOn")
    if item["status"] == "open" and "closedOn" in item:
        raise ValueError(f"{path}: open incident cannot have closedOn")


def check_data_map(path, item):
    # Locations only: no content, no identifiers. Any 6+ digit run or "@" is refused in every string value.
    for key in ("location", "infoKind", "owner"):
        if not isinstance(item.get(key), str) or not item[key].strip():
            raise ValueError(f"{path}: data-map record needs {key}")
    if item.get("privacyClass") not in PRIVACY_CLASSES:
        raise ValueError(f"{path}: privacyClass must be one of {', '.join(PRIVACY_CLASSES)}")
    for key, value in item.items():
        if isinstance(value, str) and ("@" in value or DIGIT_RUN.search(value)):
            raise ValueError(f"{path}: {key} must not contain an @ sign or a long number")


def load_registry():
    registry = {}
    for kind in KINDS:
        registry[kind] = load_category(kind, REGISTRY / kind)
    return registry


def load_category(kind, category):
    items = []
    paperclip_ids = set()
    checker_orders = set()
    paths = [] if kind in OPTIONAL_KINDS and not category.exists() else sorted(
        path for path in category.iterdir() if path.name != ".gitkeep")
    for path in paths:
        if path.suffix != ".json" or not ITEM_ID.fullmatch(path.stem):
            raise ValueError(f"{path}: expected a JSON file with a stable ID")
        item = read_json(path)
        if not isinstance(item, dict) or not all(
            isinstance(item.get(key), str) and item[key].strip()
            for key in ("name", "source")
        ):
            raise ValueError(f"{path}: missing name or source")
        allowed = {"name", "source", "checkedOn"}
        if kind in SYSTEM_MAP_KINDS:
            allowed.update(("place", "monitoring"))
        if kind in ('credentials', 'connections'):
            allowed.update(('renewOn', 'replacementPath'))
        if 'removeOn' in item:
            allowed.update(('owner', 'removeOn', 'deletion'))
        allowed |= {
            "agents": {"paperclipId", "status", "recovery", "expectedVersion", "agentBrowser", "allowedServices"},
            "projects": {"paperclipId"},
            "connections": {"owner", "signInMethod", "expiresOn", "clients", "testCall", "version"},
            "credentials": {"owner", "signInMethod", "expiresOn", "service"},
            "renewals": {"kind", "owner", "expiresOn"},
            "incidents": {"owner", "openedOn", "status", "closedOn"},
            "data-map": {"location", "infoKind", "privacyClass", "owner"},
            "browser-routes": {"order", "testCadence", "lastTest"},
            "mailboxes": {"dashboard", "owner", "backupCandidate", "backup"},
            "automations": {"checker", "checkerOrder", "host", "cadence", "dashboard", "scheduled"},
        }.get(kind, set())
        if item.keys() - allowed:
            raise ValueError(f"{path}: unknown fields")
        for key in ("testCall", "version"):
            if key in item and (not isinstance(item[key], str) or not item[key].strip()):
                raise ValueError(f"{path}: {key} must be a non-empty string")
        if kind in SYSTEM_MAP_KINDS:
            if "place" in item and item["place"] not in PLACES:
                raise ValueError(f"{path}: place must be one of {', '.join(PLACES)}")
            if "monitoring" in item and item["monitoring"] not in MONITORING_MODES:
                raise ValueError(f"{path}: monitoring must be one of {', '.join(MONITORING_MODES)}")
        if "agentBrowser" in item and (
            not isinstance(item["agentBrowser"], str)
            or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?", item["agentBrowser"])
        ):
            raise ValueError(f"{path}: agentBrowser must be a safe agent id (profile josh-agent-<id>)")
        if "expectedVersion" in item and (
            not isinstance(item["expectedVersion"], str) or not EXPECTED_VERSION.fullmatch(item["expectedVersion"])
        ):
            raise ValueError(f"{path}: invalid expected version")
        if "allowedServices" in item:
            check_label_list(path, "allowedServices", item["allowedServices"])
        if "service" in item:
            check_label(path, "service", item["service"])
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
        if "scheduled" in item and not isinstance(item["scheduled"], bool):
            raise ValueError(f"{path}: scheduled must be true or false")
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
        if kind == "incidents":
            check_incident(path, item)
        if kind == "data-map":
            check_data_map(path, item)
        expires = item.get("expiresOn")
        if expires is not None and (not isinstance(expires, str) or date.fromisoformat(expires).isoformat() != expires):
            raise ValueError(f"{path}: expiry must be YYYY-MM-DD")
        checked = item.get("checkedOn")
        if "checkedOn" in item and (not isinstance(checked, str) or date.fromisoformat(checked).isoformat() != checked):
            raise ValueError(f"{path}: checkedOn must be YYYY-MM-DD")
        items.append({"id": path.stem, **item})
    if not items and kind not in OPTIONAL_KINDS:
        raise ValueError(f"Empty registry category: {kind}")
    if kind == "browser-routes":
        items.sort(key=lambda item: item["order"])
        if [item["order"] for item in items] != list(range(1, len(items) + 1)):
            raise ValueError("Browser route order must be consecutive")
    return items


OLD = re.compile(r"(?<![a-z0-9])(old|retired|legacy|archived|removed)(?![a-z0-9])", re.I)


def dated(value):
    try:
        return isinstance(value, str) and date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def owned(item):
    owner = item.get('owner')
    return isinstance(owner, str) and owner.strip().lower() not in ('', 'unknown', 'none', 'tbd', 'n/a')


def route(kind, item):
    if kind == 'credentials':
        return 'login' if item['id'].startswith('login-vault-item-') else 'issuer'
    return {'OAuth': 'consent', 'service credential': 'issuer'}.get(item['signInMethod'], 'identify')


def rehearse(kind, item):
    # Offline reference switch. Never load a credential or contact an issuer.
    path = item.get('replacementPath')
    if path != route(kind, item):
        return False
    target = (kind, item['id'])
    current = (target, 'current')
    twin = (target, path, 'candidate')
    other = ((kind, item['id'] + '-other'), path, 'candidate')
    bindings = {target: current}

    def switch(candidate, probe):
        previous = bindings[target]
        if candidate[0] != target or not probe(candidate):
            return False
        bindings[target] = candidate
        if not probe(bindings[target]):
            bindings[target] = previous
            return False
        return True

    for candidate, outcomes, expected in ((other, [True, True], False),
                                          (twin, [False], False),
                                          (twin, [True, False], False),
                                          (twin, [True, True], True)):
        results = iter(outcomes)
        if switch(candidate, lambda ref: ref == candidate and next(results, False)) != expected:
            return False
        if bindings[target] != (twin if expected else current):
            return False
    return True


def load_holdings(registry, folder=None):
    """Optional registry/holdings/<agent-id>.json: which credentials an agent actually holds.

    Only pseudonymous credential IDs already in registry/credentials. Absent folder or agent means unknown.
    """
    holdings = {}
    if folder is None:
        folder = REGISTRY / "holdings"
        if not folder.exists():
            return holdings
    agents = {item["id"] for item in registry["agents"]}
    credentials = {item["id"] for item in registry["credentials"]}
    for path in sorted(folder.iterdir()):
        if path.name == ".gitkeep":
            continue
        if path.suffix != ".json" or path.stem not in agents:
            raise ValueError(f"{path}: expected a JSON file named for an agent ID")
        item = read_json(path)
        if not isinstance(item, dict) or item.keys() - {"name", "source", "checkedOn", "holds"}:
            raise ValueError(f"{path}: unknown fields")
        if not all(isinstance(item.get(key), str) and item[key].strip() for key in ("name", "source")):
            raise ValueError(f"{path}: missing name or source")
        holds = item.get("holds")
        if (not isinstance(holds, list) or not all(isinstance(value, str) for value in holds)
                or len(set(holds)) != len(holds)):
            raise ValueError(f"{path}: holds must be a list of distinct credential IDs")
        unknown = [value for value in holds if value not in credentials]
        if unknown:
            raise ValueError(f"{path}: holds names a credential that is not in registry/credentials")
        holdings[path.stem] = list(holds)
    return holdings


def least_access_view(registry, holdings):
    """Per agent: credentials held vs services its job needs. Missing data is "unknown", never a guess."""
    services = {item["id"]: item.get("service") for item in registry["credentials"]}
    attributed = {}
    for item in registry["credentials"]:
        if item.get("source") == "1Password agent-vault metadata, 2026-12-19 AWST":
            attributed.setdefault(item.get("owner"), []).append(item["id"])
    rows = []
    for agent in sorted(registry["agents"], key=lambda item: item["id"]):
        allowed = agent.get("allowedServices")
        held = holdings.get(agent["id"])
        row = {"id": agent["id"], "allowed": allowed if allowed is not None else "unknown",
               "held": held if held is not None else "unknown",
               "vaultAttribution": sorted(attributed.get(agent["id"], [])),
               "extra": [], "unclassified": []}
        if held is None or allowed is None:
            row["status"] = "unknown"
        else:
            row["extra"] = [key for key in held if services.get(key) and services[key] not in allowed]
            row["unclassified"] = [key for key in held if not services.get(key)]
            # A key with no service label can't be shown to be needed, so it never counts as "ok".
            row["status"] = "extra" if row["extra"] else ("unclassified" if row["unclassified"] else "ok")
        rows.append(row)
    counts = {status: sum(row["status"] == status for row in rows) for status in ("ok", "extra", "unclassified", "unknown")}
    return {"agents": rows, "summary": {**counts,
                                        "agentsWithHoldings": len(holdings),
                                        "agentsWithVaultAttribution": sum(bool(row["vaultAttribution"]) for row in rows),
                                        "extraKeys": sum(len(row["extra"]) for row in rows),
                                        "unclassifiedKeys": sum(len(row["unclassified"]) for row in rows)}}


def lifecycle(registry):
    report = dict(keys=0, dryRuns=0, invalidKeys=0, retirements=0, invalidRetirements=0)
    needs_you = []
    archive = REGISTRY / 'retired-agents'
    if not archive.is_dir():
        raise ValueError('Missing retired-agents inventory')
    retired = []
    for path in sorted(archive.iterdir()):
        item = read_json(path)
        if path.suffix != '.json' or not ITEM_ID.fullmatch(path.stem) or item.keys() - {
            'name', 'source', 'owner', 'removeOn', 'deletion'
        }:
            raise ValueError('Invalid archived agent')
        retired.append(dict(item, id=path.stem))
    for kind, items in {**registry, 'retired-agents': retired}.items():
        for item in items:
            if kind in ('credentials', 'connections'):
                report['keys'] += 1
                tested = rehearse(kind, item)
                report['dryRuns'] += tested
                due = item.get('renewOn')
                if not (tested and owned(item) and isinstance(due, str) and dated(due) and
                        (not item.get('expiresOn') or due <= item['expiresOn'])):
                    report['invalidKeys'] += 1
            checker = item.get('checker', {})
            if not isinstance(checker, dict):
                raise ValueError('Invalid checker metadata')
            labels = [item.get(k, '') for k in ('id', 'name', 'status')]
            labels.extend(checker.get(k, '') for k in ('status', 'purpose'))
            if kind == 'retired-agents' or 'removeOn' in item or any(OLD.search(s) for s in labels):
                report['retirements'] += 1
                if not (owned(item) and dated(item.get('removeOn')) and
                        item.get('deletion') in ('needs-you', 'already-removed')):
                    report['invalidRetirements'] += 1
                if item.get('deletion') == 'needs-you':
                    needs_you.append(kind + '/' + item['id'])
    return {**report, "needsYou": needs_you}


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


HUB_CHECK_BROWSER_ROUTES = frozenset({"page-fetch"})


def hub_checks(registry):
    # Only metadata needed by the Hub scheduler crosses the repository boundary.
    connections = [connection["id"] for connection in registry["connections"]]
    seen_connections = set(connections)
    for route_item in registry.get("browser-routes", ()):
        route_id = route_item["id"]
        if route_id in HUB_CHECK_BROWSER_ROUTES and route_id not in seen_connections:
            connections.append(route_id)
            seen_connections.add(route_id)
    return {
        "agents": [
            {"id": agent["id"], "expectedVersion": agent["expectedVersion"]}
            for agent in registry["agents"] if "expectedVersion" in agent
        ],
        "connections": connections,
        "expiries": [
            # Personal/billing renewals belong in Todoist + Google Calendar Subscriptions, never Paperclip (29 Dec 2026).
            {"id": f"{category}:{item['id']}", "expiresOn": item["expiresOn"]}
            for category in ("credentials", "connections")
            for item in registry[category] if item["expiresOn"] is not None
        ],
    }


def dashboard_item(kind, item):
    fields = ["id", "name"]
    if kind in SYSTEM_MAP_KINDS:
        fields.extend(("place", "monitoring"))
    if kind == "agents":
        fields.extend(("status", "agentBrowser"))
    if kind == "connections":
        fields.extend(("signInMethod", "expiresOn"))
    if kind == "browser-routes":
        fields.extend(("testCadence", "lastTest"))
    return {key: item[key] for key in fields if key in item}


def inventory(registry):
    """Registry without the separate registers (incidents), so status, dashboard and Paperclip views stay unchanged."""
    return {kind: items for kind, items in registry.items() if kind not in SEPARATE_KINDS}


def incidents_view(registry):
    rows = sorted(registry.get("incidents", []), key=lambda item: (item["openedOn"], item["id"]))
    return [{"id": item["id"], "owner": item["owner"], "status": item["status"],
             "openedOn": item["openedOn"], "closedOn": item.get("closedOn")} for item in rows]


def data_map_view(registry):
    groups = {name: [] for name in PRIVACY_CLASSES}
    for item in sorted(registry.get("data-map", []), key=lambda item: item["id"]):
        groups[item["privacyClass"]].append({key: item[key] for key in ("id", "name", "location", "infoKind", "owner")})
    return groups


def connection_tests_view(registry):
    rows = []
    for item in sorted(registry["connections"], key=lambda item: item["id"]):
        row = {"id": item["id"], "owner": item.get("owner"), "version": item.get("version"),
               "testCall": item.get("testCall")}
        row["missing"] = [key for key in ("version", "testCall") if not item.get(key)]
        rows.append(row)
    return rows


COUNT_ONLY = ("credentials", "renewals")


def manual_view(registry):
    """Start-here manual in Markdown. Deterministic: no clock, no sources, no URLs. Credentials and renewals by count only."""
    def cell(text):
        return str(text).replace("|", "\\|").replace("\n", " ")

    lines = [
        "# Start here: the estate registry",
        "",
        "This page is generated from `registry/` by `python registry/build.py manual`. Do not edit it by hand.",
        "Each section lists one category: the item name, its owner where one is recorded, and the date it was last checked.",
        "Credentials and renewals are shown as counts only.",
    ]
    for kind in KINDS:
        records = registry.get(kind, [])
        lines += ["", f"## {kind}", ""]
        if kind in COUNT_ONLY:
            lines.append(f"{len(records)} recorded. Names are not listed here.")
            continue
        if not records:
            lines.append("No records.")
            continue
        lines += ["| Name | Owner | Checked on |", "| --- | --- | --- |"]
        for item in sorted(records, key=lambda item: item["id"]):
            lines.append(f"| {cell(item['name'])} | {cell(item.get('owner') or '-')} | {item.get('checkedOn') or 'not checked'} |")
    return "\n".join(lines) + "\n"


def status_view(registry, as_of):
    # Compact status for the Hub dashboard. Credentials are counted, never listed.
    counts = {"total": 0, "expiring30": 0, "expiring14": 0, "expired": 0,
              "retired": len(list((REGISTRY / "retired-agents").glob("*.json"))), "stale": 0,
              "renewOverdue": 0, "renewDue14": 0, "renewDue30": 0}
    items = []
    for kind, records in inventory(registry).items():
        for item in records:
            expires, checked = item.get("expiresOn"), item.get("checkedOn")
            stale = checked is None or (as_of - date.fromisoformat(checked)).days > 30
            counts["total"] += 1
            counts["stale"] += stale
            if expires is not None:
                remaining = (date.fromisoformat(expires) - as_of).days
                counts["expired"] += remaining < 0
                counts["expiring14"] += 0 <= remaining <= 14
                counts["expiring30"] += 0 <= remaining <= 30
            if kind in ("connections", "credentials"):
                renew_on = item.get("renewOn")
                if renew_on is not None:
                    renew_days = (date.fromisoformat(renew_on) - as_of).days
                    counts["renewOverdue"] += renew_days < 0
                    counts["renewDue14"] += 0 <= renew_days <= 14
                    counts["renewDue30"] += 0 <= renew_days <= 30
            if kind != "credentials" and any(item.get(key) for key in ("owner", "expectedVersion", "expiresOn")):
                items.append({
                    "id": f"{kind}:{item['id']}", "kind": kind, "owner": item.get("owner"),
                    "expectedVersion": item.get("expectedVersion"), "expiresOn": expires,
                    "checkedOn": checked, "stale": stale,
                })
    return {"generatedAt": as_of.isoformat(), "counts": counts, "items": items}


def perth_today():
    return datetime.now(timezone(timedelta(hours=8))).date()


# Host spellings per schedule listing; the same as LISTINGS in vm/services/paperclip-automation-listings.mjs.
LISTING_HOSTS = {
    "server": ("paperclip-vm",),
    "hermes-cloud": ("hermes-cloud", "Hermes Cloud"),
    "openclaw-cloud": ("openclaw-cloud", "OpenClaw Cloud"),
    "pc": ("pc", "Hermes Local", "Codex", "Codex dev", "codex-automation", "Claude Desktop"),
}


def known_jobs(records, hosts):
    """Every record on these hosts, watched or not, so the checker can tell a listed job from an unlisted one."""
    rows = []
    for item in sorted(records, key=lambda item: item["id"]):
        job = item.get("checker", {})
        if job.get("host", item.get("host")) in hosts:
            expected = (
                job.get("status") not in ("paused", "retired")
                and item.get("deletion") != "already-removed"
                and item.get("scheduled", True) is not False
            )
            rows.append({"labels": [item["id"], *job.get("aliases", [])], "name": " ".join(item["name"].split()).lower(),
                         "expected": expected, "checked": bool(job)})
    return rows


def build(view, registry, rules_root=None, as_of=None, holdings_dir=None):
    if view == "least-access":
        try:
            holdings = load_holdings(registry, holdings_dir)
        except (OSError, ValueError):
            # Inventory paths and malformed fields must never reach report logs.
            raise ValueError("invalid or unreadable holdings inventory") from None
        return least_access_view(registry, holdings)
    if view in ('check-keys', 'check-retirements'):
        report = lifecycle(registry)
        fields = (('keys', 'dryRuns', 'invalidKeys') if view == 'check-keys'
                  else ('retirements', 'invalidRetirements', 'needsYou'))
        return {k: report[k] for k in fields}
    if view == "status":
        return status_view(registry, as_of or perth_today())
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
        return {"version": 1, "source": "registry/automations/", "hubIssue": "JOSA-770", "jobs": jobs,
                "known": {key: known_jobs(registry["automations"], hosts) for key, hosts in LISTING_HOSTS.items()}}
    if view == "dashboard":
        return {
            kind: [
                dashboard_item(kind, item)
                for item in items
                if item.get("dashboard", True)
            ]
            for kind, items in inventory(registry).items() if kind not in ("credentials", "renewals")
        }
    if view == "paperclip":
        # Paperclip inventory: provenance and Paperclip IDs, never the credential
        # or renewal inventories (those reach Paperclip only via credential-expiries).
        return {kind: items for kind, items in inventory(registry).items() if kind not in ("credentials", "renewals")}
    if view == "manual":
        return manual_view(registry)
    if view == "connection-tests":
        return connection_tests_view(registry)
    if view == "data-map":
        return data_map_view(registry)
    if view == "incidents":
        return incidents_view(registry)
    raise ValueError(f"unknown view: {view}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("view", choices=("check-keys", "check-retirements", "dashboard", "paperclip", "fingerprints", "automation-register", "credential-expiries", "hub-checks", "status", "incidents", "data-map", "connection-tests", "manual", "least-access"))
    parser.add_argument("--rules-root", type=Path, help="path to the ai-rules checkout")
    parser.add_argument("--output", type=Path, help="write the JSON to a file")
    parser.add_argument("--as-of", type=date.fromisoformat, help="date in Perth (YYYY-MM-DD)")
    parser.add_argument("--strict", action="store_true", help="least-access: exit 1 if any agent holds an extra or unclassified key")
    parser.add_argument("--holdings-dir", type=Path, help="least-access: read a private directory of verified holdings")
    parser.add_argument("--summary-only", action="store_true", help="least-access: print aggregate counts")
    args = parser.parse_args()
    if args.view == "fingerprints" and args.rules_root is None:
        parser.error("fingerprints requires --rules-root pointing at ai-rules")
    if args.view == "credential-expiries" and args.as_of is None:
        parser.error("credential-expiries requires --as-of")
    if args.view != "least-access" and (args.holdings_dir is not None or args.summary_only):
        parser.error("--holdings-dir and --summary-only require least-access")
    try:
        payload = build(args.view, load_registry(), args.rules_root, args.as_of, args.holdings_dir)
        if args.summary_only:
            payload = {"summary": payload["summary"]}
        content = payload if isinstance(payload, str) else json.dumps(payload, indent=2) + "\n"
        if args.output:
            args.output.write_bytes(content.encode("utf-8"))
        else:
            print(content, end="")
        if args.view == "least-access" and args.strict and (payload["summary"]["extra"] or payload["summary"]["unclassified"]):
            parser.exit(1)
        if args.view.startswith('check-') and (payload.get('invalidKeys') or payload.get('invalidRetirements')):
            parser.exit(1)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        parser.exit(1, f"registry: {exc}\n")


if __name__ == "__main__":
    main()
