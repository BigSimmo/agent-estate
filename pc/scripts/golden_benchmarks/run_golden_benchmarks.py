"""Task #47 — Estate-Wide "Before & After" Golden Benchmark Factory CLI.

Version: 1.0.0
Pure Python stdlib only. Zero local ML imports.

Unifies:
  - #6  Skill & Agent Router
  - #32 Context Compressor
  - #9  Pre-PR Mistake Catcher
  - #35 PR Splitter & Review-Loop Risk Tagger
  - #31 Runaway-Loop Guard
  - #33 Failure Replay & Regression Lab
  - Plugin slots: thread1_clinical_slot, thread3_memory_rules_slot

Outputs:
  - golden_benchmark_scorecard.json
  - golden_benchmark_scorecard.html (self-contained, inline CSS + inline SVG, zero external refs)

Security & Honesty rules:
  - Never fabricates metrics; missing paths record `not_run` / `plugin_missing`.
  - Supplied missing/unreadable/malformed/non-object receipts fail closed cleanly
    (`status="fail"`, `phi_flags=1`, fixed safe diagnostics only).
  - Every supplied core receipt must carry explicit genuine integer `0` privacy
    evidence (`privacy_check.phi_flags_total` or top-level `phi_flags`).
  - Rebuilds all JSON/HTML outputs strictly from allowlisted aggregate fields,
    controlled identifiers, and static controlled notes — never copies free text.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import html
import json
import math
from pathlib import Path
import re
import sys
from typing import Any

CLI_VERSION = "1.0.0"

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from benchmark_schema import (  # noqa: E402
    CORE_SUITES,
    SCORECARD_SCHEMA_VERSION,
    SUITE_THRESHOLDS,
    validate_scorecard,
)
from plugins import thread1_clinical_slot, thread3_memory_rules_slot  # noqa: E402
from plugins.plugin_contract import (  # noqa: E402
    failed_plugin_stub,
    is_finite_number,
    is_genuine_int,
)

BEFORE_AFTER_NAME_RE = re.compile(r"^[a-z0-9_]{1,48}$")
SAFE_SOURCE_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.json$")
CONTROLLED_MODEL_STATUSES: frozenset[str] = frozenset(
    {"calibrated_monotonic_v2", "uncalibrated_draft_model_do_not_enforce"}
)
CONTROLLED_CALIBRATION_MODES: frozenset[str] = frozenset(
    {
        "builtin_prior",
        "gpu_trained_logistic",
        "gpu_trained_monotonic_logistic_v2",
        "monotonic_prior_safeguard_collinear_inversion",
    }
)
CONTROLLED_BACKBONES: frozenset[str] = frozenset(
    {
        "sentence-transformers/all-MiniLM-L6-v2",
        "sentence-transformers/multi-qa-MiniLM-L6-cos-v1",
        "BAAI/bge-small-en-v1.5",
        "BAAI/bge-base-en-v1.5",
        "BAAI/bge-large-en-v1.5",
        "BAAI/bge-m3",
    }
)
CONTROLLED_ROUTER_SCHEMAS: frozenset[str] = frozenset(
    {"1.0", "2.0", "3.0_kd_hybrid", "4.0_family_aware_kd_hybrid"}
)

SUITE_META: dict[str, tuple[str, str, str]] = {
    "task_06_skill_agent_router": (
        "#6",
        "Skill & Agent Router (ONNX int8)",
        "Aggregate router benchmark metrics (allowlisted fields only).",
    ),
    "task_32_context_compressor": (
        "#32",
        "Dynamic Context Paragraph Compressor",
        "Aggregate compressor benchmark metrics (allowlisted fields only).",
    ),
    "task_09_pre_pr_mistake_catcher": (
        "#9",
        "Pre-PR Mistake Catcher",
        "Aggregate pre-PR catcher metrics (allowlisted fields only; CLI deferred).",
    ),
    "task_35_pr_splitter_risk_tagger": (
        "#35",
        "One-Concern PR Splitter & Loop Risk Tagger",
        "Aggregate PR splitter metrics (allowlisted fields only; advisory rollout).",
    ),
    "task_31_runaway_loop_guard": (
        "#31",
        "Runaway-Loop & Stuck-Agent Guard",
        "Aggregate loop-guard metrics (allowlisted fields only; shadow rollout).",
    ),
    "task_33_failure_replay_lab": (
        "#33",
        "Cross-Agent Failure Replay Lab",
        "Aggregate failure-replay metrics (allowlisted fields only).",
    ),
}


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _reject_non_finite_json(token: str) -> Any:
    raise ValueError("Non-finite JSON numeric constant rejected.")


def _load_receipt(path: Path | None) -> tuple[str, dict[str, Any] | None, str | None]:
    """Load a supplied JSON receipt fail-closed without echoing untrusted content."""
    if path is None:
        return "absent", None, None
    try:
        if not path.is_file():
            return "invalid", None, "Supplied receipt file is missing or unreadable."
        raw = path.read_text(encoding="utf-8")
        obj = json.loads(raw, parse_constant=_reject_non_finite_json)
    except (OSError, UnicodeDecodeError, ValueError, json.JSONDecodeError):
        return "invalid", None, "Supplied receipt file is unreadable or invalid JSON."
    if not isinstance(obj, dict):
        return "invalid", None, "Supplied receipt root must be a JSON object."
    return "ok", obj, None


def _safe_source_label(path: Path | None) -> str | None:
    if path is None:
        return None
    name = path.name
    return name if SAFE_SOURCE_FILE_RE.fullmatch(name) else None


def _extract_strict_phi_flags(payload: dict[str, Any]) -> tuple[bool, int]:
    """Require explicit genuine integer 0 privacy evidence on every core receipt."""
    if "privacy_check" in payload:
        pc = payload["privacy_check"]
        if not isinstance(pc, dict) or "phi_flags_total" not in pc:
            return False, 1
        val = pc["phi_flags_total"]
        if not is_genuine_int(val) or val != 0:
            return False, 1
        return True, 0
    if "phi_flags" in payload:
        val = payload["phi_flags"]
        if not is_genuine_int(val) or val != 0:
            return False, 1
        return True, 0
    return False, 1


def _num(val: Any) -> float | int | None:
    if is_finite_number(val):
        return val
    return None


def _ci_pair(val: Any) -> list[float] | None:
    if (
        isinstance(val, list)
        and len(val) == 2
        and is_finite_number(val[0])
        and is_finite_number(val[1])
        and float(val[0]) <= float(val[1])
    ):
        return [float(val[0]), float(val[1])]
    return None


def _sanitize_before_after(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    name = raw.get("metric_name")
    before = raw.get("before")
    after = raw.get("after")
    if not isinstance(name, str) or not BEFORE_AFTER_NAME_RE.fullmatch(name):
        return None
    if not is_finite_number(before) or not is_finite_number(after):
        return None
    delta = raw.get("delta")
    out: dict[str, Any] = {
        "metric_name": name,
        "before": float(before),
        "after": float(after),
        "delta": float(delta) if is_finite_number(delta) else round(float(after) - float(before), 4),
    }
    lo = raw.get("ci95_low")
    hi = raw.get("ci95_high")
    if is_finite_number(lo) and is_finite_number(hi) and float(lo) <= float(hi):
        out["ci95_low"] = float(lo)
        out["ci95_high"] = float(hi)
    return out


def _check_threshold(
    name: str,
    value: float | int | None,
    op: str,
    target: float | int,
    hard_line: bool = False,
) -> dict[str, Any]:
    if value is None or not is_finite_number(value):
        return {
            "name": name,
            "value": None,
            "target_op": op,
            "target_value": target,
            "hard_line": hard_line,
            "passed": False if hard_line else None,
        }
    v = float(value)
    t = float(target)
    if op == ">=":
        passed = v >= t
    elif op == "<=":
        passed = v <= t
    elif op == "==":
        passed = abs(v - t) < 1e-9
    else:
        passed = False
    return {
        "name": name,
        "value": value,
        "target_op": op,
        "target_value": target,
        "hard_line": hard_line,
        "passed": passed,
    }


def _status_from_checks(checks: list[dict[str, Any]], has_data: bool, is_fixture: bool) -> str:
    if not has_data:
        return "not_run"
    if any(c.get("hard_line") and c.get("passed") is not True for c in checks):
        return "fail"
    if is_fixture:
        return "dry_run_fixture"
    if any(c.get("passed") is False for c in checks):
        return "gap"
    if all(c.get("passed") is True for c in checks if c.get("target_value") is not None):
        return "pass"
    return "gap"


def _fail_closed_core_suite(
    suite_id: str,
    source_label: str | None,
    check_name: str,
    detail: str,
    phi_flags: int = 1,
) -> dict[str, Any]:
    task_id, title, _ = SUITE_META[suite_id]
    return {
        "task_id": task_id,
        "title": title,
        "status": "fail",
        "is_real_measurement": False,
        "source_file": source_label,
        "metrics": {},
        "checks": [
            {
                "name": check_name,
                "value": None,
                "target_op": "==",
                "target_value": 0 if check_name == "privacy_evidence_validation" else True,
                "hard_line": True,
                "passed": False,
                "detail": detail,
            }
        ],
        "before_after": None,
        "phi_flags": phi_flags,
        "notes": "Receipt rejected by fail-closed schema/privacy validator.",
    }


def evaluate_core_suite(
    suite_id: str,
    payload: Any,
    source_path: str | None = None,
    load_error: str | None = None,
) -> dict[str, Any]:
    """Normalise a core suite JSON receipt strictly from allowlisted aggregates."""
    task_id, title, static_notes = SUITE_META[suite_id]
    safe_source = source_path if (isinstance(source_path, str) and SAFE_SOURCE_FILE_RE.fullmatch(source_path)) else None

    if load_error is not None:
        return _fail_closed_core_suite(suite_id, safe_source, "receipt_load_validation", load_error, phi_flags=1)

    if payload is None:
        return {
            "task_id": task_id,
            "title": title,
            "status": "not_run",
            "is_real_measurement": False,
            "source_file": safe_source,
            "metrics": {},
            "checks": [],
            "before_after": None,
            "phi_flags": 0,
            "notes": "Artifact JSON not provided yet.",
        }

    if not isinstance(payload, dict):
        return _fail_closed_core_suite(
            suite_id,
            safe_source,
            "receipt_load_validation",
            "Supplied receipt root must be a JSON object.",
            phi_flags=1,
        )

    priv_ok, phi_flags = _extract_strict_phi_flags(payload)
    if not priv_ok:
        return _fail_closed_core_suite(
            suite_id,
            safe_source,
            "privacy_evidence_validation",
            "Receipt missing valid integer zero privacy evidence.",
            phi_flags=1,
        )

    is_fixture = (payload.get("is_dry_run_fixture") is True) or (
        payload.get("run_mode") == "template_validate_only"
    )
    raw_metrics = payload.get("metrics") if isinstance(payload.get("metrics"), dict) else (
        payload.get("overall") if isinstance(payload.get("overall"), dict) else {}
    )
    metrics: dict[str, Any] = {}
    th = SUITE_THRESHOLDS[suite_id]
    checks: list[dict[str, Any]] = []
    before_after = _sanitize_before_after(payload.get("before_after"))
    override_status: str | None = None

    def _put_num(key: str, val: Any) -> None:
        nv = _num(val)
        if nv is not None:
            metrics[key] = nv

    if suite_id == "task_06_skill_agent_router":
        w = payload.get("winner") if isinstance(payload.get("winner"), dict) else None
        if w is not None:
            ht = w.get("hybrid_test") if isinstance(w.get("hybrid_test"), dict) else None
            pt = w.get("pure_onnx_test") if isinstance(w.get("pure_onnx_test"), dict) else None
            sv = payload.get("schema_version")
            if isinstance(sv, str) and sv in CONTROLLED_ROUTER_SCHEMAS:
                metrics["schema_version"] = sv
            bb = w.get("backbone")
            if isinstance(bb, str) and bb in CONTROLLED_BACKBONES:
                metrics["backbone"] = bb
            _put_num("model_size_mb", w.get("size_mb"))
            _put_num("p50_cpu_ms", w.get("cpu_p50_ms"))
            _put_num("p95_cpu_ms", w.get("cpu_p95_ms"))
            if ht is not None:
                _put_num("top1_accuracy", ht.get("skill_top1"))
                _put_num("top3_accuracy", ht.get("skill_top3"))
                _put_num("real_only_top3", ht.get("real_only_top3"))
                _put_num("agent_top1", ht.get("agent_top1"))
                _put_num("tier_top1", ht.get("tier_top1"))
                _put_num("val_best_top3", w.get("val_best_hybrid_top3", w.get("val_best_pure_top3")))
                if pt is not None:
                    _put_num("pure_onnx_top3", pt.get("skill_top3"))
                fusion = w.get("val_tuned_fusion") if isinstance(w.get("val_tuned_fusion"), dict) else {}
                _put_num("fusion_alpha_onnx", fusion.get("alpha_onnx"))
                pfam = w.get("pure_onnx_family_test") if isinstance(w.get("pure_onnx_family_test"), dict) else {}
                hfam = w.get("hybrid_family_test") if isinstance(w.get("hybrid_family_test"), dict) else {}
                _put_num("pure_onnx_family81_top3", pfam.get("family_top3"))
                _put_num("hybrid_family81_top3", hfam.get("family_top3"))
                if before_after is None and pt is not None and is_finite_number(pt.get("skill_top3")) and is_finite_number(ht.get("skill_top3")):
                    before_after = _sanitize_before_after(
                        {
                            "metric_name": "skill_top3_pure_vs_hybrid",
                            "before": pt["skill_top3"],
                            "after": ht["skill_top3"],
                        }
                    )
            else:
                _put_num("top1_accuracy", w.get("skill_top1"))
                _put_num("top3_accuracy", w.get("skill_top3"))
                _put_num("val_best_top3", w.get("val_best_top3"))
                _put_num("real_only_top3", w.get("real_only_top3"))
                _put_num("agent_top1", w.get("agent_top1"))
                _put_num("tier_top1", w.get("tier_top1"))
                if before_after is None and is_finite_number(w.get("val_ep0_top3")) and is_finite_number(metrics.get("top3_accuracy")):
                    before_after = _sanitize_before_after(
                        {
                            "metric_name": "skill_top3_accuracy",
                            "before": w["val_ep0_top3"],
                            "after": metrics["top3_accuracy"],
                        }
                    )
        else:
            for k in ("model_size_mb", "p50_cpu_ms", "p95_cpu_ms", "top1_accuracy", "top3_accuracy"):
                _put_num(k, raw_metrics.get(k))
        checks = [
            _check_threshold("model_size_mb", metrics.get("model_size_mb"), "<=", th["max_model_size_mb"]),
            _check_threshold("p95_cpu_ms", metrics.get("p95_cpu_ms"), "<=", th["max_p95_cpu_ms"]),
            _check_threshold("top3_accuracy", metrics.get("top3_accuracy"), ">=", th["min_top3_accuracy"]),
        ]

    elif suite_id == "task_32_context_compressor":
        dh = payload.get("distilled_hybrid") if isinstance(payload.get("distilled_hybrid"), dict) else None
        if dh is not None:
            dr = payload.get("distill_recall") if isinstance(payload.get("distill_recall"), dict) else {}
            _put_num("pair_count", dh.get("pair_count"))
            _put_num("mean_compression_pct", dh.get("mean_compression_pct"))
            if is_finite_number(dh.get("mean_compression_pct")):
                metrics["compression_ratio"] = round(float(dh["mean_compression_pct"]) / 100.0, 4)
            _put_num("hard_line_retention", dh.get("min_safety_retention"))
            if isinstance(dh.get("all_safety_100pct_retained"), bool):
                metrics["all_safety_100pct_retained"] = dh["all_safety_100pct_retained"]
            _put_num("bm25_oracle_top50_recall", dr.get("bm25_oracle_top50_recall"))
            _put_num("distilled_oracle_top50_recall", dr.get("distilled_oracle_top50_recall"))
            _put_num("p50_latency_ms", dh.get("p50_latency_ms"))
            _put_num("p95_latency_ms", dh.get("p95_latency_ms"))
            if before_after is None and is_finite_number(dr.get("bm25_oracle_top50_recall")) and is_finite_number(dr.get("distilled_oracle_top50_recall")):
                before_after = _sanitize_before_after(
                    {
                        "metric_name": "oracle_top50_recall",
                        "before": dr["bm25_oracle_top50_recall"],
                        "after": dr["distilled_oracle_top50_recall"],
                    }
                )
        else:
            for k in ("compression_ratio", "mean_compression_pct", "hard_line_retention", "pair_count"):
                _put_num(k, raw_metrics.get(k))
        checks = [
            _check_threshold("compression_ratio", metrics.get("compression_ratio"), ">=", th["min_compression_ratio"]),
            _check_threshold("hard_line_retention", metrics.get("hard_line_retention"), ">=", th["min_hard_line_retention"], hard_line=True),
        ]

    elif suite_id == "task_09_pre_pr_mistake_catcher":
        oof = payload.get("cv_5fold_oof_metrics_tuned_thr") if isinstance(payload.get("cv_5fold_oof_metrics_tuned_thr"), dict) else None
        hm = payload.get("held_out_metrics") if isinstance(payload.get("held_out_metrics"), dict) else None
        if oof is not None:
            ms = payload.get("model_status")
            if isinstance(ms, str) and ms in CONTROLLED_MODEL_STATUSES:
                metrics["model_status"] = ms
            _put_num("roc_auc", oof.get("roc_auc"))
            _put_num("brier", oof.get("brier"))
            _put_num("trap_recall", oof.get("recall"))
            _put_num("precision", oof.get("precision"))
            _put_num("f1", oof.get("f1"))
            _put_num("accuracy", oof.get("accuracy"))
            ci = _ci_pair(oof.get("accuracy_ci95"))
            if ci is not None:
                metrics["accuracy_ci95"] = ci
            _put_num("clean_fpr", oof.get("fpr"))
            _put_num("real_prs", payload.get("real_prs"))
            _put_num("clean_comments", payload.get("real_comments_cleaned_nonempty"))
            _put_num("kbp_rows_parsed", payload.get("kbp_rows_parsed"))
            mono = payload.get("monotonic_sanity") if isinstance(payload.get("monotonic_sanity"), dict) else {}
            if isinstance(mono.get("passed"), bool):
                metrics["monotonic_passed"] = mono["passed"]
            override_status = "gap"
        elif hm is not None:
            fp = hm.get("fp")
            tn = hm.get("tn")
            if is_finite_number(fp) and is_finite_number(tn) and (float(fp) + float(tn)) > 0:
                metrics["clean_fpr"] = round(float(fp) / (float(fp) + float(tn)), 4)
            _put_num("trap_recall", hm.get("recall"))
            _put_num("precision", hm.get("precision"))
            _put_num("f1", hm.get("f1"))
            _put_num("accuracy", hm.get("accuracy"))
            ci = _ci_pair(hm.get("accuracy_ci95"))
            if ci is not None:
                metrics["accuracy_ci95"] = ci
            _put_num("real_prs", payload.get("real_prs"))
            _put_num("kbp_rows_parsed", payload.get("kbp_rows_parsed"))
            override_status = "gap"
        else:
            for k in ("trap_recall", "clean_fpr", "precision", "f1", "roc_auc"):
                _put_num(k, raw_metrics.get(k))
        checks = [
            _check_threshold("trap_recall", metrics.get("trap_recall"), ">=", th["min_trap_recall"]),
            _check_threshold("clean_fpr", metrics.get("clean_fpr"), "<=", th["max_clean_fpr"]),
        ]

    elif suite_id == "task_35_pr_splitter_risk_tagger":
        oof = payload.get("cv_5fold_oof_metrics_tuned_thr") if isinstance(payload.get("cv_5fold_oof_metrics_tuned_thr"), dict) else None
        hm = payload.get("held_out_metrics") if isinstance(payload.get("held_out_metrics"), dict) else None
        cm = payload.get("calibration_mode")
        if isinstance(cm, str) and cm in CONTROLLED_CALIBRATION_MODES:
            metrics["calibration_mode"] = cm
        if oof is not None:
            _put_num("high_risk_recall", oof.get("recall"))
            _put_num("precision", oof.get("precision"))
            _put_num("f1", oof.get("f1"))
            _put_num("roc_auc", oof.get("roc_auc"))
            _put_num("brier", oof.get("brier"))
            ci = _ci_pair(oof.get("brier_ci95"))
            if ci is not None:
                metrics["brier_ci95"] = ci
            _put_num("clean_fpr", oof.get("fpr"))
            _put_num("n_prs", payload.get("n_prs"))
            mono = payload.get("monotonic_sanity") if isinstance(payload.get("monotonic_sanity"), dict) else {}
            if isinstance(mono.get("passed"), bool):
                metrics["monotonic_passed"] = mono["passed"]
            neg_w = payload.get("negative_weights")
            if isinstance(neg_w, list):
                metrics["negative_weights_count"] = len(neg_w)
        elif hm is not None:
            fp = hm.get("fp")
            tn = hm.get("tn")
            if is_finite_number(fp) and is_finite_number(tn) and (float(fp) + float(tn)) > 0:
                metrics["clean_fpr"] = round(float(fp) / (float(fp) + float(tn)), 4)
            _put_num("high_risk_recall", hm.get("recall"))
            _put_num("precision", hm.get("precision"))
            _put_num("roc_auc", hm.get("roc_auc"))
            _put_num("brier", hm.get("brier"))
            ci = _ci_pair(hm.get("brier_ci95"))
            if ci is not None:
                metrics["brier_ci95"] = ci
            _put_num("n_prs", payload.get("n_prs"))
        else:
            for k in ("high_risk_recall", "clean_fpr", "precision", "f1", "roc_auc"):
                _put_num(k, raw_metrics.get(k))
        checks = [
            _check_threshold("high_risk_recall", metrics.get("high_risk_recall"), ">=", th["min_high_risk_recall"]),
            _check_threshold("clean_fpr", metrics.get("clean_fpr"), "<=", th["max_clean_fpr"]),
        ]

    elif suite_id == "task_31_runaway_loop_guard":
        th_h = payload.get("test_holdout_hybrid") if isinstance(payload.get("test_holdout_hybrid"), dict) else None
        if th_h is not None:
            ood = payload.get("hard_neg_ood") if isinstance(payload.get("hard_neg_ood"), dict) else {}
            _put_num("tpr", th_h.get("tpr"))
            ci_t = _ci_pair(th_h.get("tpr_ci95"))
            if ci_t is not None:
                metrics["tpr_ci95"] = ci_t
            _put_num("false_positive_rate", th_h.get("fpr"))
            ci_f = _ci_pair(th_h.get("fpr_ci95"))
            if ci_f is not None:
                metrics["fpr_ci95"] = ci_f
            _put_num("ttd_p50_sec", th_h.get("ttd_p50_sec"))
            _put_num("ttd_p90_sec", th_h.get("ttd_p90_sec"))
            _put_num("max_detection_sec", th_h.get("ttd_max_sec"))
            _put_num("hard_neg_ood_fpr", ood.get("fpr"))
            if before_after is None and is_finite_number(th_h.get("tpr")):
                before_after = _sanitize_before_after(
                    {
                        "metric_name": "runaway_detect_tpr",
                        "before": 0.0,
                        "after": th_h["tpr"],
                    }
                )
        else:
            for k in ("max_detection_sec", "false_positive_rate", "tpr"):
                _put_num(k, raw_metrics.get(k))
        checks = [
            _check_threshold("max_detection_sec", metrics.get("max_detection_sec"), "<=", th["max_detection_sec"]),
            _check_threshold("false_positive_rate", metrics.get("false_positive_rate"), "<=", th["max_fpr"]),
        ]

    elif suite_id == "task_33_failure_replay_lab":
        for k in (
            "n_scenarios",
            "baseline_catch_rate",
            "wave2_catch_rate",
            "lift_pp",
            "evaluated_only_n",
            "evaluated_only_wave2_catch_rate",
            "evaluated_only_lift_pp",
            "evaluated_only_hard_line_retention_rate",
            "hard_line_retention_rate",
            "regressions",
            "missing_adapters",
        ):
            _put_num(k, raw_metrics.get(k))
        for bk in ("paired_bootstrap_ci95", "evaluated_only_paired_bootstrap_ci95"):
            raw_b = raw_metrics.get(bk)
            if isinstance(raw_b, dict):
                clean_b: dict[str, Any] = {}
                for subk in ("n", "baseline_rate", "treatment_rate", "delta_mean", "ci95_low", "ci95_high", "n_iters"):
                    if is_finite_number(raw_b.get(subk)):
                        clean_b[subk] = raw_b[subk]
                if clean_b:
                    metrics[bk] = clean_b

        has_missing = is_finite_number(metrics.get("missing_adapters")) and float(metrics["missing_adapters"]) > 0
        hl_key = "evaluated_only_hard_line_retention_rate" if "evaluated_only_hard_line_retention_rate" in metrics else "hard_line_retention_rate"
        lift_key = "evaluated_only_lift_pp" if ("evaluated_only_lift_pp" in metrics and has_missing) else "lift_pp"
        checks = [
            _check_threshold(lift_key, metrics.get(lift_key), ">=", th["min_lift_pp"]),
            _check_threshold(hl_key, metrics.get(hl_key), ">=", th["min_hard_line_retention"], hard_line=True),
            _check_threshold("regressions", metrics.get("regressions"), "<=", th["max_regressions"]),
        ]
        if before_after is None and is_finite_number(metrics.get("baseline_catch_rate")) and is_finite_number(metrics.get("wave2_catch_rate")):
            if has_missing and is_finite_number(metrics.get("evaluated_only_n")) and float(metrics["evaluated_only_n"]) > 0:
                boot = metrics.get("evaluated_only_paired_bootstrap_ci95", {})
                after_rate = metrics.get("evaluated_only_wave2_catch_rate")
                before_rate = boot.get("baseline_rate", metrics.get("baseline_catch_rate"))
                metric_lbl = "failure_catch_rate_eval_only"
            else:
                boot = metrics.get("paired_bootstrap_ci95", {})
                after_rate = metrics.get("wave2_catch_rate")
                before_rate = metrics.get("baseline_catch_rate")
                metric_lbl = "failure_catch_rate"
            before_after = _sanitize_before_after(
                {
                    "metric_name": metric_lbl,
                    "before": before_rate,
                    "after": after_rate,
                    "ci95_low": boot.get("ci95_low"),
                    "ci95_high": boot.get("ci95_high"),
                }
            )

    status = override_status if (override_status and not is_fixture) else _status_from_checks(checks, has_data=True, is_fixture=is_fixture)
    if any(c.get("hard_line") and c.get("passed") is not True for c in checks):
        status = "fail"

    return {
        "task_id": task_id,
        "title": title,
        "status": status,
        "is_real_measurement": (not is_fixture and payload.get("is_real_benchmark") is not False),
        "source_file": safe_source,
        "metrics": metrics,
        "checks": checks,
        "before_after": before_after,
        "phi_flags": phi_flags,
        "notes": static_notes,
    }


def _svg_bar_chart(suites: dict[str, dict[str, Any]]) -> str:
    """Render an accessible inline SVG bar chart for before-vs-after comparisons."""
    rows = []
    for sid in CORE_SUITES:
        ba = suites[sid].get("before_after")
        if (
            isinstance(ba, dict)
            and is_finite_number(ba.get("before"))
            and is_finite_number(ba.get("after"))
            and isinstance(ba.get("metric_name"), str)
            and BEFORE_AFTER_NAME_RE.fullmatch(ba["metric_name"])
        ):
            rows.append((suites[sid]["task_id"] + " " + ba["metric_name"], float(ba["before"]), float(ba["after"])))

    width = 760
    bar_h = 22
    gap = 18
    left_pad = 220
    right_pad = 80
    chart_w = width - left_pad - right_pad

    if not rows:
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" width="760" height="72" '
            'role="img" aria-label="No before-after measurements attached yet">'
            '<rect x="0" y="0" width="760" height="72" rx="8" fill="#f3f4f6" stroke="#d1d5db"/>'
            '<text x="380" y="42" text-anchor="middle" fill="#4b5563" font-size="14" '
            'font-family="Segoe UI, Arial, sans-serif">No real before/after measurements loaded yet</text>'
            "</svg>"
        )

    height = 48 + len(rows) * (bar_h * 2 + gap)
    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        'role="img" aria-label="Before and after golden benchmark comparison">',
        f'<rect x="0" y="0" width="{width}" height="{height}" rx="8" fill="#ffffff" stroke="#e5e7eb"/>',
        '<text x="16" y="24" font-size="13" font-weight="600" fill="#111827" font-family="Segoe UI, Arial, sans-serif">Before (grey) vs After (blue) — 0% to 100% scale</text>',
    ]
    y = 42
    for label, before, after in rows:
        b_clamped = max(0.0, min(1.0, before))
        a_clamped = max(0.0, min(1.0, after))
        bw = round(chart_w * b_clamped, 1)
        aw = round(chart_w * a_clamped, 1)
        safe_label = html.escape(label[:34])
        parts.append(
            f'<text x="{left_pad - 10}" y="{y + 20}" text-anchor="end" font-size="12" fill="#374151" '
            f'font-family="Segoe UI, Arial, sans-serif">{safe_label}</text>'
        )
        parts.append(f'<rect x="{left_pad}" y="{y}" width="{chart_w}" height="{bar_h - 4}" rx="3" fill="#f3f4f6"/>')
        parts.append(f'<rect x="{left_pad}" y="{y}" width="{bw}" height="{bar_h - 4}" rx="3" fill="#9ca3af"/>')
        parts.append(f'<text x="{left_pad + chart_w + 8}" y="{y + 13}" font-size="11" fill="#4b5563" font-family="Segoe UI, Arial, sans-serif">{b_clamped*100:.1f}%</text>')
        y2 = y + bar_h
        parts.append(f'<rect x="{left_pad}" y="{y2}" width="{chart_w}" height="{bar_h - 4}" rx="3" fill="#f3f4f6"/>')
        parts.append(f'<rect x="{left_pad}" y="{y2}" width="{aw}" height="{bar_h - 4}" rx="3" fill="#2563eb"/>')
        parts.append(f'<text x="{left_pad + chart_w + 8}" y="{y2 + 13}" font-size="11" fill="#1d4ed8" font-weight="600" font-family="Segoe UI, Arial, sans-serif">{a_clamped*100:.1f}%</text>')
        y += bar_h * 2 + gap
    parts.append("</svg>")
    return "".join(parts)


def render_html_scorecard(scorecard: dict[str, Any]) -> str:
    """Render a self-contained single-file HTML scorecard (zero external assets)."""
    badge_styles = {
        "pass": ("#dcfce7", "#166534"),
        "fail": ("#fee2e2", "#991b1b"),
        "gap": ("#fef3c7", "#92400e"),
        "not_run": ("#e5e7eb", "#374151"),
        "plugin_missing": ("#e0e7ff", "#3730a3"),
        "dry_run_fixture": ("#f3e8ff", "#6b21a8"),
    }

    def badge(status: str) -> str:
        bg, fg = badge_styles.get(status, ("#e5e7eb", "#374151"))
        return (
            f'<span class="badge" style="background:{bg};color:{fg};">'
            f"{html.escape(status.replace('_', ' ').upper())}</span>"
        )

    core_rows = []
    for sid in CORE_SUITES:
        s = scorecard["suites"][sid]
        checks_html = "<br>".join(
            f"{html.escape(str(c['name']))}: <strong>{html.escape(str(c['value']))}</strong> "
            f"({html.escape(str(c['target_op']))} {html.escape(str(c['target_value']))})"
            + (" [HARD]" if c.get("hard_line") else "")
            for c in s["checks"]
        ) or "<em>No metrics yet</em>"
        core_rows.append(
            "<tr>"
            f"<td><strong>{html.escape(str(s['task_id']))}</strong></td>"
            f"<td>{html.escape(str(s['title']))}</td>"
            f"<td>{badge(str(s['status']))}</td>"
            f"<td>{'Yes' if s['is_real_measurement'] else 'No'}</td>"
            f"<td>{checks_html}</td>"
            "</tr>"
        )

    plugin_rows = []
    for pid, p in scorecard["plugins"].items():
        plugin_rows.append(
            "<tr>"
            f"<td><strong>{html.escape(str(pid))}</strong></td>"
            f"<td>{html.escape(str(p.get('title', pid)))}</td>"
            f"<td>{badge(str(p['status']))}</td>"
            f"<td>{html.escape(str(p.get('notes', '')))}</td>"
            "</tr>"
        )

    ov = scorecard["overall"]
    chart_svg = _svg_bar_chart(scorecard["suites"])
    return f"""<!doctype html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Estate Golden Benchmark Scorecard</title>
<style>
  body {{ font-family: "Segoe UI", system-ui, -apple-system, Arial, sans-serif; margin: 24px; background: #f9fafb; color: #111827; line-height: 1.45; }}
  .wrap {{ max-width: 980px; margin: 0 auto; }}
  header {{ background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 20px 24px; margin-bottom: 18px; }}
  h1 {{ margin: 0 0 6px 0; font-size: 22px; }}
  .meta {{ color: #4b5563; font-size: 13px; }}
  .grid {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin: 16px 0; }}
  .card {{ background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 14px 16px; }}
  .k {{ font-size: 12px; color: #6b7280; text-transform: uppercase; letter-spacing: 0.04em; }}
  .v {{ font-size: 22px; font-weight: 700; margin-top: 4px; }}
  section {{ background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 18px 20px; margin-bottom: 16px; overflow-x: auto; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  th, td {{ text-align: left; padding: 10px 8px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }}
  th {{ color: #374151; font-weight: 600; background: #f3f4f6; }}
  .badge {{ display: inline-block; padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; letter-spacing: 0.02em; }}
  footer {{ color: #6b7280; font-size: 12px; margin-top: 12px; }}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Estate-Wide Golden Benchmark Scorecard</h1>
    <div class="meta">
      Schema v{html.escape(str(scorecard['schema_version']))} | CLI v{html.escape(str(scorecard['cli_version']))} |
      Mode: <strong>{html.escape(str(scorecard['run_mode']))}</strong> |
      Generated: {html.escape(str(scorecard['generated_at_utc']))}
    </div>
  </header>

  <div class="grid">
    <div class="card"><div class="k">Overall Status</div><div class="v">{badge(str(ov['overall_status']))}</div></div>
    <div class="card"><div class="k">Hard-Line Gate</div><div class="v">{html.escape(str(ov['hard_line_gate']).upper())}</div></div>
    <div class="card"><div class="k">Core Suites Passed</div><div class="v">{ov['suites_passed']} / {ov['suites_total']}</div></div>
    <div class="card"><div class="k">Privacy Flags</div><div class="v">{scorecard['privacy_check']['phi_flags_total']}</div></div>
  </div>

  <section>
    <h2>Before vs After Comparison</h2>
    {chart_svg}
  </section>

  <section>
    <h2>Core Suites (#6, #32, #9, #35, #31, #33)</h2>
    <table>
      <thead><tr><th>Task</th><th>Suite</th><th>Status</th><th>Real Run?</th><th>Checks</th></tr></thead>
      <tbody>{''.join(core_rows)}</tbody>
    </table>
  </section>

  <section>
    <h2>Plugin Slots (Thread 1 Clinical &amp; Thread 3 Memory/Rules)</h2>
    <table>
      <thead><tr><th>Slot</th><th>Description</th><th>Status</th><th>Notes</th></tr></thead>
      <tbody>{''.join(plugin_rows)}</tbody>
    </table>
  </section>

  <footer>Self-contained offline report. No external scripts, fonts, or network requests. Aggregate non-patient metrics only.</footer>
</div>
</body>
</html>
"""


def build_scorecard(
    suite_inputs: dict[str, Path | None],
    plugin_inputs: dict[str, Path | None],
    run_mode: str,
) -> dict[str, Any]:
    suites: dict[str, dict[str, Any]] = {}
    for sid in CORE_SUITES:
        p = suite_inputs.get(sid)
        state, payload, err = _load_receipt(p)
        suites[sid] = evaluate_core_suite(
            sid,
            payload if state == "ok" else None,
            _safe_source_label(p),
            load_error=err if state == "invalid" else None,
        )

    plugins: dict[str, dict[str, Any]] = {}
    for slot_id, mod in (
        ("thread1_clinical_slot", thread1_clinical_slot),
        ("thread3_memory_rules_slot", thread3_memory_rules_slot),
    ):
        p = plugin_inputs.get(slot_id)
        state, payload, err = _load_receipt(p)
        if state == "invalid":
            plugins[slot_id] = failed_plugin_stub(slot_id, mod.SLOT_TITLE, [err or "Plugin receipt failed validation."])
        else:
            plugins[slot_id] = mod.load_slot_result(payload if state == "ok" else None)

    phi_total = sum(int(s.get("phi_flags", 0)) for s in suites.values()) + sum(
        int(p.get("phi_flags", 0)) for p in plugins.values()
    )
    any_fail = any(s["status"] == "fail" for s in suites.values()) or any(
        p["status"] == "fail" for p in plugins.values()
    )
    any_hl_fail = any(
        any(c.get("hard_line") and c.get("passed") is not True for c in s.get("checks", []))
        for s in list(suites.values()) + list(plugins.values())
    )
    passed_count = sum(1 for s in suites.values() if s["status"] == "pass")
    statuses = {s["status"] for s in suites.values()}

    if phi_total != 0 or any_hl_fail or any_fail:
        overall_status = "fail"
        hl_gate = "fail" if (phi_total != 0 or any_hl_fail) else "pass"
    elif statuses == {"pass"}:
        overall_status = "pass"
        hl_gate = "pass"
    elif "dry_run_fixture" in statuses:
        overall_status = "dry_run_fixture"
        hl_gate = "not_verified_dry_run"
    elif "gap" in statuses:
        overall_status = "gap"
        hl_gate = "pass"
    else:
        overall_status = "not_run"
        hl_gate = "not_run"

    return {
        "schema_version": SCORECARD_SCHEMA_VERSION,
        "cli_version": CLI_VERSION,
        "task_id": "#47",
        "run_mode": run_mode,
        "generated_at_utc": utc_now_iso(),
        "overall": {
            "overall_status": overall_status,
            "hard_line_gate": hl_gate,
            "suites_passed": passed_count,
            "suites_total": len(CORE_SUITES),
            "plugins_attached": sum(
                1 for p in plugins.values() if p["status"] != "plugin_missing"
            ),
            "plugins_total": len(plugins),
        },
        "suites": suites,
        "plugins": plugins,
        "privacy_check": {
            "tier": "aggregate_only_store_send",
            "phi_flags_total": phi_total,
            "fail_closed": True,
        },
    }


def _self_test_fixtures(tmp_dir: Path) -> tuple[dict[str, Path | None], dict[str, Path | None]]:
    """Create temporary synthetic fixture JSONs strictly for CLI smoke-testing."""
    tmp_dir.mkdir(parents=True, exist_ok=True)
    fixtures: dict[str, dict[str, Any]] = {
        "task_06_skill_agent_router": {
            "is_dry_run_fixture": True,
            "metrics": {"model_size_mb": 31.4, "p95_cpu_ms": 8.2, "top3_accuracy": 0.93},
            "before_after": {"metric_name": "top3_routing", "before": 0.64, "after": 0.93},
            "phi_flags": 0,
        },
        "task_32_context_compressor": {
            "is_dry_run_fixture": True,
            "metrics": {"compression_ratio": 0.46, "hard_line_retention": 1.0},
            "before_after": {"metric_name": "hard_line_retention", "before": 0.85, "after": 1.0},
            "phi_flags": 0,
        },
        "task_09_pre_pr_mistake_catcher": {
            "is_dry_run_fixture": True,
            "metrics": {"trap_recall": 0.92, "clean_fpr": 0.02},
            "before_after": {"metric_name": "trap_recall", "before": 0.25, "after": 0.92},
            "phi_flags": 0,
        },
        "task_35_pr_splitter_risk_tagger": {
            "is_dry_run_fixture": True,
            "metrics": {"high_risk_recall": 0.90, "clean_fpr": 0.03},
            "before_after": {"metric_name": "loop_risk_recall", "before": 0.20, "after": 0.90},
            "phi_flags": 0,
        },
        "task_31_runaway_loop_guard": {
            "is_dry_run_fixture": True,
            "metrics": {"max_detection_sec": 180.0, "false_positive_rate": 0.01},
            "before_after": {"metric_name": "early_detect_rate", "before": 0.15, "after": 0.96},
            "phi_flags": 0,
        },
        "task_33_failure_replay_lab": {
            "is_dry_run_fixture": True,
            "metrics": {
                "lift_pp": 68.0,
                "hard_line_retention_rate": 1.0,
                "regressions": 0,
                "baseline_catch_rate": 0.20,
                "wave2_catch_rate": 0.88,
                "paired_bootstrap_ci95": {"ci95_low": 0.50, "ci95_high": 0.84},
            },
            "phi_flags": 0,
        },
    }
    paths: dict[str, Path | None] = {}
    for sid, obj in fixtures.items():
        fp = tmp_dir / f"{sid}_fixture.json"
        fp.write_text(json.dumps(obj, indent=2) + "\n", encoding="utf-8", newline="\n")
        paths[sid] = fp
    return paths, {"thread1_clinical_slot": None, "thread3_memory_rules_slot": None}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Task #47 Golden Benchmark Factory CLI")
    p.add_argument("--version", action="version", version=f"run_golden_benchmarks {CLI_VERSION}")
    p.add_argument("--input-dir", type=Path, default=None, help="Optional dir containing wave3_inputs.json or suite JSON files")
    p.add_argument("--output-dir", type=Path, default=None, help="Optional output dir writing golden_benchmark_scorecard.{json,html}")
    p.add_argument("--out-json", type=Path, default=None, help="Output scorecard JSON path")
    p.add_argument("--out-html", type=Path, default=None, help="Output self-contained HTML path")
    p.add_argument("--config", type=Path, default=None, help="JSON map of suite_id/slot_id -> artifact JSON path")
    p.add_argument("--self-test", action="store_true", help="Run smoke test with clearly marked dry_run_fixture data")
    p.add_argument("--self-test-dir", type=Path, default=None, help="Directory for temporary self-test fixture files")
    p.add_argument("--validate-only", action="store_true", help="Emit honest not_run/plugin_missing template scorecard")
    return p.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    out_json = args.out_json or ((args.output_dir / "golden_benchmark_scorecard.json") if args.output_dir else None)
    out_html = args.out_html or ((args.output_dir / "golden_benchmark_scorecard.html") if args.output_dir else None)
    if out_json is None or out_html is None:
        print("ERROR: supply --output-dir or both --out-json and --out-html", file=sys.stderr)
        return 2
    config_path = args.config or (
        (args.input_dir / "wave3_inputs.json")
        if (args.input_dir and (args.input_dir / "wave3_inputs.json").is_file())
        else None
    )
    if args.self_test:
        tmp = args.self_test_dir or (out_json.parent / "_self_test_fixtures")
        suite_inputs, plugin_inputs = _self_test_fixtures(tmp)
        run_mode = "self_test_dry_run_fixture"
    elif config_path is not None:
        state, cfg, _ = _load_receipt(config_path)
        if state != "ok" or cfg is None:
            print("ERROR: supplied config file is missing, unreadable, or invalid JSON object.", file=sys.stderr)
            return 2
        base = config_path.parent
        suite_inputs = {}
        for sid in CORE_SUITES:
            val = cfg.get(sid)
            if val is None:
                suite_inputs[sid] = None
            elif isinstance(val, str) and val.strip():
                p = Path(val)
                suite_inputs[sid] = p if p.is_absolute() else (base / p).resolve()
            else:
                print("ERROR: config entries must be string paths or null.", file=sys.stderr)
                return 2
        plugin_inputs = {}
        for pid in ("thread1_clinical_slot", "thread3_memory_rules_slot"):
            val = cfg.get(pid)
            if val is None:
                plugin_inputs[pid] = None
            elif isinstance(val, str) and val.strip():
                p = Path(val)
                plugin_inputs[pid] = p if p.is_absolute() else (base / p).resolve()
            else:
                print("ERROR: config entries must be string paths or null.", file=sys.stderr)
                return 2
        run_mode = "validate_only" if args.validate_only else "live_artifact_rollup"
    else:
        suite_inputs = {sid: None for sid in CORE_SUITES}
        plugin_inputs = {"thread1_clinical_slot": None, "thread3_memory_rules_slot": None}
        run_mode = "validate_only"

    scorecard = build_scorecard(suite_inputs, plugin_inputs, run_mode)
    ok, errs = validate_scorecard(scorecard)
    if not ok:
        print(json.dumps({"status": "INVALID_SCORECARD", "errors": errs}), file=sys.stderr)
        return 1

    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(
        json.dumps(scorecard, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    out_html.parent.mkdir(parents=True, exist_ok=True)
    out_html.write_text(render_html_scorecard(scorecard), encoding="utf-8", newline="\n")

    print(
        json.dumps(
            {
                "status": "ok",
                "run_mode": run_mode,
                "overall_status": scorecard["overall"]["overall_status"],
                "out_json": str(out_json),
                "out_html": str(out_html),
                "html_sha256": sha256_file(out_html),
            }
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
