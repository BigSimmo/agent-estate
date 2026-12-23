"""Shared pure-stdlib helpers for ops-learning Wave 0/1/2 scripts.

Hard rule: ZERO top-level imports of torch, transformers, onnxruntime, sklearn,
or numpy so every script compiles and runs stdlib self-tests cleanly on Josh's PC.
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple, TypeVar

T = TypeVar("T")

GPU_TIER_CASCADE: Tuple[str, ...] = ("A100", "H100", "G4", "L4", "T4")
MAX_PER_TIER = 2
MAX_TOTAL_SESSIONS = 5
BACKOFF_SCHEDULE_SEC: Tuple[int, ...] = (30, 60, 120)
MAX_BACKOFF_TOTAL_SEC = 1200  # 20 min
CHECKPOINT_INTERVAL_SEC = 300  # <= 5 min


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_iso_ts(value: Any) -> Optional[datetime]:
    if not value or not isinstance(value, str):
        return None
    s = value.strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def read_json(path: Path, default: Any = None) -> Any:
    if not path.exists():
        return default
    with path.open("r", encoding="utf-8") as fh:
        return json.load(fh)


def read_jsonl(path: Path) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    if not path.exists():
        return rows
    with path.open("r", encoding="utf-8") as fh:
        for line_no, raw in enumerate(fh, 1):
            line = raw.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Malformed JSONL at {path}:{line_no}: {exc}") from exc
            if isinstance(obj, dict):
                rows.append(obj)
    return rows


def write_text_utf8_nobom(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8", newline="\n") as fh:
        fh.write(content)
    os.replace(tmp, path)


def write_json(path: Path, obj: Any, indent: int = 2) -> None:
    write_text_utf8_nobom(path, json.dumps(obj, indent=indent, ensure_ascii=False, sort_keys=False) + "\n")


def write_jsonl(path: Path, rows: Iterable[Dict[str, Any]]) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    count = 0
    with tmp.open("w", encoding="utf-8", newline="\n") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            count += 1
    os.replace(tmp, path)
    return count


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def write_sha256_manifest(out_dir: Path, manifest_name: str = "sha256_manifest.json") -> Path:
    entries: List[Dict[str, Any]] = []
    for p in sorted(out_dir.rglob("*")):
        if not p.is_file() or p.name == manifest_name or p.name.endswith(".tmp"):
            continue
        rel = p.relative_to(out_dir).as_posix()
        entries.append({
            "path": rel,
            "bytes": p.stat().st_size,
            "sha256": sha256_file(p),
        })
    manifest = {
        "generated_at": utc_now_iso(),
        "root": out_dir.name,
        "file_count": len(entries),
        "total_bytes": sum(e["bytes"] for e in entries),
        "files": entries,
    }
    target = out_dir / manifest_name
    write_json(target, manifest)
    return target


def load_checkpoint(ckpt_path: Path) -> Optional[Dict[str, Any]]:
    if not ckpt_path.exists():
        return None
    try:
        return read_json(ckpt_path)
    except Exception:
        return None


def save_checkpoint(ckpt_path: Path, payload: Dict[str, Any]) -> None:
    payload = dict(payload)
    payload["saved_at"] = utc_now_iso()
    write_json(ckpt_path, payload)


class CheckpointTimer:
    """Tracks <= 5 min checkpoint cadence during long Colab GPU runs."""

    def __init__(self, interval_sec: int = CHECKPOINT_INTERVAL_SEC) -> None:
        self.interval_sec = max(10, int(interval_sec))
        self.last_saved = time.monotonic()

    def due(self) -> bool:
        return (time.monotonic() - self.last_saved) >= self.interval_sec

    def mark(self) -> None:
        self.last_saved = time.monotonic()


def capture_nvidia_smi() -> Dict[str, Any]:
    """Capture nvidia-smi text and parsed VRAM/model on Colab GPU VM."""
    try:
        raw = subprocess.check_output(
            ["nvidia-smi"], stderr=subprocess.STDOUT, text=True, timeout=20
        )
        csv = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free,driver_version",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.STDOUT,
            text=True,
            timeout=20,
        ).strip()
        first = csv.splitlines()[0] if csv else ""
        parts = [p.strip() for p in first.split(",")]
        return {
            "available": True,
            "gpu_model": parts[0] if len(parts) > 0 else "unknown",
            "vram_total_mb": int(float(parts[1])) if len(parts) > 1 else 0,
            "vram_free_mb": int(float(parts[2])) if len(parts) > 2 else 0,
            "driver_version": parts[3] if len(parts) > 3 else "unknown",
            "nvidia_smi_raw": raw,
        }
    except Exception as exc:
        return {
            "available": False,
            "gpu_model": "none",
            "vram_total_mb": 0,
            "vram_free_mb": 0,
            "driver_version": "none",
            "nvidia_smi_raw": "",
            "error": str(exc),
        }


def require_cuda_gpu(allow_cpu_fallback: bool = False) -> Dict[str, Any]:
    """Fail closed if CUDA GPU is absent (enforces allow_cpu_fallback=False)."""
    smi = capture_nvidia_smi()
    if not smi["available"] or smi["vram_total_mb"] <= 0:
        if allow_cpu_fallback:
            return smi
        raise RuntimeError(
            "CUDA GPU required (allow_cpu_fallback=False), but nvidia-smi reported no GPU: "
            + smi.get("error", "empty output")
        )
    # Also verify torch sees CUDA when running inside Colab
    import torch  # local import: Colab runtime only

    if not torch.cuda.is_available():
        if allow_cpu_fallback:
            return smi
        raise RuntimeError("nvidia-smi present, but torch.cuda.is_available() is False.")
    props = torch.cuda.get_device_properties(0)
    smi["torch_device_name"] = props.name
    smi["torch_vram_gb"] = round(props.total_memory / (1024 ** 3), 2)
    smi["torch_cuda_version"] = torch.version.cuda
    return smi


def run_with_oom_halving(
    fn: Callable[[int], T],
    initial_batch_size: int,
    min_batch_size: int = 1,
    on_oom: Optional[Callable[[int, int, Exception], None]] = None,
) -> Tuple[T, int]:
    """Run fn(batch_size), halving batch_size on CUDA OOM down to min_batch_size."""
    bs = max(min_batch_size, int(initial_batch_size))
    while True:
        try:
            return fn(bs), bs
        except RuntimeError as exc:
            msg = str(exc).lower()
            is_oom = ("out of memory" in msg) or ("cublas_status_alloc_failed" in msg)
            if not is_oom or bs <= min_batch_size:
                raise
            next_bs = max(min_batch_size, bs // 2)
            if on_oom:
                on_oom(bs, next_bs, exc)
            try:
                import torch  # Colab only

                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass
            bs = next_bs


def retry_with_jittered_backoff(
    fn: Callable[[], T],
    retryable_substrings: Sequence[str] = (
        "CapacityLimitError",
        "412",
        "429",
        "503",
        "ResourceExhausted",
    ),
    schedule_sec: Sequence[int] = BACKOFF_SCHEDULE_SEC,
    max_total_sec: int = MAX_BACKOFF_TOTAL_SEC,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> T:
    """Retry transient capacity/rate errors with 30s -> 60s -> 120s jittered backoff."""
    elapsed = 0.0
    attempt = 0
    rng = random.Random(20261223)
    while True:
        try:
            return fn()
        except Exception as exc:
            text = f"{type(exc).__name__}: {exc}"
            if not any(tok.lower() in text.lower() for tok in retryable_substrings):
                raise
            base = schedule_sec[min(attempt, len(schedule_sec) - 1)]
            wait = base * rng.uniform(0.85, 1.15)
            if elapsed + wait > max_total_sec:
                raise RuntimeError(
                    f"Backoff budget ({max_total_sec}s) exhausted after {attempt + 1} retries: {text}"
                ) from exc
            print(f"[backoff] attempt={attempt + 1} wait={wait:.1f}s err={text[:160]}", file=sys.stderr)
            sleep_fn(wait)
            elapsed += wait
            attempt += 1


def build_gpu_receipt(
    task_id: str,
    session_name: str,
    gpu_info: Dict[str, Any],
    started_at: str,
    t0_mono: float,
    cu_start: Optional[float] = None,
    cu_end: Optional[float] = None,
    notes: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    elapsed = round(time.monotonic() - t0_mono, 2)
    cu_delta = None
    if cu_start is not None and cu_end is not None:
        cu_delta = round(cu_start - cu_end, 4)
    return {
        "task_id": task_id,
        "session_name": session_name,
        "gpu_model": gpu_info.get("gpu_model", "unknown"),
        "torch_device_name": gpu_info.get("torch_device_name", gpu_info.get("gpu_model", "unknown")),
        "vram_total_mb": gpu_info.get("vram_total_mb", 0),
        "torch_vram_gb": gpu_info.get("torch_vram_gb", 0.0),
        "driver_version": gpu_info.get("driver_version", "unknown"),
        "torch_cuda_version": gpu_info.get("torch_cuda_version"),
        "started_at": started_at,
        "finished_at": utc_now_iso(),
        "elapsed_sec": elapsed,
        "cu_start": cu_start,
        "cu_end": cu_end,
        "cu_delta": cu_delta,
        "nvidia_smi_raw": gpu_info.get("nvidia_smi_raw", ""),
        "notes": notes or {},
    }


def first_present(obj: Dict[str, Any], keys: Sequence[str], default: Any = None) -> Any:
    for k in keys:
        if k in obj and obj[k] is not None and obj[k] != "":
            return obj[k]
    return default


def coerce_str(val: Any, max_len: int = 1500) -> str:
    if val is None:
        return ""
    if isinstance(val, (list, dict)):
        text = json.dumps(val, ensure_ascii=False)
    else:
        text = str(val)
    return text.strip()[:max_len]


def percentile(values: Sequence[float], q: float) -> float:
    """Pure-stdlib linear-interpolated percentile (q in [0, 100])."""
    if not values:
        return 0.0
    xs = sorted(values)
    if len(xs) == 1:
        return float(xs[0])
    pos = (q / 100.0) * (len(xs) - 1)
    lo = int(pos)
    hi = min(lo + 1, len(xs) - 1)
    frac = pos - lo
    return float(xs[lo] * (1.0 - frac) + xs[hi] * frac)


def wilson_ci(successes: int, total: int, z: float = 1.959963984540054) -> Tuple[float, float]:
    """Wilson score 95% confidence interval for a binomial proportion."""
    if total <= 0:
        return (0.0, 1.0)
    p = successes / total
    denom = 1.0 + (z * z) / total
    center = (p + (z * z) / (2.0 * total)) / denom
    half = (z * ((p * (1.0 - p) + (z * z) / (4.0 * total)) / total) ** 0.5) / denom
    return (round(max(0.0, center - half), 5), round(min(1.0, center + half), 5))
