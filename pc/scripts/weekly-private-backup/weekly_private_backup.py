#!/usr/bin/env python3
"""Weekly encrypted backup of OpenClaw (full) and Josh's Hermes safety fixes, copied to private Google Drive.

Josh, 31 Dec 2026 21:27 AWST: "I approve a full weekly backup of OpenClaw and my Hermes safety fixes from my PC,
encrypted, with a copy in my private Google Drive."

Called by estate-drive-copy.sh (Sunday run). Each job: build -> encrypt (L308ENC1, same format as the Hermes nightly
backup) -> copy to Drive -> restore THE DRIVE COPY to a new folder and check every file -> tell the Hub.
- Plain data never touches the disk while building: files stream straight into the encrypted archive.
- The key comes from 1Password (vault "Agent API Keys") in memory only, and is never printed.
- Nothing in Drive is deleted. Locally only this script's own older archives are pruned, and only once in Drive.
- Browser web caches, installed programs and temp files are left out; the manifest lists anything skipped.
"""
from __future__ import annotations

import argparse
import datetime as dt
import gzip
import hashlib
import importlib.util
import io
import json
import os
import re
import secrets
import shutil
import sqlite3
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
from pathlib import Path

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

HOME = Path.home()
MAGIC = b"L308ENC1"
CHUNK = 4 * 1024 * 1024
KEEP_LOCAL = 4
KEY_ITEM = "Hermes PC Nightly Backup Key"
HUB_URL = "https://edge.joshsimpson.me/api/checkin"
HUB_CRED = "HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN"
DAILY_BACKUP = HOME / "Tools/OpenClaw/BrowserNode/daily_backup.py"
HERMES_REPO = HOME / "AppData/Local/hermes/hermes-agent"
HERMES_UPSTREAM = "https://github.com/NousResearch/hermes-agent.git"
LOCAL_OUT = HOME / "Backups/weekly-private"
LOG = HOME / "Backups/weekly-private.log"
DRIVE_ROOT = Path("G:/My Drive/Estate Backups")

OPENCLAW_SOURCES = [  # (path, name in the archive, required)
    (HOME / ".openclaw", "openclaw", True),
    (HOME / ".openclaw-windows-browser", "openclaw-windows-browser", True),
    (HOME / ".openclaw.update-captures", "openclaw.update-captures", False),
    (HOME / ".openclaw-windows-browser.update-captures", "openclaw-windows-browser.update-captures", False),
    (HOME / "Tools/OpenClaw", "Tools-OpenClaw", True),
    (HOME / "AppData/Local/OpenClawTray", "OpenClawTray", False),
    (HOME / "AppData/Roaming/OpenClawTray", "OpenClawTray-Roaming", False),
]
# Browser web caches, rebuilt by the browser. Applied to browser folders only, so an add-on's own "cache" folder is kept.
CACHE_DIRS = {
    "cache", "code cache", "gpucache", "grshadercache", "shadercache", "graphitedawncache", "dawncache",
    "dawngraphitecache", "dawnwebgpucache", "gpupersistentcache", "cachestorage", "optimization_guide_model_store",
    "component_crx_cache", "extensions_crx_cache", "crashpad",
}
CACHE_AREA = re.compile(r"^(openclaw-windows-browser/(?!extensions/)|OpenClawTray)")
INSTALLED_DIRS = {"node_modules", ".venv", "__pycache__", ".pytest_cache"}  # rebuilt by an install; left out of Tools-OpenClaw only
SKIP_PATHS = {  # exact, relative to the archive root
    "openclaw/tmp", "openclaw-windows-browser/tmp", "Tools-OpenClaw/BrowserNode/runtime",
    "OpenClawTray-Roaming/models",  # a voice model the tray app downloads again
}
TRAY_APP = "OpenClawTray"  # the installed tray program: only its own records are kept, not the program
TRAY_KEEP = (".json", ".jsonl", ".log", ".txt", ".db", ".sqlite")
SKIP_PATH_RE = re.compile(r"^Tools-OpenClaw/BrowserNode-staging-[^/]+$")
# An unreadable file is tolerated only inside a running browser's own profile.
MAY_BE_LOCKED = re.compile(r"^openclaw-windows-browser/(browser/[^/]+/user-data|Default)/|/(LOCK|lockfile|[^/]*\.lock)$", re.I)
SQLITE_SIDE = ("-wal", "-shm", "-journal")


LONG = "\\\\?\\"


class BackupError(Exception):
    pass


def log(line: str) -> None:
    text = f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} {line}"
    print(text, flush=True)
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(LOG, "a", encoding="utf-8") as fh:
            fh.write(text + "\n")
    except OSError:
        pass


def private(name: str) -> str:
    """A file named in the log by its top folder and a short code, not its real name."""
    return f"{name.split('/')[0]} file {hashlib.sha256(name.encode()).hexdigest()[:10]}"


def long_path(p) -> str:
    s = os.path.abspath(str(p))
    return LONG + s if os.name == "nt" and not s.startswith("\\\\") else s


def sha_file(path) -> str:
    h = hashlib.sha256()
    with open(long_path(path), "rb") as fh:
        while block := fh.read(CHUNK):
            h.update(block)
    return h.hexdigest()


# --- encryption (L308ENC1, readable by nightly-backup-unified.py and daily_backup.py) ---
def derive(passphrase: bytes, salt: bytes) -> bytes:
    return Scrypt(salt=salt, length=32, n=2**14, r=8, p=1).derive(passphrase)


class EncryptWriter(io.RawIOBase):
    def __init__(self, fh, passphrase: bytes):
        self.fh, self.buf, self.idx = fh, bytearray(), 0
        salt = secrets.token_bytes(16)
        self.aes = AESGCM(derive(passphrase, salt))
        fh.write(MAGIC + salt)

    def writable(self):
        return True

    def write(self, data):
        self.buf += data
        while len(self.buf) >= CHUNK:
            self._emit(bytes(self.buf[:CHUNK]))
            del self.buf[:CHUNK]
        return len(data)

    def _emit(self, chunk: bytes):
        nonce = secrets.token_bytes(12)
        ct = self.aes.encrypt(nonce, chunk, struct.pack(">Q", self.idx))
        self.fh.write(struct.pack(">I", len(ct)) + nonce + ct)
        self.idx += 1

    def finish(self):
        if self.buf or self.idx == 0:
            self._emit(bytes(self.buf))
            self.buf.clear()


class DecryptReader(io.RawIOBase):
    def __init__(self, fh, passphrase: bytes):
        head = fh.read(24)
        if len(head) != 24 or head[:8] != MAGIC:
            raise BackupError("not an L308ENC1 archive")
        self.fh, self.buf, self.idx = fh, b"", 0
        self.aes = AESGCM(derive(passphrase, head[8:]))

    def readable(self):
        return True

    def readinto(self, out):
        while not self.buf:
            size = self.fh.read(4)
            if not size:
                return 0
            n = struct.unpack(">I", size)[0] if len(size) == 4 else 0
            if not 16 <= n <= CHUNK + 16:
                raise BackupError("damaged archive")
            body = self.fh.read(12 + n)
            if len(body) != 12 + n:
                raise BackupError("archive cut short")
            self.buf = self.aes.decrypt(body[:12], body[12:], struct.pack(">Q", self.idx))
            self.idx += 1
        n = min(len(out), len(self.buf))
        out[:n], self.buf = self.buf[:n], self.buf[n:]
        return n


# --- building ---
def sqlite_snapshot(path: str, wait: int = 20, limit: int = 300) -> bytes:
    """Consistent copy of a database. Raises sqlite3.Error if it stays locked, instead of waiting for ever."""
    before = os.stat(path)
    quiet = not any(os.path.exists(path + side) for side in SQLITE_SIDE)
    # A closed database is opened as unchanging, so SQLite leaves no side files in the live folder.
    for mode in (("mode=ro&immutable=1", "mode=ro") if quiet else ("mode=ro",)):
        src = sqlite3.connect(f"{Path(path.removeprefix(LONG)).as_uri()}?{mode}", uri=True, timeout=wait)
        mem = sqlite3.connect(":memory:")
        deadline = time.monotonic() + limit

        def tick(*_):
            if time.monotonic() > deadline:
                raise sqlite3.OperationalError("database stayed locked")

        try:
            src.execute("SELECT count(*) FROM sqlite_master").fetchone()  # respects the timeout, backup() does not
            src.backup(mem, pages=2000, progress=tick, sleep=0.1)
            data = mem.serialize()
        finally:
            mem.close()
            src.close()
        after = os.stat(path)
        if "immutable" not in mode or (
                (before.st_size, before.st_mtime_ns) == (after.st_size, after.st_mtime_ns)
                and not any(os.path.exists(path + side) for side in SQLITE_SIDE)):
            return data
    raise sqlite3.OperationalError("database kept changing")


def left_out(rel: str, name: str) -> bool:
    return rel in SKIP_PATHS or (rel.startswith(TRAY_APP + "/") and not (rel + "/").startswith(TRAY_APP + "/Logs/")) or bool(SKIP_PATH_RE.match(rel)) or \
        (name.lower() in CACHE_DIRS and bool(CACHE_AREA.match(rel))) or \
        (name in INSTALLED_DIRS and rel.startswith("Tools-OpenClaw/"))


def linked_ok(target: str) -> bool:
    """A link is fine when its target is backed up under its own name, or is an installed program."""
    where = Path(target)
    return "node_modules" in where.parts or any(where.is_relative_to(Path(os.path.realpath(r))) for r, _, _ in OPENCLAW_SOURCES)


def walk(root: Path, label: str, notes: dict):
    def on_error(err):
        raise BackupError(f"cannot list a folder in {label}: {type(err).__name__}")

    base = long_path(root)
    for cur, dirs, files in os.walk(base, onerror=on_error):
        rel_dir = label + cur[len(base):].replace("\\", "/")
        keep = []
        for d in sorted(dirs):
            full, rel = os.path.join(cur, d), f"{rel_dir}/{d}"
            if os.path.islink(full) or getattr(os.path, "isjunction", lambda _: False)(full):
                target = os.path.realpath(full).removeprefix(LONG)
                notes["links"][rel] = target
                if not left_out(rel, d) and not linked_ok(target):
                    raise BackupError(f"a linked folder points outside the backup: {private(rel)}")
            elif left_out(rel, d):
                notes["left_out"].append(rel)
            else:
                keep.append(d)
        dirs[:] = keep
        for f in sorted(files):
            if label == TRAY_APP and not f.lower().endswith(TRAY_KEEP):
                notes["program_files"] += 1
                continue
            yield os.path.join(cur, f), f"{rel_dir}/{f}"


def add_bytes(tar: tarfile.TarFile, name: str, data: bytes, mtime: float) -> None:
    info = tarfile.TarInfo(name)
    info.size, info.mtime, info.mode = len(data), int(mtime), 0o600
    tar.addfile(info, io.BytesIO(data))


def read_source(path: str, name: str, notes: dict) -> bytes | None:
    try:
        with open(path, "rb") as fh:
            head = fh.read(16)
            if head != b"SQLite format 3\x00":
                return head + fh.read()
        try:
            data = sqlite_snapshot(path)
            notes["databases"].append(name)
            return data
        except sqlite3.Error as err:
            if not MAY_BE_LOCKED.search(name):
                raise BackupError(f"database could not be copied safely: {private(name)} ({type(err).__name__})") from None
            notes["unreadable"].append(name)
            return None
    except FileNotFoundError:  # removed while running
        notes["vanished"].append(name)
        return None
    except OSError as err:
        if MAY_BE_LOCKED.search(name):
            notes["unreadable"].append(name)
            return None
        raise BackupError(f"file could not be read: {private(name)} ({type(err).__name__})") from None


def build(out: Path, passphrase: bytes, sources, extra: dict[str, bytes], meta: dict) -> dict:
    """Stream everything into one encrypted tar.gz. MANIFEST.json is the last member."""
    notes = {"left_out": [], "links": {}, "databases": [], "unreadable": [], "vanished": [], "not_present": [],
             "program_files": 0}
    hashes: dict[str, str] = {}
    part = Path(f"{out}.part")
    with open(part, "wb") as raw:
        enc = EncryptWriter(raw, passphrase)
        with gzip.GzipFile(filename="", fileobj=enc, mode="wb", compresslevel=6) as gz, \
                tarfile.open(fileobj=gz, mode="w|", format=tarfile.PAX_FORMAT) as tar:
            for root, label, required in sources:
                if not root.is_dir():
                    if required:
                        raise BackupError(f"missing folder: {label}")
                    notes["not_present"].append(label)
                    continue
                for path, name in walk(root, label, notes):
                    if name.endswith(SQLITE_SIDE) and name.rpartition("-")[0] in notes["databases"]:
                        continue  # already inside the database snapshot
                    data = read_source(path, name, notes)
                    if data is None:
                        continue
                    try:
                        mtime = os.stat(path).st_mtime
                    except OSError:
                        mtime = time.time()
                    add_bytes(tar, name, data, mtime)
                    hashes[name] = hashlib.sha256(data).hexdigest()
            for name, data in extra.items():
                add_bytes(tar, name, data, time.time())
                hashes[name] = hashlib.sha256(data).hexdigest()
            manifest = {**meta, "created": dt.datetime.now().astimezone().isoformat(), "files": hashes, **notes}
            add_bytes(tar, "MANIFEST.json", json.dumps(manifest, indent=1).encode(), time.time())
        enc.finish()
    os.replace(part, out)
    Path(f"{out}.sha256").write_text(f"{sha_file(out)}  {out.name}\n", encoding="ascii", newline="\n")
    return manifest


# --- restoring ---
def restore(archive: Path, passphrase: bytes, dest: Path) -> dict:
    """Unpack into a new or empty folder and check every file against the manifest."""
    dest.mkdir(parents=True, exist_ok=True)
    if any(dest.iterdir()):
        raise BackupError("restore folder is not empty")
    side = Path(f"{archive}.sha256").read_text(encoding="ascii").split()
    if not side or side[0] != sha_file(archive):
        raise BackupError("checksum does not match")
    got: dict[str, str] = {}
    manifest = None
    with open(archive, "rb") as raw, \
            gzip.GzipFile(fileobj=io.BufferedReader(DecryptReader(raw, passphrase), CHUNK), mode="rb") as gz, \
            tarfile.open(fileobj=gz, mode="r|") as tar:
        for m in tar:
            parts = m.name.split("/")
            if not m.isreg() or m.name.startswith("/") or "\\" in m.name or ":" in parts[0] or ".." in parts:
                raise BackupError("unsafe entry in archive")
            data = tar.extractfile(m).read()
            if m.name == "MANIFEST.json":
                manifest = json.loads(data)
                continue
            target = long_path(dest / m.name)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as fh:
                fh.write(data)
            got[m.name] = sha_file(target)
    if manifest is None or got != manifest["files"]:
        raise BackupError("restored files do not match the manifest")
    for name in manifest["databases"]:
        con = sqlite3.connect(Path(dest / name).absolute().as_uri() + "?mode=ro&immutable=1", uri=True)
        try:
            if con.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise BackupError(f"restored database is damaged: {private(name)}")
        except sqlite3.OperationalError as err:
            if "no such" not in str(err):  # needs an add-on (for example vector search) that isn't loaded here
                raise BackupError(f"restored database cannot be opened: {private(name)}") from None
        finally:
            con.close()
    return manifest


# --- Hermes safety fixes ---
def git(repo, *args, binary=False, timeout=900):
    run = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, timeout=timeout,
                         env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if run.returncode:
        raise BackupError(f"git {args[0]} failed")
    return run.stdout if binary else run.stdout.decode("utf-8", "replace").strip()


def hermes_payload(repo: Path, work: Path) -> tuple[dict[str, bytes], dict]:
    head, base = git(repo, "rev-parse", "HEAD"), git(repo, "merge-base", "HEAD", "origin/main")
    bundle = work / "fixes.bundle"
    git(repo, "bundle", "create", str(bundle), "HEAD", f"^{base}")
    extra = {
        "hermes-fixes/fixes.bundle": bundle.read_bytes(),
        "hermes-fixes/fixes.patch": git(repo, "diff", "--binary", base, "HEAD", binary=True),
        "hermes-fixes/uncommitted.patch": git(repo, "diff", "--binary", "HEAD", binary=True),
    }
    for name in filter(None, git(repo, "ls-files", "--others", "--exclude-standard", "-z").split("\0")):
        if name.endswith("/"):
            raise BackupError("the Hermes folder holds another repository that this backup doesn't cover")
        with open(long_path(Path(repo, name)), "rb") as fh:
            extra[f"hermes-fixes/untracked/{name}"] = fh.read()
    # Work parked elsewhere in the same repository: other local branches, and stashes as patches.
    if git(repo, "rev-list", "-n", "1", "--branches", "--not", "--remotes=origin", "HEAD"):
        other = work / "other-branches.bundle"
        git(repo, "bundle", "create", str(other), "--branches", "--not", "--remotes=origin")
        git(repo, "bundle", "verify", str(other))
        extra["hermes-fixes/other-branches.bundle"] = other.read_bytes()
    for i, sha in enumerate(git(repo, "stash", "list", "--format=%H").split()):
        extra[f"hermes-fixes/stashes/{i}-{sha[:11]}.patch"] = git(repo, "diff", "--binary", f"{sha}^1", sha, binary=True)
        extra[f"hermes-fixes/stashes/{i}-{sha[:11]}-staged.patch"] = \
            git(repo, "diff", "--binary", f"{sha}^1", f"{sha}^2", binary=True)
        if len(git(repo, "rev-list", "--parents", "-n", "1", sha).split()) > 3:  # untracked files in the stash
            extra[f"hermes-fixes/stashes/{i}-{sha[:11]}-untracked.patch"] = \
                git(repo, "show", "--binary", "--format=", "--root", f"{sha}^3", binary=True)
    return extra, {"head": head, "tree": git(repo, "rev-parse", "HEAD^{tree}"), "base": base,
                   "upstream": HERMES_UPSTREAM}


def check_hermes(folder: Path, manifest: dict, work: Path, upstream: str = "") -> None:
    """Rebuild the fixes in a new repository from the original Hermes plus the restored bundle."""
    repo, bundle = work / "rebuilt", folder / "hermes-fixes/fixes.bundle"
    subprocess.run(["git", "init", "-q", str(repo)], check=True, capture_output=True)
    with open(bundle, "rb") as fh:
        needs = [ln[1:41].decode() for ln in iter(fh.readline, b"\n") if ln.startswith(b"-")]
    git(repo, "fetch", "-q", "--depth=1", upstream or manifest["upstream"], *needs)
    git(repo, "fetch", "-q", str(bundle), "HEAD")
    if git(repo, "rev-parse", "FETCH_HEAD") != manifest["head"] or \
            git(repo, "rev-parse", "FETCH_HEAD^{tree}") != manifest["tree"]:
        raise BackupError("rebuilt Hermes fixes do not match")
    git(repo, "archive", "-o", str(work / "rebuilt.tar"), "FETCH_HEAD")  # fails if any file is missing


# --- Drive, Hub ---
def copy_to_drive(archive: Path, folder: Path) -> Path:
    if not folder.parent.is_dir():
        raise BackupError("Google Drive folder is not available")
    folder.mkdir(exist_ok=True)
    for src in (archive, Path(f"{archive}.sha256")):
        dst = folder / src.name
        if dst.exists():
            raise BackupError("a file with this name is already in Drive")
        tmp = folder / f"{src.name}.partial"
        shutil.copyfile(src, tmp)
        if sha_file(tmp) != sha_file(src):
            raise BackupError("Drive copy does not match")
        os.rename(tmp, dst)
    return folder / archive.name


def in_cloud(name: str, size: int, tries: int = 40, wait: int = 30) -> bool:
    """Ask Google itself, because G: only proves the PC side. Uses the same read-only lookup as estate-drive-copy.sh."""
    exe = HOME / ".composio/composio.exe"
    query = {"q": f"name = '{name}' and trashed = false", "fields": "nextPageToken,id,name,size", "page_size": 10}
    for attempt in range(tries):
        try:
            run = subprocess.run([str(exe), "execute", "GOOGLEDRIVE_LIST_FILES", "--account", "googledrive_varda-flag",
                                  "--data", "-", "--log-level", "None"], input=json.dumps(query), capture_output=True,
                                 text=True, encoding="utf-8", timeout=60, check=True)
            files = json.loads(run.stdout)["data"]["files"]
            if [int(f.get("size", -1)) for f in files if f.get("name") == name] == [size]:
                return True
        except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
            pass
        if attempt < tries - 1:
            time.sleep(wait)
    return False


def daily_module():
    spec = importlib.util.spec_from_file_location("openclaw_daily_backup", DAILY_BACKUP)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def check_in(agent: str, status: str, note: str) -> bool:
    try:
        token = daily_module()._read_credman_token(HUB_CRED)
        if not token:
            raise BackupError("no Hub key")
        body = json.dumps({"agent": agent, "kind": "service", "host": "windows-pc", "status": status,
                           "interval_min": 1440, "note": note}).encode()
        req = urllib.request.Request(HUB_URL, data=body, method="POST", headers={
            "Authorization": f"Bearer {token}", "Content-Type": "application/json", "User-Agent": "weekly-private-backup"})
        with urllib.request.urlopen(req, timeout=20) as res:
            return res.status == 200
    except Exception as err:  # the backup result must not depend on the Hub
        log(f"WARN Hub check-in failed for {agent} ({type(err).__name__})")
        return False


def prune_local(prefix: str, drive: Path) -> None:
    own = re.compile(rf"^{re.escape(prefix)}-[0-9a-f-]*\d{{8}}-\d{{4}}\.tar\.gz\.l308enc$")
    mine = sorted((p for p in LOCAL_OUT.iterdir() if own.match(p.name)), key=lambda p: p.stat().st_mtime)
    for old in mine[:-KEEP_LOCAL]:
        if (drive / old.name).is_file() and (drive / old.name).stat().st_size == old.stat().st_size:
            old.unlink()
            Path(f"{old}.sha256").unlink(missing_ok=True)


def wipe(folder: Path) -> None:
    """Remove this script's own plain-text work folder and prove it is gone."""
    def writable(func, path, _):
        os.chmod(path, 0o700)
        func(path)

    for attempt in range(6):
        try:
            shutil.rmtree(long_path(folder), onerror=writable)
        except OSError:
            pass
        if not folder.exists():
            return
        time.sleep(2 * attempt)
    raise BackupError(f"the test restore could not be removed: {folder.name} in the temp folder")


def sweep() -> None:
    for old in Path(tempfile.gettempdir()).glob("wpb-restore-*"):
        if old.is_dir() and time.time() - old.stat().st_mtime > 6 * 3600:
            wipe(old)


def run_job(job: str, passphrase: bytes, keep_restore: Path | None) -> str:
    stamp = f"{dt.datetime.now():%Y%m%d-%H%M}"
    LOCAL_OUT.mkdir(parents=True, exist_ok=True)
    work = Path(tempfile.mkdtemp(prefix="wpb-restore-"))
    try:
        if job == "openclaw":
            prefix, name, drive = "OpenClaw-Local-full", f"OpenClaw-Local-full-{stamp}", DRIVE_ROOT / "OpenClaw Local"
            sources, extra, meta = OPENCLAW_SOURCES, {}, {}
        else:
            extra, meta = hermes_payload(HERMES_REPO, work)
            prefix, drive, sources = "hermes-fixes", DRIVE_ROOT / "Hermes", []
            name = f"hermes-fixes-{meta['head'][:11]}-{stamp}"
        out = LOCAL_OUT / f"{name}.tar.gz.l308enc"
        man = build(out, passphrase, sources, extra, {"job": job, "key_item": KEY_ITEM, **meta})
        placed = copy_to_drive(out, drive)
        folder = keep_restore / job if keep_restore else work / "restore"
        restored = restore(placed, passphrase, folder)
        if job == "hermes-fixes":
            check_hermes(folder, restored, work)
    finally:
        wipe(work)  # before the wait for Google, so plain text stays on disk as briefly as possible
    if not in_cloud(placed.name, out.stat().st_size):
        raise BackupError("Google has not confirmed the upload")
    prune_local(prefix, drive)
    log(f"PASS {job} {out.name} bytes={out.stat().st_size} files={len(man['files'])} "
        f"databases={len(man['databases'])} links={len(man['links'])} changed_while_running={len(man['vanished'])} "
        f"locked_browser_files={len(man['unreadable'])} not_present={len(man['not_present'])} restored=ok drive=ok")
    return f"weekly copy checked, {len(man['unreadable'])} locked browser files left out" if man["unreadable"] \
        else "weekly copy checked"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--job", choices=("openclaw", "hermes-fixes", "all"), default="all")
    ap.add_argument("--keep-restore", type=Path, help="keep the test restore here (new or empty folder)")
    ap.add_argument("--restore", type=Path, metavar="ARCHIVE", help="only restore this archive into --out")
    ap.add_argument("--out", type=Path)
    ap.add_argument("--check-in", nargs=3, metavar=("AGENT", "STATUS", "NOTE"), help="only send one Hub check-in")
    args = ap.parse_args()
    if args.check_in:
        return 0 if check_in(*args.check_in) else 1
    if args.restore and not args.out:
        ap.error("--restore needs --out")
    if os.name == "nt":  # stay behind everything else on the PC
        import ctypes
        ctypes.windll.kernel32.SetPriorityClass(ctypes.windll.kernel32.GetCurrentProcess(), 0x4000)
    failed = 0
    if not args.restore:
        try:
            sweep()
        except (OSError, BackupError) as err:
            log(f"WARN old test restore not removed ({err})")
    jobs = ("openclaw", "hermes-fixes") if args.job == "all" else (args.job,)
    try:
        passphrase, _ = daily_module().load_l308_passphrase(item=KEY_ITEM)
    except Exception as err:
        log(f"FAIL key could not be read from 1Password ({type(err).__name__})")
        if not args.restore:
            for job in jobs:
                check_in(f"backup-{job}", "fail", "weekly copy failed")
        return 1
    if args.restore:
        restore(args.restore, passphrase, args.out)
        log(f"RESTORED {args.restore.name}")
        return 0
    for job in jobs:
        try:
            check_in(f"backup-{job}", "ok", run_job(job, passphrase, args.keep_restore))
        except Exception as err:
            failed = 1
            log(f"FAIL {job}: {err if isinstance(err, BackupError) else type(err).__name__}")
            check_in(f"backup-{job}", "fail", "weekly copy failed")
    return failed


if __name__ == "__main__":
    sys.exit(main())
