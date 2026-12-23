"""Zero-dependency hot-reload reader for Josh's unified filter switches (filter-switches.json).

Reads JOSH_FILTER_SWITCHES_PATH first, then caller default_path, then ~/.config/josh-filters/switches.json.
Caches by (path, mtime_ns, size, ino) with <=1s stat refresh so toggling takes effect live with zero restarts.
Falls back safely to DEFAULT_SWITCHES if the file is missing or malformed.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import time
from typing import Dict, Optional, Tuple

DEFAULT_SWITCHES: Dict[str, bool] = {
    "paperclip_privacy_filter": True,
    "paperclip_secret_filter": True,
    "paperclip_upload_scan": True,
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
        fallback = dict(DEFAULT_SWITCHES)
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
            fallback = dict(DEFAULT_SWITCHES)
            _CACHE[key] = (now, sig, fallback)
            return dict(fallback)
        merged = dict(DEFAULT_SWITCHES)
        for k, v in parsed.items():
            if k in DEFAULT_SWITCHES and isinstance(v, bool):
                merged[k] = v
        _CACHE[key] = (now, sig, merged)
        return dict(merged)
    except Exception:
        fallback = dict(DEFAULT_SWITCHES)
        _CACHE[key] = (now, None, fallback)
        return dict(fallback)


def is_filter_enabled(name: str, default_path: Optional[Path | str] = None) -> bool:
    switches = read_switches(default_path)
    if name in switches:
        return bool(switches[name])
    return bool(DEFAULT_SWITCHES.get(name, False))
