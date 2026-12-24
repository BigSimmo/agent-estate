"""Single-item Paperclip writes through the existing guard proxy."""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import NAMESPACE_URL, UUID, uuid5

GUARD_API = "https://paperclip-mcp.joshsimpson.me/api"
FIELDS = ("id", "companyId", "title", "status", "assigneeAgentId", "assigneeUserId",
          "checkoutRunId", "executionRunId", "executionLockedAt", "parentId", "statusVersion", "updatedAt")


class WriteRefused(RuntimeError):
    def __init__(self, code):
        self.code = code
        super().__init__(f"Paperclip refused the write (HTTP {code})")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api_client():
    token = os.environ.get("PAPERCLIP_API_KEY", "").strip()
    if not token:
        raise ValueError("PAPERCLIP_API_KEY is required")
    opener = build_opener(NoRedirect())

    def request(method, path, body=None):
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json",
                   "User-Agent": "estate-registry"}  # Cloudflare refuses Python's default name (error 1010)
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode()
        if method == "POST" and re.fullmatch(r"/companies/[^/]+/issues", path):
            headers["X-Paperclip-Registry-Nudge-Creation"] = body["idempotencyKey"]
        try:
            with opener.open(Request(GUARD_API + path, data, headers, method=method), timeout=15) as response:
                return json.load(response)
        except HTTPError as exc:
            if method == "POST" and (exc.code in {400, 401, 403, 422, 423}
                                     or ("/registry-nudge-assignment/" in path and exc.code in {404, 409})):
                raise WriteRefused(exc.code) from None
            raise RuntimeError(f"Paperclip {method} failed (HTTP {exc.code})") from None
        except (URLError, TimeoutError, ValueError):
            raise RuntimeError(f"Paperclip {method} failed") from None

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
            or any(issue.get(field) for field in FIELDS[5:10])
            or not isinstance(issue.get("statusVersion"), int) or not issue.get("updatedAt")):
        raise ValueError("issue is changed, locked, or outside this nudge operation")
    str(UUID(issue["id"]))
    return {field: issue.get(field) for field in FIELDS}


def raised_from_journal(db, company):
    return {key: {"owner": owner, "raisedOn": raised_on} for key, owner, raised_on in db.execute(
        """SELECT key, owner, raised_on FROM operations AS created
           WHERE company = ? AND action = 'create' AND finished_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM operations AS undo WHERE undo.company = created.company
             AND undo.key = created.key AND undo.action = 'undo-create' AND undo.finished_at IS NOT NULL)""", (company,))}


def live_report(db, company, registry, as_of, build_nudges):
    report = build_nudges(registry, as_of, {"raised": raised_from_journal(db, company)})
    attempts = db.execute(
        "SELECT key, action, finished_at, before, after FROM operations WHERE company=? ORDER BY key, rowid",
        (company,),
    ).fetchall()
    attempted_keys = {key for key, *_ in attempts}
    reassigned_or_pending = {key for key, action, finished, *_ in attempts
                             if action == "reassign" or finished is None}
    verified_creates = {key for key, action, finished, _, after in attempts if action == "create" and finished
                        and (saved := json.loads(after or "{}")).get("creationId")
                        and saved.get("currentState") == "matched"}
    report["nudges"] = [item for item in report["nudges"] if item["key"] not in attempted_keys]
    report["reassign"] = [item for item in report["reassign"] if item["key"] in verified_creates
                          and item["key"] not in reassigned_or_pending]
    report["pending"] = [
        {"key": key, "action": action, "issueId": json.loads(after or before or "{}").get("id")}
        for key, action, finished, before, after in attempts if finished is None
    ]
    return report


def title_for(key):
    return f"Registry expiry nudge [{key}]"


def finish_commit(db, company, key, action, expected, authority, request):
    issue_id = expected["id"]
    recorded = {**expected, **authority, "currentState": "unverified"}
    with db:
        db.execute("""UPDATE operations SET after=?, finished_at=? WHERE company=? AND key=?
                      AND action=? AND finished_at IS NULL""",
                   (json.dumps(recorded), datetime.now(timezone.utc).isoformat(), company, key, action))
    try:
        issue = request("GET", f"/issues/{issue_id}")
        latest = snapshot(issue, company, expected["title"], "backlog", expected["assigneeAgentId"])
        recorded["currentState"] = "matched" if latest == expected else "changed"
    except (KeyError, TypeError, ValueError):
        recorded["currentState"] = "changed"
    except (RuntimeError, OSError):
        pass  # The independent committed receipt still closes the operation.
    with db:
        db.execute("UPDATE operations SET after=? WHERE company=? AND key=? AND action=?",
                   (json.dumps(recorded), company, key, action))
    return {"action": action, "key": key, "issueId": issue_id, "status": "backlog",
            "currentState": recorded["currentState"], **authority}


def confirm_create(db, company, key, body, observed, request):
    issue_id = observed["id"]
    if observed.get("titleCollision"):
        raise ValueError(f"Paperclip matched a different request by title (issue {issue_id})")
    receipt = observed.get("registryNudgeReceipt")
    if receipt is not None:
        if not isinstance(receipt, dict) or receipt.get("creationId") != body["idempotencyKey"] or receipt.get("id") != issue_id:
            raise ValueError("Paperclip creation receipt does not match the journal intent")
        expected = snapshot(receipt, company, title_for(key), "backlog", body["assigneeAgentId"])
        authority = {"creationId": receipt["creationId"]}
    else:
        if observed.get("deduplicationReason"):
            raise ValueError("a deduplicated create response requires a native creation receipt")
        expected = snapshot(observed, company, title_for(key), "backlog", body["assigneeAgentId"])
        authority = {}
    return finish_commit(db, company, key, "create", expected, authority, request)


def assignment_path(before, operation_id):
    return f"/issues/{before['id']}/registry-nudge-assignment/{operation_id}"


def confirm_assignment(db, company, key, action, before, intent, request):
    body = intent["body"]
    receipt = request("GET", assignment_path(before, intent["operationId"]))
    expected = {**body, "operationId": intent["operationId"], "id": before["id"],
                "companyId": company, "status": "backlog", "statusVersion": before["statusVersion"] + 1}
    if not isinstance(receipt, dict) or any(receipt.get(field) != value for field, value in expected.items()):
        raise ValueError("Paperclip assignment receipt does not match the journal intent")
    expected_issue = {**before, "assigneeAgentId": body["toAgentId"],
                      "statusVersion": receipt["statusVersion"], "updatedAt": receipt["updatedAt"]}
    if not isinstance(receipt.get("updatedAt"), str) or not receipt["updatedAt"]:
        raise ValueError("Paperclip assignment receipt lacks the result revision")
    authority = {"operationId": intent["operationId"]}
    if body.get("creationId"):
        authority["creationId"] = body["creationId"]
    return finish_commit(db, company, key, action, expected_issue, authority, request)


def assign(db, company, key, args, registry, report, request):
    action = "undo-reassign" if args.undo else "reassign"
    prior_action = "reassign" if args.undo else "create"
    prior = db.execute("""SELECT owner, before, after FROM operations WHERE company=? AND key=?
                          AND action=? AND finished_at IS NOT NULL""", (company, key, prior_action)).fetchone()
    if not prior or (not args.undo and not any(item["key"] == key for item in report["reassign"])):
        raise ValueError("key is not eligible for this backlog assignment")
    owner, prior_before, prior_after = prior
    committed = json.loads(prior_after)
    if committed.get("currentState") != "matched" or not committed.get("creationId") or (args.undo and not committed.get("operationId")):
        raise ValueError("the prior commit lacks an unchanged, verified revision for this assignment")
    before = {field: committed.get(field) for field in FIELDS}
    target = (json.loads(prior_before)["assigneeAgentId"] if args.undo else
              agent_id(registry, request("GET", f"/companies/{company}/agents"), args.to))
    if target == before["assigneeAgentId"]:
        raise ValueError("replacement must differ from the existing owner")
    body = {"fromAgentId": before["assigneeAgentId"], "toAgentId": target, "creationId": committed["creationId"],
            "expectedVersion": before["statusVersion"], "expectedUpdatedAt": before["updatedAt"]}
    if args.undo:
        body["undoOf"] = committed["operationId"]
    operation_id = str(uuid5(NAMESPACE_URL, f"{GUARD_API}/{company}/registry-nudge/{key}/{action}/{target}"))
    intent = {"operationId": operation_id, "body": body}
    started = datetime.now(timezone.utc).isoformat()
    with db:
        reserved = db.execute("""INSERT OR IGNORE INTO operations
            (company, key, action, owner, raised_on, started_at, before, desired) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            (company, key, action, owner, args.as_of.isoformat(), started, json.dumps(before), json.dumps(intent))).rowcount
    if reserved != 1:
        raise ValueError("assignment was already reserved in this journal")
    try:
        request("POST", assignment_path(before, operation_id), body)
        return confirm_assignment(db, company, key, action, before, intent, request)
    except WriteRefused as exc:
        with db:
            db.execute("""CREATE TABLE IF NOT EXISTS refusals (
                company TEXT, key TEXT, started_at TEXT, refused_at TEXT, http_status INTEGER)""")
            db.execute("INSERT INTO refusals VALUES (?, ?, ?, ?, ?)",
                       (company, key, started, datetime.now(timezone.utc).isoformat(), exc.code))
            db.execute("DELETE FROM operations WHERE company=? AND key=? AND action=?", (company, key, action))
        raise
    except (RuntimeError, ValueError, OSError, KeyError, TypeError, sqlite3.Error):
        raise RuntimeError(f"write unconfirmed for {action} {key}; reconcile the pending journal receipt") from None


def run(args, registry, build_nudges, request=None):
    company = str(UUID(os.environ.get("PAPERCLIP_COMPANY_ID", "")))
    journal = args.journal.resolve()
    if journal.is_relative_to(Path(__file__).resolve().parents[1]):
        raise ValueError("keep the live journal outside the repository")
    key = args.apply or args.undo or args.reconcile
    if not key:
        if not journal.exists():
            return build_nudges(registry, args.as_of)
        with closing(sqlite3.connect(journal.as_uri() + "?mode=ro", uri=True)) as db:
            return live_report(db, company, registry, args.as_of, build_nudges)

    if os.environ.get("PAPERCLIP_REGISTRY_NUDGE_LIVE") != "1":
        raise ValueError("live operations require PAPERCLIP_REGISTRY_NUDGE_LIVE=1")
    if args.as_of != datetime.now(timezone(timedelta(hours=8))).date():
        raise ValueError("live operations require today's Perth date")
    if not re.fullmatch(r"(?:credentials|connections|renewals):[a-zA-Z0-9_.-]{1,120}:"
                        r"(?:expired|14-day|30-day):\d{4}-\d{2}-\d{2}", key):
        raise ValueError("use an exact nudge key from the preview")
    if args.reconcile and not journal.is_file():
        raise ValueError("reconciliation requires the existing journal")
    request = request or api_client()

    with closing(sqlite3.connect(journal, timeout=5)) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS operations (
            company TEXT, key TEXT, action TEXT, owner TEXT, raised_on TEXT,
            started_at TEXT, finished_at TEXT, before TEXT, desired TEXT, after TEXT,
            UNIQUE(company, key, action))""")
        if args.reconcile:
            pending = db.execute("""SELECT desired, after, action, before FROM operations WHERE company=? AND key=?
                                    AND finished_at IS NULL""", (company, key)).fetchone()
            if pending and pending[2] in {"reassign", "undo-reassign"}:
                return confirm_assignment(db, company, key, pending[2], json.loads(pending[3]),
                                          json.loads(pending[0]), request)
            if not pending or not pending[1]:
                raise ValueError("no pending create response in this journal; inspect Paperclip activity before any retry")
            return confirm_create(db, company, key, json.loads(pending[0]), json.loads(pending[1]), request)

        report = live_report(db, company, registry, args.as_of, build_nudges)
        if any(item["key"] == key for item in report["pending"]):
            raise ValueError("key has an unconfirmed write; inspect the pending receipt before retrying")
        if args.to or args.undo:
            return assign(db, company, key, args, registry, report, request)
        entry = next((item for item in report["nudges"] if item["key"] == key), None)
        if entry is None:
            raise ValueError("key is not eligible for a new nudge")
        owner = entry["owner"]
        company_path = f"/companies/{company}"
        target = agent_id(registry, request("GET", company_path + "/agents"), owner)
        body = {
            "title": title_for(key), "status": "backlog", "priority": "low", "assigneeAgentId": target,
            "description": "Verify the registry expiry and record the outcome here. This task does not authorize changes to the underlying item.",
            "idempotencyKey": str(uuid5(NAMESPACE_URL, f"{GUARD_API}/{company}/registry-nudge/{key}")),
        }
        started = datetime.now(timezone.utc).isoformat()
        with db:
            reserved = db.execute(
                """INSERT OR IGNORE INTO operations
                   (company, key, action, owner, raised_on, started_at, desired)
                   VALUES (?, ?, 'create', ?, ?, ?, ?)""",
                (company, key, owner, args.as_of.isoformat(), started, json.dumps(body)),
            ).rowcount
        if reserved != 1:
            raise ValueError("key was already reserved in this journal")

        issue_id = None
        try:
            response = request("POST", company_path + "/issues", body)
            issue_id = str(UUID(str(response["id"])))
            observed = {field: response.get(field) for field in FIELDS}
            observed["id"] = issue_id
            if response.get("deduplicationReason") == "recent_open_title":
                observed["titleCollision"] = True
            if response.get("deduplicationReason"):
                observed["deduplicationReason"] = response["deduplicationReason"]
            if "registryNudgeReceipt" in response:
                observed["registryNudgeReceipt"] = response["registryNudgeReceipt"]
            with db:
                db.execute("UPDATE operations SET after=? WHERE company=? AND key=? AND action='create'",
                           (json.dumps(observed), company, key))
            return confirm_create(db, company, key, body, observed, request)
        except WriteRefused as exc:
            with db:
                db.execute("""CREATE TABLE IF NOT EXISTS refusals (
                    company TEXT, key TEXT, started_at TEXT, refused_at TEXT, http_status INTEGER)""")
                db.execute("INSERT INTO refusals VALUES (?, ?, ?, ?, ?)",
                           (company, key, started, datetime.now(timezone.utc).isoformat(), exc.code))
                db.execute("DELETE FROM operations WHERE company=? AND key=? AND action='create'", (company, key))
            raise
        except (RuntimeError, ValueError, OSError, KeyError, TypeError, sqlite3.Error):
            known_issue = f" (issue {issue_id})" if issue_id else ""
            raise RuntimeError(f"write unconfirmed for create {key}{known_issue}; inspect the pending journal receipt") from None
