from tools.mcp.manager import discover_mcp_tools
from tools.registry import registry
import json, logging

logging.disable(100)
discover_mcp_tools(["paperclip"])


def call(op, **kw):
    d = registry.dispatch("mcp__paperclip__paperclip" + op, kw)
    if isinstance(d, str):
        d = json.loads(d)
    x = d["result"]
    return json.loads(x) if isinstance(x, str) else x


import datetime as dt, os, subprocess, sys, tempfile, re, textwrap
from pathlib import Path
from zoneinfo import ZoneInfo
from paperclip_reports771 import ORG, JOSH, IDENTIFIER

now = dt.datetime.now(ZoneInfo("Australia/Perth"))
date = str(now.date())
hub = "JOSA-770"
brief = "JOSA-839"
weekly = "cloud-sunday-review"
quarter = "cloud-quarterly-rule-prune"


PROTECTED_TOPIC_RE = re.compile(
    r"protect|safety|secret|billing|spend|cost|budget|quota|payment|clinical|patient|"
    r"medicare|wa\s+health|draft[- ]only|sign[- ]?off|mail|email|delete|permanen|"
    r"estop|kill[- ]?switch|privacy|confidential|consent|approval|override|josh[- ]?words|"
    r"push|no[- ]?verify|rewrite|security|credential|token|password|passphrase|vault|"
    r"1password|agentvault|backup|restore|recovery|rollback|undo|encrypt|auth|oauth|jwks|"
    r"access|cloudflare|tailscale|firewall|hard[- ]?line|hard[- ]?stop|guard|hook|filter|"
    r"redact|sanitiz|tripwire|fence|boundar|isolat|sandbox|audit|immutable|append[- ]?only|"
    r"retention|quarantine|permission|privilege|sudo|fail[- ]?closed|"
    r"\b(?:phi|pii|umrn|key|keys|ssh|tls|age|gpg|cap|jwt|acl)\b",
    re.I,
)
FAILED_JOB_STATUSES = ("error", "failed", "delivery_failed", "blocked_config")


def _sanitize_stderr_tail(stderr):
    tail = (stderr or "").strip()
    if not tail:
        return ""
    tail = re.sub(r"https?://[^@\s]+@", "https://***@", tail)
    tail = re.sub(r"\s+", " ", tail)
    return tail[-300:]


def cmd(*args, timeout=60):
    proc = subprocess.run(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        tail = _sanitize_stderr_tail(proc.stderr)
        raise RuntimeError(
            f"command {args[0]} failed (exit {proc.returncode})"
            + (f": {tail}" if tail else "")
        )
    return proc.stdout


def doc(issue, key, *, missing_ok=False):
    d = call("GetDocument", issueId=issue, key=key)
    if missing_ok and isinstance(d, dict) and d.get("status") == 404:
        return None
    if not isinstance(d, dict) or (
        d.get("key") != key or d.get("companyId") != ORG or not d.get("latestRevisionId")
    ):
        raise ValueError("document lookup failed identity or revision checks")
    return d


def list_documents(issue, page_size=100, max_pages=50):
    docs = []
    seen_keys = set()
    seen_cursors = set()
    cursor = None
    offset = 0
    for _ in range(max_pages):
        kw = {"issueId": issue}
        if cursor is not None:
            kw["cursor"] = cursor
        elif offset > 0:
            kw["offset"] = offset
            kw["limit"] = page_size
        resp = call("ListDocuments", **kw)
        if isinstance(resp, dict):
            batch = resp.get("documents")
            if batch is None:
                batch = resp.get("items")
            if batch is None:
                batch = resp.get("data")
            if not isinstance(batch, list):
                raise ValueError("ListDocuments returned unexpected payload")
            docs.extend(batch)
            nxt = resp.get("nextCursor") or resp.get("next_cursor")
            if not nxt:
                break
            if nxt in seen_cursors:
                raise ValueError("ListDocuments pagination loop")
            seen_cursors.add(nxt)
            cursor = nxt
        elif isinstance(resp, list):
            if not resp:
                break
            new_docs = []
            for item in resp:
                k = item.get("key") if isinstance(item, dict) else None
                if k is None or k not in seen_keys:
                    if k is not None:
                        seen_keys.add(k)
                    new_docs.append(item)
            if not new_docs:
                break
            docs.extend(new_docs)
            if len(resp) < page_size:
                break
            offset += len(resp)
        else:
            raise ValueError("ListDocuments returned unexpected payload")
    else:
        raise ValueError("ListDocuments exceeded max_pages")
    return docs


def update(issue, key, d, body, title):
    if d and d["body"] == body:
        return
    if d and d["lockedAt"]:
        raise ValueError("locked")
    call(
        "UpsertIssueDocument",
        issueId=issue,
        key=key,
        format="markdown",
        body=body,
        title=title,
        baseRevisionId=d["latestRevisionId"] if d else None,
        changeSummary="Review cycle: " + date,
    )
    if doc(issue, key)["body"] != body:
        raise ValueError("readback")


def beat(job, state):
    d = doc(hub, "agents")
    lines = d["body"].splitlines()
    if not lines or not lines[0].startswith("# Schedule directory"):
        raise ValueError("directory")
    # Anchor to the first markdown table in the Schedule directory section only.
    section_end = next(
        (idx for idx in range(1, len(lines)) if lines[idx].startswith("## ")),
        len(lines),
    )
    sep_idx = None
    for idx in range(1, section_end):
        if re.match(r"^\|\s*:?-{3,}", lines[idx]) and lines[idx - 1].lstrip().startswith("|"):
            sep_idx = idx
            break
    if sep_idx is None:
        raise ValueError("directory table missing")
    table_end = sep_idx + 1
    while table_end < section_end and lines[table_end].lstrip().startswith("|"):
        table_end += 1
    schedule = "Sun 10:00" if job == weekly else "Jan/Apr/Jul/Oct 1 10:30"
    row = f"| Hermes Cloud | {job} | {schedule} Perth | {state} | {now:%Y-%m-%d %H:%M} | — |"
    row_re = re.compile(r"^\|\s*Hermes Cloud\s*\|\s*" + re.escape(job) + r"\s*\|")
    kept_body = [l for l in lines[sep_idx + 1 : table_end] if not row_re.match(l)]
    new_lines = lines[: sep_idx + 1] + [row] + kept_body + lines[table_end:]
    update(hub, "agents", d, "\n".join(new_lines) + "\n", d["title"])


def parse_spend_total(body):
    if not isinstance(body, str) or not body:
        return None
    reading = re.search(r"<!--\s*spend-reading\s+(\{[^\n]+\})\s*-->", body)
    if reading:
        try:
            payload = json.loads(reading[1])
            aud_val = payload.get("aud") if isinstance(payload, dict) else None
            if (
                isinstance(aud_val, (int, float))
                and not isinstance(aud_val, bool)
                and 0 <= aud_val < 1e9
            ):
                return f"{aud_val:.2f}"
        except ValueError:
            pass
    amount = re.search(
        r"(?i)(?:total|month to date)\s*:?\s*\*{0,2}(?:AUD\s+\$?|A\$)(\d+(?:,\d{3})*(?:\.\d{1,2})?)\*{0,2}",
        body,
    )
    return amount[1].replace(",", "") if amount else None


def _page_height(lines):
    return sum(len(textwrap.wrap(l, 55)) + 1 for l in lines)


def fit_page(lines, max_height=24, *, drop_index=None):
    lines = list(lines)
    if _page_height(lines) <= max_height:
        return lines
    if drop_index is not None and 0 < drop_index < len(lines):
        lines.pop(drop_index)
    while _page_height(lines) > max_height:
        # Shrink the longest non-header line at a word boundary until within limit.
        candidates = [(len(l), idx) for idx, l in enumerate(lines) if idx > 0 and len(l) > 12]
        if not candidates:
            break
        _, target = max(candidates)
        cur = lines[target]
        cut = max(8, len(cur) - 18)
        shortened = cur[:cut].rsplit(" ", 1)[0].rstrip(" ,;:-")
        if not shortened or len(shortened) >= len(cur):
            shortened = cur[:cut].rstrip()
        lines[target] = shortened + "..."
    return lines


def scorecard_line(path=None):
    target = Path(path) if path is not None else Path(
        os.environ.get("ESTATE_SCORECARD_PATH", "/opt/data/scorecard-latest.json")
    )
    try:
        data = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    line = data.get("sundayReviewLine") if isinstance(data, dict) else None
    if not isinstance(line, str):
        return None
    cleaned = line.strip()
    if not cleaned or len(cleaned) > 78 or "\n" in cleaned or "\r" in cleaned:
        return None
    return cleaned


def page():
    cutoff = now - dt.timedelta(days=7)
    changed = []
    for repo in ["agent-estate", "ai-rules"]:
        records = json.loads(
            cmd(
                "/opt/data/bin/gh",
                "api",
                f"repos/BigSimmo/{repo}/commits?since={cutoff.astimezone(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')}&per_page=100",
            )
        )
        themes = {
            "automation": "scheduling",
            "approval": "approvals",
            "restore": "recovery",
            "backup": "backups",
            "guard": "safeguards",
            "register": "registers",
            "memory": "memory",
            "spend": "spending",
            "paperclip": "task tracking",
            "privacy": "privacy",
        }
        subjects = " ".join(
            x["commit"]["message"].splitlines()[0] for x in records
        ).lower()
        topics = ", ".join([v for k, v in themes.items() if k in subjects][:3])
        changed.append(
            f"{repo}: {len(records)}"
            + ("+" if len(records) == 100 else "")
            + " commits"
            + (" (" + topics + ")" if topics else "")
        )
    blocked = call("ListIssues", companyId=ORG, status="blocked")
    if not all(i["companyId"] == ORG and i["status"] == "blocked" for i in blocked):
        raise ValueError("scope")
    stale = [
        i
        for i in blocked
        if dt.datetime.fromisoformat(i["updatedAt"].replace("Z", "+00:00"))
        < now - dt.timedelta(days=3)
    ]
    asks = {
        i["identifier"]
        for i in blocked
        if (i.get("unblockDescriptor") or {}).get("owner") == "board"
    }
    for i in call("ListIssues", companyId=ORG, assigneeUserId=JOSH):
        if i["assigneeUserId"] != JOSH:
            raise ValueError("owner")
        if i["status"] not in ("done", "cancelled"):
            asks.add(i["identifier"])
    if not all(IDENTIFIER.fullmatch(i) for i in asks):
        raise ValueError("ID")
    meter = doc(hub, "spend-meter-" + date, missing_ok=True)
    amount = parse_spend_total(meter["body"] if meter is not None else "")
    cost = (
        "AUD " + amount + " measured this month (partial coverage)"
        if amount
        else "Total unavailable"
    ) + " / AUD 60 cap."
    jobs = json.loads(Path("/opt/data/cron/jobs.json").read_text())["jobs"]
    failed = [
        j["id"]
        for j in jobs
        if j.get("enabled") and j.get("last_status") in FAILED_JOB_STATUSES
    ]
    lines = [
        "Sunday review | 10 minutes | " + date + " Perth",
        "Changed in seven days: " + "; ".join(changed) + ".",
        f"What broke: {len(failed)} latest Cloud job errors; {len(blocked)} blocked tasks, {len(stale)} unchanged for over three days.",
        "Cost: " + cost,
        f"Decisions waiting (assigned to Josh or board unblock): {len(asks)}. "
        + ", ".join(sorted(asks)[:5]),
    ]
    drop_index = None
    score_line = scorecard_line()
    if score_line:
        candidate = [lines[0], score_line, *lines[1:]]
        if _page_height(candidate) <= 24:
            lines = candidate
            drop_index = 1
    lines = fit_page(lines, 24, drop_index=drop_index)
    if _page_height(lines) > 24:
        raise ValueError("page overflow")
    return "\n\n".join(lines)


def prune():
    with tempfile.TemporaryDirectory() as tmp:
        cmd(
            "git",
            "clone",
            "-q",
            "--single-branch",
            "--branch",
            "main",
            "https://github.com/BigSimmo/ai-rules.git",
            tmp,
            timeout=180,
        )

        def git(*a):
            return cmd("git", "-C", tmp, *a)

        base = git("rev-parse", "HEAD").strip()
        old = git("rev-list", "-1", "--before=90 days ago", "HEAD").strip()
        report = f"Quarterly ai-rules review {date} at {base}\n90 days: recorded references only, not proof of non-use. No automatic removal.\n"
        if not old:
            return (
                report
                + "Insufficient history: no main revision before the window. No PR warranted."
            )
        path = "working-rules.md"
        before = set(git("show", old + ":" + path).splitlines())
        current = git("show", "HEAD:" + path).splitlines()
        refs = git("log", "--since=90 days ago", "--format=%s", "HEAD").lower()
        candidates = []
        for n, line in enumerate(current, 1):
            m = re.match(r"- \*\*([A-Za-z /-]{5,70})\.\*\*", line)
            if not m or line not in before or m[1].lower() in refs:
                continue
            if PROTECTED_TOPIC_RE.search(line):
                continue
            if git(
                "log", "--since=90 days ago", "--format=%H", "-S", line, "--", path
            ).strip():
                continue
            if call("ListIssues", companyId=ORG, q=m[1]):
                continue
            candidates.append(f"{path}:{n} — {m[1]}")
        if not candidates:
            return (
                report
                + "No candidates after change, commit-title, Paperclip and protected-topic checks."
            )
        proposal = (
            "Single draft PR proposal for BigSimmo/ai-rules main: remove the following unchanged bullets after manual usage review. Public publication held.\n"
            + "\n".join(candidates)
        )
        import difflib

        numbers = {int(x.split(":")[1].split()[0]) for x in candidates}
        kept = [x for n, x in enumerate(current, 1) if n not in numbers]
        diff = "\n".join(
            difflib.unified_diff(
                current, kept, "a/" + path, "b/" + path, n=0, lineterm=""
            )
        )
        return report + proposal + "\n```diff\n" + diff + "\n```\n"


def main(mode):
    i = call("GetIssue", issueId=brief)
    if (
        i["companyId"] != ORG
        or i["title"] != "Daily brief"
        or i["visibility"] != "private"
        or i["projectId"] != "1b13d837-f873-485f-8cf1-6908672beaea"
    ):
        raise ValueError("brief")
    if mode in ("sample", "weekly"):
        text = page()
        print(text)
        if mode == "weekly":
            if now.weekday() != 6 or not 7 <= now.hour < 21:
                raise ValueError("window")
            key = "morning-brief-" + date
            d = doc(brief, key, missing_ok=True)
            if d is None:
                update(brief, key, None, text + "\n", "Morning brief " + date)
            elif "Sunday review | 10 minutes | " + date not in d["body"]:
                update(
                    brief, key, d, d["body"].rstrip() + "\n\n" + text + "\n", d["title"]
                )
            beat(weekly, "Daily brief verified")
    elif mode in ("scan", "quarterly"):
        text = prune()
        print(text)
        if mode == "quarterly":
            key = "rule-review-" + date[:7]
            exists = any(x.get("key") == key for x in list_documents(brief))
            update(
                brief,
                key,
                doc(brief, key) if exists else None,
                text,
                "Quarterly rule review " + date[:7],
            )
            beat(quarter, "Private proposal scan verified")
    else:
        raise ValueError("mode")


if __name__ == "__main__":
    main(sys.argv[1])
