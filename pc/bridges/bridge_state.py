"""SQLite WAL durable state store for Notion <-> Paperclip / Crosswalk bridges.

Replaces fragile whole-file JSON checkpoints with atomic per-page_id state
transitions so concurrent callers never double-admit or clobber checkpoints.
"""
from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

MAX_RETRY_ATTEMPTS = 5
TERMINAL_STAGES = frozenset({"done", "wake_verified", "quarantined", "skipped_legacy"})

_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS dispatch_state (
    page_id TEXT PRIMARY KEY,
    stage TEXT NOT NULL,
    route TEXT,
    paperclip_issue_id TEXT,
    paperclip_identifier TEXT,
    crosswalk_task_id TEXT,  -- UNUSED since Crosswalk retired (Dec 2026); kept to avoid a schema migration
    source_reference TEXT,
    task_url TEXT,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


def _utc_now_iso(now_utc: datetime | None = None) -> str:
    dt = now_utc or datetime.now(timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def compute_backoff_until(attempt_count: int, now_utc: datetime | None = None, *, min_delay_sec: float = 0.0) -> str:
    dt = now_utc or datetime.now(timezone.utc)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    delay = max(min_delay_sec, min(1800.0, 30.0 * (2 ** max(0, attempt_count - 1))))
    return (dt + timedelta(seconds=delay)).strftime("%Y-%m-%dT%H:%M:%SZ")


def open_db(db_path: Path, legacy_json_path: Path | None = None) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path), timeout=10.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.executescript(_SCHEMA_SQL)

    if legacy_json_path is not None and legacy_json_path.is_file():
        migrated = conn.execute("SELECT value FROM meta WHERE key='legacy_json_migrated'").fetchone()
        if migrated is None:
            try:
                raw = json.loads(legacy_json_path.read_text(encoding="utf-8"))
                dispatched = raw.get("dispatched") if isinstance(raw, dict) else None
                if isinstance(dispatched, dict):
                    conn.execute("BEGIN IMMEDIATE")
                    for pid, info in dispatched.items():
                        if not isinstance(pid, str) or not pid.strip() or not isinstance(info, dict):
                            continue
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO dispatch_state
                                (page_id, stage, route, source_reference, updated_at)
                            VALUES (?, 'done', ?, ?, ?)
                            """,
                            (
                                pid.strip(),
                                str(info.get("route") or ""),
                                str(info.get("ref") or ""),
                                str(info.get("at") or _utc_now_iso()),
                            ),
                        )
                    conn.execute(
                        "INSERT OR REPLACE INTO meta(key, value) VALUES ('legacy_json_migrated', ?)",
                        (_utc_now_iso(),),
                    )
                    conn.execute("COMMIT")
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
    return conn


def open_db_ro(db_path: Path) -> sqlite3.Connection | None:
    """Open bridge state SQLite DB strictly read-only (?mode=ro + busy_timeout=5000).

    Returns None if db_path does not exist yet so --dry-run never creates or mutates SQLite files.
    """
    if not db_path.is_file():
        return None
    conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5.0, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def seed_skipped_legacy(
    conn: sqlite3.Connection,
    page_ids: list[str],
    *,
    note: str = "legacy_pre_cutover_skipped",
    now_utc: datetime | None = None,
) -> int:
    """Idempotently pre-seed pre-cutover Notion page IDs as skipped_legacy."""
    now_iso = _utc_now_iso(now_utc)
    inserted = 0
    conn.execute("BEGIN IMMEDIATE")
    try:
        for pid in page_ids:
            clean = str(pid or "").strip()
            if not clean:
                continue
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO dispatch_state
                    (page_id, stage, route, last_error, updated_at)
                VALUES (?, 'skipped_legacy', 'legacy_skip', ?, ?)
                """,
                (clean, note[:500], now_iso),
            )
            inserted += int(cur.rowcount or 0)
        conn.execute("COMMIT")
        return inserted
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise


def get_page_state(conn: sqlite3.Connection, page_id: str) -> dict[str, Any] | None:
    row = conn.execute("SELECT * FROM dispatch_state WHERE page_id = ?", (page_id,)).fetchone()
    return dict(row) if row is not None else None


def claim_page(conn: sqlite3.Connection, page_id: str, now_utc: datetime | None = None) -> tuple[bool, dict[str, Any] | None, str | None]:
    """Atomically claim a Notion page_id for dispatch or recovery.

    Returns (claimed, row_dict, skip_reason).
    """
    now_dt = now_utc or datetime.now(timezone.utc)
    if now_dt.tzinfo is None:
        now_dt = now_dt.replace(tzinfo=timezone.utc)
    now_iso = _utc_now_iso(now_dt)

    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT * FROM dispatch_state WHERE page_id = ?", (page_id,)).fetchone()
        if row is not None:
            d = dict(row)
            stage = d.get("stage") or ""
            if stage in ("done", "wake_verified"):
                conn.execute("ROLLBACK")
                return False, d, "already_in_state"
            if stage == "skipped_legacy":
                conn.execute("ROLLBACK")
                return False, d, "skipped_legacy"
            if stage == "quarantined":
                conn.execute("ROLLBACK")
                return False, d, "quarantined"
            if stage == "claiming":
                updated = _parse_iso(d.get("updated_at"))
                if updated is not None and (now_dt - updated).total_seconds() < 300:
                    conn.execute("ROLLBACK")
                    return False, d, "claim_in_flight"
            next_at = _parse_iso(d.get("next_attempt_at"))
            if next_at is not None and now_dt < next_at:
                conn.execute("ROLLBACK")
                return False, d, "retry_cooldown"
            if stage not in ("created", "queued_pending", "pending_reconcile", "notion_linked"):
                conn.execute(
                    "UPDATE dispatch_state SET stage = 'claiming', updated_at = ? WHERE page_id = ?",
                    (now_iso, page_id),
                )
            else:
                conn.execute(
                    "UPDATE dispatch_state SET updated_at = ? WHERE page_id = ?",
                    (now_iso, page_id),
                )
            updated_row = dict(conn.execute("SELECT * FROM dispatch_state WHERE page_id = ?", (page_id,)).fetchone())
            conn.execute("COMMIT")
            return True, updated_row, None

        conn.execute(
            """
            INSERT INTO dispatch_state (page_id, stage, attempt_count, updated_at)
            VALUES (?, 'claiming', 0, ?)
            """,
            (page_id, now_iso),
        )
        created_row = dict(conn.execute("SELECT * FROM dispatch_state WHERE page_id = ?", (page_id,)).fetchone())
        conn.execute("COMMIT")
        return True, created_row, None
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise


def update_stage(
    conn: sqlite3.Connection,
    page_id: str,
    *,
    stage: str,
    now_utc: datetime | None = None,
    **fields: Any,
) -> dict[str, Any]:
    now_iso = _utc_now_iso(now_utc)
    allowed = {
        "route",
        "paperclip_issue_id",
        "paperclip_identifier",
        "crosswalk_task_id",
        "source_reference",
        "task_url",
        "attempt_count",
        "next_attempt_at",
        "last_error",
    }
    sets = ["stage = ?", "updated_at = ?"]
    vals: list[Any] = [stage, now_iso]
    for k, v in fields.items():
        if k in allowed:
            sets.append(f"{k} = ?")
            vals.append(v)
    vals.append(page_id)

    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(f"UPDATE dispatch_state SET {', '.join(sets)} WHERE page_id = ?", vals)
        row = conn.execute("SELECT * FROM dispatch_state WHERE page_id = ?", (page_id,)).fetchone()
        conn.execute("COMMIT")
        return dict(row) if row is not None else {"page_id": page_id, "stage": stage}
    except Exception:
        try:
            conn.execute("ROLLBACK")
        except sqlite3.Error:
            pass
        raise


def record_retry_or_quarantine(
    conn: sqlite3.Connection,
    page_id: str,
    *,
    fallback_stage: str,
    error: str,
    now_utc: datetime | None = None,
    min_delay_sec: float = 0.0,
    max_attempts: int = MAX_RETRY_ATTEMPTS,
) -> dict[str, Any]:
    now_dt = now_utc or datetime.now(timezone.utc)
    if now_dt.tzinfo is None:
        now_dt = now_dt.replace(tzinfo=timezone.utc)
    cur = get_page_state(conn, page_id) or {}
    attempts = int(cur.get("attempt_count") or 0) + 1
    if attempts >= max_attempts:
        return update_stage(
            conn,
            page_id,
            stage="quarantined",
            attempt_count=attempts,
            next_attempt_at=None,
            last_error=error[:500],
            now_utc=now_dt,
        )
    return update_stage(
        conn,
        page_id,
        stage=fallback_stage,
        attempt_count=attempts,
        next_attempt_at=compute_backoff_until(attempts, now_dt, min_delay_sec=min_delay_sec),
        last_error=error[:500],
        now_utc=now_dt,
    )
