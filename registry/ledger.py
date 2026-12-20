#!/usr/bin/env python3
"""System ledger: one place that lists every agent and every piece of work done on the system.

Work comes from three places, so nothing depends on an agent remembering to write it down:
  1. every change that landed on the default branch of each repo in ledger/sources.json
     (merged pull requests, and direct pushes such as backups), read from GitHub;
  2. the estate edit ledger in ai-rules (live PC, VM, cloud and Cloudflare changes);
  3. finished Paperclip tasks, from an export a Paperclip-side job writes (registry/ledger/tasks.jsonl);
  4. the agent roster in registry/agents and registry/retired-agents.

Commands (run from the repository root):
  python3 -B registry/ledger.py harvest [--since YYYY-MM-DD] [--via gh|http]
  python3 -B registry/ledger.py import-edits PATH | github:OWNER/REPO/PATH
  python3 -B registry/ledger.py import-tasks PAPERCLIP_EXPORT.json   (finished Paperclip tasks)
  python3 -B registry/ledger.py view [--as-of YYYY-MM-DD]
  python3 -B registry/ledger.py check

The data file is registry/ledger/work.jsonl (one record per piece of work, sorted, deduplicated).
Views: registry/views/ledger.md (for people) and registry/views/ledger.json (compact, for the Hub).
Data and views live in the private repo BigSimmo/system-ledger (its run.py drives this collector daily);
review-base holds the collector, its configuration and tests, never the harvested records.
Only titles, dates, places and task ids are kept: no diffs, bodies, mail, people or patient detail.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

REGISTRY = Path(__file__).resolve().parent
LEDGER_DIR = REGISTRY / "ledger"
WORK = LEDGER_DIR / "work.jsonl"
TASKS = LEDGER_DIR / "tasks.jsonl"
SOURCES = LEDGER_DIR / "sources.json"
VIEW_MD = REGISTRY / "views" / "ledger.md"
VIEW_JSON = REGISTRY / "views" / "ledger.json"
AWST = timezone(timedelta(hours=8))

KINDS = {"pr", "push", "backup", "edit", "task"}
FIELDS = {"id", "date", "kind", "where", "title", "agent", "tasks", "ref"}
OPTIONAL = {"hint", "machine"}

# Labels that are not registry agents but are allowed as an agent value.
NON_AGENT_LABELS = {"josh", "automation", "unattributed"}

# Branch prefix -> registry agent id.
BRANCH_AGENTS = {
    "duet": "claude-duet",
    "codex": "codex",
    "antigravity": "antigravity",
    "cursor": "cursor",
    "openclaw": "openclaw-cloud",
    "grok": "grokbot",
    "grokbot": "grokbot",
    "dot": "dot",
}

# Estate edit ledger actor (lowercased) -> registry agent id. Checked in order, first prefix wins.
ACTOR_PREFIXES = (
    ("claude-code (cloud", "claude-code-cloud"),
    ("claude-code (pc", "claude-cli"),
    ("claude-duet", "claude-duet"),
    ("duet", "claude-duet"),
    ("claude", "claude-cli"),
    ("codex", "codex"),
    ("antigravity", "antigravity"),
    ("cloud hermes", "hermes-cloud"),
    ("hermes cloud", "hermes-cloud"),
    ("hermescloud", "hermes-cloud"),
    ("hermes-cloud", "hermes-cloud"),
    ("local hermes", "hermes-local"),
    ("hermes local", "hermes-local"),
    ("hermes-local", "hermes-local"),
    ("openclaw-cloud", "openclaw-cloud"),
    ("openclaw-local", "openclaw-local"),
    ("grok", "grokbot"),
    ("dot", "dot"),
    ("josh", "josh"),
)

TASK_RE = re.compile(r"\bJOSA-(\d{1,5})\b", re.I)
EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
LONG_NUMBER_RE = re.compile(r"\d{6,}")
TOKENISH_RE = re.compile(r"\b(?:gh[pousr]_|github_pat_|sk-|xox[abp]-|ops_)[A-Za-z0-9_\-]{8,}")
MERGE_PR_RE = re.compile(r"^Merge pull request #(\d+) from [\w.-]+/(\S+)")
MERGE_PR_LOOSE_RE = re.compile(r"^Merge (?:PR|pull request) #?(\d+)\b[:\s(-]*(.*)$", re.I)
SQUASH_RE = re.compile(r"^(.*?)\s*\(#(\d+)\)\s*$")
SESSION_RE = re.compile(r"^Claude-Session:\s*https://claude\.ai/code/", re.I | re.M)
CLAUDE_TRAILER_RE = re.compile(r"^Co-Authored-By:\s*Claude\b", re.I | re.M)
CODEX_TRAILER_RE = re.compile(r"^Co-Authored-By:\s*Codex\b", re.I | re.M)
AUTHOR_AGENT_RE = re.compile(r"^AUTHOR-AGENT:\s*([\w.-]+)", re.I | re.M)


# ---------------------------------------------------------------- cleaning

def clean_text(text: str, limit: int = 160) -> str:
    text = " ".join(str(text).split())
    text = TOKENISH_RE.sub("[removed]", text)
    text = EMAIL_RE.sub("[email]", text)
    text = LONG_NUMBER_RE.sub("[number]", text)
    return text[:limit].rstrip()


def tasks_in(*texts: str) -> list[str]:
    found = set()
    for text in texts:
        for num in TASK_RE.findall(text or ""):
            found.add(f"JOSA-{int(num)}")
    return sorted(found, key=lambda t: int(t.split("-")[1]))


def to_awst(iso: str) -> str:
    iso = str(iso).strip()
    if iso.upper().endswith("AWST"):
        iso = iso[:-4].strip()
    stamp = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=AWST)
    return stamp.astimezone(AWST).isoformat(timespec="seconds")


# ---------------------------------------------------------------- roster

def load_roster(registry: Path = REGISTRY) -> dict[str, dict]:
    roster = {}
    for folder, status in (("agents", "active"), ("retired-agents", "retired")):
        for path in sorted((registry / folder).glob("*.json")):
            item = json.loads(path.read_text(encoding="utf-8"))
            roster[path.stem] = {
                "name": item.get("name", path.stem),
                "status": item.get("status", status) if status == "active" else "retired",
                "paperclip": bool(item.get("paperclipId")),
            }
    return roster


def actor_agent(actor: str) -> str:
    low = " ".join(str(actor).lower().split())
    for prefix, agent in ACTOR_PREFIXES:
        if low.startswith(prefix):
            return agent
    return "unattributed"


# ---------------------------------------------------------------- GitHub

def gh_get(path: str, via: str) -> object:
    if via == "gh":
        out = subprocess.run(["gh", "api", path], check=True, capture_output=True, text=True, encoding="utf-8").stdout
        return json.loads(out)
    token = os.environ.get("LEDGER_READ_TOKEN") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    req = urllib.request.Request(f"https://api.github.com/{path}", headers={
        "Accept": "application/vnd.github+json", "User-Agent": "system-ledger"})
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fetch_commits(owner: str, repo: str, since: str, via: str) -> tuple[str, list[dict], bool]:
    info = gh_get(f"repos/{owner}/{repo}", via)
    branch = info["default_branch"]
    head = gh_get(f"repos/{owner}/{repo}/commits/{urllib.parse.quote(branch, safe='')}", via)["sha"]
    commits, page = [], 1
    while True:
        query = urllib.parse.urlencode({"sha": branch, "since": since, "per_page": 100, "page": page})
        batch = gh_get(f"repos/{owner}/{repo}/commits?{query}", via)
        if not batch:
            break
        commits.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return head, commits, bool(info.get("private"))


def agent_from(branch: str | None, *messages: str) -> tuple[str, str | None]:
    """Best-effort agent for a change. Returns (agent, hint)."""
    joined = "\n".join(m for m in messages if m)
    named = AUTHOR_AGENT_RE.search(joined)
    if named:
        return named.group(1).lower(), None
    prefix = (branch or "").split("/", 1)[0].lower() if branch and "/" in branch else ""
    if prefix in BRANCH_AGENTS:
        return BRANCH_AGENTS[prefix], None
    if prefix == "claude" or SESSION_RE.search(joined) or CLAUDE_TRAILER_RE.search(joined):
        if SESSION_RE.search(joined):
            return "claude-code-cloud", None
        return ("claude-cli", "claude, host not recorded") if prefix != "claude" else ("claude-code-cloud", "claude/ branch")
    if CODEX_TRAILER_RE.search(joined):
        return "codex", None
    if prefix == "hermes":
        return "unattributed", "hermes (cloud or local not recorded)"
    return "unattributed", (f"branch {prefix}/" if prefix else None)


def records_from_commits(owner: str, repo: str, category: str, head: str, commits: list[dict]) -> list[dict]:
    """Walk the first-parent chain from head so only changes that landed on the branch count once."""
    by_sha = {c["sha"]: c for c in commits}
    out, sha = [], head
    while sha in by_sha:
        commit = by_sha[sha]
        message = commit["commit"]["message"]
        first, _, body = message.partition("\n")
        parents = [p["sha"] for p in commit.get("parents", [])]
        tip_commit = by_sha.get(parents[1]) if len(parents) > 1 else None
        tip = tip_commit["commit"]["message"] if tip_commit else ""
        tip_author = (tip_commit or commit)["commit"]["author"]["name"]
        when = to_awst(commit["commit"]["committer"]["date"])
        author = (commit.get("author") or {}).get("login") or commit["commit"]["author"]["name"]
        pr = branch = None
        title = first
        m = MERGE_PR_RE.match(first)
        if m:
            pr, branch = int(m.group(1)), m.group(2)
            title = next((line for line in body.splitlines() if line.strip()), first)
        elif (m := MERGE_PR_LOOSE_RE.match(first)):
            pr, title = int(m.group(1)), (m.group(2).strip(" :)") or "")
            if not title:
                title = next((line for line in body.splitlines() if line.strip()), first)
        elif (m := SQUASH_RE.match(first)):
            title, pr = m.group(1), int(m.group(2))
        agent, hint = agent_from(branch, message, tip)
        if agent == "unattributed":
            named = actor_agent(tip_author)
            if (branch or "").startswith("dependabot/") or "dependabot" in str(author).lower():
                agent, hint = "automation", "dependabot"
            elif named not in ("unattributed", "josh"):
                agent, hint = named, None
            elif str(author).endswith("[bot]"):
                agent, hint = "automation", clean_text(str(author).replace("[bot]", ""), 40)
        if pr is not None:
            kind, rid, ref = "pr", f"{repo}#{pr}", f"#{pr}"
        else:
            kind = "backup" if category == "backup" else "push"
            rid, ref = f"{repo}@{sha[:12]}", sha[:12]
            if agent == "unattributed" and category == "backup":
                agent, hint = "automation", "backup push"
        rec = {
            "id": rid, "date": when, "kind": kind, "where": repo, "ref": ref,
            "title": clean_text(title), "agent": agent,
            "tasks": tasks_in(title, branch or "", first),
        }
        if hint:
            rec["hint"] = clean_text(hint, 60)
        out.append(rec)
        sha = parents[0] if parents else None
    return out


# ---------------------------------------------------------------- estate edits

def records_from_edits(lines: list[str]) -> list[dict]:
    out = []
    for line in lines:
        line = line.strip()
        if not line:
            continue
        entry = json.loads(line)
        if entry.get("status") in ("rolled_back", "superseded"):
            continue
        rec = {
            "id": f"edit:{entry['id']}", "date": to_awst(entry["date_awst"]), "kind": "edit",
            "where": str(entry.get("machine", "unknown")), "ref": entry["id"],
            "title": clean_text(entry.get("summary", "")),
            "agent": actor_agent(entry.get("actor", "")),
            "tasks": tasks_in(" ".join(entry.get("task_ids") or []), entry.get("summary", "")),
        }
        if rec["agent"] == "unattributed":
            rec["hint"] = clean_text(entry.get("actor", ""), 60)
        out.append(rec)
    return out


# ---------------------------------------------------------------- Paperclip tasks

def records_from_tasks(issues: list[dict], roster_ids: dict[str, str]) -> list[dict]:
    """Finished Paperclip tasks. roster_ids maps a Paperclip agent UUID to a registry agent id."""
    out = []
    for issue in issues:
        if issue.get("status") != "done" or not issue.get("identifier"):
            continue
        when = issue.get("completedAt") or issue.get("updatedAt")
        if not when:
            continue
        labels = issue.get("kvLabels") or {}
        agent = roster_ids.get(str(issue.get("assigneeAgentId") or ""))
        if not agent and labels.get("for") in roster_ids.values():
            agent = labels["for"]
        rec = {
            "id": f"task:{issue['identifier']}", "date": to_awst(when), "kind": "task", "where": "paperclip",
            "ref": issue["identifier"], "title": clean_text(issue.get("title", "")),
            "agent": agent or "unattributed", "tasks": tasks_in(issue["identifier"]),
        }
        out.append(rec)
    return out


def paperclip_roster_ids(registry: Path = REGISTRY) -> dict[str, str]:
    ids = {}
    for path in sorted((registry / "agents").glob("*.json")):
        item = json.loads(path.read_text(encoding="utf-8"))
        if item.get("paperclipId"):
            ids[item["paperclipId"]] = path.stem
    return ids


# ---------------------------------------------------------------- store

def load_work(path: Path | None = None) -> list[dict]:
    path = path or WORK
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def load_all() -> list[dict]:
    """Everything for the views: repo and edit records plus finished tasks, in date order."""
    return sorted(load_work() + load_work(TASKS), key=lambda r: (r["date"], r["id"]))


def validate(records: list[dict]) -> list[str]:
    errors, seen = [], set()
    for rec in records:
        rid = rec.get("id", "?")
        keys = set(rec)
        if not FIELDS <= keys or keys - FIELDS - OPTIONAL:
            errors.append(f"{rid}: fields must be {sorted(FIELDS)} plus optional {sorted(OPTIONAL)}")
            continue
        if rid in seen:
            errors.append(f"{rid}: duplicate id")
        seen.add(rid)
        if rec["kind"] not in KINDS:
            errors.append(f"{rid}: unknown kind {rec['kind']}")
        try:
            datetime.fromisoformat(rec["date"])
        except ValueError:
            errors.append(f"{rid}: bad date")
        for key in ("title", "hint"):
            value = str(rec.get(key, ""))
            if EMAIL_RE.search(value) or LONG_NUMBER_RE.search(value) or TOKENISH_RE.search(value):
                errors.append(f"{rid}: {key} holds an address, long number or token")
    return errors


def save_work(records: list[dict], path: Path | None = None) -> None:
    path = path or WORK
    merged: dict[str, dict] = {}
    for rec in records:
        merged[rec["id"]] = rec  # later records win (fresh harvest replaces an older copy)
    ordered = sorted(merged.values(), key=lambda r: (r["date"], r["id"]))
    errors = validate(ordered)
    if errors:
        raise SystemExit("ledger refused:\n" + "\n".join(errors[:20]))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(r, sort_keys=True, ensure_ascii=False) + "\n" for r in ordered), encoding="utf-8")


# ---------------------------------------------------------------- views

def summarise(records: list[dict], roster: dict[str, dict], as_of: date) -> dict:
    end = datetime.combine(as_of, datetime.max.time(), AWST)
    d7, d30 = end - timedelta(days=7), end - timedelta(days=30)
    per = defaultdict(lambda: {"n7": 0, "n30": 0, "total": 0, "last": None, "where": Counter()})
    for rec in records:
        when = datetime.fromisoformat(rec["date"])
        if when > end:
            continue
        stats = per[rec["agent"]]
        stats["total"] += 1
        stats["n7"] += when > d7
        stats["n30"] += when > d30
        stats["where"][rec["where"]] += 1
        stats["last"] = max(stats["last"] or rec["date"], rec["date"])
    agents = []
    for aid, info in sorted(roster.items()):
        s = per.get(aid, {"n7": 0, "n30": 0, "total": 0, "last": None, "where": Counter()})
        agents.append({"id": aid, "name": info["name"], "status": info["status"], "paperclip": info["paperclip"],
                       "lastWork": s["last"][:10] if s["last"] else None, "n7": s["n7"], "n30": s["n30"],
                       "total": s["total"], "mainPlaces": [w for w, _ in s["where"].most_common(3)]})
    others = {aid: {"n30": s["n30"], "total": s["total"], "lastWork": s["last"][:10] if s["last"] else None}
              for aid, s in per.items() if aid not in roster}
    return {"agents": agents, "others": others}


def render(records: list[dict], roster: dict[str, dict], as_of: date, sources: dict) -> tuple[str, dict]:
    summary = summarise(records, roster, as_of)
    end = datetime.combine(as_of, datetime.max.time(), AWST)
    kept = [r for r in records if datetime.fromisoformat(r["date"]) <= end]
    by_kind = Counter(r["kind"] for r in kept)
    by_where = Counter(r["where"] for r in kept)
    first = kept[0]["date"][:10] if kept else "none"
    unregistered = {k: v for k, v in summary["others"].items() if k not in NON_AGENT_LABELS}

    lines = [
        "# System ledger",
        "",
        f"Generated by `registry/ledger.py view` as of {as_of.isoformat()} (Perth). Do not edit by hand.",
        "",
        "One list of every agent and every piece of work done on the AI system. Work is collected automatically from"
        " every repository's main branch (merged pull requests and direct pushes) and from the estate edit ledger"
        " (live PC, VM, cloud and Cloudflare changes), so it does not rely on agents remembering to write it down."
        " Finished Paperclip tasks are added when the Paperclip-side export has run; task ids link back to Paperclip.",
        "",
        f"Records: {len(kept)} since {first} ({by_kind.get('pr', 0)} merged pull requests, {by_kind.get('edit', 0)} live edits,"
        f" {by_kind.get('task', 0)} finished Paperclip tasks, {by_kind.get('push', 0)} direct pushes, {by_kind.get('backup', 0)} backup pushes)."
        f" Repositories watched: {len(sources.get('repos', []))}.",
        "",
        "## Agents",
        "",
        "| Agent | Status | In Paperclip | Last work | Last 7 days | Last 30 days | Main places |",
        "| --- | --- | --- | --- | ---: | ---: | --- |",
    ]
    order = {"active": 0, "paused": 1, "retired": 2}
    for a in sorted(summary["agents"], key=lambda a: (order.get(a["status"], 1), -a["n30"], a["id"])):
        lines.append(f"| {a['name']} (`{a['id']}`) | {a['status']} | {'yes' if a['paperclip'] else 'no'} |"
                     f" {a['lastWork'] or 'none recorded'} | {a['n7']} | {a['n30']} | {', '.join(a['mainPlaces']) or '-'} |")
    lines += ["", "Other work labels: " + (", ".join(
        f"{k} ({summary['others'][k]['total']})" for k in sorted(NON_AGENT_LABELS) if k in summary["others"]) or "none")
        + ". `unattributed` means the change did not say which agent made it.", ""]
    if unregistered:
        lines += ["## Work by agents missing from the roster", "",
                  "These names did work but have no record in `registry/agents/`. Add a record or fix the name.", ""]
        lines += [f"- `{k}`: {v['total']} records, last {v['lastWork']}" for k, v in sorted(unregistered.items())]
        lines.append("")
    recent_cut = end - timedelta(days=14)
    recent = [r for r in reversed(kept) if datetime.fromisoformat(r["date"]) > recent_cut and r["kind"] != "backup"][:400]
    lines += ["## Work in the last 14 days", "", "Newest first, up to 400 rows. Backup pushes are counted below, not listed."
              " The full history is `registry/ledger/work.jsonl`.", "",
              "| When (Perth) | Agent | Where | What | Tasks |", "| --- | --- | --- | --- | --- |"]
    for r in recent:
        what = r["title"].replace("|", "/")
        ref = f"{r['ref']} " if r["kind"] == "pr" else ""
        lines.append(f"| {r['date'][:16].replace('T', ' ')} | {r['agent']} | {r['where']} | {ref}{what} | {', '.join(r['tasks'])} |")
    lines += ["", "## Totals by place", "", "| Place | Records |", "| --- | ---: |"]
    lines += [f"| {w} | {n} |" for w, n in sorted(by_where.items(), key=lambda x: (-x[1], x[0]))]
    lines.append("")

    compact = {
        "generatedAt": as_of.isoformat(),
        "counts": {"total": len(kept), **{k: by_kind.get(k, 0) for k in sorted(KINDS)}},
        "agents": [{k: a[k] for k in ("id", "status", "lastWork", "n7", "n30")} for a in summary["agents"]],
        "unregistered": sorted(unregistered),
        "recent": [{k: r[k] for k in ("date", "agent", "where", "ref", "title")} for r in recent[:40]],
    }
    return "\n".join(lines), compact


# ---------------------------------------------------------------- commands

def load_sources() -> dict:
    return json.loads(SOURCES.read_text(encoding="utf-8"))


def cmd_harvest(args) -> int:
    sources = load_sources()
    existing = load_work()
    latest = defaultdict(str)
    for rec in existing:
        if rec["kind"] != "edit":
            latest[rec["where"]] = max(latest[rec["where"]], rec["date"])
    fresh, failed = [], []
    for repo in sources["repos"]:
        name = repo["name"]
        if args.repo and name not in args.repo:
            continue
        start = max(sources["start"], repo.get("start", sources["start"]))
        if args.since:
            since = f"{args.since}T00:00:00+08:00"
        elif latest[name]:
            since = (datetime.fromisoformat(latest[name]) - timedelta(days=3)).isoformat()
        else:
            since = f"{start}T00:00:00+08:00"
        if since[:10] < start:
            since = f"{start}T00:00:00+08:00"
        since_utc = datetime.fromisoformat(since).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        try:
            head, commits, private = fetch_commits(sources["owner"], name, since_utc, args.via)
        except Exception as exc:  # one unreadable repo must not stop the rest
            failed.append(f"{name}: {type(exc).__name__}")
            continue
        got = records_from_commits(sources["owner"], name, repo.get("category", "system"), head, commits)
        if private and not sources.get("showPrivateTitles"):
            # This repository (agent-estate) is public for now: keep private repos' titles out of it.
            for rec in got:
                rec["title"] = "change in a private repository"
        fresh.extend(got)
        print(f"{name}: {len(got)} records since {since[:10]}")
    save_work(existing + fresh)
    if failed:
        print("could not read: " + "; ".join(failed), file=sys.stderr)
    return 0


def cmd_import_edits(args) -> int:
    src = args.source
    if src.startswith("github:"):
        owner, repo, path = src[len("github:"):].split("/", 2)
        meta = gh_get(f"repos/{owner}/{repo}/contents/{path}", args.via)
        if meta.get("content"):
            import base64
            lines = base64.b64decode(meta["content"]).decode("utf-8").splitlines()
        else:  # files over 1 MB come back without inline content
            blob = gh_get(f"repos/{owner}/{repo}/git/blobs/{meta['sha']}", args.via)
            import base64
            lines = base64.b64decode(blob["content"]).decode("utf-8").splitlines()
    else:
        lines = Path(src).read_text(encoding="utf-8").splitlines()
    edits = records_from_edits(lines)
    # The source file is complete, so it replaces every earlier edit record: an edit later marked
    # rolled_back or superseded drops out instead of lingering from an older import.
    kept = [r for r in load_work() if r["kind"] != "edit"]
    save_work(kept + edits)
    print(f"estate edits: {len(edits)} records")
    return 0


def cmd_import_tasks(args) -> int:
    data = json.loads(Path(args.source).read_text(encoding="utf-8"))
    issues = data.get("tasks", data) if isinstance(data, dict) else data
    tasks = records_from_tasks(issues, paperclip_roster_ids())
    save_work(load_work(TASKS) + tasks, TASKS)
    print(f"paperclip tasks: {len(tasks)} records")
    return 0


def cmd_view(args) -> int:
    as_of = date.fromisoformat(args.as_of) if args.as_of else datetime.now(AWST).date()
    md, compact = render(load_all(), load_roster(), as_of, load_sources())
    VIEW_MD.write_text(md, encoding="utf-8")
    VIEW_JSON.write_text(json.dumps(compact, indent=1, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {VIEW_MD.relative_to(REGISTRY.parent)} and {VIEW_JSON.relative_to(REGISTRY.parent)}")
    return 0


def cmd_check(_args) -> int:
    errors = validate(load_work()) + validate(load_work(TASKS))
    roster = load_roster()
    for agent in BRANCH_AGENTS.values():
        if agent not in roster:
            errors.append(f"branch map names {agent}, which has no registry/agents record")
    for _, agent in ACTOR_PREFIXES:
        if agent not in roster and agent not in NON_AGENT_LABELS:
            errors.append(f"actor map names {agent}, which has no registry/agents record")
    print("\n".join(errors) if errors else "ledger ok")
    return 1 if errors else 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    h = sub.add_parser("harvest")
    h.add_argument("--since")
    h.add_argument("--via", choices=("gh", "http"), default="http")
    h.add_argument("--repo", action="append", help="only this repository (repeatable)")
    i = sub.add_parser("import-edits")
    i.add_argument("source")
    i.add_argument("--via", choices=("gh", "http"), default="http")
    t = sub.add_parser("import-tasks")
    t.add_argument("source")
    v = sub.add_parser("view")
    v.add_argument("--as-of")
    sub.add_parser("check")
    args = parser.parse_args(argv)
    return {"harvest": cmd_harvest, "import-edits": cmd_import_edits, "import-tasks": cmd_import_tasks, "view": cmd_view, "check": cmd_check}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
