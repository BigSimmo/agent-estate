"""Unlock a Paperclip issue stuck on legacy_execution_requires_reconciliation (13 Dec 2026).

A run that is killed (timeout, PC overload, wrapper limit) leaves its issue blocked with
executionBlocker.cause = legacy_execution_requires_reconciliation. Paperclip's own Retry
(POST /issues/:id/retry) then waits on "execution checks" forever. What clears it is
POST /issues/:id/recovery-actions/resolve with an execution reconciliation, which tells the
server the killed run's provider has stopped and what it did.

This tool only ever reports "not_performed", so it refuses unless all of these hold:
  - the blocker cause is legacy_execution_requires_reconciliation;
  - the assignee is not a remote-provider agent (hermes-cloud, openclaw-cloud), unless a person has
    checked the cloud run stopped (--remote-checked);
  - the blocked run has finished (timed_out, failed or cancelled), i.e. the provider stopped;
  - nobody but a board user commented on the issue after that run started (no PROOF, no
    partial work, no agent output).
Anything else needs a person to judge "completed" or "mixed".

Dry run by default. --apply writes. Usage:
  python paperclip-unlock-issue.py JOSA-491 [JOSA-483 ...] [--apply]
"""
import argparse, importlib.util, json, sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
CAUSE = "legacy_execution_requires_reconciliation"
STOPPED = {"timed_out", "failed", "cancelled"}
# Agents whose PC run only hands work to a remote provider. A killed PC run does not prove the remote run
# stopped (run-hermes-cloud.mjs keeps cloud runs alive across wait failures and asks them not to comment),
# so these need a person to check the cloud run or inbox receipt first (--remote-checked).
REMOTE_AGENTS = ("hermes-cloud", "openclaw-cloud")


def load():
    spec = importlib.util.spec_from_file_location("pns", HERE / "paperclip-notion-sync.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)  # type: ignore[union-attr]
    u, k = m.resolve_paperclip_config(None, None, "PAPERCLIP_KEY_HERMES_LOCAL")[:2]
    return m, u, k


def timestamp(value):
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except (AttributeError, TypeError, ValueError):
        return None
    return parsed.astimezone(timezone.utc) if parsed.tzinfo else None


def assess(m, u, k, ident, outcome="not_performed", remote_checked=False):
    i = m.paperclip_request(u, k, "GET", f"/issues/{ident}")
    eb = i.get("executionBlocker") or {}
    if eb.get("cause") != CAUSE:
        return i, None, f"not locked (cause={eb.get('cause')!r}, status={i.get('status')})"
    if not remote_checked and i.get("assigneeAgentId"):
        agent = m.paperclip_request(u, k, "GET", f"/agents/{i['assigneeAgentId']}")
        names = " ".join(str(agent.get(f) or "") for f in ("name", "urlKey", "slug")).lower()
        if any(r in names for r in REMOTE_AGENTS):
            return i, None, ("assignee hands work to a remote provider; check the cloud run or inbox receipt has "
                             "stopped and did nothing, then rerun with --remote-checked")
    run = m.paperclip_request(u, k, "GET", f"/heartbeat-runs/{eb['runId']}")
    if run.get("status") not in STOPPED:
        return i, None, f"run {eb['runId'][:8]} is {run.get('status')!r}, not stopped"
    since = run.get("startedAt") or run.get("createdAt") or ""
    comments = m.extract_items(m.paperclip_request(u, k, "GET", f"/issues/{i['id']}/comments?limit=100"))
    started = timestamp(since)
    if started is None or len(comments) >= 100:
        return i, None, "missing run time or potentially incomplete comment history: needs a person"
    later = []
    for comment in comments:
        if not any(comment.get(key) for key in ("authorAgentId", "derivedAuthorAgentId", "createdByRunId")):
            continue
        created = timestamp(comment.get("createdAt"))
        if created is None or created >= started:
            later.append(comment)
    if later:
        return i, None, f"{len(later)} agent comment(s) after the run started: needs a person"
    evidence = (f"Run {eb['runId']} ended {run.get('status')}. "
                f"No agent comment or PROOF was posted after it started at {since}, so the action was not performed" + ("" if outcome == "not_performed" else " in comments; workspace changes may exist, so this is recorded as mixed") + ". "
                "Checked by paperclip-unlock-issue.py.")
    body = {
        "actionId": eb["recoveryActionId"],
        "outcome": "restored",
        "sourceIssueStatus": "todo",
        "executionReconciliation": {"runId": eb["runId"], "providerStopped": True,
                                    "actionOutcome": outcome, "outcomeEvidence": evidence},
        "resolutionNote": "Killed run did nothing; requeued." if outcome == "not_performed" else "Killed run may have left workspace changes; requeued for the agent to check and continue.",
    }
    return i, body, "ok to unlock"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("issues", nargs="+")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--remote-checked", action="store_true",
                    help="a person has confirmed the remote (cloud) run stopped and did nothing")
    ap.add_argument("--mixed", action="store_true", help="record mixed (use for build/code tasks that may have touched a workspace)")
    a = ap.parse_args()
    m, u, k = load()
    rc = 0
    for ident in a.issues:
        try:
            i, body, why = assess(m, u, k, ident, "mixed" if a.mixed else "not_performed", a.remote_checked)
            res = {"issue": ident, "verdict": why}
            if body and a.apply:
                m.paperclip_request(u, k, "POST", f"/issues/{i['id']}/recovery-actions/resolve", body)
                res["status"] = m.paperclip_request(u, k, "GET", f"/issues/{i['id']}").get("status")
            elif not body:
                rc = 1
        except Exception as exc:  # report and carry on with the next issue
            res, rc = {"issue": ident, "error": type(exc).__name__}, 1
        print(json.dumps(res))
    return rc


if __name__ == "__main__":
    sys.exit(main())
