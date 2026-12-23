"""Zero-dependency hot-reload reader for Josh's unified filter switches (filter-switches.json).

Reads JOSH_FILTER_SWITCHES_PATH first, then caller default_path, then ~/.config/josh-filters/switches.json.
Caches by (path, mtime_ns, size, ino) with a 250 ms stat refresh so toggling takes effect live with zero restarts.
A missing or malformed file means DEFAULT_SWITCHES (the shared table, decided 23 Dec 2026 for ai-rules 823,
agent-estate 433 and clinical-rag-mcp 65). There is no separate fail-closed set.
Hard lines: mail_wa_health_draft_only and outbound_secret_filter always read true, whatever the file says. They change
only in code, with Josh's own words. Same table as filter-switches.mjs.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Dict, Optional, Tuple

DEFAULT_SWITCHES: Dict[str, bool] = {
    # Josh #12 (23 Dec 2026): Paperclip has no filter. Public and external route secret guards stay on through
    # outbound_secret_filter.
    "paperclip_privacy_filter": False,
    "paperclip_secret_filter": False,
    "paperclip_upload_scan": False,
    "memory_auto_capture": True,
    "memory_patient_filter": True,
    "documents_cloud_privacy_gate": True,
    "documents_unlabelled_strict": False,
    "documents_colab_filter": False,
    "mail_wa_health_draft_only": True,
    "outbound_secret_filter": True,
}

HARDLINE_SWITCHES = (
    "mail_wa_health_draft_only",
    "outbound_secret_filter",
)


def is_hardline_switch(name: str) -> bool:
    return name in HARDLINE_SWITCHES


def _with_hard_lines(values: Dict[str, bool]) -> Dict[str, bool]:
    out = dict(values)
    for name in HARDLINE_SWITCHES:
        out[name] = True
    return out

DEFAULT_SWITCHES_PATH = Path.home() / ".config" / "josh-filters" / "switches.json"
_STAT_REFRESH_S = 0.25
_CACHE: Dict[str, Tuple[float, Optional[Tuple[int, int, int]], Dict[str, bool]]] = {}


def resolve_switches_path(default_path: Optional[Path | str] = None) -> Path:
    env_path = os.environ.get("JOSH_FILTER_SWITCHES_PATH", "").strip()
    if env_path:
        return Path(env_path)
    if default_path is not None:
        return Path(default_path)
    return DEFAULT_SWITCHES_PATH


def clear_cache() -> None:
    _CACHE.clear()


def has_switches_file(default_path: Optional[Path | str] = None) -> bool:
    try:
        return resolve_switches_path(default_path).is_file()
    except OSError:
        return False


def read_switches(default_path: Optional[Path | str] = None) -> Dict[str, bool]:
    path = resolve_switches_path(default_path)
    key = str(path)
    now = time.monotonic()
    cached = _CACHE.get(key)
    if cached is not None and (now - cached[0]) < _STAT_REFRESH_S:
        return dict(cached[2])

    try:
        st = path.stat()
    except OSError:
        fallback = _with_hard_lines(DEFAULT_SWITCHES)
        _CACHE[key] = (now, None, fallback)
        return dict(fallback)

    sig = (st.st_mtime_ns, st.st_size, st.st_ino)
    if cached is not None and cached[1] == sig:
        _CACHE[key] = (now, sig, cached[2])
        return dict(cached[2])

    try:
        raw = path.read_text(encoding="utf-8").removeprefix("\ufeff")
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            fallback = _with_hard_lines(DEFAULT_SWITCHES)
            _CACHE[key] = (now, sig, fallback)
            return dict(fallback)
        merged = dict(DEFAULT_SWITCHES)
        for k, v in parsed.items():
            if k in DEFAULT_SWITCHES and isinstance(v, bool):
                merged[k] = v
        merged = _with_hard_lines(merged)
        _CACHE[key] = (now, sig, merged)
        return dict(merged)
    except Exception:
        fallback = _with_hard_lines(DEFAULT_SWITCHES)
        _CACHE[key] = (now, None, fallback)
        return dict(fallback)


def is_filter_enabled(name: str, default_path: Optional[Path | str] = None) -> bool:
    if is_hardline_switch(name):
        return True
    switches = read_switches(default_path)
    if name in switches:
        return bool(switches[name])
    return bool(DEFAULT_SWITCHES.get(name, False))
