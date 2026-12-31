"""Close Josh's routine Paperclip reviews for him; leave anything vital for him.

Josh, 13 Dec 2026 09:06 AWST: "Everything in paperclip should be handled by bots/agents with full
access to do that for me". A task that is in_review and assigned to Josh's user is closed as done when
its newest [PROOF] passes, every later comment is an approval or this job's own note, nothing says it is
unfinished or waiting on Josh, no review changes are unresolved, and nothing in it touches the vital set.

Never closed here (josh, 23 Dec 2026: clinical and Josh's own jobs cannot auto-close): anything in a
clinical project or his private one, labelled clinical or needs-josh, marked owner_only, or with no
known project; and any task a person's login created rather than an agent. A vital or guarded task is left in_review for Josh (it shows in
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
import os
import re
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
JOSH_USER_ID = "Bz13YzVIwy32v5jwK1R7dI8jqDj3b06q"
MARK_CLOSED = "[auto-review]"
MARK_ESCALATED = "[needs-josh]"
# Only these exact openings are this job's own notes; anyone else's "[needs-josh] ..." is an ordinary comment.
OWN_CLOSED = MARK_CLOSED + " Closed for Josh by the PC review job"
OWN_ESCALATED = MARK_ESCALATED + " Left for Josh by the PC review job:"

# A quoted line ("> [PROOF] ...") is somebody else's words, not this comment's proof or verdict.
PROOF_LINE_RE = re.compile(r"^(?!\s*>).*\[PROOF\].*$", re.M)
PROOF_COMMAND_RE = re.compile(r"\bcommand=(\S+)")
PROOF_EXIT_RE = re.compile(r"\bexit_code=(\S*)")
PROOF_VERIFIED_RE = re.compile(r"\bverified_at=(\S*)")
PROOF_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?")
COMMENT_PAGE = 100
INVALID_PROOF_COMMANDS = {"none", "n/a", "na", "todo", "tbd", "placeholder", "paperclip-review-autoclose"}

REVIEW_CHANGES_RE = re.compile(
    r"\bREVIEW\s*:\s*(CHANGES|BLOCK|REJECT)\b|\bCHANGES[\s_-]?REQUESTED\b|\bREQUEST[\s_-]?CHANGES\b",
    re.I,
)
REVIEW_APPROVE_RE = re.compile(r"^(?:#+[ \t]*)?\**REVIEW\s*:\s*APPROVED?\b", re.I | re.M)

# Clinical and Josh's own work. A project matches when its name (spaces and punctuation removed) starts with
# one of these, or has "clinical" or "private" as a word. Same rules as ops-common.
CLINICAL_PROJECT_PREFIXES = ("psychsift", "caringcontacts", "communication", "wardflow", "bedchart", "medication",
                             "library", "clinical", "myprivate")
# Any of these words in a label (or in the lane) marks it.
CLINICAL_WORD = "clinical"
OWNER_WORDS = {"josh", "owner", "hold", "held"}

# Asking for it to stay open or to wait for Josh. Counts wherever it was said, even before a newer proof.
_WHO = r"(?:josh\b|(?:the\s+)?owner\b)"
HOLD_RE = re.compile(
    r"\b(?:do\s*not|don'?t|never|please\s+no)\s+(?:yet\s+)?(?:close\b(?=\s+(?:this|it|the\s+(?:task|issue|ticket|review)|yet|until|off)\b|\s*(?:[.!,;:]|$))|mark\b[^.\n]{0,20}\bdone\b)"
    r"|\b(?:keep|leave|stays?)\s+(?:(?:this|it|(?:this|the)\s+(?:task|issue|ticket|review|one))\s+)?open\b"
    r"|\b(?:leave|left|leaving|keep|hold|held|park(?:ed)?|sav(?:e|ed|ing)|defer(?:red)?)\b[^.\n]{0,30}?\b(?:for|to|with|until)\s+" + _WHO +
    r"|\b(?:wait(?:s|ing)?|needs?|awaiting|ask(?:ed|ing)?|pending)[\s:-]+(?:(?:on|for)\s+)?" + _WHO +
    r"|\b(?:josh|owner)\s+(?:to|must|needs\s+to|should|has\s+to|will|can)\s+(?:decide|approve|check|review|confirm|sign|choose|look|test|close|do|see)\b"
    r"|\bfor\s+josh(?:'s)?\s+(?:to\s+)?(?:decision|decide|approv\w*|review|check|call|sign[\s-]?off|ok)\b"
    r"|\blet\s+" + _WHO +
    r"|\b(?:josh's|owner's)\s+(?:call|decision|approval|sign[\s-]?off)\b|\bup\s+to\s+josh\b",
    re.I | re.M,
)

# Good news that uses a bad word. Removed before looking for unfinished work.
GOOD_NEWS_RE = re.compile(
    r"\b(?:no|nothing|none|zero|0)(?:\s+(?:work|tests?|checks?|items?|tasks?|issues?|errors?|threads?|steps?|is|are|was|were|remains?|left|still|more|other))*"
    r"\s+(?:open|outstanding|pending|fail(?:s|ed|ing|ures?)?|broken|blocked|blockers?|regressions?|unresolved)\b"
    r"|\bnothing\s+(?:is\s+)?(?:left|more|else)\s+to\s+do\b"
    r"|\bfix(?:ed|es)?\s+(?:the\s+|a\s+|an\s+)?(?:failing|broken|crash(?:ing)?)\b"
    r"|\bfail[\s-]?(?:closed|open|safe)\b",
    re.I,
)
# Said in the proof comment or an approval, any of these means the task is not finished or not agreed.
# Any "not" holds: a finished report that needs one can wait for a person.
OBJECTION_RE = re.compile(
    r"\b(?:not|never|cannot|unable|nope|isnt|hasnt|havent|wasnt|doesnt|didnt|arent|cant|wont|couldnt)\b|n't\b"
    r"|\bun(?:tested|verified|finished|deployed|merged|fixed|resolved)\b"
    r"|\b(?:still|remains?)\b[^.\n]{0,20}?\b(?:to\s+do|open|broken|errors?|in\s+progress|needed|needs?|missing|waiting|happening)\b"
    r"|\b(?:fail(?:s|ed|ing|ures?)?|broken|breaks|broke|crash(?:es|ed|ing)?|regress(?:ed|es|ions?)|revert(?:s|ed|ing)?|rolled\s+back|"
    r"blocked|blockers?|stuck|incomplete|pending|outstanding|partial(?:ly)?|half|missing|premature|wip|todo|to-do|on\s+hold|hold\s+off|re-?open(?:ed|ing)?)\b"
    r"|\b(?:yet|left|still)\s+to\s+\w+|\bto\s+be\s+(?:done|finished|fixed|deployed|merged|installed|tested)\b"
    r"|\b(?:more|further)\s+work\b|\bneeds?\s+(?:more|another|to\s+be)\b|\bfollow[\s-]?up\s+(?:is\s+)?(?:required|needed)\b"
    r"|\b(?:locally|partly)\s+only\b|\bonly\s+(?:locally|partly|some|part)\b|\b(?:is|ci|build|main)\s+red\b"
    r"|\brollback\s+(?:needed|required)\b|\bwill\s+(?:finish|fix|complete)\b|\b(?:disagree|redo|undo|persists?)\b|\bsame\s+(?:bug|problem|issue)\b|\b404s\b"
    r"|\bawaiting\b|\bwaiting\s+(?:on|for)\b|\b(?:but|however|except)\b"
    r"|\b(?:josh|owner|you)\s+(?:will|must|should|to|can|needs?\s+to|has\s+to|have\s+to)\s+\w+"
    r"|\bto\s+(?:follow|come)\b|\bneeds?\s+(?:an?\s+)?(?:\w+\s+)?(?:deploy\w*|install\w*|merg\w*|releas\w*|restart\w*|review\w*|approval|test\w*)\b"
    r"|\bopened\s+(?:an?\s+)?(?:draft\s+)?(?:pr|pull\s+request)\b|\berrored\b|\bwill\s+(?:deploy|install|merge|release|follow)\b",
    re.I,
)

# Core hard lines only (josh, 19 Dec 2026): merges, deploys, migrations, production work, guard/hook/rule
# changes and token mentions close like any other proven task.
VITAL_PATTERNS: list[tuple[str, re.Pattern[str]]] = [
    ("clinical sign-off", re.compile(r"\boverdos|\bquetiapine\b|\bamisulpride\b|\bzuclopenthixol\b|\bflupenti?xol\b|\bdroperidol\b|\b(chlor)?promazine\b|\bpromethazine\b|\bbupropion\b|\bzopiclone\b|\bzolpidem\b|\bpregabalin\b|\bgabapentin\b|\bnaltrexone\b|\bacamprosate\b|\bbuprenorphine\b|\bnaloxone\b|\bmethylphenidate\b|\b(lis)?dexamfetamine\b|\bpropranolol\b|(?-i:\bECT\b)|\belectroconvulsive\b|\brisk\s+(assessment|formulation)\b|\bseclusion\b|\brestraints?\b|\binvoluntary\b|\bmental\s+health\s+act\b|\bligature\b|\bclinical\s+(sign[\s-]?off|approval|review|decision)|\bsign[\s-]?off\b.*\bclinical|\bprescri|\bdos(es?|ed|ing|ages?)\b|\bmedicat|\bmedicines?\b|\btitrat|\bcontraindicat|\bpsychotropic|\bantidepress|\bantipsychotic|\bbenzodiazepine|\blithium\b|\bclozapine\b|\bvalproate\b|\blamotrigine\b|\bketamine\b|\bmethadone\b|\b\w{2,}(azepam|azolam|zapine|idone|piprazole|oxetine|triptyline|azodone|faxine)\b|\bsertraline\b|\b(es)?citalopram\b|\bhaloperidol\b|\bflowcharts?\b(?!\s+of\s+(the\s+)?(agents?|bots?|code|scripts?|services?|servers?|pipelines?|builds?|workflows?|system)\b)|\b(clinical|treatment)\s+guidelines?\b|\bpatients?\b|\bsuicid|\bself[\s-]?harm|\bcrisis\s+(line|wording|plan|contact)|\b\d+(\.\d+)?\s?(mg|mcg|microg(ram)?s?)\b", re.I)),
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
    """Require an unambiguous success field and validate each provided field."""
    exits = PROOF_EXIT_RE.findall(line)
    dates = PROOF_VERIFIED_RE.findall(line)
    if exits and (len(exits) != 1 or exits[0].rstrip(".,;:'\"`") != "0"):
        return False
    if not dates:
        return bool(exits)
    if len(dates) != 1:
        return False
    date = dates[0].rstrip(".,;:'\"`")  # a whole proof line may be wrapped in backticks
    if not PROOF_DATE_RE.fullmatch(date):
        return False
    try:
        datetime.fromisoformat(date.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def comment_proof(text: str) -> str | None | bool:
    """The first proof line if every proof line in this comment passes, False if any does not, None if there are none."""
    lines = PROOF_LINE_RE.findall(text or "")
    for line in lines:
        m = PROOF_COMMAND_RE.search(line)
        cmd = m.group(1).strip().strip(".,;:'\"").lower() if m else ""
        if not cmd or cmd in INVALID_PROOF_COMMANDS or not proof_line_ok(line):
            return False
    return lines[0].strip()[:200] if lines else None


def newest_proof(texts: list[str]) -> tuple[int, str | None]:
    """Position and text of the newest proof (texts are oldest first). Text is None when the newest one does not pass."""
    for i in range(len(texts) - 1, -1, -1):
        if texts[i].lstrip().startswith((MARK_CLOSED, MARK_ESCALATED)):
            continue
        proof = comment_proof(texts[i])
        if proof is not None:
            return i, proof or None
    return -1, None


def has_unresolved_review_changes(bodies: list[str]) -> bool:
    """Return True if a review requested changes/block without a subsequent REVIEW: APPROVE."""
    unresolved = False
    for body in bodies:
        if REVIEW_CHANGES_RE.search(body or ""):
            unresolved = True
        elif REVIEW_APPROVE_RE.search(body or ""):
            unresolved = False
    return unresolved


def _truthy(val: Any) -> bool:
    return val is True or (isinstance(val, str) and val.strip().lower() in {"true", "1", "yes"})


def words(value: Any) -> list[str]:
    """Lower-case words of a label, lane or name. "non-clinical" is not "clinical"."""
    return re.findall(r"[a-z0-9]+", re.sub(r"\bnon[\s_-]*clinical\b", " ", str(value or "").lower()))


def josh_only_reasons(issue: dict[str, Any], project_name: str | None) -> list[str]:
    """Why this is clinical or Josh's own work. Labels and project decide first; words are only the second net."""
    reasons: list[str] = []
    kv = issue.get("kvLabels") if isinstance(issue.get("kvLabels"), dict) else {}
    meta = issue.get("metadata") if isinstance(issue.get("metadata"), dict) else {}
    labels = issue.get("labels") if isinstance(issue.get("labels"), list) else []
    label_words = {w for x in labels for w in words(x.get("name") if isinstance(x, dict) else x)}
    project = "".join(words(project_name))
    if _truthy(kv.get("owner_only")):
        reasons.append("owner_only task")
    if label_words & OWNER_WORDS or set(words(kv.get("needs"))) & OWNER_WORDS or issue.get("needsJosh") is True or _truthy(kv.get("hold")):
        reasons.append("marked as held or needing Josh")
    if CLINICAL_WORD in label_words or CLINICAL_WORD in words(kv.get("lane")) + words(meta.get("lane")):
        reasons.append("clinical task")
    if project.startswith(CLINICAL_PROJECT_PREFIXES) or set(words(project_name)) & {CLINICAL_WORD, "private"}:
        reasons.append("in a clinical or private project")
    if not (project_name or "").strip():
        reasons.append("no known project, so it cannot be shown to be routine")
    if not issue.get("createdByAgentId"):
        reasons.append("created under Josh's login, so it counts as his own")
    return reasons


def plain(text: str) -> str:
    """Straight apostrophes and no emphasis marks, so "isn’t **done**" reads as "isn't done"."""
    return re.sub(r"[*`~]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])", "", (text or "").replace("\u2019", "'").replace("\u2018", "'"))


def says_unfinished(text: str) -> bool:
    # The names inside a proof line (command=check-failures) are not statements.
    said = re.sub(r"\b(command|evidence|artifact)=\S+", " ", plain(text))
    said = GOOD_NEWS_RE.sub(" ", said)
    return bool(OBJECTION_RE.search(said) or HOLD_RE.search(said))


# Everyday sayings that borrow a clinical word (josh, 31 Dec 2026). Only these exact sayings count, and only in a title whose
# every other word is on the short list of plain computing words. Any other word, number or non-ASCII letter keeps the title
# as written, so it stays his. Mirror of vm/services/paperclip-ops-common.mjs: keep both the same.
EVERYDAY_RE = re.compile(r"\b(?:doses? of (?:retries|retry|backoff|logging|refactoring)|flowcharts? (?:for|of) (?:the |our )?(?:release|deploy|deployment|build|merge) (?:process|pipeline|steps)|patient transport of (?:files|logs|backups|packets)|restraint on (?:log noise|log volume|logging|retries)|medications (?:repo|repository))\b", re.I | re.A)
EVERYDAY_WORDS = frozenset((
    "a add an and api backoff bad board branch bridge broken build builds bump cap check checks ci clean cleanup "
    "code commit commits config cron cut daily dashboard dependencies deploy deployment draw file files fix flaky "
    "for from gateway github helper hermes hub in increase into install its job jobs lint limit linter lockfile log "
    "logging logs lower make merge move mjs nightly notion npm of on our output paperclip pipeline pnpm pr proxy "
    "pull queue raise readme reduce refactor release remove rename repo repos repository request requests retry "
    "retries run runner script scripts server service services setup small stale switch sync telegram test tests "
    "the tidy tidying timeout to too tune typo up upgrade upload uploads webhook with worker workflow workflows "
).split())
# The Medications repository holds drug content: releasing it is his, and so is editing it unless the title names the plumbing.
REPO_RELEASE_RE = re.compile(r"\b(?:deploy|deployment|merge|release)\b")
REPO_EDIT_RE = re.compile(r"\b(?:add|commit|commits|cut|draw|fix|increase|install|lower|make|move|raise|reduce|refactor|remove|rename|switch|sync|tune|typo|upgrade|upload|uploads)\b")
REPO_PLUMBING_RE = re.compile(r"\b(?:branch|builds?|ci|dependencies|github|lint|linter|lockfile|npm|pnpm|readme|runner|workflows?)\b")
# A closing "and a flowchart of the release steps in the gateway" is about that system, not the repo, so the release check skips it.
OTHER_RELEASE_RE = re.compile(r"\band (?:(?:add|draw|make) )?(?:a |the )?flowcharts? (?:for|of) (?:the |our )?(?:release|deploy|deployment|build|merge) (?:process|pipeline|steps) (?:for|in|of) (?:the |our )?(?:bridge|dashboard|gateway|helper|hermes|hub|notion|paperclip|proxy|telegram)$")


def without_everyday_sayings(title: str) -> str:
    title = title.replace("_", " ")
    rest = EVERYDAY_RE.sub(" ", title).lower()
    if rest == title.lower() or re.search(r"[^\x20-\x7e]", title):
        return title
    if re.search(r"\bmedications repo", title, re.I) and (REPO_RELEASE_RE.search(OTHER_RELEASE_RE.sub(" ", title.lower())) or (REPO_EDIT_RE.search(rest) and not REPO_PLUMBING_RE.search(rest))):
        return title
    return rest if all(word in EVERYDAY_WORDS for word in re.findall(r"[a-z0-9]+", rest)) else title


def vital_reasons(text: str) -> list[str]:
    # The patient filter is a piece of code, not a patient.
    text = re.sub(r"\bpatient[\s_-]+filter(s|ing)?\b", " ", text or "", flags=re.I)
    return [name for name, pat in VITAL_PATTERNS if pat.search(text)]


def is_own_note(body: str) -> bool:
    return body.lstrip().startswith((OWN_CLOSED, OWN_ESCALATED))


def is_person(comment: dict[str, Any]) -> bool:
    return bool(comment.get("authorUserId")) and not (comment.get("authorAgentId") or comment.get("derivedAuthorAgentId"))


def after_proof_reasons(live: list[dict[str, Any]], bodies: list[str], at: int) -> list[str]:
    """Anything said with or after the newest proof that means the task should stay open."""
    if any(b.lstrip().startswith(MARK_CLOSED) for b in bodies[at + 1:]):
        return ["reopened since this job last closed it"]
    if says_unfinished(bodies[at]):
        return ["the comment with the proof says the work is not finished"]
    # newest_proof found the newest one, so only an approval (or this job's own note) may follow it.
    for comment, body in zip(live[at + 1:], bodies[at + 1:]):
        if is_own_note(body):
            continue
        if says_unfinished(body):
            return ["a later comment says it is not finished or should stay open"]
        if not REVIEW_APPROVE_RE.search(body):
            if is_person(comment):
                return ["a person commented after the proof"]
            return ["a later comment is neither an approval nor a new passing proof"]
    return []


def decide(issue: dict[str, Any], comments: list[dict[str, Any]], truncated: bool = False,
           project_name: str | None = None) -> dict[str, Any]:
    live = [c for c in comments if not c.get("deletedAt")]
    bodies = [str(c.get("body") or "") for c in live]
    at, proof = newest_proof(bodies)
    # This job's own notes name the vital groups, so they must not count as content.
    content = [b for b in bodies if not is_own_note(b)]
    task = [str(issue.get("title") or ""), str(issue.get("description") or "")]
    scan = "\n".join(task + content)
    reasons = josh_only_reasons(issue, project_name)
    if truncated:
        reasons.append(f"more than {COMMENT_PAGE} comments, so earlier review blocks cannot all be checked")
    if has_unresolved_review_changes(content):
        reasons.append("unresolved review changes requested")
    # Only the title is excused: the same saying in the description or a comment is still read as written.
    vital = vital_reasons("\n".join([without_everyday_sayings(task[0]), *task[1:], *content]))
    if CLINICAL_WORD in words("\n".join(task)) and "clinical sign-off" not in vital:
        reasons.append("the task itself says clinical")
    reasons.extend(vital)
    after: list[str] = []
    if proof:
        after = after_proof_reasons(live, bodies, at)
        reasons.extend(after)
    elif at >= 0:
        reasons.append("the newest [PROOF] does not pass")
    else:
        reasons.append("no valid [PROOF] line")
    # A request made before a newer proof (or in the task itself) still stands.
    if not after and HOLD_RE.search(plain(scan)):
        reasons.append("someone asked for it to stay open or wait for Josh")
    already_escalated = any(b.lstrip().startswith(OWN_ESCALATED) for b in bodies)
    return {"action": "escalate" if reasons else "close", "reasons": reasons, "proof": proof,
            "already_escalated": already_escalated}


def project_names(m: Any, api_url: str, api_key: str, company_id: str) -> dict[str, str]:
    rows = m.extract_items(m.paperclip_request(api_url, api_key, "GET", f"/companies/{company_id}/projects"))
    return {str(r["id"]): str(r.get("name") or "") for r in rows if isinstance(r, dict) and r.get("id")}


def still_reviewable(issue: dict[str, Any]) -> bool:
    return issue.get("status") == "in_review" and issue.get("assigneeUserId") == JOSH_USER_ID


def run(apply: bool, env_key: str) -> dict[str, Any]:
    m = load_sync()
    api_url, api_key, company_id = m.resolve_paperclip_config(None, None, env_key)
    issues = m.fetch_paperclip_issues(api_url, api_key, company_id)
    out: dict[str, Any] = {"ran_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "apply": apply,
                           "closed": [], "escalated": [], "failed": []}
    projects = project_names(m, api_url, api_key, company_id)
    for iss in issues:
        if not still_reviewable(iss):
            continue
        try:
            review_one(m, api_url, api_key, iss["id"], projects, apply, out)
        except Exception as exc:  # one bad task must not hide the rest; main() still reports failure
            out["failed"].append({"identifier": iss.get("identifier"), "error": type(exc).__name__})
    return out


def review_one(m: Any, api_url: str, api_key: str, iid: str, projects: dict[str, str], apply: bool, out: dict[str, Any]) -> None:
    full = m.paperclip_request(api_url, api_key, "GET", f"/issues/{iid}")
    if not still_reviewable(full):
        return
    # Newest page, read oldest-first. A full page means older comments were cut off, so escalate instead of closing.
    comments = m.extract_items(m.paperclip_request(api_url, api_key, "GET", f"/issues/{iid}/comments?order=desc&limit={COMMENT_PAGE}"))
    comments = list(reversed(comments))
    d = decide(full, comments, truncated=len(comments) >= COMMENT_PAGE,
               project_name=projects.get(str(full.get("projectId") or "")))
    row = {"identifier": full.get("identifier"), "title": str(full.get("title") or "")[:120], "reasons": d["reasons"]}
    if d["action"] == "close":
        row["proof"] = d["proof"]
        if apply:
            # Someone may have commented or moved it while this job was reading: leave it for the next run.
            latest = m.paperclip_request(api_url, api_key, "GET", f"/issues/{iid}")
            newest = m.extract_items(m.paperclip_request(api_url, api_key, "GET", f"/issues/{iid}/comments?order=desc&limit=1"))
            if (not still_reviewable(latest) or any(latest.get(k) != full.get(k) for k in ("statusVersion", "updatedAt"))
                    or [c.get("id") for c in newest] != [c.get("id") for c in comments[-1:]]):
                row["reasons"] = ["changed while it was being checked"]
                out["escalated"].append(row)
                return
            now = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
            m.paperclip_request(api_url, api_key, "PATCH", f"/issues/{iid}", {
                "status": "done",
                "comment": (f"{OWN_CLOSED} (his rule, 13 Dec: agents handle "
                            f"Paperclip for him). It had a valid proof line, no unresolved review changes, and nothing vital.\n"
                            f"[PROOF] command=paperclip-review-autoclose exit_code=0 verified_at={now}")})
        out["closed"].append(row)
    else:
        out["escalated"].append(row)
        if apply and not d["already_escalated"]:
            m.paperclip_request(api_url, api_key, "POST", f"/issues/{iid}/comments", {
                "body": (f"{OWN_ESCALATED} " + "; ".join(d["reasons"]) +
                         ". It stays in review and appears in the 08:30 Needs-Josh digest.")})


def stop_overdue(limit: int) -> None:
    print(f"stopped after {limit} seconds", file=sys.stderr, flush=True)
    os._exit(124)


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    p.add_argument("--apply", action="store_true", help="Write changes (default is a dry run).")
    p.add_argument("--env-key", default="PAPERCLIP_KEY_HERMES_LOCAL")
    p.add_argument("--time-limit", type=int, default=600, help="Seconds before the job stops itself with exit code 124.")
    a = p.parse_args(argv)
    timer = threading.Timer(a.time_limit, stop_overdue, [a.time_limit])
    timer.daemon = True
    timer.start()
    try:
        out = run(a.apply, a.env_key)
    finally:
        timer.cancel()
    print(json.dumps(out, indent=2))
    if out["failed"]:
        print(f"{len(out['failed'])} task(s) could not be checked", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
