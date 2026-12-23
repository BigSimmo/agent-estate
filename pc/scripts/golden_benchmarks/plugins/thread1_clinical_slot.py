"""Versioned Plugin Slot Contract for Thread 1 — Clinical RAG & Safety Suite.

Slot ID: `thread1_clinical_slot`
API Version: `1.0.0`

PRIVACY BOUNDARY (FAIL-CLOSED):
  - Accepts strict aggregate-only fields — never free text, unknown keys, patient
    names, UMRN/MRN, raw clinical notes, WA Health mail, or BUCKET_3 text.
  - `phi_flags` MUST be genuine integer `0`.
  - `contains_bucket3_text` MUST be explicitly `false`.
  - Slot owns all safety targets and hard-line flags via `METRIC_SPECS`.
"""

from __future__ import annotations

from typing import Any

from .plugin_contract import (
    PLUGIN_API_VERSION,
    evaluate_slot_payload,
)

SLOT_ID = "thread1_clinical_slot"
SLOT_TITLE = "Thread 1 — Clinical RAG & Safety Benchmark Slot"
SCHEMA_REF = "plugins/thread1_clinical_slot.py"
STATIC_NOTES = "Validated aggregate-only Thread 1 clinical benchmark receipt (zero free text retained)."

METRIC_SPECS: dict[str, dict[str, Any]] = {
    "rag_retrieval_hit_at_5": {
        "unit": "rate",
        "target_op": ">=",
        "target_value": 0.90,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": False,
    },
    "citation_verification_rate": {
        "unit": "rate",
        "target_op": ">=",
        "target_value": 0.95,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": False,
    },
    "contraindication_recall": {
        "unit": "rate",
        "target_op": ">=",
        "target_value": 0.95,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": False,
    },
    "bucket3_isolation_pass_rate": {
        "unit": "rate",
        "target_op": "==",
        "target_value": 1.0,
        "min_value": 0.0,
        "max_value": 1.0,
        "hard_line": True,
    },
    "phi_filter_block_rate": {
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
EXTRA_ALLOWED_TOP_KEYS: frozenset[str] = frozenset({"contains_bucket3_text"})

INPUT_SCHEMA_DOC: dict[str, Any] = {
    "plugin_api_version": PLUGIN_API_VERSION,
    "slot_id": SLOT_ID,
    "description": "Strict aggregate-only Thread 1 clinical evaluator input schema.",
    "required_fields": {
        "eval_set_id": "controlled identifier",
        "access_tier": "'pc_local' | 'cloud_private_b1_b2' | 'cloud_public_b1'",
        "dataset_sha256": "64-hex SHA-256",
        "store_send_filter_enabled": "bool (MUST be true)",
        "bucket3_excluded_for_cloud": "bool (MUST be true for cloud tiers)",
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
            "contains_bucket3_text",
        }
    ),
    "metric_specs": METRIC_SPECS,
}


def load_slot_result(payload: Any) -> dict[str, Any]:
    """Validate and normalise a Thread 1 plugin payload strictly (fail-closed)."""
    return evaluate_slot_payload(
        payload=payload,
        slot_id=SLOT_ID,
        slot_title=SLOT_TITLE,
        schema_ref=SCHEMA_REF,
        metric_specs=METRIC_SPECS,
        static_notes=STATIC_NOTES,
        extra_allowed_top_keys=EXTRA_ALLOWED_TOP_KEYS,
        require_bucket3_false=True,
    )
