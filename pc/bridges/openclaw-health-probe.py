#!/usr/bin/env python3
"""OpenClaw health probe: is the hosted OpenClaw actually able to answer?

Each hour it signs in to the gateway over the PC operator route (openclaw_task.mjs) and reads back the last answer, which
uses no model and costs nothing. Once a day, and whenever that read fails or the last check was failing or slow, it asks
one tiny question ("Reply with the single word OK.", a fresh session agent:main:peer-health-probe-<UTC minute>), because
every question makes OpenClaw read about 55,000 tokens. Only a question can raise or clear an alert. An answer still
outstanding after two minutes is never a recovery: one is "slow" and changes nothing, two in a row count as a failure.
On a change of state it:
- writes one alert file to the Hermes alert route (Telegram): RED when it starts failing,
  INFO when it recovers. No repeat while the state is unchanged.
- keeps one Paperclip issue "[health] OpenClaw cannot answer" (backlog, assigned to hermes-local,
  so this probe can cancel its own alert on recovery without hitting 422 owner_closes_only) open while failing.

Classifies the error (usage limit, exec allowlist, auth, gateway). Launched hourly by
Paperclip_Cloud_Watch. Usage: python openclaw-health-probe.py [--dry-run] [--simulate-fail TEXT]
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import random
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
TASK_JS = r"C:\Users\joshs\Tools\OpenClaw\Integrations\gateway\openclaw_task.mjs"
STATE = Path(os.environ.get("LOCALAPPDATA", r"C:\Users\joshs\AppData\Local")) / "hermes" / "pc-control" / "alerts" / "openclaw-health-probe-state.json"
ALERTS_NEW = Path(os.environ.get("HERMES_ALERTS_DIR", r"C:\Users\joshs\hermes-cloud-inbox\alerts")) / "new"
ISSUE_TITLE = "[health] OpenClaw cannot answer (hosted gateway)"
# Josh, 2026-12-29 00:26 AWST: assign automated non-clinical health alerts to hermes-local instead of Josh's personal
# user account so this probe can cancel its own alert on recovery without hitting 422 owner_closes_only.
OPS_AGENT_ID = "7925acbe-2fc4-487d-928c-372b7aa2f3e4"  # hermes-local
JOSH_USER_ID = "Bz13YzVIwy32v5jwK1R7dI8jqDj3b06q"


def classify(err: str) -> str:
    e = err.lower()
    if "exec.mode=allowlist" in e or "local execution is unavailable" in e:
        return "exec allowlist blocks the Codex runtime (tools.exec.mode=allowlist): needs Josh's approval-policy decision"
    if "usage" in e or "rate limit" in e or "quota" in e or "plan limit" in e:
        return "ChatGPT plan usage limit"
    if "auth" in e or "sign in" in e or "401" in e or "expired" in e:
        return "OpenAI sign-in/auth problem"
    if "couldn't be completed" in e:
        return "gateway refused the request ('Your request couldn't be completed') - check usage and exec policy"
    return "gateway/transport error"


def question_due(prev: dict, now: datetime) -> bool:
    """Ask a real question unless the last check was healthy and OpenClaw answered one in the last day."""
    if prev.get("ok") is not True or prev.get("slow"):
        return True
    try:
        age = now - datetime.fromisoformat(prev["answeredAt"])
    except (KeyError, TypeError, ValueError):
        return True
    # Just under a day, so an hourly job that starts a little early still asks at the same hour. A date in the future asks too.
    return not timedelta(0) <= age < timedelta(hours=23, minutes=30)


def helper(*args: str) -> dict:
    p = subprocess.run(["node", TASK_JS, *args], capture_output=True, text=True, timeout=180, encoding="utf-8", errors="replace")
    out = (p.stdout or "").strip().splitlines()
    return json.loads(out[-1]) if out else {}


def readable(session: str | None) -> bool:
    """Can OpenClaw read back the last answered question? The helper also says ok, with no messages, when the read itself failed."""
    if not session:
        return False
    try:
        d = helper("history", "--session", session, "--limit", "1")
        messages = d.get("messages") or []
        return bool(d.get("ok") is True and messages and messages[-1].get("role") == "assistant"
                    and str(messages[-1].get("text", "")).strip().upper() == "OK")
    except Exception:
        return False


def probe(simulate: str | None, session: str) -> tuple[bool | None, str]:
    """True = answered, False = failed, None = accepted but no answer yet."""
    if simulate:
        return False, simulate
    try:
        d = helper("send", "Reply with the single word OK.", "--from", "health-probe", "--session", session, "--wait", "120")
    except subprocess.TimeoutExpired:
        # A stalled PC helper can outlive a successful hosted reply. Never resend here.
        if readable(session):
            return True, "verified OK in the original session after local timeout"
        return None, "local helper timed out and the original reply is unconfirmed"
    except Exception as exc:
        return False, f"probe could not run: {type(exc).__name__}"
    if d.get("ok") and str(d.get("reply") or "").strip().upper() == "OK":
        return True, "replied OK"
    if d.get("pending"):
        return None, "accepted the test question but gave no answer in 120 seconds"
    return False, str(d.get("error") or d.get("reply") or "no reply")[:400]


def new_session() -> str:
    return "health-probe-" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M")


def write_alert(sev: str, body: str, dry: bool) -> None:
    if dry:
        print(f"DRYRUN alert {sev}: {body}")
        return
    ALERTS_NEW.mkdir(parents=True, exist_ok=True)
    name = f"{datetime.now().strftime('%Y%m%d-%H%M%S')}-{sev}-{random.randrange(16**6):06x}.txt"
    (ALERTS_NEW / name).write_text(body, encoding="utf-8")


def board_status(failing: bool, detail: str, dry: bool) -> str:
    spec = importlib.util.spec_from_file_location("pc_sync_for_probe", str(HERE / "paperclip-notion-sync.py"))
    sync = importlib.util.module_from_spec(spec); spec.loader.exec_module(sync)  # type: ignore[union-attr]
    u, k, c = sync.resolve_paperclip_config(None, None, "PAPERCLIP_KEY_HERMES_LOCAL")
    c = sync.resolve_company_id(u, k, c)
    open_ones = [i for i in sync.fetch_paperclip_issues(u, k, c)
                 if i.get("title") == ISSUE_TITLE and str(i.get("status")).lower() not in ("done", "cancelled")]
    if dry:
        return f"dry-run (open health issues: {[i.get('identifier') for i in open_ones]})"
    if failing and not open_ones:
        r = sync.paperclip_request(u, k, "POST", f"/companies/{c}/issues", {
            "title": ISSUE_TITLE, "status": "backlog", "assigneeAgentId": OPS_AGENT_ID,
            "description": f"The PC monitor could not verify a hosted answer. Check local transport and gateway health.\n\nCause: {detail}\n\nThis issue is opened and cancelled automatically by openclaw-health-probe.py (hourly; it asks a real question while this is open). Do not assign OpenClaw work until it clears."})
        return f"opened {r.get('identifier')}"
    if not failing and open_ones:
        for i in open_ones:
            sync.paperclip_request(u, k, "PATCH", f"/issues/{i['id']}", {
                "status": "cancelled", "comment": "OpenClaw answered the health probe again; closing automatically."})
        return "cancelled " + ", ".join(str(i.get("identifier")) for i in open_ones)
    return "no change"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--simulate-fail", default=None)
    a = ap.parse_args()
    prev = {}
    if STATE.exists():
        try:
            prev = json.loads(STATE.read_text(encoding="utf-8"))
        except Exception:
            prev = {}
    if not isinstance(prev, dict):
        prev = {}
    # Anything short of a clean read back is settled by a real question, so the cheap check never raises or clears an alert itself.
    ask = bool(a.simulate_fail) or question_due(prev, datetime.now(timezone.utc)) or not readable(prev.get("session"))
    session = new_session()
    ok, detail = probe(a.simulate_fail, session) if ask else (True, "read back the last answer (no question asked)")
    was_ok = prev.get("ok", True)
    answered = ask and ok is True
    slow = prev.get("slow", 0) + 1 if ok is None else 0
    if ok is None:
        ok = was_ok and slow < 2
        # A hang inside a known outage is the same outage, not a new alert.
        cause = "" if ok else (not was_ok and prev.get("cause")) or detail
    else:
        cause = "" if ok else classify(detail)
    changed = (ok != was_ok) or (not ok and prev.get("cause") != cause)
    actions = []
    if changed:
        if ok:
            write_alert("INFO", "[PC] OpenClaw health - recovered: hosted OpenClaw answered the probe again.", a.dry_run)
        else:
            write_alert("RED", f"[PC] OpenClaw health - OpenClaw reply check failed.\n- Cause: {cause}\n- Detail: {detail[:300]}", a.dry_run)
        actions.append("alert")
    try:
        actions.append(board_status(not ok, cause or detail, a.dry_run))
    except Exception as exc:
        actions.append(f"board update failed: {str(exc)[:200]}")
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    if not a.dry_run:
        STATE.parent.mkdir(parents=True, exist_ok=True)
        STATE.write_text(json.dumps({"ok": ok, "slow": slow, "cause": cause, "detail": detail[:400], "checkedAt": now,
                                     "answeredAt": now if answered else prev.get("answeredAt"),
                                     "session": session if answered else prev.get("session"), "changedAt": now if changed else prev.get("changedAt")}), encoding="utf-8")
    try:  # alerts held overnight; this hourly job is the one that hands them on
        spec = importlib.util.spec_from_file_location("held_alerts", str(HERE / "held-alerts-digest.py"))
        held = importlib.util.module_from_spec(spec); spec.loader.exec_module(held)  # type: ignore[union-attr]
        actions.append(held.deliver(ALERTS_NEW.parent, dry_run=a.dry_run))
    except Exception as exc:
        actions.append(f"held alerts not delivered: {type(exc).__name__}")
    print(json.dumps({"ok": ok, "slow": slow, "cause": cause, "detail": detail[:300], "asked": ask, "changed": changed, "actions": actions, "ts": now}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
