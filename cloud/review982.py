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


def cmd(*args):
    return subprocess.check_output(
        args, stderr=subprocess.DEVNULL, text=True, timeout=60
    )


def doc(issue, key, *, missing_ok=False):
    d = call("GetDocument", issueId=issue, key=key)
    if missing_ok and isinstance(d, dict) and d.get("status") == 404:
        return None
    if not isinstance(d, dict) or (
        d.get("key") != key or d.get("companyId") != ORG or not d.get("latestRevisionId")
    ):
        raise ValueError("document lookup failed identity or revision checks")
    return d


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
    if not lines[0].startswith("# Schedule directory"):
        raise ValueError("directory")
    for index, line in enumerate(lines):
        if line.startswith(
            ("| Codex f03cd94b7614f305 |", "| Codex dd3916574d959961 |")
        ):
            cells = line.split("|")
            cells[4] = " Retired; Sunday review replaces Monday and recovery "
            cells[6] = " — "
            lines[index] = "|".join(cells)
    schedule = "Sun 10:00" if job == weekly else "Jan/Apr/Jul/Oct 1 10:30"
    row = f"| Hermes Cloud | {job} | {schedule} Perth | {state} | {now:%Y-%m-%d %H:%M} | — |"
    lines = [l for l in lines if not l.startswith("| Hermes Cloud | " + job + " |")]
    lines.insert(lines.index(next(l for l in lines if l.startswith("|---"))) + 1, row)
    update(hub, "agents", d, "\n".join(lines) + "\n", d["title"])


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
    meter = meter["body"].splitlines()[2] if meter is not None else ""
    amount = re.search(r"total \*\*AUD (\d+\.\d{2})\*\*", meter)
    cost = (
        "AUD " + amount[1] + " measured this month (partial coverage)"
        if amount
        else "Total unavailable"
    ) + " / AUD 60 cap."
    jobs = json.loads(Path("/opt/data/cron/jobs.json").read_text())["jobs"]
    failed = [
        j["id"]
        for j in jobs
        if j.get("enabled")
        and j.get("last_status") in ("error", "failed", "delivery_failed")
    ]
    lines = [
        "Sunday review | 10 minutes | " + date + " Perth",
        "Changed in seven days: " + "; ".join(changed) + ".",
        f"What broke: {len(failed)} latest Cloud job errors; {len(blocked)} blocked tasks, {len(stale)} unchanged for over three days.",
        "Cost: " + cost,
        f"Decisions waiting (assigned to Josh or board unblock): {len(asks)}. "
        + ", ".join(sorted(asks)[:5]),
    ]
    score_line = scorecard_line()
    if score_line:
        candidate = [lines[0], score_line, *lines[1:]]
        if sum(len(textwrap.wrap(l, 55)) + 1 for l in candidate) <= 24:
            lines = candidate
    text = "\n\n".join(lines)
    if sum(len(textwrap.wrap(l, 55)) + 1 for l in lines) > 24:
        raise ValueError("page overflow")
    return text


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
            if re.search(
                "protect|safety|secret|billing|spend|clinical|patient|mail|delete|estop|privacy|approval|push|security|credential|backup|auth|hard line",
                line,
                re.I,
            ):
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
            d = doc(brief, key)
            if "Sunday review | 10 minutes | " + date not in d["body"]:
                update(
                    brief, key, d, d["body"].rstrip() + "\n\n" + text + "\n", d["title"]
                )
            beat(weekly, "Daily brief verified")
    elif mode in ("scan", "quarterly"):
        text = prune()
        print(text)
        if mode == "quarterly":
            key = "rule-review-" + date[:7]
            exists = any(x["key"] == key for x in call("ListDocuments", issueId=brief))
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
