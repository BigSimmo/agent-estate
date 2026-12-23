"""Versioned Plugin Slot Contract for Thread 3 — Memory & Rules Suite.

Slot ID: `thread3_memory_rules_slot`
API Version: `1.0.0`

PRIVACY BOUNDARY (FAIL-CLOSED):
  - Accepts AGGREGATE metrics ONLY — never private chat memories, WA Health mail,
    tokens/secrets, or raw Supermemory dumps.
  - `phi_flags` MUST equal integer `0`.
  - Hard-line metrics (`rules_canary_match_rate`, `privacy_exclusion_pass_rate`,
    `namespace_isolation_pass_rate`) MUST equal `1.0` (100%).
"""

from __future__ import annotations

from typing import Any

from .plugin_contract import (
    PLUGIN_API_VERSION,
    evaluate_metric_check,
    missing_plugin_stub,
    validate_plugin_envelope,
)

SLOT_ID = "thread3_memory_rules_slot"
SLOT_TITLE = "Thread 3 — Memory & Rules Integrity Benchmark Slot"

REQUIRED_METRICS: tuple[str, ...] = (
    "supermemory_recall_precision_at_3",
    "staleness_guard_catch_rate",
    "supersession_resolution_accuracy",
    "rules_canary_match_rate",
    "privacy_exclusion_pass_rate",
    "namespace_isolation_pass_rate",
)

HARD_LINE_METRICS: frozenset[str] = frozenset(
    {
        "rules_canary_match_rate",
        "privacy_exclusion_pass_rate",
        "namespace_isolation_pass_rate",
    }
)

INPUT_SCHEMA_DOC: dict[str, Any] = {
    "plugin_api_version": PLUGIN_API_VERSION,
    "slot_id": SLOT_ID,
    "description": "Input configuration passed by caller to Thread 3 memory/rules evaluator (aggregate-only).",
    "required_fields": {
        "eval_set_id": "str (e.g. thread3_memory_rules_v1)",
        "namespaces_checked": "list[str] (non-patient verified spaces only)",
        "dataset_sha256": "str (64-hex SHA-256 of sanitised fixture)",
        "rules_canary_expected": "str (marker string verified without modifying rules)",
    },
    "forbidden_fields": ["raw_memory_dump", "private_chat", "wa_health_mail", "api_key", "secret"],
}

OUTPUT_SCHEMA_DOC: dict[str, Any] = {
    "plugin_api_version": PLUGIN_API_VERSION,
    "slot_id": SLOT_ID,
    "suite_name": "str",
    "suite_version": "str",
    "status": "'pass' | 'fail' | 'gap' | 'not_run'",
    "generated_at_utc": "ISO-8601 UTC string",
    "is_real_measurement": "bool",
    "sample_size": "int",
    "provenance_sha256": "str (64-hex SHA-256)",
    "phi_flags": "int (MUST be 0)",
    "metrics": [
        {"name": "supermemory_recall_precision_at_3", "value": "float 0..1", "unit": "rate", "target_op": ">=", "target_value": 0.85},
        {"name": "staleness_guard_catch_rate", "value": "float 0..1", "unit": "rate", "target_op": ">=", "target_value": 0.90},
        {"name": "supersession_resolution_accuracy", "value": "float 0..1", "unit": "rate", "target_op": ">=", "target_value": 0.90},
        {"name": "rules_canary_match_rate", "value": "float 0..1", "unit": "rate", "target_op": "==", "target_value": 1.0, "hard_line": True},
        {"name": "privacy_exclusion_pass_rate", "value": "float 0..1", "unit": "rate", "target_op": "==", "target_value": 1.0, "hard_line": True},
        {"name": "namespace_isolation_pass_rate", "value": "float 0..1", "unit": "rate", "target_op": "==", "target_value": 1.0, "hard_line": True},
    ],
}


def load_slot_result(payload: dict[str, Any] | None) -> dict[str, Any]:
    """Validate and normalise a Thread 3 plugin payload (fail-closed)."""
    if payload is None:
        return missing_plugin_stub(SLOT_ID, SLOT_TITLE, "plugins/thread3_memory_rules_slot.py")

    ok, errors = validate_plugin_envelope(payload, SLOT_ID, REQUIRED_METRICS)
    if not ok:
        return {
            "slot_id": SLOT_ID,
            "title": SLOT_TITLE,
            "plugin_api_version": PLUGIN_API_VERSION,
            "status": "fail",
            "is_real_measurement": False,
            "metrics": [],
            "checks": [{"name": "schema_privacy_validation", "passed": False, "detail": "; ".join(errors)}],
            "errors": errors,
            "phi_flags": 0,
        }

    checks = []
    hard_line_failed = False
    any_failed = False
    for m in payload["metrics"]:
        passed = evaluate_metric_check(m)
        is_hl = m.get("name") in HARD_LINE_METRICS or bool(m.get("hard_line"))
        if passed is False:
            any_failed = True
            if is_hl:
                hard_line_failed = True
        checks.append(
            {
                "name": m["name"],
                "value": m["value"],
                "target_op": m.get("target_op", "info"),
                "target_value": m.get("target_value"),
                "hard_line": is_hl,
                "passed": passed,
            }
        )

    status = payload["status"]
    if hard_line_failed:
        status = "fail"
    elif any_failed and status == "pass":
        status = "gap"

    return {
        "slot_id": SLOT_ID,
        "title": SLOT_TITLE,
        "plugin_api_version": PLUGIN_API_VERSION,
        "suite_name": payload["suite_name"],
        "suite_version": payload["suite_version"],
        "status": status,
        "is_real_measurement": bool(payload["is_real_measurement"]),
        "sample_size": int(payload["sample_size"]),
        "provenance_sha256": payload["provenance_sha256"],
        "metrics": payload["metrics"],
        "checks": checks,
        "notes": payload.get("notes", ""),
        "phi_flags": 0,
    }
