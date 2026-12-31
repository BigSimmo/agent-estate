"""Documentation register and freshness check (plan F113/F15). Read-only; writes only with --output.

Each registry/docs/<area>.json names one documentation area, its owner, when a person or agent last
checked it (checkedOn), how often it must be rechecked (maxAgeDays) and the documents that cover it.
A document can list `watches`: paths in the same repository that it describes. When a watched path
changes after both the document and the area's checkedOn, the document is "behind". A watched path in
another registered repository is written `repo//path`.

Dates written in the document (preferred, one line under the title):
  _Last updated: YYYY-MM-DD by NAME. Last checked: YYYY-MM-DD by NAME._
"Last updated" moves only when the contents change. "Last checked" moves only when someone has compared
the contents with what the document describes. Never move either to look fresh. If only part was
compared, say so after the name, `(partly: what was not checked)`: it is then due again within 30 days.
Files that agents load as instructions, and generated files, carry no line: use the document's own
checkedOn here (with "partly" for a part check). Blueprint pages use `checked:` in their front matter.

Commands (run from the repository root):
  python registry/docs_check.py report --repos-root DIR [--as-of YYYY-MM-DD]
      [--extra DIR]  adds area records kept outside this public repository
      JSON freshness report. DIR holds one checkout per repository, named as in the register.
      Repositories that are absent are reported as "unchecked", never as healthy.
  python registry/docs_check.py map [--output registry/views/docs-map.md]
      Start-here map of every area and its documents, generated from the register only.
  python registry/docs_check.py checkin --report docs_report.json --version SHA
      Hub check-in body (agent "docs-register", kind "source"): counts only.
  python registry/docs_check.py hub-rows --report docs_report.json
      One row per document for the hub's Documents page (private: titles, dates and links only).
  python registry/docs_check.py pr --changed FILE [FILE ...] | --changed-file LIST
      For a pull request in this repository: warns when watched paths change but their document does not.
Exit codes: 0 done (findings are data); 2 invalid register.
"""
import argparse
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
from urllib.parse import unquote
import sys

HERE = Path(__file__).resolve().parent
DOCS = HERE / "docs"
THIS_REPO = "agent-estate"
REPOS = (
    "ai-rules", "agent-estate", "edge-platform", "josh-mcp-gateway", "clinical-rag-mcp",
    "outlook-local-mcp", "zotero-local-mcp", "cloud-docling-mcp", "openclaw-pc-integrations",
    "agent-backups", "hermes-agent", "ward-flow-backup", "system-ledger", "mcp-servers",
    "notion",
)
EXTERNAL = {"notion"}  # pages outside Git: their freshness rests on the area's checkedOn alone
NOTION_ID = re.compile(r"[0-9a-f]{32}")
TITLE = re.compile(r"[A-Za-z0-9 ,.&'/:-]{1,80}")  # plain text only: it is written into the markdown map
KINDS = ("rules", "guide", "runbook", "agent-instructions", "generated")
AREA_KEYS = {"name", "source", "owner", "purpose", "checkedOn", "maxAgeDays", "docs", "gap"}
DOC_KEYS = {"repo", "path", "kind", "watches", "title", "checkedOn", "partly"}
PARTLY_DAYS = 30  # a part check is due again within this many days
GRACE_DAYS = 7    # a change can merge a few days after the date written in it
STAMP = re.compile(r"^_Last updated: (\d{4}-\d{2}-\d{2}) by [^_.]{1,60}\. Last checked: "
                   r"(?:(\d{4}-\d{2}-\d{2}) by ([^_]{1,200})|not yet)\._[ \t]*$", re.M)
FRONT_CHECKED = re.compile(r"\A---\n(?:.*\n)*?checked: *(\d{4}-\d{2}-\d{2})[ \t]*\n(?:.*\n)*?---\n")
AREA_ID = re.compile(r"[a-z0-9][a-z0-9-]*")
LINK = re.compile(r"\]\(([^)\s#]+)(?:#[^)]*)?\)")
SEVERITY = ("missing", "gap", "behind", "broken-links", "review-due", "unchecked", "ok")
PERTH = timezone(timedelta(hours=8))


def safe_rel(value):
    p = PurePosixPath(value) if isinstance(value, str) else None
    return bool(p) and value.strip() == value and value and "\\" not in value and ":" not in value \
        and "@" not in value and not p.is_absolute() and ".." not in p.parts


def safe_watch(value):
    """A path in the document's own repository, or `repo//path` in another registered one."""
    if isinstance(value, str) and "//" in value:
        repo, _, path = value.partition("//")
        return repo in REPOS and repo not in EXTERNAL and safe_rel(path)
    return safe_rel(value)


def iso(value):
    return isinstance(value, str) and date.fromisoformat(value).isoformat() == value


def stamp(text):
    """(updated, checked, partly) as written in the document; None where it says nothing."""
    m = STAMP.search("\n".join(text.splitlines()[:40]))
    if m:
        try:
            return (date.fromisoformat(m[1]), date.fromisoformat(m[2]) if m[2] else None, "(partly" in (m[3] or ""))
        except ValueError:
            return None, None, False
    m = FRONT_CHECKED.match(text)
    try:
        return None, date.fromisoformat(m[1]) if m else None, False
    except ValueError:
        return None, None, False


def load_areas(folder=DOCS):
    areas = []
    for path in sorted(folder.glob("*.json")):
        if not AREA_ID.fullmatch(path.stem):
            raise ValueError(f"{path.name}: area file names are lower-case words joined by hyphens")
        item = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(item, dict) or item.keys() - AREA_KEYS:
            raise ValueError(f"{path.name}: unknown fields")
        for key in ("name", "source", "owner", "purpose"):
            if not isinstance(item.get(key), str) or not item[key].strip():
                raise ValueError(f"{path.name}: needs {key}")
        checked = item.get("checkedOn")
        if checked is not None and not iso(checked):
            raise ValueError(f"{path.name}: checkedOn must be YYYY-MM-DD (leave it out until someone has checked)")
        if type(item.get("maxAgeDays")) is not int or not 1 <= item["maxAgeDays"] <= 365:
            raise ValueError(f"{path.name}: maxAgeDays must be a whole number from 1 to 365")
        docs = item.get("docs")
        if not isinstance(docs, list):
            raise ValueError(f"{path.name}: docs must be a list")
        if not docs and not (isinstance(item.get("gap"), str) and item["gap"].strip()):
            raise ValueError(f"{path.name}: an area with no documents must say what is missing in gap")
        seen = set()
        for doc in docs:
            if not isinstance(doc, dict) or doc.keys() - DOC_KEYS:
                raise ValueError(f"{path.name}: unknown document fields")
            if doc.get("repo") not in REPOS:
                raise ValueError(f"{path.name}: unknown repository {doc.get('repo')!r}")
            if "title" in doc and (doc["repo"] not in EXTERNAL or not isinstance(doc["title"], str)
                                   or not doc["title"].strip() or not TITLE.fullmatch(doc["title"])):
                raise ValueError(f"{path.name}: title is only for Notion pages and must be plain text "
                                 "(letters, digits, spaces and , . & ' / : -, up to 80 characters)")
            if doc["repo"] in EXTERNAL:
                if not NOTION_ID.fullmatch(str(doc.get("path"))) or doc.get("kind") not in KINDS or doc.get("watches"):
                    raise ValueError(f"{path.name}: a Notion doc needs its 32-character lowercase page id as path, a kind and no watches")
            elif not safe_rel(doc.get("path")) or doc.get("kind") not in KINDS:
                raise ValueError(f"{path.name}: document needs a relative path and a kind ({', '.join(KINDS)})")
            watches = doc.get("watches", [])
            if not isinstance(watches, list) or not all(safe_watch(w) for w in watches):
                raise ValueError(f"{path.name}: watches must be relative paths in the same repository, or repo//path")
            if "checkedOn" in doc and not iso(doc["checkedOn"]):
                raise ValueError(f"{path.name}: a document's checkedOn must be YYYY-MM-DD")
            if "partly" in doc and (doc["partly"] is not True or "checkedOn" not in doc):
                raise ValueError(f"{path.name}: partly is only true, beside a document's checkedOn")
            key = (doc["repo"], doc["path"])
            if key in seen:
                raise ValueError(f"{path.name}: {doc['repo']}/{doc['path']} listed twice")
            seen.add(key)
        areas.append({"id": path.stem, **item})
    if not areas:
        raise ValueError("registry/docs holds no areas")
    return areas


def git_time(repo_dir, paths):
    """Commit time (UTC) of the newest commit touching any of the paths, or None if unknown."""
    out = subprocess.run(["git", "-C", str(repo_dir), "log", "-1", "--format=%ct", "--", *paths],
                         capture_output=True, text=True, check=False)
    value = out.stdout.strip()
    return datetime.fromtimestamp(int(value), timezone.utc) if out.returncode == 0 and value.isdigit() else None


def first_change_after(repo_dir, paths, day):
    """Date of the earliest commit touching any of the paths after `day` (Perth), or None."""
    out = subprocess.run(["git", "-C", str(repo_dir), "log", "--format=%ct", "--", *paths],
                         capture_output=True, text=True, check=False).stdout.split()
    days = [datetime.fromtimestamp(int(t), timezone.utc).astimezone(PERTH).date() for t in out]
    return min((d for d in days if d > day), default=None)


def contents_changed(repo_dir, path):
    """Perth date of the newest commit that changed more than the dates line, or None if none of the last 20 did."""
    log = subprocess.run(["git", "-C", str(repo_dir), "log", "-20", "--format=%ct %H", "--", path],
                         capture_output=True, text=True, check=False).stdout.split("\n")
    for line in filter(None, log):
        when, sha = line.split()
        diff = subprocess.run(["git", "-C", str(repo_dir), "show", "--format=", "--unified=0", sha, "--", path],
                              capture_output=True, text=True, check=False).stdout
        lines = [x[1:].strip() for x in diff.splitlines() if x[:1] in "+-" and x[:3] not in ("+++", "---")]
        if any(x and not STAMP.match(x) for x in lines):
            return datetime.fromtimestamp(int(when), timezone.utc).astimezone(PERTH).date()
    return None


def broken_links(repo_dir, doc_path):
    text = (repo_dir / doc_path).read_text(encoding="utf-8", errors="replace")
    text = re.sub(r"(?ms)^\s*(```|~~~).*?^\s*\1[^\n]*$", "", text)  # links inside fenced code are examples
    base = (repo_dir / doc_path).parent
    bad = []
    for target in LINK.findall(text):
        if re.match(r"[a-z][a-z0-9+.-]*:", target, re.I) or target.startswith("<"):
            continue
        target = unquote(target)
        resolved = (repo_dir / target.lstrip("/")) if target.startswith("/") else (base / target)
        if not resolved.exists() and target not in bad:
            bad.append(target)
    return bad


def is_shallow(repo_dir):
    return subprocess.run(["git", "-C", str(repo_dir), "rev-parse", "--is-shallow-repository"],
                          capture_output=True, text=True, check=False).stdout.strip() == "true"


def check_doc(area, doc, repos_root, checked_on, as_of=None):
    """checked_on is the area's date. The document's own dates win when they are newer."""
    repo_dir = repos_root / doc["repo"]
    row = {"repo": doc["repo"], "path": doc["path"], "kind": doc["kind"]}
    if doc.get("title"):
        row["title"] = doc["title"]
    updated, partly = None, False
    here = (repo_dir / ".git").exists() and (repo_dir / doc["path"]).is_file()
    if doc["repo"] not in EXTERNAL and here:
        text = (repo_dir / doc["path"]).read_text(encoding="utf-8", errors="replace")
        heading = re.search(r"(?m)^# +(.+?)\s*$", text)
        row["title"] = heading[1] if heading else doc["path"]
        updated, own, own_partly = stamp(text)
        if own and own > checked_on:
            checked_on, partly = own, own_partly
    if doc.get("checkedOn") and date.fromisoformat(doc["checkedOn"]) > checked_on:
        checked_on, partly = date.fromisoformat(doc["checkedOn"]), doc.get("partly", False)
    due = None
    if checked_on != date.min:
        due = checked_on + timedelta(days=min(area["maxAgeDays"], PARTLY_DAYS) if partly else area["maxAgeDays"])
        row.update(checkedOn=checked_on.isoformat(), reviewDue=due.isoformat(), partly=partly)
    late = []
    if as_of and due and as_of > due:
        late.append(f"last checked {checked_on.isoformat()}; recheck was due {due.isoformat()}")
    if as_of and (checked_on > as_of or (updated and updated > as_of)):
        late.append("carries a date in the future")
    if doc["repo"] in EXTERNAL:
        return {**row, "status": "external", "reasons": ["outside Git: checked only through its checkedOn"], "late": bool(late)}
    if not (repo_dir / ".git").exists():
        return {**row, "status": "unchecked", "reasons": ["repository checkout not available to this run"]}
    if not here:
        return {**row, "status": "missing", "reasons": ["file not found"]}
    reasons, status = [], "ok"
    if is_shallow(repo_dir):
        bad = broken_links(repo_dir, doc["path"])
        return {**row, "status": "broken-links" if bad else "unchecked",
                "reasons": (["broken links: " + ", ".join(bad[:5])] if bad else [])
                + ["shallow checkout: change dates not compared (clone with full history)"]}
    watches = {}
    for w in doc.get("watches", []):
        repo, _, path = w.partition("//") if "//" in w else (doc["repo"], "", w)
        watches.setdefault(repo, []).append(path)
    away = [r for r in watches if not (repos_root / r / ".git").exists() or is_shallow(repos_root / r)]
    gone = [w for r, paths in watches.items() if r not in away for w in paths if not (repos_root / r / w).exists()]
    if gone:
        return {**row, "status": "missing", "reasons": ["watched path not found: " + ", ".join(gone)]}
    changed = git_time(repo_dir, [doc["path"]])
    moves = [git_time(repos_root / r, paths) for r, paths in watches.items() if r not in away]
    if changed is None or None in moves:
        return {**row, "status": "unchecked", "reasons": ["change history could not be read"]}
    moved = max(moves) if moves else None
    row["lastChanged"] = (updated or changed.date()).isoformat()
    # A commit that only moves the dates must not make the document look newer than its contents,
    # so a dated document is compared by the dates written in it, never by its last commit.
    newer = (moved.astimezone(PERTH).date() > max(updated, checked_on)) if moved and updated else \
        bool(moved) and moved > changed and moved.date() > checked_on
    if newer:
        status = "behind"
        # The first change since the last look starts the clock, so later ones can't keep resetting it.
        seen = max(updated, checked_on) if updated else max(changed.astimezone(PERTH).date(), checked_on)
        firsts = [first_change_after(repos_root / r, paths, seen) for r, paths in watches.items() if r not in away]
        row["behindSince"] = min([d for d in firsts if d], default=moved.date()).isoformat()
        reasons.append(f"what it describes changed on {moved.date().isoformat()}, after the doc ({row['lastChanged']})")
    bad = broken_links(repo_dir, doc["path"])
    if bad:
        status = status if status == "behind" else "broken-links"
        reasons.append("broken links: " + ", ".join(bad[:5]) + (" ..." if len(bad) > 5 else ""))
    limit = updated + timedelta(days=GRACE_DAYS) if updated else None  # a later check doesn't excuse a wrong date
    if updated and changed.astimezone(PERTH).date() > limit:
        edited = contents_changed(repo_dir, doc["path"])
        if edited and edited > limit:
            late.append(f"changed on {edited.isoformat()} but says last updated {updated.isoformat()}")
    if late:
        status = "review-due" if status == "ok" else status
        reasons += late
    if away and status == "ok":
        status = "unchecked"
        reasons.append("what it describes is in a repository not available to this run: " + ", ".join(sorted(away)))
    return {**row, "status": status, "reasons": reasons}


def worst(statuses):
    return min(statuses, key=SEVERITY.index) if statuses else "ok"


def report(areas, repos_root, as_of):
    rows, counts = [], {s: 0 for s in SEVERITY}
    for area in areas:
        checked = date.fromisoformat(area["checkedOn"]) if area.get("checkedOn") else date.min
        docs = [check_doc(area, d, repos_root, checked, as_of) for d in area["docs"]]
        statuses = [d["status"] for d in docs if d["status"] != "external"]
        reasons = []
        if not area["docs"]:
            statuses.append("gap")
            reasons.append(area["gap"])
        own = [d.get("checkedOn") for d in docs]
        if own and all(own):  # an area is as fresh as its least recently checked document
            checked = date.fromisoformat(min(own))
        due = checked + timedelta(days=area["maxAgeDays"]) if checked != date.min else None
        if due is None:
            statuses.append("review-due")
            never = sum(1 for d in own if not d)
            reasons.append("never checked against what it describes" + (f" ({never} of {len(own)} documents)" if never < len(own) else ""))
        elif checked > as_of:
            statuses.append("review-due")
            reasons.append(f"checkedOn {checked.isoformat()} is after the report date")
        elif as_of > due:
            statuses.append("review-due")
            reasons.append(f"last checked {checked.isoformat()}; recheck was due {due.isoformat()}")
        if any(d.get("late") for d in docs):
            statuses.append("review-due")
            reasons.append("a page outside Git is due a recheck")
        problems = [s for s in statuses if s not in ("ok", "unchecked")]
        if problems:
            status = worst(problems)
        elif "unchecked" in statuses:
            status = "unchecked"  # partly checked is never reported as healthy
        else:
            status = "ok"
        counts[status] += 1
        rows.append({"id": area["id"], "name": area["name"], "owner": area["owner"], "status": status,
                     "checkedOn": checked.isoformat() if due else None, "reviewDue": due.isoformat() if due else None, "reasons": reasons, "docs": docs})
    nudges = [{"key": f"docs:{r['id']}:{r['status']}", "owner": r["owner"], "area": r["name"], "status": r["status"]}
              for r in rows if r["status"] not in ("ok", "unchecked")]
    unchecked = sorted({d["repo"] for r in rows for d in r["docs"] if d["status"] == "unchecked"})
    return {"generatedAt": as_of.isoformat(), "counts": counts, "uncheckedRepos": unchecked, "nudges": nudges, "areas": rows}


def checkin(rep, version):
    """Hub check-in body: counts only, never document text or paths."""
    counts = {k: rep["counts"][k] for k in SEVERITY}
    worry = any(counts[k] for k in SEVERITY if k not in ("ok", "unchecked"))
    status = "fail" if counts["missing"] else "warn" if worry or counts["unchecked"] else "ok"
    # Sent once a day (docs-freshness.yml), so the hub marks it stale after two missed days.
    return {"agent": "docs-register", "kind": "source", "version": version, "status": status, "interval_min": 1440,
            "note": json.dumps({"asOf": rep["generatedAt"][:10], "areas": sum(counts.values()), **counts},
                               separators=(",", ":"))}


HUB_KEEP_DAYS = 7  # how long a document may stay behind before the hub calls it out of date


def hub_rows(rep):
    """Rows for the hub's doc_register table. Undated documents are due at once, never shown as fine."""
    rows = {}
    for area in rep["areas"]:
        for d in area["docs"]:
            notion = d["repo"] in EXTERNAL
            due = d.get("reviewDue", rep["generatedAt"])
            if d.get("behindSince"):
                grace = (date.fromisoformat(d["behindSince"]) + timedelta(days=HUB_KEEP_DAYS)).isoformat()
                due = min(due, grace)
            if d["status"] == "missing":
                due = (date.fromisoformat(rep["generatedAt"]) - timedelta(days=1)).isoformat()
            slug = re.sub(r"[^a-z0-9]+", "-", f"{d['repo']}-{d['path']}".lower().removesuffix(".md")).strip("-")
            if len(slug) > 63:
                slug = slug[:54].rstrip("-") + "-" + hashlib.sha256(slug.encode()).hexdigest()[:8]
            title = re.sub(r"[`*_#<>\[\]]", "", d.get("title") or d["path"]).strip()[:100]
            rows[slug] = {
                "id": slug, "shelf": "notion" if notion else "github", "title": title, "owner": area["owner"][:48],
                "last_verified": d.get("checkedOn"), "review_by": due,
                "link": f"https://app.notion.com/p/{d['path']}" if notion
                else f"https://github.com/BigSimmo/{d['repo']}/blob/HEAD/{d['path']}",
                "source_path": "" if notion else f"{d['repo']}/{d['path']}"[:96]}
    return [rows[k] for k in sorted(rows)]


def docs_map(areas):
    lines = [
        "# Documentation map (start here)", "",
        "Generated from `registry/docs/` by `python registry/docs_check.py map`. Do not edit by hand:",
        "change the area record and regenerate. Each area has one owner and a recheck interval;",
        "the weekly registry run reports areas that are overdue, missing or behind the code they describe.", "",
        "| Area | What it covers | Owner | Checked | Recheck every |", "| --- | --- | --- | --- | --- |",
    ]
    for a in areas:
        lines.append(f"| [{a['name']}](#{a['id']}) | {a['purpose']} | {a['owner']} | {a.get('checkedOn', 'not checked')} | {a['maxAgeDays']} days |")
    for a in areas:
        lines += ["", f"## {a['name']}", f"<a id=\"{a['id']}\"></a>", "", a["purpose"], ""]
        if not a["docs"]:
            lines.append(f"**Gap:** {a['gap']}")
            continue
        for d in a["docs"]:
            url = (f"https://app.notion.com/p/{d['path']}" if d["repo"] in EXTERNAL
                   else f"https://github.com/BigSimmo/{d['repo']}/blob/HEAD/{d['path']}")
            watch = f" (describes: {', '.join('`' + w + '`' for w in d['watches'])})" if d.get("watches") else ""
            label = f"Notion: {d.get('title', d['path'])}" if d["repo"] in EXTERNAL else f"{d['repo']}/{d['path']}"
            lines.append(f"- [{label}]({url}) - {d['kind']}{watch}")
    return "\n".join(lines) + "\n"


def pr_warnings(areas, changed):
    changed = {c.strip().replace("\\", "/") for c in changed if c.strip()}
    out = []
    for a in areas:
        for d in a["docs"]:
            if d["repo"] != THIS_REPO or d["path"] in changed or f"registry/docs/{a['id']}.json" in changed:
                continue
            hits = sorted(c for c in changed for w in d.get("watches", []) if c == w or c.startswith(w.rstrip("/") + "/"))
            if hits:
                out.append(f"{d['path']} describes {', '.join(hits[:3])}{' ...' if len(hits) > 3 else ''}, "
                           f"which changed without it: update the doc, or bump checkedOn in registry/docs/{a['id']}.json")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("report"); r.add_argument("--repos-root", required=True); r.add_argument("--as-of")
    r.add_argument("--extra", help="folder of further area records")
    h = sub.add_parser("hub-rows"); h.add_argument("--report", required=True)
    m = sub.add_parser("map"); m.add_argument("--output")
    c = sub.add_parser("checkin"); c.add_argument("--report", required=True); c.add_argument("--version", required=True)
    p = sub.add_parser("pr"); p.add_argument("--changed", nargs="*", default=[])
    p.add_argument("--changed-file", help="file with one changed path per line")
    a = ap.parse_args(argv)
    try:
        areas = load_areas() + (load_areas(Path(a.extra)) if getattr(a, "extra", None) else [])
    except (ValueError, json.JSONDecodeError) as exc:
        print(f"invalid docs register: {exc}", file=sys.stderr)
        return 2
    if a.cmd == "report":
        as_of = date.fromisoformat(a.as_of) if a.as_of else datetime.now(PERTH).date()
        sys.stdout.write(json.dumps(report(areas, Path(a.repos_root), as_of), indent=1) + "\n")
    elif a.cmd == "checkin":
        rep = json.loads(Path(a.report).read_text(encoding="utf-8"))
        sys.stdout.write(json.dumps(checkin(rep, a.version)) + "\n")
    elif a.cmd == "hub-rows":
        rep = json.loads(Path(a.report).read_text(encoding="utf-8"))
        sys.stdout.write(json.dumps(hub_rows(rep), indent=1) + "\n")
    elif a.cmd == "map":
        text = docs_map(areas)
        if a.output:
            Path(a.output).write_text(text, encoding="utf-8", newline="\n")
        else:
            sys.stdout.write(text)
    else:
        changed = list(a.changed)
        if a.changed_file:
            changed += Path(a.changed_file).read_text(encoding="utf-8").splitlines()
        for line in pr_warnings(areas, changed):
            print(f"::warning::{line}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
