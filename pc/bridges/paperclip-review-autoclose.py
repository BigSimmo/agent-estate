"""Close Josh's routine Paperclip reviews for him; leave anything vital for him.

Josh, 13 Dec 2026 09:06 AWST: "Everything in paperclip should be handled by bots/agents with full
access to do that for me". A task that is in_review and assigned to Josh's user is closed as done when
it carries a valid [PROOF] line, has no unresolved review-change requests, is not owner_only, and
nothing in it touches the vital set. A vital or guarded task is left in_review for Josh (it shows in
the 08:30 Needs-Josh digest) and gets one [needs-josh] comment saying why.

Vital set (core hard lines only, josh 19 Dec 2026): clinical sign-off or medication, spending/billing,
WA Health or outward mail send, secret printing, irreversible delete/drop/purge or push to main.
Merges, deploys, production work, migrations, guard/hook/rule changes and token mentions are not vital.

Dry run is the default; pass --apply to write. Uses the configured agent/board key from Credential
Manager via paperclip-notion-sync.resolve_paperclip_config; the key is never printed.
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
JOSH_USER_ID = "Bz13YzVIwy32v5jwK1R7dI8jqDj3b06q"
MARK_CLOSED = "[auto-review]"
MARK_ESCALATED = "[needs-josh]"

PROOF_LINE_RE = re.compile(r"^.*\[PROOF\].*$", re.M)
PROOF_COMMAND_RE = re.compile(r"\bcommand=(\S+)")
PROOF_EXIT_RE = re.compile(r"\bexit_code=(\S*)")
PROOF_VERIFIED_RE = re.compile(r"\bverified_at=\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?\b")
COMMENT_PAGE = 100
INVALID_PROOF_COMMANDS = {"none", "n/a", "na", "todo", "tbd", "placeholder", "paperclip-review-autoclose"}

REVIEW_CHANGES_RE = re.compile(
    r"\bREVIEW\s*:\s*(CHANGES|BLOCK|REJECT)\b|\bCHANGES[\s_-]?REQUESTED\b|\bREQUEST[\s_-]?CHANGES\b",
    re.I,
)
REVIEW_APPROVE_RE = re.compile(r"\bREVIEW\s*:\s*APPROVE\b", re.I)

# Core hard lines only (josh, 19 Dec 2026): merges, deploys, migrations, production work, guard/hook/rule
# changes and token mentions close like any other proven task.
VITAL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("clinical sign-off", re.compile(r"\bclinical\s+(sign[\s-]?off|approval|review|decision)|\bsign[\s-]?off\b.*\bclinical|\bprescri|\bdos(e|ing)\b|\bmedication\b", re.I)),
    ("spending or billing", re.compile(r"\bbilling\b|\bspend(ing)?\b|\bpayment\b|\binvoice\b|\bpurchase\b|\btop[\s-]?up\b|\bsubscription\b|\bresize\b|(US|AU|A)?\$\s?\d|\bAUD\b", re.I)),
    ("WA Health mail send", re.compile(r"health\.wa\.gov\.au|\bsend(s|ing)?\b[^.\n]{0,40}\b(e-?mail|mail|message)\b|\bWA\s+Health\b[^.\n]{0,40}\bsend", re.I)),
    ("secret printing", re.compile(r"\b(print|echo|cat|dump|reveal|expos|exfiltrat|paste|log)\w*\b[^.\n]{0,40}\b(secrets?|api[\s_-]?keys?|credentials?|passwords?|private[\s_-]?keys?)\b|\b(secrets?|api[\s_-]?keys?|credentials?|passwords?|private[\s_-]?keys?)\b[^.\n]{0,40}\b(printed|echoed|dumped|revealed|exposed|exfiltrated|pasted|logged|in\s+plain\s*text)\b", re.I)),
    ("irreversible delete", re.compile(r"\bdrop\s+(table|database|schema)\b|\btruncate\b|\bpermanent(ly)?\s+delet|\bpurge\b|\bdelet\w*\s+(the\s+)?(service|volume|database|db|bucket|project|repo(sitory)?|backups?)\b|\bforce[\s-]?push\b|\bpush(ed)?\s+to\s+main\b", re.I)),
]


def load_sync() -> Any:
    spec = importlib.util.spec_from_file_location("paperclip_notion_sync", HERE / "paperclip-notion-sync.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def proof_line_ok(line: str) -> bool:
    """A proof needs exit_code=0, or (with no exit code) a real verified_at date. Any non-zero exit code fails."""
    m = PROOF_EXIT_RE.search(line)
    if m:
        return m.group(1).rstrip(".,;:'\"") == "0"
    v = PROOF_VERIFIED_RE.search(line)
    if not v:
        return False
    try:
        datetime.fromisoformat(v.group(0).split("=", 1)[1].replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def valid_proof(texts: list[str]) -> str | None:
    for text in texts:
        if (text or "").lstrip().startswith(MARK_CLOSED):
            continue
        for line in PROOF_LINE_RE.findall(text or ""):
            m = PROOF_COMMAND_RE.search(line)
            if not m:
                continue
            cmd = m.group(1).strip().strip(".,;:'\"").lower()
            if not cmd or cmd in INVALID_PROOF_COMMANDS:
                continue
            if proof_line_ok(line):
                return line.strip()[:200]
    return None


def has_unresolved_review_changes(bodies: list[str]) -> bool:
    """Return True if a review requested changes/block without a subsequent REVIEW: APPROVE."""
    unresolved = False
    for body in bodies:
        if REVIEW_CHANGES_RE.search(body or ""):
            unresolved = True
        elif REVIEW_APPROVE_RE.search(body or ""):
            unresolved = False
    return unresolved


def is_owner_only(issue: dict[str, Any]) -> bool:
    labels = issue.get("kvLabels") or {}
    if isinstance(labels, dict):
        val = labels.get("owner_only")
        if isinstance(val, bool):
            return val
        if isinstance(val, str) and val.strip().lower() in {"true", "1", "yes"}:
            return True
    return False


def vital_reasons(text: str) -> list[str]:
    return [name for name, pat in VITAL_PATTERNS if pat.search(text or "")]


def decide(issue: dict[str, Any], comments: list[dict[str, Any]], truncated: bool = False) -> dict[str, Any]:
    bodies = [str(c.get("body") or "") for c in comments if not c.get("deletedAt")]
    proof = valid_proof(bodies)
    scan = "\n".join([str(issue.get("title") or ""), str(issue.get("description") or "")] + bodies)
    reasons: list[str] = []
    if is_owner_only(issue):
        reasons.append("owner_only task")
    if truncated:
        reasons.append(f"more than {COMMENT_PAGE} comments, so earlier review blocks cannot all be checked")
    if has_unresolved_review_changes(bodies):
        reasons.append("unresolved review changes requested")
    reasons.extend(vital_reasons(scan))
    already_escalated = any(b.startswith(MARK_ESCALATED) for b in bodies)
    if reasons:
        return {"action": "escalate", "reasons": reasons, "proof": proof, "already_escalated": already_escalated}
    if not proof:
        return {"action": "escalate", "reasons": ["no valid [PROOF] line"], "proof": None, "already_escalated": already_escalated}
    return {"action": "close", "reasons": [], "proof": proof, "already_escalated": already_escalated}


def run(apply: bool, env_key: str) -> dict[str, Any]:
    m = load_sync()
    api_url, api_key, company_id = m.resolve_paperclip_config(None, None, env_key)
    issues = m.fetch_paperclip_issues(api_url, api_key, company_id)
    out: dict[str, Any] = {"ran_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "apply": apply,
                           "closed": [], "escalated": []}
    for iss in issues:
        if iss.get("status") != "in_review" or iss.get("assigneeUserId") != JOSH_USER_ID:
            continue
        iid = iss["id"]
        full = m.paperclip_request(api_url, api_key, "GET", f"/issues/{iid}")
        # Newest page, read oldest-first. A full page means older comments were cut off, so escalate instead of closing.
        comments = m.extract_items(m.paperclip_request(api_url, api_key, "GET", f"/issues/{iid}/comments?order=desc&limit={COMMENT_PAGE}"))
        comments = list(reversed(comments))
        d = decide(full, comments, truncated=len(comments) >= COMMENT_PAGE)
        row = {"identifier": full.get("identifier"), "title": str(full.get("title") or "")[:120], "reasons": d["reasons"]}
        if d["action"] == "close":
            row["proof"] = d["proof"]
            out["closed"].append(row)
            if apply:
                now = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
                m.paperclip_request(api_url, api_key, "PATCH", f"/issues/{iid}", {
                    "status": "done",
                    "comment": (f"{MARK_CLOSED} Closed for Josh by the PC review job (his rule, 13 Dec: agents handle "
                                f"Paperclip for him). It had a valid proof line, no unresolved review changes, and nothing vital.\n"
                                f"[PROOF] command=paperclip-review-autoclose exit_code=0 verified_at={now}")})
        else:
            out["escalated"].append(row)
            if apply and not d["already_escalated"]:
                m.paperclip_request(api_url, api_key, "POST", f"/issues/{iid}/comments", {
                    "body": (f"{MARK_ESCALATED} Left for Josh by the PC review job: " + "; ".join(d["reasons"]) +
                             ". It stays in review and appears in the 08:30 Needs-Josh digest.")})
    return out


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    p.add_argument("--apply", action="store_true", help="Write changes (default is a dry run).")
    p.add_argument("--env-key", default="PAPERCLIP_KEY_HERMES_LOCAL")
    a = p.parse_args(argv)
    print(json.dumps(run(a.apply, a.env_key), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
