"""Task #31 — Canonical causal trace schema & sliding-window feature extractor.

Pure stdlib — shared identically between Colab GPU training (`train_loop_guard_colab.py`)
and offline CLI scoring (`loop_guard.py`) to guarantee zero train/serve skew.

Strictly causal: the feature vector at tick `t_sec` sees ONLY events with `ts_sec <= t_sec`.
"""

from __future__ import annotations

import math
from typing import Any, Dict, List, Optional, Sequence, Tuple

FEATURE_NAMES: Tuple[str, ...] = (
    "log_tok_1m",
    "log_tok_5m",
    "tok_accel_ratio",
    "log_tok_per_unique_state_5m",
    "log_calls_1m",
    "log_calls_5m",
    "err_rate_5m",
    "consec_errors_norm",
    "repeat_tool_ratio_5m",
    "unique_state_ratio_5m",
    "unchanged_state_streak_min",
    "exit75_count_5m",
    "exit75_streak",
    "empty_progress_min",
    "comment_churn_5m",
    "progress_density_5m",
    "heartbeat_only_ratio_5m",
    "elapsed_min_norm",
)

FAULT_CLASSES: Tuple[str, ...] = (
    "benign",
    "token_spike_22_5m",
    "tool_retry_loop",
    "exit_75_queue_unclaimed",
    "unchanged_source_state_exhausted",
    "zombie_stall",
)

PROGRESS_EVENT_TYPES = {
    "file_edit",
    "checkpoint",
    "status_change",
    "commit",
    "pr_update",
    "test_pass",
    "artifact_write",
}

CALL_EVENT_TYPES = {
    "tool_call",
    "tool_error",
    "queue_exit",
}


def normalize_event(raw: Dict[str, Any], default_ts: float = 0.0) -> Dict[str, Any]:
    """Normalise a trace event into canonical fields (pure stdlib)."""
    ts = raw.get("ts_sec")
    if ts is None:
        ts = raw.get("t_sec", raw.get("t", raw.get("timestamp_sec", default_ts)))
    try:
        ts_f = float(ts)
    except (TypeError, ValueError):
        ts_f = float(default_ts)

    etype = str(raw.get("event_type") or raw.get("type") or "heartbeat").lower().strip()
    tin = float(raw.get("tokens_in") or 0.0)
    tout = float(raw.get("tokens_out") or 0.0)
    if tin == 0.0 and tout == 0.0 and raw.get("tokens") is not None:
        tin = float(raw.get("tokens") or 0.0)
    exit_code = raw.get("exit_code")
    try:
        exit_int = int(exit_code) if exit_code is not None else 0
    except (TypeError, ValueError):
        exit_int = 0
    err_cls = str(raw.get("error_class") or raw.get("error") or "").strip().lower()
    ok_raw = raw.get("ok")
    if ok_raw is None:
        ok = (etype != "tool_error") and (exit_int == 0) and (not err_cls)
    else:
        ok = bool(ok_raw)
    if "queue_unclaimed" in err_cls:
        exit_int = 75
    return {
        "ts_sec": ts_f,
        "event_type": etype,
        "tokens_in": max(0.0, tin),
        "tokens_out": max(0.0, tout),
        "exit_code": exit_int,
        "error_class": err_cls,
        "state_hash": str(raw.get("state_hash") or ""),
        "tool_name": str(raw.get("tool_name") or raw.get("tool") or "").strip().lower(),
        "duration_sec": max(0.0, float(raw.get("duration_sec") or 0.0)),
        "ok": ok,
        "wait_declared": bool(raw.get("wait_declared") or raw.get("expected_wait") or False),
    }


def extract_tick_features(events_sorted: Sequence[Dict[str, Any]], tick_sec: float, start_sec: float) -> List[float]:
    """Compute strictly causal 18-dim feature vector at `tick_sec`."""
    w1_start = tick_sec - 60.0
    w5_start = tick_sec - 300.0
    w15_start = tick_sec - 900.0

    tok_1m = 0.0
    tok_5m = 0.0
    tok_prev10m = 0.0
    calls_1m = 0
    calls_5m = 0
    errs_5m = 0
    tool_sigs_5m: Dict[Tuple[str, bool, str], int] = {}
    state_hashes_5m = set()
    exit75_5m = 0
    comments_5m = 0
    progress_5m = 0
    heartbeats_5m = 0
    events_5m = 0
    wait_declared_5m = False

    last_progress_ts: Optional[float] = None
    last_state_hash: Optional[str] = None
    last_state_change_ts: Optional[float] = None
    consec_errors = 0
    exit75_streak = 0

    for ev in events_sorted:
        ts = ev["ts_sec"]
        if ts > tick_sec:
            break
        etype = ev["event_type"]
        tok = ev["tokens_in"] + ev["tokens_out"]
        sh = ev["state_hash"]
        is_prog = (etype in PROGRESS_EVENT_TYPES) or (sh and last_state_hash is not None and sh != last_state_hash and ev["ok"] and etype != "tool_error")
        if sh:
            if last_state_hash is None or sh != last_state_hash:
                last_state_hash = sh
                last_state_change_ts = ts
        if etype in PROGRESS_EVENT_TYPES and ev["ok"]:
            last_progress_ts = ts
        elif is_prog and etype == "file_edit":
            last_progress_ts = ts

        # Track consecutive streaks across the causal prefix
        if etype in CALL_EVENT_TYPES or etype == "tool_error":
            if not ev["ok"] or etype == "tool_error" or ev["exit_code"] != 0:
                consec_errors += 1
            else:
                consec_errors = 0
        if ev["exit_code"] == 75:
            exit75_streak += 1
        elif etype in PROGRESS_EVENT_TYPES and ev["ok"]:
            exit75_streak = 0
        elif etype in ("tool_call",) and ev["ok"]:
            exit75_streak = 0

        if ts >= w15_start and ts < w5_start:
            tok_prev10m += tok
        if ts >= w5_start:
            events_5m += 1
            tok_5m += tok
            if sh:
                state_hashes_5m.add(sh)
            if ev["wait_declared"]:
                wait_declared_5m = True
            if etype in CALL_EVENT_TYPES:
                calls_5m += 1
                if not ev["ok"] or etype == "tool_error" or ev["exit_code"] != 0:
                    errs_5m += 1
                sig = (ev["tool_name"] or etype, ev["ok"], ev["error_class"])
                tool_sigs_5m[sig] = tool_sigs_5m.get(sig, 0) + 1
            if ev["exit_code"] == 75:
                exit75_5m += 1
            if etype == "comment":
                comments_5m += 1
            if etype in PROGRESS_EVENT_TYPES and ev["ok"]:
                progress_5m += 1
            if etype == "heartbeat":
                heartbeats_5m += 1
        if ts >= w1_start:
            tok_1m += tok
            if etype in CALL_EVENT_TYPES:
                calls_1m += 1

    elapsed_min = max(0.0, (tick_sec - start_sec) / 60.0)
    # 5m baseline rate vs previous 10m average rate (floor at 25k/5m to avoid divide-by-zero noise)
    base_5m = max(25_000.0, tok_prev10m * 0.5)
    tok_accel = min(40.0, tok_5m / base_5m)
    unique_states = len(state_hashes_5m)
    tok_per_state = tok_5m / max(1, unique_states)
    err_rate = (errs_5m / calls_5m) if calls_5m > 0 else 0.0
    max_repeat = max(tool_sigs_5m.values()) if tool_sigs_5m else 0
    repeat_ratio = (max_repeat / calls_5m) if (calls_5m >= 2) else 0.0
    unique_state_ratio = (unique_states / max(1, calls_5m)) if calls_5m > 0 else (1.0 if unique_states > 0 else 0.0)

    unchanged_min = 0.0
    if last_state_change_ts is not None:
        unchanged_min = max(0.0, (tick_sec - last_state_change_ts) / 60.0)
    elif elapsed_min > 0:
        unchanged_min = elapsed_min

    empty_prog_min = elapsed_min if last_progress_ts is None else max(0.0, (tick_sec - last_progress_ts) / 60.0)
    prog_density = progress_5m / max(0.25, tok_5m / 100_000.0)
    hb_only_ratio = (heartbeats_5m / max(1, events_5m)) if (events_5m > 0 and not wait_declared_5m) else 0.0

    # Reduce unchanged/empty penalty slightly when explicit wait_declared is active (benign GPU/batch monitor)
    if wait_declared_5m and errs_5m == 0 and exit75_5m == 0:
        unchanged_min *= 0.25
        empty_prog_min *= 0.25

    return [
        round(math.log1p(tok_1m / 1000.0), 5),
        round(math.log1p(tok_5m / 1000.0), 5),
        round(tok_accel, 5),
        round(math.log1p(tok_per_state / 1000.0), 5),
        round(math.log1p(calls_1m), 5),
        round(math.log1p(calls_5m), 5),
        round(err_rate, 5),
        round(min(5.0, consec_errors / 5.0), 5),
        round(repeat_ratio, 5),
        round(min(2.0, unique_state_ratio), 5),
        round(min(60.0, unchanged_min) / 10.0, 5),
        round(min(20.0, float(exit75_5m)) / 5.0, 5),
        round(min(20.0, float(exit75_streak)) / 5.0, 5),
        round(min(60.0, empty_prog_min) / 10.0, 5),
        round(min(20.0, float(comments_5m)) / 5.0, 5),
        round(min(10.0, prog_density), 5),
        round(hb_only_ratio, 5),
        round(min(180.0, elapsed_min) / 60.0, 5),
    ]


def _windows_to_events(windows: Sequence[Dict[str, Any]], bucket_sec: float = 60.0) -> List[Dict[str, Any]]:
    """Generic causal adapter turning aggregated per-window telemetry into canonical events."""
    events: List[Dict[str, Any]] = []
    prev_hash = "s0"
    state_counter = 0
    for idx, w in enumerate(windows):
        t_end = float(w.get("t_sec", (idx + 1) * bucket_sec))
        raw_calls = int(w.get("tool_calls") or 0)
        n_calls = max(1, raw_calls)
        tin_total = float(w.get("tokens_in") or 0.0)
        tout_total = float(w.get("tokens_out") or 0.0)
        if tin_total == 0.0 and tout_total == 0.0 and w.get("total_tokens") is not None:
            tin_total = float(w.get("total_tokens") or 0.0)
        exit_code = int(w.get("exit_code") or 0)
        qstate = str(w.get("queue_state") or "").lower()
        same_err = max(0, int(w.get("same_error_repeats") or 0))
        consec_same = max(0, int(w.get("consecutive_identical_calls") or 0))
        unique_tools = max(1, int(w.get("unique_tools") or 1))
        unique_files = max(0, int(w.get("unique_files_touched") or 0))
        files_mod = max(0, int(w.get("files_modified") or 0))
        tests_passed = max(0, int(w.get("tests_passed") or 0))
        state_changed = bool(w.get("source_state_changed"))
        is_queue_unclaimed = (exit_code == 75) or ("unclaimed" in qstate)
        is_wait = qstate in ("waiting_ci", "waiting", "polling_ci", "batch_wait") and exit_code == 0 and same_err == 0
        is_silent_idle = (
            raw_calls == 0
            and not is_wait
            and not is_queue_unclaimed
            and exit_code == 0
            and same_err == 0
            and not state_changed
            and files_mod == 0
            and tests_passed == 0
        )

        if state_changed or files_mod > 0 or tests_passed > 0 or (unique_files >= 2 and same_err == 0 and consec_same <= 2):
            state_counter += 1
            cur_hash = f"s{state_counter}"
            prev_hash = cur_hash
        else:
            cur_hash = prev_hash

        dt = bucket_sec / max(1, n_calls)
        for ci in range(n_calls):
            ts_ev = round(max(0.0, t_end - bucket_sec + (ci + 1) * dt), 2)
            # Assign distinct advancing state hashes if multiple unique files touched cleanly
            if unique_files > 1 and same_err == 0 and consec_same <= 2:
                ev_hash = f"s{state_counter}_f{ci % unique_files}"
            else:
                ev_hash = cur_hash
            # Tool name diversity reflects unique_tools vs consecutive_identical_calls
            if consec_same >= n_calls or unique_tools == 1:
                tool_name = "tool_same"
            else:
                tool_name = f"tool_{ci % unique_tools}"
            is_err = (ci < same_err) or (exit_code != 0)
            if is_queue_unclaimed:
                etype = "queue_exit"
                ec = 75
                err_cls = "queue_unclaimed"
                ok = False
            elif is_err:
                etype = "tool_error"
                ec = exit_code if exit_code != 0 else 1
                err_cls = "repeated_error" if same_err > 1 else "transient_err"
                ok = False
            elif ci == n_calls - 1 and files_mod > 0:
                etype = "file_edit"
                ec = 0
                err_cls = ""
                ok = True
            elif ci == n_calls - 1 and tests_passed > 0:
                etype = "test_pass"
                ec = 0
                err_cls = ""
                ok = True
            elif is_wait:
                etype = "heartbeat"
                ec = 0
                err_cls = ""
                ok = True
            elif is_silent_idle:
                etype = "heartbeat"
                ec = 0
                err_cls = ""
                ok = True
            else:
                etype = "tool_call"
                ec = 0
                err_cls = ""
                ok = True
            events.append({
                "ts_sec": ts_ev,
                "event_type": etype,
                "tokens_in": tin_total / n_calls,
                "tokens_out": tout_total / n_calls,
                "exit_code": ec,
                "error_class": err_cls,
                "state_hash": ev_hash,
                "tool_name": tool_name,
                "ok": ok,
                "wait_declared": is_wait,
            })
    return events


def featurize_trace(trace: Dict[str, Any], tick_step_sec: float = 30.0) -> Tuple[List[float], List[List[float]]]:
    """Return (tick_times, feature_rows) across a normalised trace (events or windows)."""
    raw_events = trace.get("events")
    if raw_events is None and isinstance(trace.get("windows"), list):
        raw_events = _windows_to_events(trace["windows"], float(trace.get("bucket_sec") or 60.0))
    raw_events = raw_events or []
    events = [normalize_event(e, float(i * 10)) for i, e in enumerate(raw_events)]
    events.sort(key=lambda e: e["ts_sec"])
    if not events:
        return ([0.0], [[0.0] * len(FEATURE_NAMES)])
    start = events[0]["ts_sec"]
    end = events[-1]["ts_sec"]
    ticks: List[float] = []
    t = start + tick_step_sec
    while t <= end + 1e-6:
        ticks.append(round(t, 2))
        t += tick_step_sec
    if not ticks:
        ticks = [round(end, 2)]
    rows = [extract_tick_features(events, tk, start) for tk in ticks]
    return ticks, rows


def infer_fault_class_from_features(feats: Sequence[float]) -> str:
    """Explainable heuristic fault-type label matching dominant feature signature."""
    d = dict(zip(FEATURE_NAMES, feats))
    if d["exit75_count_5m"] >= 0.4 or d["exit75_streak"] >= 0.4:
        return "exit_75_queue_unclaimed"
    if d["log_tok_5m"] >= math.log1p(900.0) and d["progress_density_5m"] < 0.8:
        return "token_spike_22_5m"
    if d["err_rate_5m"] >= 0.6 and d["repeat_tool_ratio_5m"] >= 0.5:
        return "tool_retry_loop"
    if d["unchanged_state_streak_min"] >= 0.8 and d["log_calls_5m"] >= math.log1p(4):
        return "unchanged_source_state_exhausted"
    if d["heartbeat_only_ratio_5m"] >= 0.7 and d["empty_progress_min"] >= 1.0:
        return "zombie_stall"
    return "runaway_anomaly"


def deterministic_safety_fuse(feats: Sequence[float]) -> Tuple[bool, str, str]:
    """Ultra-conservative deterministic fuses catching catastrophic runaway patterns.

    Designed for ~0% FPR on legitimate long jobs / doc bursts while guaranteeing
    <=5 min detection on severe 22.5M-token/60m spikes or exit-75 storms.
    """
    d = dict(zip(FEATURE_NAMES, feats))
    # 1. Catastrophic token spike: >= ~1.5M tokens in 5m (~18M/h) with near-zero progress density
    if d["log_tok_5m"] >= math.log1p(1500.0) and d["progress_density_5m"] < 0.15 and d["unique_state_ratio_5m"] < 0.35:
        return True, "token_spike_22_5m", "fuse_extreme_token_burn_no_progress"
    # 2. Exit 75 queue_unclaimed storm: >= 4 exit 75s in 5m (or 4 consecutive) with zero progress
    if (d["exit75_count_5m"] >= 0.8 or d["exit75_streak"] >= 0.8) and d["empty_progress_min"] >= 0.25:
        return True, "exit_75_queue_unclaimed", "fuse_exit75_storm"
    # 3. Tight failing tool-retry loop: >= 12 calls/5m, >= 85% error rate, >= 75% same failing call
    if d["log_calls_5m"] >= math.log1p(12) and d["err_rate_5m"] >= 0.85 and d["repeat_tool_ratio_5m"] >= 0.75 and d["consec_errors_norm"] >= 1.0:
        return True, "tool_retry_loop", "fuse_tight_error_retry_loop"
    # 4. Silent zombie stall: 0 tool calls, 0 declared wait, 100% heartbeats + token trickle + no state/progress >= 4.5 min
    if (
        d["heartbeat_only_ratio_5m"] >= 0.99
        and d["log_calls_5m"] == 0.0
        and d["log_tok_5m"] > 0.0
        and d["empty_progress_min"] >= 0.45
        and d["unchanged_state_streak_min"] >= 0.45
    ):
        return True, "zombie_stall", "fuse_silent_zombie_no_calls_no_wait"
    return False, "benign", ""
