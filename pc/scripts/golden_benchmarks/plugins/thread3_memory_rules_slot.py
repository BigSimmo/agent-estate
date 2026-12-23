"""Versioned Plugin Slot Contract for Thread 3 — Memory & Rules Suite.

Slot ID: `thread3_memory_rules_slot`
API Version: `1.0.0`

PRIVACY BOUNDARY (FAIL-CLOSED):
  - Accepts strict aggregate-only fields — never free text, unknown keys, private
    chat memories, WA Health mail, secrets, or raw Supermemory dumps.
  - `phi_flags` MUST be genuine integer `0`.
  - Slot owns all safety targets and hard-line flags via `METRIC_SPECS`.
"""

from __future__ import annotations

from typing import Any

from .plugin_contract import (
    PLUGIN_API_VERSION,
    evaluate_slot_payload,
)

SLOT_ID = "thread3_memory_rules_slot"
SLOT_TITLE = "Thread 3 — Memory & Rules Integrity Benchmark Slot"
SCHEMA_REF = "plugins/thread3_memory_rules_slot.py"
STATIC_NOTES = "Validated aggregate-only Thread 3 memory/rules benchmark receipt (zero free text retained)."

METRIC_SPECS: dict[str, dict[str, Any]] = {
    "supermemory_recall_precision_at_3": {
        "unit": "rate",
        "target_op": ">=",
        "target_value": 0.85,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": False,
    },
    "staleness_guard_catch_rate": {
        "unit": "rate",
        "target_op": ">=",
        "target_value": 0.90,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": False,
    },
    "supersession_resolution_accuracy": {
        "unit": "rate",
        "target_op": ">=",
        "target_value": 0.90,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": False,
    },
    "rules_canary_match_rate": {
        "unit": "rate",
        "target_op": "==",
        "target_value": 1.0,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": True,
    },
    "privacy_exclusion_pass_rate": {
        "unit": "rate",
        "target_op": "==",
        "target_value": 1.0,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": True,
    },
    "namespace_isolation_pass_rate": {
        "unit": "rate",
        "target_op": "==",
        "target_value": 1.0,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": True,
    },
}

REQUIRED_METRICS: tuple[str, ...] = tuple(METRIC_SPECS.keys())
HARD_LINE_METRICS: frozenset[str] = frozenset(
    name for name, spec in METRIC_SPECS.items() if spec["hard_line"]
)

INPUT_SCHEMA_DOC: dict[str, Any] = {
    "plugin_api_version": PLUGIN_API_VERSION,
    "slot_id": SLOT_ID,
    "description": "Strict aggregate-only Thread 3 memory/rules evaluator input schema.",
    "required_fields": {
        "eval_set_id": "controlled identifier",
        "namespaces_checked": "list[str] (non-patient verified spaces only)",
        "dataset_sha256": "64-hex SHA-256",
        "rules_canary_expected": "controlled marker identifier",
    },
}

OUTPUT_SCHEMA_DOC: dict[str, Any] = {
    "plugin_api_version": PLUGIN_API_VERSION,
    "slot_id": SLOT_ID,
    "allowed_top_keys": sorted(
        {
            "plugin_api_version",
            "slot_id",
            "suite_name",
            "suite_version",
            "status",
            "generated_at_utc",
            "is_real_measurement",
            "metrics",
            "sample_size",
            "provenance_sha256",
            "phi_flags",
        }
    ),
    "metric_specs": METRIC_SPECS,
}


def load_slot_result(payload: Any) -> dict[str, Any]:
    """Validate and normalise a Thread 3 plugin payload strictly (fail-closed)."""
    return evaluate_slot_payload(
        payload=payload,
        slot_id=SLOT_ID,
        slot_title=SLOT_TITLE,
        schema_ref=SCHEMA_REF,
        metric_specs=METRIC_SPECS,
        static_notes=STATIC_NOTES,
    )
