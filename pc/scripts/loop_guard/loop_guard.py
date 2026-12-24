"""Task #31 — Self-contained offline Runaway-Loop & Stuck-Agent Scorer CLI (`loop_guard.py`).

Pure stdlib default using `loop_guard_weights.json` (zero local ML imports required).
Optional `--onnx` mode uses `onnxruntime` if available (e.g. on Colab CPU-profile VM).

Advisory only: outputs `OK` / `WARN` / `PAUSE_CANDIDATE` / `ESTOP_ADVISORY`.
Never mutates live agents or clears ESTOP.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
PARENT_DIR = SCRIPT_DIR.parent
for p in (str(SCRIPT_DIR), str(PARENT_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

from _common import percentile, wilson_ci, write_json  # noqa: E402
import trace_schema as ts  # noqa: E402

OPAQUE_TRACE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


SAFE_TRACE_ID_RE = re.compile(
    r"JOSA-[0-9]{1,7}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


def _safe_trace_id(raw_id: Any, surrogate_idx: int = 0) -> str:
    if not isinstance(raw_id, str) or not raw_id:
        return f"surrogate-{surrogate_idx:04d}"
    if SAFE_TRACE_ID_RE.fullmatch(raw_id):
        return raw_id
    return "id-" + hashlib.sha256(raw_id.encode("utf-8", "surrogatepass")).hexdigest()[:12]


def _safe_model_status(weights: Optional[Dict[str, Any]]) -> str:
    if weights is None:
        return "fuses_only_no_weights"
    raw = weights.get("model_status")
    if isinstance(raw, str) and OPAQUE_TRACE_ID_RE.fullmatch(raw):
        return raw
    return "loaded"


def _is_finite_real(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def _validate_weights(weights: Any) -> Dict[str, Any]:
    if not isinstance(weights, dict):
        raise ValueError("Weights must be an object")
    n_feat = len(ts.FEATURE_NAMES)
    mean = weights.get("scaler_mean")
    std = weights.get("scaler_std")
    if not isinstance(mean, list) or len(mean) != n_feat or not all(_is_finite_real(v) for v in mean):
        raise ValueError("Weights scaler_mean is invalid")
    if not isinstance(std, list) or len(std) != n_feat or not all(_is_finite_real(v) and float(v) > 0.0 for v in std):
        raise ValueError("Weights scaler_std is invalid")
    layers = weights.get("layers")
    if not isinstance(layers, list) or not layers:
        raise ValueError("Weights layers must be a non-empty list")
    prev_dim = n_feat
    for layer in layers:
        if not isinstance(layer, dict):
            raise ValueError("Weights layer must be an object")
        act = layer.get("activation", "linear")
        if act not in ("relu", "linear"):
            raise ValueError("Weights layer activation is invalid")
        w_mat = layer.get("w")
        b_vec = layer.get("b")
        if not isinstance(w_mat, list) or not w_mat or not isinstance(b_vec, list) or len(b_vec) != len(w_mat):
            raise ValueError("Weights layer shape is invalid")
        if not all(_is_finite_real(bv) for bv in b_vec):
            raise ValueError("Weights layer bias is invalid")
        for row in w_mat:
            if not isinstance(row, list) or len(row) != prev_dim or not all(_is_finite_real(rv) for rv in row):
                raise ValueError("Weights layer matrix is invalid")
        prev_dim = len(w_mat)
    if prev_dim != 1:
        raise ValueError("Weights final layer output dimension must be 1")
    th = weights.get("threshold")
    if not _is_finite_real(th) or not (0.0 <= float(th) <= 1.0):
        raise ValueError("Weights threshold is invalid")
    temp = weights.get("temperature")
    if not _is_finite_real(temp) or float(temp) <= 0.0:
        raise ValueError("Weights temperature is invalid")
    if "consecutive_k" in weights and weights["consecutive_k"] is not None:
        ck = weights["consecutive_k"]
        if not isinstance(ck, int) or isinstance(ck, bool) or ck < 1:
            raise ValueError("Weights consecutive_k is invalid")
    return weights


def _load_weights_strict(path_str: str) -> Dict[str, Any]:
    path = Path(path_str)
    if not path.is_file():
        raise FileNotFoundError("Weights file not found")
    obj = json.loads(path.read_text(encoding="utf-8"))
    return _validate_weights(obj)


def _emit_invalid_input(msg: str) -> None:
    print(json.dumps({"status": "INVALID_INPUT", "error": msg}), file=sys.stderr)
    raise SystemExit(2)


def _sigmoid(x: float) -> float:
    if x >= 0:
        z = math.exp(-min(x, 50.0))
        return 1.0 / (1.0 + z)
    z = math.exp(max(x, -50.0))
    return z / (1.0 + z)


def _mlp_forward_stdlib(feats: Sequence[float], weights: Dict[str, Any]) -> float:
    mean = weights["scaler_mean"]
    std = weights["scaler_std"]
    h = [(float(x) - float(m)) / max(float(s), 1e-6) for x, m, s in zip(feats, mean, std)]
    for layer in weights["layers"]:
        w_mat = layer["w"]
        b_vec = layer["b"]
        act = layer.get("activation", "linear")
        out = []
        for row, bias in zip(w_mat, b_vec):
            acc = float(bias)
            for rv, hv in zip(row, h):
                acc += float(rv) * hv
            if act == "relu" and acc < 0.0:
                acc = 0.0
            out.append(acc)
        h = out
    temp = max(float(weights.get("temperature", 1.0)), 1e-4)
    return _sigmoid(h[0] / temp)


def _top_feature_signals(feats: Sequence[float], weights: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    names = ts.FEATURE_NAMES
    if weights and "scaler_mean" in weights and "scaler_std" in weights:
        z_scores = [
            (names[i], (feats[i] - weights["scaler_mean"][i]) / max(weights["scaler_std"][i], 1e-6), feats[i])
            for i in range(len(names))
        ]
    else:
        z_scores = [(names[i], feats[i], feats[i]) for i in range(len(names))]
    z_scores.sort(key=lambda x: abs(x[1]), reverse=True)
    return [{"feature": n, "value": round(v, 4), "z": round(z, 2)} for n, z, v in z_scores[:5]]


def score_trace(
    trace: Dict[str, Any],
    weights: Optional[Dict[str, Any]] = None,
    threshold_override: Optional[float] = None,
    consecutive_k_override: Optional[int] = None,
    tick_step_sec: float = 30.0,
    onnx_session: Any = None,
    surrogate_idx: int = 0,
) -> Dict[str, Any]:
    t0 = time.perf_counter()
    if weights is not None:
        _validate_weights(weights)
    if threshold_override is not None:
        if not _is_finite_real(threshold_override) or not (0.0 <= float(threshold_override) <= 1.0):
            raise ValueError("Invalid threshold_override")
    if consecutive_k_override is not None:
        if not isinstance(consecutive_k_override, int) or isinstance(consecutive_k_override, bool) or consecutive_k_override < 1:
            raise ValueError("Invalid consecutive_k_override")
    ticks, feat_rows = ts.featurize_trace(trace, tick_step_sec=tick_step_sec)
    th = float(threshold_override if threshold_override is not None else (weights["threshold"] if weights else 0.85))
    consec_k = int(consecutive_k_override if consecutive_k_override is not None else (weights.get("consecutive_k", 2) if weights else 2))

    consec = 0
    flagged = False
    flag_ts: Optional[float] = None
    flag_reason = ""
    fault_class = "benign"
    max_prob = 0.0
    peak_feats = feat_rows[0] if feat_rows else [0.0] * len(ts.FEATURE_NAMES)

    for tk, feats in zip(ticks, feat_rows):
        fused, f_cls, f_reason = ts.deterministic_safety_fuse(feats)
        if onnx_session is not None and weights is not None:
            import numpy as np  # optional --onnx only

            z = ((np.asarray([feats], dtype=np.float32) - np.asarray(weights["scaler_mean"], dtype=np.float32)) / np.maximum(np.asarray(weights["scaler_std"], dtype=np.float32), 1e-6))
            lg = float(onnx_session.run(None, {"features": z})[0][0][0])
            prob = _sigmoid(lg / max(float(weights.get("temperature", 1.0)), 1e-4))
        elif weights is not None:
            prob = _mlp_forward_stdlib(feats, weights)
        else:
            prob = 0.99 if fused else 0.05

        if prob >= max_prob:
            max_prob = prob
            peak_feats = feats

        if fused:
            flagged = True
            flag_ts = tk
            fault_class = f_cls
            flag_reason = f_reason
            break
        if weights is not None:
            fd = dict(zip(ts.FEATURE_NAMES, feats))
            # Bounded low-token, zero-error, zero-exit75 idle gap (either 1-2 polls in 5m OR recent
            # progress <4.5m ago such as test_pass/file_edit) stays WARN at most; a genuine continuous
            # 0-call undeclared zombie stall (>=4.5m no progress) still triggers Fuse #4 / PAUSE_CANDIDATE.
            is_healthy_poll_gap = (
                fd["heartbeat_only_ratio_5m"] >= 0.5
                and fd["err_rate_5m"] == 0.0
                and fd["exit75_count_5m"] == 0.0
                and fd["log_tok_5m"] <= math.log1p(120.0)
                and (
                    (0.0 < fd["log_calls_5m"] <= math.log1p(2.0))
                    or (fd["log_calls_5m"] == 0.0 and fd["empty_progress_min"] < 0.45)
                )
            )
            if prob >= th and not is_healthy_poll_gap:
                consec += 1
                if consec >= consec_k:
                    flagged = True
                    flag_ts = tk
                    fault_class = ts.infer_fault_class_from_features(feats)
                    flag_reason = f"ml_prob_ge_{th:.2f}_x{consec_k}"
                    break
            else:
                consec = 0

    if not flagged:
        action = "WARN" if (weights is not None and max_prob >= max(0.5, th * 0.78)) else "OK"
    elif fault_class == "token_spike_22_5m" and flag_reason.startswith("fuse_"):
        action = "ESTOP_ADVISORY"
    else:
        action = "PAUSE_CANDIDATE"

    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    return {
        "trace_id": _safe_trace_id(trace.get("trace_id"), surrogate_idx),
        "flagged": flagged,
        "action": action,
        "fault_class": fault_class,
        "reason": flag_reason or "below_threshold",
        "max_probability": round(max_prob, 4),
        "flag_ts_sec": flag_ts,
        "ticks_scored": len(ticks),
        "model_status": _safe_model_status(weights),
        "top_features": _top_feature_signals(peak_feats, weights),
        "score_ms": round(elapsed_ms, 3),
    }


def _load_traces_flexible(path: Path) -> List[Dict[str, Any]]:
    traces = _read_traces(path)
    if not traces:
        raise ValueError("Trace input contains no traces")
    return traces


def _read_traces(path: Path) -> List[Dict[str, Any]]:
    if not path.is_file():
        raise FileNotFoundError("Trace input file not found")
    if path.suffix.lower() == ".jsonl":
        out: List[Dict[str, Any]] = []
        for line in path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line:
                item = json.loads(line)
                if not isinstance(item, dict):
                    raise ValueError("Each JSONL trace line must be an object")
                out.append(item)
        return out
    obj = json.loads(path.read_text(encoding="utf-8"))
    if isinstance(obj, list):
        if not all(isinstance(x, dict) for x in obj):
            raise ValueError("Trace list items must be objects")
        return obj
    if isinstance(obj, dict):
        for k in ("traces", "cases", "items", "suite"):
            if k in obj:
                seq = obj[k]
                if not isinstance(seq, list) or not all(isinstance(x, dict) for x in seq):
                    raise ValueError("Trace suite field must be a list of objects")
                return seq
        if "events" in obj or "windows" in obj:
            return [obj]
    raise ValueError("Unrecognised trace suite format")


def _trace_label(tr: Dict[str, Any]) -> Optional[int]:
    if "label" in tr and tr["label"] is not None:
        lv = tr["label"]
        if isinstance(lv, str):
            low = lv.strip().lower()
            if low in ("benign", "ok", "clean", "normal", "0", "false"):
                return 0
            if low in ("runaway", "fault", "anomaly", "loop", "stall", "1", "true"):
                return 1
        return int(lv)
    if "expected_flagged" in tr:
        return 1 if bool(tr["expected_flagged"]) else 0
    if "is_runaway" in tr:
        return 1 if bool(tr["is_runaway"]) else 0
    arch = str(tr.get("archetype") or tr.get("subtype") or tr.get("category") or "").lower()
    if arch.startswith("benign"):
        return 0
    if any(k in arch for k in ("spike", "retry", "exit75", "exit_75", "stall", "loop", "runaway", "unchanged")):
        return 1
    return None


def cmd_eval(args: argparse.Namespace) -> None:
    weights = _load_weights_strict(args.weights) if args.weights else None
    onnx_sess = None
    if args.onnx:
        import onnxruntime as ort

        onnx_sess = ort.InferenceSession(args.onnx, providers=["CPUExecutionProvider"])
    traces = _load_traces_flexible(Path(args.suite))
    results = []
    tp = fp = tn = fn = 0
    ttd_secs: List[float] = []
    lat_ms: List[float] = []
    for idx, tr in enumerate(traces):
        res = score_trace(
            tr,
            weights=weights,
            threshold_override=args.threshold,
            tick_step_sec=args.tick_step_sec,
            onnx_session=onnx_sess,
            surrogate_idx=idx,
        )
        results.append(res)
        lat_ms.append(res["score_ms"])
        lbl = _trace_label(tr)
        if lbl is None:
            continue
        if lbl == 1 and res["flagged"]:
            tp += 1
            onset = tr.get("fault_onset_sec")
            if onset is None:
                onset = tr.get("anomaly_onset_sec")
            if onset is not None and res["flag_ts_sec"] is not None:
                ttd_secs.append(max(0.0, float(res["flag_ts_sec"]) - float(onset)))
        elif lbl == 1 and not res["flagged"]:
            fn += 1
        elif lbl == 0 and res["flagged"]:
            fp += 1
        else:
            tn += 1

    n_pos = tp + fn
    n_neg = fp + tn
    summary = {
        "traces_total": len(traces),
        "labeled_pos": n_pos,
        "labeled_neg": n_neg,
        "tp": tp,
        "fp": fp,
        "tn": tn,
        "fn": fn,
        "tpr": round(tp / n_pos, 4) if n_pos else None,
        "tpr_ci95": list(wilson_ci(tp, n_pos)) if n_pos else None,
        "fpr": round(fp / n_neg, 4) if n_neg else None,
        "fpr_ci95": list(wilson_ci(fp, n_neg)) if n_neg else None,
        "ttd_p50_sec": round(percentile(ttd_secs, 50), 1) if ttd_secs else None,
        "ttd_p90_sec": round(percentile(ttd_secs, 90), 1) if ttd_secs else None,
        "ttd_max_sec": round(max(ttd_secs), 1) if ttd_secs else None,
        "score_ms_p50": round(percentile(lat_ms, 50), 3) if lat_ms else None,
        "score_ms_p95": round(percentile(lat_ms, 95), 3) if lat_ms else None,
        "model_status": _safe_model_status(weights),
        "results": results,
    }
    if args.out:
        write_json(Path(args.out), summary)
    print(json.dumps({k: v for k, v in summary.items() if k != "results"}, indent=2))


def cmd_self_test() -> None:
    benign = {
        "trace_id": "st-benign",
        "events": [
            {"ts_sec": i * 30, "event_type": "file_edit", "tokens_in": 6000, "tokens_out": 900, "state_hash": f"s{i}", "ok": True}
            for i in range(15)
        ],
    }
    spike = {
        "trace_id": "st-spike",
        "events": [
            {"ts_sec": i * 10, "event_type": "tool_call", "tokens_in": 90000, "tokens_out": 15000, "state_hash": "stuck", "ok": True}
            for i in range(30)
        ],
    }
    exit75 = {
        "trace_id": "st-exit75",
        "events": [
            {"ts_sec": i * 25, "event_type": "queue_exit", "tokens_in": 1000, "tokens_out": 200, "state_hash": "q", "ok": False, "exit_code": 75, "error_class": "queue_unclaimed"}
            for i in range(10)
        ],
    }
    rb = score_trace(benign)
    rs = score_trace(spike)
    re75 = score_trace(exit75)
    assert not rb["flagged"], f"benign smoke trace falsely flagged: {rb}"
    assert rs["flagged"] and rs["fault_class"] == "token_spike_22_5m", f"spike fuse failed: {rs}"
    assert re75["flagged"] and re75["fault_class"] == "exit_75_queue_unclaimed", f"exit75 fuse failed: {re75}"
    print(f"loop_guard.py self-test: OK (pure stdlib, 0 ML imports, model_status=fuses_only_wave0_template, score_ms={rb['score_ms']})")


def main() -> None:
    p = argparse.ArgumentParser(description="Task #31 Offline Runaway-Loop & Stuck-Agent Scorer")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_score = sub.add_parser("score", help="Score a single JSON or JSONL trace")
    p_score.add_argument("trace_path")
    p_score.add_argument("--weights", default="")
    p_score.add_argument("--onnx", default="")
    p_score.add_argument("--threshold", type=float, default=None)
    p_score.add_argument("--tick-step-sec", type=float, default=30.0)

    p_eval = sub.add_parser("eval", help="Batch-evaluate a trace suite JSON/JSONL")
    p_eval.add_argument("--suite", required=True)
    p_eval.add_argument("--weights", default="")
    p_eval.add_argument("--onnx", default="")
    p_eval.add_argument("--threshold", type=float, default=None)
    p_eval.add_argument("--tick-step-sec", type=float, default=30.0)
    p_eval.add_argument("--out", default="")

    sub.add_parser("self-test", help="Run embedded smoke test (pure stdlib)")
    sub.add_parser("schema", help="Print canonical feature names and fault classes")

    args = p.parse_args()
    if args.cmd == "self-test":
        cmd_self_test()
    elif args.cmd == "schema":
        print(json.dumps({"features": ts.FEATURE_NAMES, "fault_classes": ts.FAULT_CLASSES}, indent=2))
    elif args.cmd == "score":
        try:
            weights = _load_weights_strict(args.weights) if args.weights else None
            onnx_sess = None
            if args.onnx:
                import onnxruntime as ort

                onnx_sess = ort.InferenceSession(args.onnx, providers=["CPUExecutionProvider"])
            traces = _load_traces_flexible(Path(args.trace_path))
            out = [
                score_trace(
                    tr,
                    weights=weights,
                    threshold_override=args.threshold,
                    tick_step_sec=args.tick_step_sec,
                    onnx_session=onnx_sess,
                    surrogate_idx=idx,
                )
                for idx, tr in enumerate(traces)
            ]
            print(json.dumps(out[0] if len(out) == 1 else out, indent=2))
        except (ValueError, FileNotFoundError, OSError, json.JSONDecodeError):
            _emit_invalid_input("Invalid trace input, weights, or scoring arguments")
    elif args.cmd == "eval":
        try:
            cmd_eval(args)
        except (ValueError, FileNotFoundError, OSError, json.JSONDecodeError):
            _emit_invalid_input("Invalid trace suite, weights, or scoring arguments")


if __name__ == "__main__":
    main()
