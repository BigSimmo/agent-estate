"""Made-up data only: no network, Drive, 1Password or Hub."""
import importlib.util
import sqlite3
import subprocess
from pathlib import Path

import pytest

spec = importlib.util.spec_from_file_location("wpb", Path(__file__).with_name("weekly_private_backup.py"))
wpb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wpb)
KEY = b"made-up passphrase"


@pytest.fixture
def made(tmp_path):
    src = tmp_path / "src"
    for name, data in {"workspace/skills/a.md": b"skill", "keys/k.key": b"\x00\x01", "tmp/junk": b"x",
                       "extensions/x/node_modules/y/cache/c.js": b"add-on", "big.bin": b"z" * (wpb.CHUNK * 2 + 7)}.items():
        p = src / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    con = sqlite3.connect(src / "chats.sqlite")
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("create table t(x)")
    con.execute("insert into t values('hello')")
    con.commit()
    out = tmp_path / "o.tar.gz.l308enc"
    man = wpb.build(out, KEY, [(src, "openclaw", True)], {}, {"job": "openclaw"})
    yield tmp_path, src, out, man
    con.close()


def test_round_trip_with_open_database(made):
    tmp, _, out, man = made
    back = wpb.restore(out, KEY, tmp / "back")
    assert back["files"] == man["files"]
    assert set(man["files"]) == {"openclaw/workspace/skills/a.md", "openclaw/keys/k.key", "openclaw/big.bin",
                                 "openclaw/extensions/x/node_modules/y/cache/c.js",
                                 "openclaw/chats.sqlite"}
    assert man["left_out"] == ["openclaw/tmp"]
    assert sqlite3.connect(tmp / "back/openclaw/chats.sqlite").execute("select x from t").fetchone() == ("hello",)
    assert b"skill" not in out.read_bytes()


def test_wrong_key_damage_and_used_folder_are_refused(made):
    tmp, _, out, _ = made
    with pytest.raises(Exception):
        wpb.restore(out, b"wrong", tmp / "r1")
    (tmp / "r2").mkdir()
    (tmp / "r2/mine").write_text("keep")
    with pytest.raises(wpb.BackupError):
        wpb.restore(out, KEY, tmp / "r2")
    raw = bytearray(out.read_bytes())
    raw[-3] ^= 1
    out.write_bytes(raw)
    with pytest.raises(wpb.BackupError, match="checksum"):
        wpb.restore(out, KEY, tmp / "r3")


def test_missing_folder_or_unreadable_file_fails_loudly(made, monkeypatch):
    tmp, src, _, _ = made
    with pytest.raises(wpb.BackupError, match="missing folder"):
        wpb.build(tmp / "x", KEY, [(tmp / "nope", "openclaw", True)], {}, {})
    real = open

    def locked(path, *a, **k):
        if str(path).endswith("k.key"):
            raise PermissionError
        return real(path, *a, **k)

    monkeypatch.setattr("builtins.open", locked)
    with pytest.raises(wpb.BackupError, match="could not be read"):
        wpb.build(tmp / "y", KEY, [(src, "openclaw", True)], {}, {})
    assert not (tmp / "y").exists()
    man = wpb.build(tmp / "z", KEY, [(src, "openclaw-windows-browser/browser/b/user-data", True)], {}, {})
    assert man["unreadable"] == ["openclaw-windows-browser/browser/b/user-data/keys/k.key"]


def test_drive_copy_never_overwrites(made):
    tmp, _, out, _ = made
    (tmp / "drive").mkdir()
    assert wpb.copy_to_drive(out, tmp / "drive/OpenClaw Local").read_bytes() == out.read_bytes()
    with pytest.raises(wpb.BackupError, match="already"):
        wpb.copy_to_drive(out, tmp / "drive/OpenClaw Local")


def test_prune_keeps_newest_and_anything_not_in_drive(tmp_path, monkeypatch):
    local, drive = tmp_path / "l", tmp_path / "d"
    local.mkdir(), drive.mkdir()
    monkeypatch.setattr(wpb, "LOCAL_OUT", local)
    names = [f"OpenClaw-Local-full-2027010{i}-0615.tar.gz.l308enc" for i in range(1, 8)]
    for i, n in enumerate(names):
        (local / n).write_bytes(b"x")
        wpb.os.utime(local / n, (i, i))
        if i != 0:
            (drive / n).write_bytes(b"x")
    (local / "someone-else.zip").write_bytes(b"x")
    wpb.prune_local("OpenClaw-Local-full", drive)
    assert {p.name for p in local.iterdir()} == {names[0], *names[3:], "someone-else.zip"}


def test_hermes_fixes_rebuild_from_upstream(tmp_path):
    def g(repo, *a):
        return subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid", *a],
                              check=True, capture_output=True, text=True).stdout.strip()
    up, mine = tmp_path / "up", tmp_path / "mine"
    up.mkdir()
    g(up, "init", "-q", "-b", "main")
    (up / "a").write_text("one\n")
    g(up, "add", "a")
    g(up, "commit", "-qm", "base")
    g(up, "config", "uploadpack.allowAnySHA1InWant", "true")
    subprocess.run(["git", "clone", "-q", str(up), str(mine)], check=True)
    (mine / "a").write_text("one\nfix\n")
    g(mine, "commit", "-qam", "fix")
    (mine / "a").write_text("stashed idea\n")
    g(mine, "stash")
    g(mine, "branch", "idea")
    g(mine, "checkout", "-q", "idea")
    g(mine, "commit", "-q", "--allow-empty", "-m", "side work")
    g(mine, "checkout", "-q", "main")
    (mine / "loose.txt").write_text("not saved yet")
    work = tmp_path / "w"
    work.mkdir()
    extra, meta = wpb.hermes_payload(mine, work)
    assert extra["hermes-fixes/untracked/loose.txt"] == b"not saved yet"
    assert "hermes-fixes/other-branches.bundle" in extra
    assert any(b"stashed idea" in v for k, v in extra.items() if "/stashes/" in k)
    out = tmp_path / "h.enc"
    wpb.build(out, KEY, [], extra, meta)
    man = wpb.restore(out, KEY, tmp_path / "back")
    wpb.check_hermes(tmp_path / "back", man, work, f"file://{up}")
    assert (tmp_path / "w/rebuilt.tar").stat().st_size


def test_only_caches_and_installs_are_left_out():
    b = "openclaw-windows-browser"
    assert wpb.left_out(f"{b}/browser/visible/user-data/Default/Code Cache", "Code Cache")
    assert wpb.left_out("Tools-OpenClaw/BrowserNode/node_modules", "node_modules")
    assert not wpb.left_out(f"{b}/extensions/x/node_modules/y/cache", "cache")
    assert not wpb.left_out(f"{b}/extensions/x/node_modules", "node_modules")


def test_side_files_are_kept_unless_the_database_was_copied(tmp_path):
    src = tmp_path / "s"
    (src / "day").mkdir(parents=True)
    for n in ("day-journal", "enc.db", "enc.db-wal"):
        (src / n).write_bytes(b"not sqlite")
    man = wpb.build(tmp_path / "o", KEY, [(src, "openclaw", True)], {}, {})
    assert set(man["files"]) == {"openclaw/day-journal", "openclaw/enc.db", "openclaw/enc.db-wal"}


def test_locked_database_gives_up(tmp_path):
    db = tmp_path / "l.db"
    con = sqlite3.connect(db, isolation_level=None)
    con.execute("create table t(x)")
    con.execute("PRAGMA locking_mode=EXCLUSIVE")
    con.execute("BEGIN EXCLUSIVE")
    con.execute("insert into t values(1)")
    with pytest.raises(sqlite3.Error):
        wpb.sqlite_snapshot(str(db), wait=1, limit=2)
    con.close()


def test_closed_database_leaves_no_side_files(tmp_path):
    db = tmp_path / "c.db"
    con = sqlite3.connect(db)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("create table t(x)")
    con.commit()
    con.close()
    assert wpb.sqlite_snapshot(str(db))
    assert [p.name for p in tmp_path.iterdir()] == ["c.db"]


def test_link_outside_the_backup_fails_and_wipe_is_proved(tmp_path, monkeypatch):
    src, away = tmp_path / "s", tmp_path / "away"
    src.mkdir(), away.mkdir()
    (src / "skills").symlink_to(away, target_is_directory=True)
    with pytest.raises(wpb.BackupError, match="outside"):
        wpb.build(tmp_path / "o", KEY, [(src, "openclaw", True)], {}, {})
    wpb.wipe(src)
    assert not src.exists() and away.exists()
    monkeypatch.setattr(wpb.shutil, "rmtree", lambda *a, **k: None)
    monkeypatch.setattr(wpb.time, "sleep", lambda _: None)
    with pytest.raises(wpb.BackupError, match="could not be removed"):
        wpb.wipe(away)


def test_tray_program_is_left_out_but_its_records_are_kept(tmp_path):
    src = tmp_path / "t"
    for n in ("app.dll", "last-chat-state.json", "Logs/2027/d.jsonl", "Workers/w.json"):
        (src / n).parent.mkdir(parents=True, exist_ok=True)
        (src / n).write_bytes(b"x")
    man = wpb.build(tmp_path / "o", KEY, [(src, wpb.TRAY_APP, False)], {}, {})
    assert set(man["files"]) == {"OpenClawTray/last-chat-state.json", "OpenClawTray/Logs/2027/d.jsonl"}
    assert man["program_files"] == 1
