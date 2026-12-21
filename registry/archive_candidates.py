"""Archive candidates (plan F114): finished branches and Paperclip tasks idle for 14 days.

Report only. Reads two JSON files given as paths (a GitHub branches/PR listing and a Paperclip tasks
export); it makes no network calls and deletes nothing. `--apply` only PRINTS the commands an operator
would run; this script never runs them.
"""
import argparse
import json
import re
import shlex
import sys
import urllib.parse
from datetime import date, datetime, timedelta, timezone

AGE_DAYS = 14
# Never proposed, whatever the PR history says.
NEVER_ARCHIVE = frozenset({"main", "master", "review-base", "phaseA-estop", "live"})
HOLD_LABELS = frozenset({"hold"})
DONE_STATUSES = frozenset({"done", "cancelled", "canceled"})


def parse_time(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def cutoff_for(as_of):
    if isinstance(as_of, datetime):
        return as_of - timedelta(days=AGE_DAYS)
    end = datetime(as_of.year, as_of.month, as_of.day, tzinfo=timezone.utc)
    return end - timedelta(days=AGE_DAYS)


def _label_names(item):
    return {str(label.get("name", "")).lower() if isinstance(label, dict) else str(label).lower()
            for label in item.get("labels") or []}


def _is_ours(pr, repo):
    """A PR counts for a branch only if its head lives in this repository (fork PRs share names)."""
    if not repo:
        return True
    head = pr.get("head") or {}
    if not isinstance(head, dict) or "repo" not in head:
        return True  # export without repo info: keep (older shape)
    head_repo = head.get("repo")
    full = head_repo.get("full_name") if isinstance(head_repo, dict) else head_repo
    return isinstance(full, str) and full.lower() == repo.lower()


def branch_candidates(branches, prs, as_of, default_branch=None, repo=None):
    """Branches whose PRs are all closed or merged, none held, last activity older than 14 days.

    With `repo` set, pull requests whose head repository differs (forks) are ignored.
    """
    cutoff = cutoff_for(as_of)
    never = set(NEVER_ARCHIVE)
    if default_branch:
        never.add(default_branch)
    by_branch = {}
    for pr in prs:
        if not _is_ours(pr, repo):
            continue
        head = pr.get("head") or {}
        ref = head.get("ref") if isinstance(head, dict) else None
        if ref:
            by_branch.setdefault(ref, []).append(pr)
    out, skipped = [], []
    for branch in branches:
        name = branch.get("name")
        if not name:
            continue
        if name in never or branch.get("protected"):
            skipped.append({"branch": name, "reason": "protected or reserved"})
            continue
        group = by_branch.get(name, [])
        if not group:
            skipped.append({"branch": name, "reason": "no pull request"})
            continue
        if any(pr.get("state") == "open" for pr in group):
            skipped.append({"branch": name, "reason": "open pull request"})
            continue
        if any(_label_names(pr) & HOLD_LABELS for pr in group):
            skipped.append({"branch": name, "reason": "labelled hold"})
            continue
        times = [parse_time(pr.get("merged_at") or pr.get("closed_at")) for pr in group]
        times = [t for t in times if t]
        last_commit = parse_time(branch.get("lastCommitDate"))
        if "lastCommitDate" in branch and not last_commit:
            skipped.append({"branch": name, "reason": "no usable tip commit date"})
            continue
        if last_commit:
            times.append(last_commit)
        if not times:
            skipped.append({"branch": name, "reason": "no usable date"})
            continue
        latest = max(times)
        if latest >= cutoff:
            skipped.append({"branch": name, "reason": "newer than 14 days"})
            continue
        latest_pr = max(group, key=lambda p: parse_time(p.get("merged_at") or p.get("closed_at")) or cutoff)
        out.append({
            "branch": name,
            "pr": latest_pr.get("number"),
            "outcome": "merged" if latest_pr.get("merged_at") else "closed",
            "lastActivity": latest.isoformat(),
        })
    out.sort(key=lambda r: r["branch"])
    return out, skipped


def task_candidates(tasks, as_of):
    cutoff = cutoff_for(as_of)
    out = []
    for task in tasks:
        if str(task.get("status", "")).lower() not in DONE_STATUSES:
            continue
        if _label_names(task) & HOLD_LABELS:
            continue
        touched = parse_time(task.get("updatedAt")) or parse_time(task.get("completedAt"))
        if not touched or touched >= cutoff:
            continue
        out.append({
            "id": task.get("id"),
            "identifier": task.get("identifier"),
            "status": task.get("status"),
            "lastTouched": touched.isoformat(),
        })
    out.sort(key=lambda r: (r["lastTouched"], str(r["id"])))
    return out


_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]")


def _clean(value):
    return _CONTROL.sub(" ", str(value))


def _md_text(value):
    return _clean(value).replace("`", "\\`")


def _md_code(value):
    value = _clean(value)
    return f"`` {value} ``" if "`" in value else f"`{value}`"


def apply_commands(report, repo):
    """The exact commands an operator would run. Printed only, never executed here."""
    lines = []
    for item in report["branches"]:
        ref = f"repos/{repo}/git/refs/heads/{urllib.parse.quote(item['branch'], safe='/')}"
        lines.append("gh api -X DELETE " + shlex.quote(ref))
    for item in report["tasks"]:
        label = _clean(item.get("identifier") or item.get("id"))
        lines.append(f"# Paperclip task {label}: archive it in Paperclip (no command is generated for tasks)")
    return lines


def build_report(branches, prs, tasks, as_of, default_branch=None, repo=None):
    branch_list, skipped = branch_candidates(branches, prs, as_of, default_branch, repo)
    return {
        "asOf": as_of.isoformat(),
        "ageDays": AGE_DAYS,
        "mode": "dry-run",
        "branches": branch_list,
        "tasks": task_candidates(tasks, as_of),
        "skippedBranches": skipped,
    }


def to_markdown(report):
    lines = [f"## Archive candidates (as of {report['asOf']}, idle {report['ageDays']}+ days)", "",
             "Report only: nothing was deleted or archived.", ""]
    lines.append(f"### Branches ({len(report['branches'])})")
    lines += [f"- {_md_code(b['branch'])} (PR #{b['pr']}, {b['outcome']}, last activity {b['lastActivity'][:10]})"
              for b in report["branches"]] or ["- none"]
    lines += ["", f"### Paperclip tasks ({len(report['tasks'])})"]
    lines += [f"- {_md_text(t.get('identifier') or t.get('id'))} ({t['status']}, last touched {t['lastTouched'][:10]})"
              for t in report["tasks"]] or ["- none"]
    return "\n".join(lines) + "\n"


def _load(path):
    if not path:
        return []
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if isinstance(data, dict):
        data = data.get("items") or data.get("issues") or data.get("data") or []
    return data if isinstance(data, list) else []


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--branches", help="JSON list of branches: {name, protected?, lastCommitDate?}")
    parser.add_argument("--prs", help="JSON list of pull requests in GitHub REST shape (head.ref, head.repo.full_name, state, merged_at, closed_at, labels)")
    parser.add_argument("--tasks", help="JSON Paperclip tasks export: {id, identifier, status, updatedAt, completedAt, labels?}")
    parser.add_argument("--as-of", default=None, help="YYYY-MM-DD (default: today, UTC)")
    parser.add_argument("--default-branch", default=None)
    parser.add_argument("--repo", default="BigSimmo/agent-estate", help="owner/name used in --apply output")
    parser.add_argument("--format", choices=("json", "markdown"), default="json")
    parser.add_argument("--apply", action="store_true", help="print the commands an operator would run; never runs them")
    args = parser.parse_args(argv)
    as_of = date.fromisoformat(args.as_of) if args.as_of else datetime.now(timezone.utc).date()
    report = build_report(_load(args.branches), _load(args.prs), _load(args.tasks), as_of, args.default_branch, args.repo)
    if args.apply:
        report["mode"] = "apply-print-only"
        report["commands"] = apply_commands(report, args.repo)
    if args.format == "markdown":
        sys.stdout.write(to_markdown(report))
        if args.apply:
            sys.stdout.write("\n### Commands for an operator to run (printed, not run)\n\n```\n"
                             + "\n".join(report["commands"]) + "\n```\n")
    else:
        print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
