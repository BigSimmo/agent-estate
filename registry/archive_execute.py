"""F114 opt-in archive runner. Preview first, then apply or undo from durable records."""
import argparse
import json
import os
import re
import subprocess
import sys
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

import archive_candidates as candidates


REPO = "BigSimmo/agent-estate"
REPO_URL = f"https://github.com/{REPO}.git"
ESTOP_MARKER = Path("/var/lib/paperclip-control/ESTOP")
SHA = re.compile(r"[0-9a-f]{40}")
BACKUP_REF = re.compile(r"refs/tags/f114-archive/[0-9a-f]{32}")
RESERVED_BRANCHES = {name.casefold() for name in candidates.NEVER_ARCHIVE}
INBOX_ACTIVITY = {"issue.read_marked", "issue.read_unmarked", "issue.inbox_archived",
                  "issue.inbox_unarchived"}


class Refuse(RuntimeError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def api(base, token, method, path, body=None):
    url = urlsplit(base)
    if (url.scheme != "https" or not url.hostname or url.username or url.password
            or url.path not in ("", "/") or url.query or url.fragment or not token):
        raise Refuse("Supply an existing HTTPS API origin and authorized token.")
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json",
               "Content-Type": "application/json",
               "User-Agent": "agent-estate-f114"}
    request = Request(base.rstrip("/") + path, method=method, headers=headers,
                      data=json.dumps(body).encode() if body is not None else None)
    try:
        with build_opener(NoRedirect()).open(request, timeout=30) as response:
            data = response.read()
            return json.loads(data) if data else None
    except HTTPError as exc:
        raise Refuse(f"{method} {path.split('?')[0]}: HTTP {exc.code}") from None


def git(*args):
    result = subprocess.run(["git", *args], text=True, capture_output=True, timeout=60)
    if result.returncode:
        raise Refuse(f"git {args[0]} failed or was refused (exit {result.returncode}).")
    return result.stdout


def allowed_branch(name, default):
    if (not isinstance(name, str) or not name or not isinstance(default, str)
            or not default or name.casefold() in RESERVED_BRANCHES | {default.casefold()}):
        raise Refuse("Reserved branch or unknown default branch.")
    ref = f"refs/heads/{name}"
    git("check-ref-format", ref)
    return ref


def issue_id(value):
    if str(uuid.UUID(value)) != value:
        raise Refuse("An exact Paperclip issue UUID is required.")
    return value


def now():
    return datetime.now(timezone.utc)


class Archive:
    def __init__(self, company=None):
        self.company = issue_id(company) if company else None
        self.paperclip_url = os.environ.get("PAPERCLIP_API_URL", "").rstrip("/")

    def github(self, method, path, body=None):
        return api("https://api.github.com", os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"),
                   method, f"/repos/{REPO}{path}", body)

    def paperclip(self, method, path, body=None):
        return api(self.paperclip_url, os.environ.get("PAPERCLIP_API_KEY"), method, path, body)

    def scope(self):
        scope = {"repo": REPO}
        if self.company:
            actor = self.paperclip("GET", "/api/cli-auth/me")
            if (not actor.get("userId") or actor.get("source") != "board_key"
                    or self.company not in actor.get("companyIds", [])):
                raise Refuse("The existing board key must resolve to a user in the selected company.")
            scope.update(company=self.company, user=actor["userId"], paperclip=self.paperclip_url)
        return scope

    def check_stop(self):
        if self.company and self.scope() != self.bound_scope:
            raise Refuse("Paperclip archive account changed.")
        marker = ESTOP_MARKER
        if not marker.is_absolute() or not marker.parent.is_dir():
            raise Refuse("The ESTOP marker directory must be available on this host.")
        try:
            marker.lstat()
        except FileNotFoundError:
            return
        raise Refuse("ESTOP is active.")

    def change(self, send, *args):
        self.check_stop()
        return send(*args)

    def pulls(self, **params):
        for page in range(1, 51):
            query = urlencode(dict(params, per_page=100, page=page))
            data = self.github("GET", f"/pulls?{query}")
            if not isinstance(data, list):
                raise Refuse("Unexpected GitHub PR listing.")
            yield from data
            if len(data) < 100:
                return
        raise Refuse("GitHub PR listing exceeded the safety bound.")

    def branch(self, name):
        default = self.github("GET", "")["default_branch"]
        allowed_branch(name, default)
        row = self.github("GET", f"/branches/{quote(name, safe='')}")
        commit = row["commit"]
        sha = commit["sha"]
        if row["name"] != name or row.get("protected") is not False or not SHA.fullmatch(sha):
            raise Refuse("Protected branch or unexpected branch identity.")
        prs = list(self.pulls(state="all", head=f"BigSimmo:{name}"))
        if (not prs or any(p.get("number") == 292 or p.get("state") != "closed"
                           or not candidates.parse_time(p.get("merged_at") or p.get("closed_at"))
                           or not candidates.parse_time(p.get("updated_at"))
                           or not candidates._is_ours(p, REPO) or "repo" not in p["head"]
                           or p["head"].get("ref") != name
                           for p in prs)
                or any(self.pulls(state="open", base=name))):
            raise Refuse("Branch has open, excluded or unverifiable pull requests.")
        recent = max(candidates.parse_time(p["updated_at"]) for p in prs)
        tip = candidates.parse_time(commit["commit"]["committer"]["date"])
        if not tip:
            raise Refuse("Missing branch tip date.")
        entry = {"name": name, "lastCommitDate": max(recent, tip).isoformat()}
        selected, _ = candidates.branch_candidates([entry], prs, now(), default, REPO)
        if not selected:
            raise Refuse("Branch has a hold or has been idle for fewer than 14 days.")
        return dict(selected[0], sha=sha)

    def task(self, target):
        path = f"/api/issues/{issue_id(target)}"
        row = self.paperclip("GET", path)
        if (row.get("id") != target or row.get("companyId") != self.company
                or "hiddenAt" not in row or row["hiddenAt"] is not None):
            raise Refuse("Unexpected issue identity or globally hidden issue.")
        return row

    def activity(self, row):
        path = f"/api/issues/{row['id']}"
        comments = self.paperclip("GET", path + "/comments?limit=1&order=desc")
        events = self.paperclip("GET", path + "/activity")
        activity = [candidates.parse_time(row["updatedAt"])]
        for field in ("completedAt", "cancelledAt", "lastActivityAt"):
            if row.get(field) is not None:
                activity.append(candidates.parse_time(row[field]))
        activity.extend(candidates.parse_time(comment["createdAt"]) for comment in comments)
        activity.extend(candidates.parse_time(event["createdAt"]) for event in events
                        if event["action"] not in INBOX_ACTIVITY)
        if None in activity:
            raise Refuse("Missing or invalid Paperclip activity time.")
        return max(activity).isoformat()

    def task_snapshot(self, target):
        row = self.task(target)
        if any(row.get(field) for field in ("checkoutRunId", "executionRunId", "executionLockedAt")):
            raise Refuse("Issue is owned by an active run.")
        stored = self.paperclip("GET", f"/api/issues/{target}/inbox-archive/f114")
        if (not isinstance(stored, dict) or stored.get("issueId") != target or
                stored.get("companyId") != self.company or stored.get("userId") != self.bound_scope["user"] or
                not isinstance(stored.get("hasStoredArchive"), bool)):
            raise Refuse("Could not verify the stored inbox archive state.")
        if stored["hasStoredArchive"]:
            raise Refuse("An inbox archive already exists, even if the issue resurfaced.")
        row["updatedAt"] = self.activity(row)
        selected = candidates.task_candidates([row], now())
        if not selected:
            raise Refuse("Issue is active, held, or has been idle for fewer than 14 days.")
        return selected[0]

    def ref(self, ref):
        result = git("ls-remote", "--refs", REPO_URL, ref).splitlines()
        if not result:
            return None
        sha, actual = result[0].split("\t")
        if len(result) != 1 or actual != ref or not SHA.fullmatch(sha):
            raise Refuse("Unexpected remote ref response.")
        return sha

    def create_ref(self, ref, sha):
        self.change(self.github, "POST", "/git/refs", {"ref": ref, "sha": sha})
        if self.ref(ref) != sha:
            raise Refuse("Unable to verify created ref.")

    def apply_branch(self, item, save):
        name, sha = item["branch"], item["sha"]
        if self.branch(name) != item:
            raise Refuse("Branch changed since preview.")
        ref = allowed_branch(name, self.github("GET", "")["default_branch"])
        backup = f"refs/tags/f114-archive/{uuid.uuid4().hex}"
        row = {"kind": "branch", "item": item, "backup": backup}
        save(dict(row, state="backup-planned"))
        self.create_ref(backup, sha)
        if self.branch(name) != item:
            raise Refuse("Branch changed while backing it up. Its backup was retained.")
        # An exact lease on the deletion checks the old tip at the Git server.
        # No branch is rewritten and hooks still run.
        save(dict(row, state="delete-started"))
        deletion = self.change(git, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no",
                               f"--force-with-lease={ref}:{sha}", REPO_URL, f":{ref}")
        deleted = any(line.startswith(f"-\t:{ref}\t") for line in deletion.splitlines())
        if not deleted or self.ref(ref) is not None or self.ref(backup) != sha:
            raise Refuse("Could not verify the branch archive and its backup.")
        save(dict(row, state="deleted"))

    def task_archive_change(self, row, operation):
        target = issue_id(row["item"]["id"])
        receipt_id = issue_id(row["receiptId"])
        body = {"operation": operation, "companyId": self.company, "receiptId": receipt_id}
        if operation == "archive":
            body.update(status=row["item"]["status"], lastTouched=row["item"]["lastTouched"])
        response = self.change(self.paperclip, "POST", f"/api/issues/{target}/inbox-archive/f114", body)
        if (not isinstance(response, dict) or
                any(response.get(key) != body[key] for key in ("operation", "companyId", "receiptId")) or
                response.get("issueId") != target or response.get("userId") != self.bound_scope["user"] or
                "archivedAt" not in response):
            raise Refuse("Conditional inbox operation receipt was not confirmed. Retain the undo journal.")
        return response["archivedAt"]

    def apply_task(self, item, save):
        target = item["id"]
        if self.task_snapshot(target) != item:
            raise Refuse("Issue changed since preview.")
        row = {"kind": "task", "item": item, "receiptId": str(uuid.uuid4())}
        save(row)
        archived_at = candidates.parse_time(self.task_archive_change(row, "archive"))
        if not archived_at:
            raise Refuse("Conditional archive receipt was not confirmed. Retain the undo journal.")
        archived = self.task(target)
        if (candidates.parse_time(archived.get("archivedAt")) != archived_at or
                archived.get("status") != item["status"] or self.activity(archived) != item["lastTouched"] or
                candidates._label_names(archived) & candidates.HOLD_LABELS):
            self.undo_task(row)
            raise Refuse("Issue changed after archive. The operation's exact receipt was undone.")

    def undo_branch(self, row, save):
        state = row.get("state")
        if state in {"backup-planned", "restored", "restore-skipped"}:
            return
        if state != "deleted":
            raise Refuse("Branch deletion or restoration was not confirmed. Reconcile it manually.")
        item, backup = row["item"], row["backup"]
        sha = item["sha"]
        if not SHA.fullmatch(sha) or not BACKUP_REF.fullmatch(backup):
            raise Refuse("Invalid branch backup record.")
        ref = allowed_branch(item["branch"], self.github("GET", "")["default_branch"])
        current = self.ref(ref)
        if current is not None:
            save(dict(row, state="restore-skipped"))
            if current != sha:
                raise Refuse("Branch was recreated with a different tip.")
            return
        if self.ref(backup) != sha:
            raise Refuse("The verified branch backup is missing.")
        save(dict(row, state="restore-started"))
        self.create_ref(ref, sha)  # Create-only: never replaces a concurrent recreation.
        save(dict(row, state="restored"))

    def undo_task(self, row):
        if not row.get("receiptId"):
            raise Refuse("Legacy inbox journal has no conditional receipt. Reconcile it manually.")
        if self.task_archive_change(row, "undo") is not None:
            raise Refuse("Could not verify the conditional inbox undo.")


@contextmanager
def locked_journal(path, mode):
    with path.open(mode, encoding="utf-8") as handle:
        # Hold one exclusive lock across journal read, remote operation and fsync.
        # A process crash releases the lock, leaving the last durable state.
        if os.name == "nt":
            import msvcrt
            # Lock a sentinel byte beyond the journal, leaving readers unobstructed.
            handle.seek(2**31 - 1)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            handle.seek(0)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield handle


def save_record(handle, row):
    handle.seek(0, os.SEEK_END)
    handle.write(json.dumps(row) + "\n")
    handle.flush()
    os.fsync(handle.fileno())


def apply(archive, plan, backup):
    if plan["scope"] != archive.bound_scope or not (plan["branches"] or plan["tasks"]):
        raise Refuse("Empty plan or plan scope changed.")
    if plan["tasks"] and not archive.company:
        raise Refuse("A Paperclip company is required to apply task archives.")
    with locked_journal(backup, "x") as handle:
        save_record(handle, {"scope": archive.bound_scope})
        if os.name == "posix":
            directory = os.open(backup.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)

        def save(row):
            save_record(handle, row)

        for item in plan["branches"]:
            archive.apply_branch(item, save)
        for item in plan["tasks"]:
            archive.apply_task(item, save)


def undo(archive, backup):
    with locked_journal(backup, "r+") as handle:
        records = [json.loads(line) for line in handle]
        if not records or records[0]["scope"] != archive.bound_scope:
            raise Refuse("Backup scope changed or journal is empty.")
        tasks = [row for row in reversed(records[1:]) if row["kind"] == "task"]
        branches = {}
        for row in reversed(records[1:]):
            if row["kind"] == "branch":
                branches.setdefault(row["backup"], row)

        def save(row):
            save_record(handle, row)

        errors = []
        for operation, rows in ((archive.undo_task, tasks), (archive.undo_branch, branches.values())):
            for row in rows:
                try:
                    if row["kind"] == "branch":
                        operation(row, save)
                    else:
                        operation(row)
                except (Refuse, OSError, ValueError, subprocess.SubprocessError) as exc:
                    errors.append(str(exc))
        if errors:
            raise Refuse("Undo incomplete: " + "; ".join(errors))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--company", help="Paperclip company UUID, required for inbox archive operations")
    actions = parser.add_subparsers(dest="action", required=True)
    preview = actions.add_parser("preview")
    preview.add_argument("--branch", action="append", default=[])
    preview.add_argument("--task", action="append", default=[])
    execute = actions.add_parser("apply")
    execute.add_argument("plan", type=Path)
    execute.add_argument("backup", type=Path)
    restore = actions.add_parser("undo")
    restore.add_argument("backup", type=Path)
    args = parser.parse_args()
    archive = Archive(args.company)
    archive.bound_scope = archive.scope()
    if args.action == "preview":
        if args.task and not args.company:
            raise Refuse("--company is required with --task.")
        result = {"scope": archive.bound_scope, "branches": [], "tasks": [], "skipped": []}
        for targets, key, snapshot in [(args.branch, "branches", archive.branch),
                                       (args.task, "tasks", archive.task_snapshot)]:
            for target in dict.fromkeys(targets):
                try:
                    result[key].append(snapshot(target))
                except Refuse as exc:
                    result["skipped"].append({"target": target, "reason": str(exc)})
        print(json.dumps(result, indent=2))
    elif args.action == "apply":
        apply(archive, json.loads(args.plan.read_text(encoding="utf-8")), args.backup)
        print(f"Archive verified. Undo record: {args.backup}")
    else:
        undo(archive, args.backup)
        print("Undo verified.")


if __name__ == "__main__":
    try:
        main()
    except (Refuse, OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        message = str(exc) if isinstance(exc, Refuse) else type(exc).__name__
        print(f"Archive stopped: {message}", file=sys.stderr)
        sys.exit(1)
