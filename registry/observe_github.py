"""List every scheduled GitHub Actions workflow and compare it with the automation registry.

Read-only. Output holds workflow names, cron times and run results only: no logs, inputs or secrets.

  python registry/observe_github.py OWNER/REPO [OWNER/REPO ...] [--output FILE]

Uses GH_TOKEN or GITHUB_TOKEN when set. A repository that cannot be read is listed under
`unreadable`; its registered jobs are then never reported as vanished.
"""
import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent
API = "https://api.github.com"
CRON = re.compile(r"""^\s*-?\s*["']?cron["']?\s*:\s*(["']?)([^"'#]+?)\1\s*(?:#.*)?$""")
ZONE = re.compile(r"""^\s*-?\s*["']?timezone["']?\s*:\s*(["']?)([^"'#\s]+)\1\s*(?:#.*)?$""")
PASSED = {"success"}
FAILED = {"failure", "timed_out", "startup_failure"}


class Unreadable(Exception):
    """A read failed, so nothing may be concluded from it."""


def github_get(path):
    request = urllib.request.Request(API + path, headers={"Accept": "application/vnd.github+json", "User-Agent": "estate-registry"})
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        raise Unreadable(f"HTTP {error.code}") from None
    except (OSError, ValueError):
        raise Unreadable("request failed") from None


def crons(text):
    """Cron lines inside the top-level `schedule:` trigger, ignoring comments and the rest of the file."""
    entries, indent = [], None  # one {"cron", "zone"} per list item, whichever key comes first
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        depth = len(line) - len(line.lstrip())
        if indent is None:
            if re.match(r"^\s+schedule\s*:\s*(?:#.*)?$", line):
                indent = depth
            continue
        item = line.lstrip().startswith("-")
        if depth < indent or (depth == indent and not item):
            break
        if item:
            entries.append({})
        for key, pattern in (("cron", CRON), ("zone", ZONE)):
            match = pattern.match(line)
            if match and entries:
                entries[-1][key] = match[2].strip()
    return [f"CRON_TZ={entry['zone']} {entry['cron']}" if "zone" in entry else entry["cron"] for entry in entries if "cron" in entry]


def pages(get, path, key):
    rows, page = [], 1
    while True:
        found = get(f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")
        batch = found.get(key)
        if not isinstance(batch, list) or not isinstance(found.get("total_count"), int):
            raise Unreadable("unexpected response")
        rows += batch
        if len(rows) >= found["total_count"]:
            return rows
        if not batch:
            raise Unreadable("list incomplete")
        page += 1


def observe_repo(repo, get=github_get):
    jobs = []
    for workflow in pages(get, f"/repos/{repo}/actions/workflows", "workflows"):
        path = workflow["path"]
        if not path.startswith(".github/workflows/"):
            continue  # GitHub's own dynamic workflows have no file or schedule of ours
        try:
            content = get(f"/repos/{repo}/contents/{urllib.parse.quote(path)}")
        except Unreadable as error:
            if str(error) == "HTTP 404":
                get(f"/repos/{repo}/contents")  # GitHub also answers 404 when files may not be read: this then fails too
                continue  # removed from the default branch, so it can no longer run on a schedule
            raise
        schedule = crons(base64.b64decode(content["content"]).decode("utf-8", "replace"))
        if not schedule:
            continue
        runs = get(f"/repos/{repo}/actions/workflows/{workflow['id']}/runs?event=schedule&status=completed&per_page=1").get("workflow_runs")
        if not isinstance(runs, list):
            raise Unreadable("unexpected response")
        last = runs[0] if runs else {}
        conclusion = last.get("conclusion")
        jobs.append({
            "repo": repo, "workflow": Path(path).stem, "cron": schedule, "enabled": workflow["state"] == "active",
            "stoppedByGitHub": workflow["state"] == "disabled_inactivity",  # nobody chose this, unlike disabled_manually
            "createdAt": workflow.get("created_at"), "lastRunAt": last.get("created_at"),
            "lastResult": "worked" if conclusion in PASSED else "failed" if conclusion in FAILED else "unknown",
        })
    return sorted(jobs, key=lambda job: job["workflow"])


def private_id(repo, workflow):
    """Record name for a job in a private repository. This registry is public, so such a record names neither."""
    return private_prefix(repo) + hashlib.sha256(f"{repo}/{workflow}".lower().encode()).hexdigest()[:8]


def private_prefix(repo):
    """The part of `private_id` shared by one repository, so a scan can tell whose jobs it was able to check."""
    return "github-private-" + hashlib.sha256(repo.lower().encode()).hexdigest()[:8]


def registered(root=ROOT):
    """{ (repo name, workflow): record id } for GitHub records, from `host`/`name` or the checker's workflow file."""
    keys = {}
    for file in sorted((root / "automations").glob("*.json")):
        record = json.loads(file.read_text(encoding="utf-8"))
        if record.get("deletion") == "already-removed":
            continue  # a removed job is expected to be gone, and must be listed again if it comes back
        match = re.match(r"GitHub · (.+)$", record.get("host") or "")
        if file.stem.startswith("github-private-"):
            keys[("", file.stem)] = file.stem
        elif match:
            keys[(match[1].lower(), record["name"].lower())] = file.stem
        checker = record.get("checker") or {}
        if checker.get("host") == "github-actions" and checker.get("status") != "retired":
            for label in (checker["id"], *checker.get("aliases", [])):
                keys[("", label.lower())] = file.stem  # matched as gha-<repo>-<workflow>
            text = json.dumps(record)
            for repo, workflow in re.findall(r"BigSimmo/([\w.-]+)/[^\s\"]*?\.github/workflows/([\w.-]+?)\.ya?ml", text):
                keys[(repo.lower(), workflow.lower())] = file.stem
    return keys


def paused(root=ROOT):
    """Records whose job is switched off on purpose, so its missing timer is no surprise."""
    return {file.stem for file in (root / "automations").glob("*.json")
            if json.loads(file.read_text(encoding="utf-8")).get("checker", {}).get("status") == "paused"}


def compare(jobs, repos, unreadable, keys):
    seen = {(job["repo"].split("/")[1].lower(), job["workflow"].lower()) for job in jobs}
    known = {repo.split("/")[1].lower() for repo in repos}
    read = known - {repo.split("/")[1].lower() for repo in unreadable}
    # A `gha-<repo>-<workflow>` label names its repository only once the repositories are known. The longest match wins.
    for (repo, label), name in list(keys.items()):
        owners = [candidate for candidate in known if not repo and label.startswith(f"gha-{candidate}-")]
        if owners:
            owner = max(owners, key=len)
            keys = {**keys, (owner, label[len(f"gha-{owner}-"):]): name}
    private = {private_id(*job) for job in seen}
    read_private = tuple(private_prefix(repo) for repo in read)
    gone = {name for (repo, label), name in keys.items() if not repo and label.startswith(read_private) and label not in private}
    return {
        "unclaimed": sorted(f"{repo}/{workflow}" for repo, workflow in seen - keys.keys()
                            if ("", f"gha-{repo}-{workflow}") not in keys and ("", private_id(repo, workflow)) not in keys),
        "vanished": sorted(gone | {name for (repo, workflow), name in keys.items()
                                   if (repo, workflow) not in seen and repo in read}),
    }


def observe(repos, get=github_get, keys=None, now=None, archived=frozenset(), root=ROOT):
    """GitHub runs no schedules in an archived repository, so its listed jobs count as vanished."""
    def attempt(repo):
        if repo in archived:
            return [], None
        try:
            return observe_repo(repo, get), None
        except Unreadable as error:
            return [], str(error)

    with ThreadPoolExecutor(12) as pool:
        results = list(pool.map(attempt, repos))
    jobs = [job for found, _ in results for job in found]
    unreadable = {repo: error for repo, (_, error) in zip(repos, results) if error}
    now = now or datetime.datetime.now(datetime.timezone.utc)
    found = compare(jobs, repos, unreadable, registered(root) if keys is None else keys)
    resting = paused(root)
    found["vanished"] = [name for name in found["vanished"] if name not in resting]
    return {"readAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "source": "github-actions", "jobs": jobs, "unreadable": unreadable, **found}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("repos", nargs="+")
    parser.add_argument("--output")
    options = parser.parse_args()
    text = json.dumps(observe(options.repos), indent=2, ensure_ascii=False) + "\n"
    if options.output:
        Path(options.output).write_text(text, encoding="utf-8")
    else:
        sys.stdout.write(text)
