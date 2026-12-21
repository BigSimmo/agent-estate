"""Single-item Paperclip writes through the existing guard proxy."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import NAMESPACE_URL, UUID, uuid5

GUARD_API = "https://paperclip-mcp.joshsimpson.me/api"
FIELDS = ("id", "companyId", "title", "status", "assigneeAgentId", "assigneeUserId",
          "checkoutRunId", "executionRunId", "executionLockedAt", "statusVersion", "updatedAt")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api_client():
    token = os.environ.get("PAPERCLIP_API_KEY", "").strip()
    if not token:
        raise ValueError("PAPERCLIP_API_KEY is required")
    opener = build_opener(NoRedirect())

    def request(method, path, body=None):
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        try:
            with opener.open(Request(GUARD_API + path, data, headers, method=method), timeout=15) as response:
                return json.load(response)
        except (URLError, TimeoutError, ValueError) as exc:
            code = getattr(exc, "code", None)
            raise RuntimeError(f"Paperclip {method} failed" + (f" (HTTP {code})" if code else "")) from None

    return request


def agent_id(registry, agents, name):
    matches = [item.get("paperclipId") for item in registry.get("agents", []) if item["id"] == name]
    if len(matches) == 1 and matches[0]:
        identifier = str(UUID(matches[0]))
        if any(agent["id"] == identifier and agent.get("status") in {"active", "idle", "running"}
               for agent in agents):
            return identifier
    raise ValueError("owner or replacement must map to an active Paperclip agent in the registry")


def snapshot(issue, company, title, status, owner):
    if (issue["companyId"] != company or issue["title"] != title or issue["status"] != status
            or issue.get("assigneeAgentId") != owner
            or any(issue.get(field) for field in FIELDS[5:9])
            or not isinstance(issue.get("statusVersion"), int) or not issue.get("updatedAt")):
        raise ValueError("issue is changed, locked, or outside this nudge operation")
    str(UUID(issue["id"]))
    return {field: issue.get(field) for field in FIELDS}


def raised_from_journal(db, company):
    return {key: {"owner": owner, "raisedOn": raised_on} for key, owner, raised_on in db.execute(
        """SELECT key, owner, raised_on FROM operations AS created
           WHERE company = ? AND action = 'create' AND after IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM operations AS undo WHERE undo.company = created.company
             AND undo.key = created.key AND undo.action = 'undo-create' AND undo.after IS NOT NULL)""", (company,))}


def live_report(db, company, registry, as_of, build_nudges):
    report = build_nudges(registry, as_of, {"raised": raised_from_journal(db, company)})
    attempted = set(db.execute("SELECT key, action FROM operations WHERE company=?", (company,)))
    report["nudges"] = [item for item in report["nudges"] if (item["key"], "create") not in attempted]
    report["reassign"] = [item for item in report["reassign"] if (item["key"], "reassign") not in attempted]
    return report


def run(args, registry, build_nudges, request=None):
    company = str(UUID(os.environ.get("PAPERCLIP_COMPANY_ID", "")))
    journal = args.journal.resolve()
    if journal.is_relative_to(Path(__file__).resolve().parents[1]):
        raise ValueError("keep the live journal outside the repository")
    key = args.apply or args.undo
    if key:
        if os.environ.get("PAPERCLIP_REGISTRY_NUDGE_LIVE") != "1":
            raise ValueError("live operations require PAPERCLIP_REGISTRY_NUDGE_LIVE=1")
        if args.as_of != datetime.now(timezone(timedelta(hours=8))).date():
            raise ValueError("live operations require today's Perth date")
        if not re.fullmatch(r"(?:credentials|connections|renewals):[a-zA-Z0-9_.-]{1,120}:"
                            r"(?:expired|14-day|30-day):\d{4}-\d{2}-\d{2}", key):
            raise ValueError("use an exact nudge key from the preview")
        request = request or api_client()
    elif not journal.exists():
        return build_nudges(registry, args.as_of)
    else:
        with closing(sqlite3.connect(journal.as_uri() + "?mode=ro", uri=True)) as db:
            return live_report(db, company, registry, args.as_of, build_nudges)

    with closing(sqlite3.connect(journal, timeout=5)) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS operations (
            company TEXT, key TEXT, action TEXT, owner TEXT, raised_on TEXT,
            started_at TEXT, finished_at TEXT, before TEXT, desired TEXT, after TEXT,
            UNIQUE(company, key, action))""")
        db.execute("BEGIN IMMEDIATE")
        report = live_report(db, company, registry, args.as_of, build_nudges)
        rows = db.execute("SELECT action, before, after FROM operations WHERE company=? AND key=? ORDER BY rowid",
                          (company, key)).fetchall()
        if db.execute("SELECT 1 FROM operations WHERE after IS NULL").fetchone():
            raise ValueError("journal has an unconfirmed write. Reconcile with Paperclip before further writes")
        action, owner, before, path, body, status, target = plan(args, registry, report, rows, company, key, request)
        db.execute("INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)",
                   (company, key, action, owner, args.as_of.isoformat(), datetime.now(timezone.utc).isoformat(),
                    json.dumps(before), json.dumps(body)))
        db.commit()

        method = "PATCH" if before else "POST"
        try:
            result = snapshot(request(method, path, body), company, title_for(key), status, target)
            if before and result["id"] != before["id"]:
                raise ValueError("write returned a different issue")
            confirmed = snapshot(request("GET", f"/issues/{result['id']}"), company, title_for(key), status, target)
            if confirmed != result:
                raise ValueError("issue changed before the write could be verified")
        except (RuntimeError, ValueError, OSError, KeyError, TypeError) as exc:
            raise RuntimeError(f"write unconfirmed for {action} {key}; inspect Paperclip and the journal ({exc})") from None
        with db:
            db.execute("UPDATE operations SET after=?, finished_at=? WHERE company=? AND key=? AND action=?",
                       (json.dumps(confirmed), datetime.now(timezone.utc).isoformat(), company, key, action))
        return {"action": action, "key": key, "issueId": confirmed["id"], "status": status}


def title_for(key):
    # The exact key and request ID are stable across invocations and journals.
    return f"Registry expiry nudge [{key}]"


def plan(args, registry, report, rows, company, key, request):
    title = title_for(key)
    company_path = f"/companies/{company}"
    if not args.undo and not args.to:
        entry = next((item for item in report["nudges"] if item["key"] == key), None)
        if not entry or rows:
            raise ValueError("key is not eligible for a new nudge")
        owner = entry["owner"]
        target = agent_id(registry, request("GET", company_path + "/agents"), owner)
        body = {"title": title, "status": "backlog", "priority": "low", "assigneeAgentId": target,
                "description": "Verify the registry expiry and record the outcome here. This task does not authorize changes to the underlying item.",
                "clientRequestId": str(uuid5(NAMESPACE_URL, f"{GUARD_API}/{company}/registry-nudge/{key}"))}
        return "create", owner, None, company_path + "/issues", body, "backlog", target

    if not rows or rows[-1][0] == "undo-create":
        raise ValueError("key has no reversible live nudge")
    last_action, last_before, last_after = rows[-1]
    current = json.loads(last_after)
    path = f"/issues/{current['id']}"
    if args.undo and last_action == "reassign":
        action, status, target = "undo-reassign", "backlog", json.loads(last_before)["assigneeAgentId"]
        body = {"assigneeAgentId": target, "deferWakeForGoal": True}
    elif args.undo:
        action, status, target = "undo-create", "cancelled", current["assigneeAgentId"]
        body = {"status": status}
    else:
        entry = next((item for item in report["reassign"] if item["key"] == key), None)
        if not entry or last_action != "create":
            raise ValueError("key is not eligible for reassignment")
        agents = request("GET", company_path + "/agents")
        target = agent_id(registry, agents, args.to)
        if target == current["assigneeAgentId"]:
            raise ValueError("choose a different replacement agent")
        action, status = "reassign", "backlog"
        body = {"assigneeAgentId": target, "deferWakeForGoal": True}

    if request("GET", path + "/comments") != [] or request("GET", path + "/live-runs") != []:
        raise ValueError("nudge has a response or active run")
    # Paperclip has no conditional assignment PATCH. Verify the exact receipt immediately before writing.
    before = snapshot(request("GET", path), company, title, "backlog", current["assigneeAgentId"])
    if before != current:
        raise ValueError("nudge changed since its last verified receipt")
    return action, None, before, path, body, status, target
