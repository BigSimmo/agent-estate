#!/usr/bin/env python3
"""Crosswalk -> Paperclip one-way mirror (dedupe-keyed, no agent wake).

Every open Crosswalk task on the joshagentshq board gets exactly one Paperclip
issue whose title starts with "[cw:<crosswalk id>]". That prefix is the dedupe
key: re-runs update the same issue, never add a second one.

Safety:
- Issues are created in "backlog" (or "blocked" when Crosswalk says blocked),
  so no agent is woken and nobody double-works a Crosswalk task.
- Owner ("Needs you") tasks are assigned to Josh's Paperclip user, not an agent.
- When the Crosswalk task is closed or gone, the mirror is set to "cancelled"
  with a comment. Nothing in Crosswalk or Notion is closed or deleted here.
- paperclip-notion-sync.py skips "[cw:" issues, because Notion already gets a
  row for each Crosswalk task from its own Crosswalk mirror. So no Notion duplicates.
- Sensitive-looking tasks (same contains_sensitive() as the Notion sync) are skipped.

Usage:
  python crosswalk-to-paperclip.py [--dry-run] [--env-key PAPERCLIP_KEY_HERMES_LOCAL]
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("pc_notion_sync_for_cw", str(HERE / "paperclip-notion-sync.py"))
assert _spec and _spec.loader
sync = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sync)

CW_KEY_RE = re.compile(r"^\[cw:([a-z0-9_-]+)\]", re.I)
JOSH_USER_ID = "Bz13YzVIwy32v5jwK1R7dI8jqDj3b06q"

# Canonical owner name (sync.map_crosswalk_owner output, lower-cased) -> Paperclip agent id.
OWNER_TO_AGENT = {
    "hermes local": "7925acbe-2fc4-487d-928c-372b7aa2f3e4",
    "hermes cloud": "c0ae8356-0fcb-4a9e-b0ee-261aac71383c",
    "openclaw": "37ae3fd7-89f7-479f-85e6-f3b4852e88ab",  # hosted gateway = openclaw-cloud
    "openclaw cloud": "37ae3fd7-89f7-479f-85e6-f3b4852e88ab",
    "openclaw local": "c4cf18b5-20ee-43e5-aa0e-578cdaa16f5c",
    # Grok Bot is paused/retired: its Crosswalk tasks land with Josh ("grok bot" -> Josh below).
    "claude code": "c640e90e-27a9-4dd6-a363-bb50ab7b5407",
    "claude desktop": "bb35bc4f-d662-4cd7-aa7c-3c046e7df6f7",
    "codex": "5ba497e4-5334-44ca-b6bc-d3edd50d2e87",
    "dot": "9237e699-fa45-4fe1-97db-5ca0d5aec812",
    "dots": "9237e699-fa45-4fe1-97db-5ca0d5aec812",
    "antigravity": "a2ea37c4-b712-47e9-9b70-55e111eed6f8",
}


def assignee_for(raw_owner: str) -> dict[str, Any]:
    canon = sync.map_crosswalk_owner(raw_owner).strip().lower()
    if canon in ("josh", "grok bot"):
        return {"assigneeUserId": JOSH_USER_ID, "assigneeAgentId": None, "_owner": "Josh"}
    agent = OWNER_TO_AGENT.get(canon)
    if agent:
        return {"assigneeAgentId": agent, "assigneeUserId": None, "_owner": canon}
    return {"assigneeAgentId": None, "assigneeUserId": None, "_owner": f"unmapped:{raw_owner or '-'}"}


def build_title(cw_id: str, title: str, blocked: bool = False, deferred: bool = False) -> str:
    clean = re.sub(r"\s+", " ", title or "").strip() or "(untitled Crosswalk task)"
    tag = "[DEFERRED] " if deferred else ("[BLOCKED] " if blocked else "")
    return f"[cw:{cw_id}] {tag}{clean}"[:200]


def deferred_rows_by_cw_id(sess: Any, board: str) -> dict[str, int]:
    """Crosswalk 'deferred' table rows (status deferred) that name a task as #<id> -> row _id."""
    out: dict[str, int] = {}
    try:
        resp = sess.call("tables", {"action": "read", "crosswalk": board, "table": "deferred",
                                    "where": {"status": "deferred"}, "limit": 200})
        for row in (resp.get("rows") if isinstance(resp, dict) else None) or []:
            blob = f"{row.get('item') or ''} {row.get('source_ref') or ''}"
            for m in re.finditer(r"#([a-z0-9]{6})\b", blob, re.I):
                out[m.group(1).lower()] = int(row.get("_id") or 0)
    except Exception:
        pass  # deferred table unreadable: mirror as normal
    return out


def build_description(task: dict[str, Any], board: str, deferred_row: int | None = None) -> str:
    cw_id = str(task.get("id") or "")
    lines = [
        f"Mirrored from Crosswalk task `{board}/{cw_id}` (one-way copy; Crosswalk is the source of truth).",
        f"Crosswalk board: https://crosswalk.to/{board}/tasks",
        f"Crosswalk owner: {task.get('for') or '-'} | added by: {task.get('by') or '-'} | created: {task.get('created_at') or '-'}",
    ]
    if deferred_row:
        lines.append(f"DEFERRED by Josh: Crosswalk {board} deferred table row {deferred_row}. No due date while deferred.")
    elif task.get("due"):
        lines.append(f"Due: {task.get('due')}{' (OVERDUE)' if task.get('overdue') else ''}")
    if task.get("blocked"):
        lines.append(f"Blocked in Crosswalk: {str(task.get('blocked'))[:1500]}")
    lines.append("")
    lines.append("Work and close this in Crosswalk (tasks done). This mirror cancels itself when the Crosswalk task closes.")
    details = str(task.get("details") or "").strip()
    if details:
        lines += ["", "---", details[:20000]]
    return "\n".join(lines)


def is_blocked(task: dict[str, Any]) -> bool:
    return bool(task.get("blocked") or task.get("blocked_at"))


def desired_status(task: dict[str, Any]) -> str:
    # Always backlog: Paperclip wakes an assigned agent for any other status (incl. "blocked"),
    # and the work belongs in Crosswalk. Blocked shows in the title instead.
    return "backlog"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--env-key", default="PAPERCLIP_KEY_HERMES_LOCAL")
    ap.add_argument("--api-url", default=None)
    ap.add_argument("--company-id", default=None)
    ap.add_argument("--board", default=sync.CROSSWALK_BOARD)
    ap.add_argument("--only", default=None, help="Comma-separated Crosswalk ids to touch (testing); disables cancel pass.")
    args = ap.parse_args()

    api_url, api_key, company_id = sync.resolve_paperclip_config(args.api_url, args.company_id, args.env_key)
    company_id = sync.resolve_company_id(api_url, api_key, company_id)

    sess = sync.open_crosswalk_session()
    raw = sess.call("tasks", {"action": "list", "crosswalk": args.board})
    if isinstance(raw, dict) and (raw.get("ok") is False or raw.get("error") or raw.get("isError")):
        raise RuntimeError(f"Crosswalk tasks list failed: {raw.get('error') or raw.get('text')}")
    cw_tasks = sync.extract_open_crosswalk_tasks(raw)
    # Tasks waiting on others ("after") are still open work: include them too.
    if isinstance(raw, dict) and isinstance(raw.get("waiting"), list):
        seen = {str(t.get("id") or "") for t in cw_tasks}
        cw_tasks += [t for t in sync.extract_open_crosswalk_tasks(raw["waiting"]) if str(t.get("id") or "") not in seen]
    # Abort rather than cancel every mirror if Crosswalk returned nothing usable.
    if not isinstance(raw, (dict, list)) or (isinstance(raw, dict) and not any(isinstance(raw.get(k), list) for k in ("open", "for_you", "tasks", "items", "results"))):
        raise RuntimeError("Crosswalk tasks list missing task array; refusing to reconcile")

    issues = sync.fetch_paperclip_issues(api_url, api_key, company_id)
    mirrors: dict[str, list[dict[str, Any]]] = {}
    for iss in issues:
        m = CW_KEY_RE.match(str(iss.get("title") or ""))
        if m:
            mirrors.setdefault(m.group(1).lower(), []).append(iss)

    report: dict[str, Any] = {
        "ok": True, "dry_run": args.dry_run, "crosswalk_open": len(cw_tasks),
        "created": [], "updated": [], "unchanged": [], "cancelled": [], "reopened": [],
        "skipped_sensitive": [], "unmapped_owner": [], "duplicate_mirrors": [], "errors": [],
    }
    open_ids: set[str] = set()
    deferred = deferred_rows_by_cw_id(sess, args.board)
    only = {x.strip().lower() for x in args.only.split(",")} if args.only else None

    for task in cw_tasks:
        cw_id = str(task.get("id") or "").strip().lower()
        if not cw_id:
            continue
        open_ids.add(cw_id)
        if only and cw_id not in only:
            continue
        proxy = {**task, "title": task.get("title"), "description": task.get("details")}
        if sync.contains_sensitive(proxy):
            report["skipped_sensitive"].append(cw_id)
            continue
        who = assignee_for(str(task.get("for") or ""))
        if who["_owner"].startswith("unmapped:"):
            report["unmapped_owner"].append(f"{cw_id}:{who['_owner']}")
        want = {
            "title": build_title(cw_id, str(task.get("title") or ""), is_blocked(task), cw_id in deferred),
            "description": build_description(task, args.board, deferred.get(cw_id)),
            "status": desired_status(task),
            "assigneeAgentId": who["assigneeAgentId"],
            "assigneeUserId": who["assigneeUserId"],
        }
        existing = mirrors.get(cw_id, [])
        live = [i for i in existing if str(i.get("status") or "").lower() not in ("cancelled", "done")]
        if len(live) > 1:
            report["duplicate_mirrors"].append({cw_id: [i.get("identifier") for i in live]})
        target = live[0] if live else (existing[0] if existing else None)
        try:
            if target is None:
                if not args.dry_run:
                    created = sync.paperclip_request(api_url, api_key, "POST", f"/companies/{company_id}/issues", want)
                    ident = (created or {}).get("identifier") if isinstance(created, dict) else None
                else:
                    ident = "(new)"
                report["created"].append(f"{cw_id}->{ident}:{want['status']}:{who['_owner']}")
                continue
            patch: dict[str, Any] = {}
            cur_status = str(target.get("status") or "").lower()
            if cur_status in ("cancelled", "done"):
                patch["status"] = want["status"]
                report["reopened"].append(f"{cw_id}->{target.get('identifier')}")
            elif cur_status in ("backlog", "blocked") and cur_status != want["status"]:
                patch["status"] = want["status"]
            # Never pull back an issue someone has moved to todo/in_progress/in_review.
            if str(target.get("title") or "") != want["title"]:
                patch["title"] = want["title"]
            # The issues list returns descriptions truncated (~1200 chars): a prefix match counts as equal.
            have_desc = str(target.get("description") or "")
            if have_desc != want["description"] and not (len(have_desc) >= 1000 and want["description"].startswith(have_desc)):
                patch["description"] = want["description"]
            if (target.get("assigneeAgentId") or None) != want["assigneeAgentId"] or (target.get("assigneeUserId") or None) != want["assigneeUserId"]:
                patch["assigneeAgentId"] = want["assigneeAgentId"]
                patch["assigneeUserId"] = want["assigneeUserId"]
            if not patch:
                report["unchanged"].append(f"{cw_id}->{target.get('identifier')}")
                continue
            if not args.dry_run:
                sync.paperclip_request(api_url, api_key, "PATCH", f"/issues/{target['id']}", patch)
            report["updated"].append(f"{cw_id}->{target.get('identifier')}:{sorted(patch)}")
        except Exception as exc:  # keep going; report every failure
            report["errors"].append(f"{cw_id}: {str(exc)[:300]}")

    # Crosswalk task closed or gone -> cancel the mirror (never delete).
    for cw_id, lst in mirrors.items():
        if only is not None or cw_id in open_ids:
            continue
        for iss in lst:
            if str(iss.get("status") or "").lower() in ("cancelled", "done"):
                continue
            # A Crosswalk task waiting on another (after) can drop out of the open list; only
            # cancel when Crosswalk confirms it closed.
            try:
                got = sess.call("tasks", {"action": "get", "id": cw_id})
                t = got.get("task") if isinstance(got, dict) else None
                if isinstance(t, dict):
                    closed = str(t.get("status") or "").lower() in sync.CLOSED_CROSSWALK_STATUSES or bool(t.get("done_at") or t.get("failed"))
                else:
                    # Only a clear "no such task" answer counts as closed (dropped); anything else keeps the mirror.
                    err = (str(got.get("error") or "") + " " + str(got.get("text") or "")).lower() if isinstance(got, dict) else ""
                    closed = f"no task #{cw_id}" in err
            except Exception as exc:
                report["errors"].append(f"{cw_id}: get failed, mirror kept: {str(exc)[:200]}")
                continue
            if not closed:
                report["unchanged"].append(f"{cw_id}->{iss.get('identifier')}(not in open list, not closed)")
                continue
            if not args.dry_run:
                try:
                    sync.paperclip_request(api_url, api_key, "PATCH", f"/issues/{iss['id']}", {
                        "status": "cancelled",
                        "comment": f"Crosswalk task {args.board}/{cw_id} is closed; mirror cancelled by crosswalk-to-paperclip.",
                    })
                except Exception as exc:
                    report["errors"].append(f"{cw_id}: cancel failed: {str(exc)[:200]}")
                    continue
            report["cancelled"].append(f"{cw_id}->{iss.get('identifier')}")

    report["mirrors_after"] = len(open_ids) - len(report["skipped_sensitive"])
    report["ts"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    report["ok"] = not report["errors"]
    print(json.dumps(report, indent=2))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
