"""Daily cloud census: what each scheduler really holds, compared with the automation registry.

  python registry/census.py build [--claude FILE] [--cloudflare FILE] [--not-read "NAME=REASON" ...] [--drill] [--output FILE]
  python registry/census.py verify FILE

`build` reads every GitHub repository it can find (read-only), so a new one is picked up by itself, and Claude's scheduled tasks from FILE, a JSON list of
{"id", "name", "cron", "enabled", "createdAt", "lastRunAt", "lastResult"}, and Cloudflare's
workers, a JSON list of every worker as {"name", "cron": [...]} with an empty list for one that has no timer. It prints the Markdown for the private
JOSA-770 document `schedule-census`, which vm/services/paperclip-automation-census.mjs reads. The digest lets that
reader refuse a copy that lost or changed a row. Say `--not-read "GitHub REPO=REASON"` for a repository known to be out of reach. Never commit the output: it names private repositories.
"""
import argparse
import datetime
import hashlib
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import observe_github  # noqa: E402

ROOT = Path(__file__).resolve().parent
UTC = datetime.timezone.utc
PERTH = datetime.timezone(datetime.timedelta(hours=8))  # Perth has no daylight saving
FIND_REPOS = "/search/repositories?q=user:BigSimmo+fork:true&per_page=100&page="
MIN_GRACE = datetime.timedelta(hours=3)
MAX_GRACE = datetime.timedelta(hours=12)
LOOKBACK_DAYS = 1500  # past the last 29 February
RESULTS = {"worked", "started", "failed", "unknown"}
DAYS = {name: i for i, name in enumerate(("sun", "mon", "tue", "wed", "thu", "fri", "sat"))}


def field(text, low, high):
    """The values one cron field allows. Raises ValueError for anything not understood."""
    allowed = set()
    for part in text.lower().split(","):
        body, _, step = part.partition("/")
        if body == "*":
            first, last = low, high
        else:
            ends = [DAYS[end] if high == 7 and end in DAYS else int(end) for end in body.split("-")]
            first, last = ends[0], ends[-1] if len(ends) > 1 or not step else high
        if len(body.split("-")) > 2 or not low <= first <= last <= high or (step and int(step) < 1):
            raise ValueError(f"cron field {text!r}")
        allowed.update(range(first, last + 1, int(step or 1)))
    return allowed


def due_times(cron, before):
    """Yield the times `cron` was due at or before `before`, newest first."""
    zone = UTC
    match = re.match(r"CRON_TZ=(\S+)\s+(.+)$", cron)
    if match:
        if match[1] not in ("UTC", "Australia/Perth"):
            raise ValueError(f"time zone {match[1]}")
        zone, cron = (PERTH if match[1] == "Australia/Perth" else UTC), match[2]
    minute, hour, day, month, weekday = cron.split()
    minutes, hours = sorted(field(minute, 0, 59), reverse=True), sorted(field(hour, 0, 23), reverse=True)
    days, months = field(day, 1, 31), field(month, 1, 12)
    weekdays = {value % 7 for value in field(weekday, 0, 7)}
    local = before.astimezone(zone)
    for back in range(LOOKBACK_DAYS):
        date = local.date() - datetime.timedelta(days=back)
        by_day, by_weekday = date.day in days, date.isoweekday() % 7 in weekdays
        # Standard cron: when both day fields are restricted, either one is enough.
        either = not day.startswith("*") and not weekday.startswith("*")
        if date.month not in months or not (by_day or by_weekday if either else by_day and by_weekday):
            continue
        for h in hours:
            for m in minutes:
                at = datetime.datetime.combine(date, datetime.time(h, m), zone)
                if at <= local:
                    yield at


def find_repos(skip, get=observe_github.github_get):
    """Every repository, and which of them are archived."""
    names, archived, page = [], set(), 1
    while True:
        found = get(FIND_REPOS + str(page))
        names += [item["full_name"] for item in found["items"]]
        archived |= {item["full_name"] for item in found["items"] if item.get("archived")}
        if found.get("incomplete_results") or not names:
            raise observe_github.Unreadable("repository list incomplete")
        if len(names) < found["total_count"] and not found["items"]:
            raise observe_github.Unreadable("repository list incomplete")
        if len(names) >= found["total_count"]:
            return sorted(name for name in names if name.split("/")[1].lower() not in skip), archived
        page += 1


def parse_time(value):
    return datetime.datetime.fromisoformat(value.replace("Z", "+00:00")) if value else None


def is_late(job, now):
    """True when a run that should have started, allowing for the scheduler's usual delay, has not."""
    newest = None
    for cron in job["cron"]:
        times = due_times(cron, now)
        latest = next(times, None)
        previous = next(times, None)
        if latest is None:
            continue
        gap = latest - previous if previous else MAX_GRACE * 2
        grace = min(max(gap / 2, MIN_GRACE), MAX_GRACE)
        due = next(due_times(cron, now - grace), None)
        if due and (newest is None or due > newest):
            newest = due
    if newest is None:
        return False
    ran, made = parse_time(job.get("lastRunAt")), parse_time(job.get("createdAt"))
    # A run may be stamped a little early; a job made just before its due time still had to run.
    return not (ran and ran >= newest - datetime.timedelta(minutes=5)) and not (made and made > newest)


def claude_jobs(rows):
    jobs = []
    for row in rows:
        if not re.fullmatch(r"trig_\w+", row["id"]) or not isinstance(row["enabled"], bool) or not row["cron"].strip():
            raise ValueError(f"Claude task {row.get('id')!r} is incomplete")
        if row.get("lastResult", "unknown") not in RESULTS:
            raise ValueError(f"Claude task {row['id']}: lastResult must be one of {sorted(RESULTS)}")
        jobs.append({"id": f"claude-task-{row['id'].lower()}", "name": row["name"], "cron": [row["cron"]], "enabled": row["enabled"],
                     "createdAt": row.get("createdAt"), "lastRunAt": row.get("lastRunAt"), "lastResult": row.get("lastResult", "unknown")})
    if not jobs or len({job["id"] for job in jobs}) != len(jobs):
        raise ValueError("Claude task list is empty or repeats an id")
    return jobs


def cloudflare_jobs(rows):
    """Workers with a timer. Cloudflare does not say when a timer last ran, so lateness cannot be judged."""
    if not rows or len({row["name"].lower() for row in rows}) != len(rows):
        raise ValueError("Cloudflare worker list is empty or repeats a name")
    for row in rows:
        if not isinstance(row["cron"], list) or not all(isinstance(cron, str) and cron.strip() for cron in row["cron"]):
            raise ValueError(f"Cloudflare worker {row['name']!r}: cron must be a list of schedules")
    return [{"id": f"cloudflare-worker-{row['name'].lower()}", "name": f"Cloudflare: {row['name']}", "cron": row["cron"], "enabled": True,
             "lastRunAt": None, "lastResult": "unknown", "runsUnknown": True} for row in rows if row["cron"]]


def registered(prefix, root=ROOT):
    """Listed jobs of one scheduler, by record name or, for a monitored job, by an alias with that prefix."""
    labels = set()
    for file in (root / "automations").glob("*.json"):
        record = json.loads(file.read_text(encoding="utf-8"))
        if record.get("deletion") != "already-removed":
            labels |= {file.stem, *record.get("checker", {}).get("aliases", [])}
    return {label.lower() for label in labels if label.lower().startswith(prefix)}


def payload(github, lists, not_read, now, keys):
    """`github` is observe_github.observe() output. `lists` maps "Claude" and "Cloudflare" to their jobs, or None when not
    read; `keys` maps the same names to the ids already listed."""
    unlisted = {f"gha-{name.replace('/', '-')}" for name in github["unclaimed"]}
    jobs = [{**job, "id": f"gha-{job['repo'].split('/')[1].lower()}-{job['workflow'].lower()}",
             "name": f"{job['repo'].split('/')[1]}: {job['workflow']}"} for job in github["jobs"]]
    sources = [{"name": "GitHub", "jobs": len(jobs), "problem": "; ".join(
        f"{repo.split('/')[1]}: {why}" for repo, why in sorted(github["unreadable"].items())) or None}]
    vanished = list(github["vanished"])
    for name, found in lists.items():
        if found is None:
            # Not "not read:", which is for systems never connected: losing one of these must raise the alert.
            sources.append({"name": name, "jobs": 0, "problem": f"list missing: {not_read.get(name, 'not supplied')}"})
            continue
        ids = {job["id"] for job in found}
        unlisted |= ids - keys[name]
        vanished += sorted(keys[name] - ids)
        jobs += found
        sources.append({"name": name, "jobs": len(found), "problem": None})
    not_read = {name: why for name, why in not_read.items() if name not in lists}
    sources += [{"name": name, "jobs": 0, "problem": f"not read: {why}"} for name, why in sorted(not_read.items())]
    rows = []
    for job in sorted(jobs, key=lambda job: job["id"]):
        problems = ["unlisted"] if job["id"] in unlisted else []
        if job.get("stoppedByGitHub"):
            problems.append("switched off by GitHub")
        if job["enabled"]:
            if job["lastResult"] == "failed":
                problems.append("failed")
            try:
                if not job.get("runsUnknown") and is_late(job, now):
                    problems.append("late")
            except ValueError:
                problems.append("schedule not understood")
        rows.append({"id": job["id"], "name": job["name"], "schedule": " + ".join(job["cron"]), "enabled": job["enabled"],
                     "lastRunAt": job["lastRunAt"], "lastResult": job["lastResult"], "problems": problems})
    return {"version": 1, "readAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "sources": sources, "vanished": vanished, "jobs": rows}


def with_drill(github, now):
    """Add two invented jobs, one unlisted and one also overdue, to prove once a week that the alert still fires."""
    base = {"repo": "BigSimmo/tracker-drill", "cron": ["0 * * * *"], "enabled": True, "createdAt": None, "lastResult": "worked"}
    drill = [{**base, "workflow": "unlisted", "lastRunAt": now.isoformat()},
             {**base, "workflow": "overdue", "lastRunAt": "2026-01-01T00:00:00Z"}]
    return {**github, "jobs": github["jobs"] + drill,
            "unclaimed": github["unclaimed"] + [f"tracker-drill/{job['workflow']}" for job in drill]}


def digest(data):
    return hashlib.sha256(json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def render(data):
    lines = [json.dumps(row, ensure_ascii=False) for row in data["jobs"]]
    head = json.dumps({key: value for key, value in data.items() if key != "jobs"}, ensure_ascii=False)
    # One job per line keeps the document readable; the digest ignores spacing.
    body = f'{{"digest": "{digest(data)}",\n"payload": {head[:-1]}, "jobs": [\n' + ",\n".join(lines) + "\n]}}"
    assert json.loads(body)["payload"] == data
    return f"# Schedule census\n\nWritten daily by the cloud census. Do not edit: a changed copy is refused.\n\n```json\n{body}\n```\n"


def read(text):
    match = re.search(r"```json\n(.*?)\n```", text, re.S)
    block = json.loads(match[1])
    if digest(block["payload"]) != block["digest"]:
        raise ValueError("digest does not match: the copy lost or changed something")
    return block["payload"]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("build")
    build.add_argument("--claude")
    build.add_argument("--cloudflare", help='every worker: [{"name", "cron": []}]')
    build.add_argument("--not-read", action="append", default=[])
    build.add_argument("--drill", action="store_true", help="add two invented jobs that must raise the alert")
    build.add_argument("--output")
    commands.add_parser("verify").add_argument("file")
    options = parser.parse_args(argv)
    if options.command == "verify":
        data = read(Path(options.file).read_text(encoding="utf-8"))
        print(f"ok: {len(data['jobs'])} jobs, read {data['readAt']}")
        return
    now = datetime.datetime.now(UTC)
    not_read = dict(item.split("=", 1) for item in options.not_read)
    left_out = {name.split(" ", 1)[1].lower() for name in not_read if name.startswith("GitHub ")}
    repos, archived = find_repos(left_out)
    lists = {name: read_rows(json.loads(Path(file).read_text(encoding="utf-8"))) if file else None
             for name, file, read_rows in (("Claude", options.claude, claude_jobs), ("Cloudflare", options.cloudflare, cloudflare_jobs))}
    keys = {"Claude": registered("claude-task-"), "Cloudflare": registered("cloudflare-worker-")}
    github = observe_github.observe(repos, archived=archived, complete=not left_out)
    text = render(payload(with_drill(github, now) if options.drill else github, lists, not_read, now, keys))
    if options.output:
        Path(options.output).write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)


if __name__ == "__main__":
    main()
