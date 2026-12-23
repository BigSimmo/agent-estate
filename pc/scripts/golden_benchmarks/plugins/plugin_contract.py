"""Versioned Plugin Contract v1.0 for Task #47 Golden Benchmark Factory.

Enforces aggregate-only, privacy-safe plugin interchange between Thread 1
(clinical RAG/safety), Thread 3 (memory & rules), and this benchmark factory.
Pure Python stdlib only. Fail-closed on missing/nonzero phi_flags or disallowed keys.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
import math
import re
from typing import Any

PLUGIN_API_VERSION = "1.0.0"
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

DISALLOWED_PAYLOAD_KEYS: frozenset[str] = frozenset(
    {
        "patient_name",
        "umrn",
        "mrn",
        "raw_email",
        "raw_mail",
        "wa_health_mail",
        "bucket3_text",
        "bucket_3_text",
        "api_key",
        "secret",
        "token",
        "password",
        "raw_prompt_log",
        "transcript",
    }
)


@dataclass
class PluginMetric:
    name: str
    value: float | int | bool | None
    unit: str
    target_op: str  # ">=" | "<=" | "==" | "info"
    target_value: float | int | bool | None = None
    ci95_low: float | None = None
    ci95_high: float | None = None
    hard_line: bool = False
    passed: bool | None = None


@dataclass
class PluginEnvelope:
    """Standardised output envelope returned by any benchmark plugin slot."""

    plugin_api_version: str
    slot_id: str
    suite_name: str
    suite_version: str
    status: str  # "pass" | "fail" | "gap" | "not_run" | "plugin_missing"
    generated_at_utc: str
    is_real_measurement: bool
    metrics: list[dict[str, Any]]
    sample_size: int
    provenance_sha256: str
    phi_flags: int = 0
    notes: str = ""
    extra: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _scan_disallowed_keys(obj: Any, path: str = "$") -> list[str]:
    hits: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            kl = str(k).lower()
            if kl in DISALLOWED_PAYLOAD_KEYS:
                hits.append(f"disallowed key '{k}' at {path}")
            hits.extend(_scan_disallowed_keys(v, f"{path}.{k}"))
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            hits.extend(_scan_disallowed_keys(item, f"{path}[{idx}]"))
    return hits


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def evaluate_metric_check(metric: dict[str, Any]) -> bool | None:
    op = metric.get("target_op", "info")
    val = metric.get("value")
    tgt = metric.get("target_value")
    if op == "info" or val is None or tgt is None:
        return None
    if isinstance(val, bool) or isinstance(tgt, bool):
        return False if op in (">=", "<=") else (val == tgt)
    if op == ">=":
        return _is_finite_number(val) and _is_finite_number(tgt) and float(val) >= float(tgt)
    if op == "<=":
        return _is_finite_number(val) and _is_finite_number(tgt) and float(val) <= float(tgt)
    if op == "==":
        if isinstance(val, (int, float)) or isinstance(tgt, (int, float)):
            return _is_finite_number(val) and _is_finite_number(tgt) and float(val) == float(tgt)
        return val == tgt
    raise ValueError(f"Unsupported target_op: {op!r}")


def validate_plugin_envelope(
    doc: dict[str, Any],
    expected_slot_id: str,
    required_metrics: tuple[str, ...] = (),
) -> tuple[bool, list[str]]:
    """Fail-closed validation for any plugin result JSON."""
    errors: list[str] = []
    if not isinstance(doc, dict):
        return False, ["plugin envelope must be a JSON object"]

    if doc.get("plugin_api_version") != PLUGIN_API_VERSION:
        errors.append(
            f"plugin_api_version mismatch: got {doc.get('plugin_api_version')!r}, expected {PLUGIN_API_VERSION!r}"
        )

    if doc.get("slot_id") != expected_slot_id:
        errors.append(
            f"slot_id mismatch: got {doc.get('slot_id')!r}, expected {expected_slot_id!r}"
        )

    for key in (
        "suite_name",
        "suite_version",
        "status",
        "generated_at_utc",
        "is_real_measurement",
        "metrics",
        "sample_size",
        "provenance_sha256",
        "phi_flags",
    ):
        if key not in doc:
            errors.append(f"plugin envelope missing required key '{key}'")

    sha = doc.get("provenance_sha256")
    if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha.lower()):
        errors.append("FAIL-CLOSED: provenance_sha256 must be a 64-character hex SHA-256 string")

    if doc.get("phi_flags") != 0 or isinstance(doc.get("phi_flags"), bool):
        errors.append("FAIL-CLOSED privacy error: phi_flags must be integer 0")

    errors.extend(_scan_disallowed_keys(doc))

    metrics = doc.get("metrics")
    if not isinstance(metrics, list):
        errors.append("'metrics' must be a list")
    else:
        seen = {m.get("name") for m in metrics if isinstance(m, dict)}
        for req in required_metrics:
            if req not in seen:
                errors.append(f"missing required metric '{req}'")
        for idx, m in enumerate(metrics):
            if not isinstance(m, dict) or "name" not in m or "value" not in m:
                errors.append(f"metrics[{idx}] must be an object with 'name' and 'value'")
                continue
            val = m.get("value")
            op = m.get("target_op", "info")
            if isinstance(val, (int, float)) and not isinstance(val, bool) and not math.isfinite(float(val)):
                errors.append(f"FAIL-CLOSED: metrics[{idx}].value must be finite (got {val!r})")
            elif op in (">=", "<=") and val is not None and not _is_finite_number(val):
                errors.append(f"FAIL-CLOSED: metrics[{idx}].value must be a finite number for target_op '{op}'")
            tgt = m.get("target_value")
            if isinstance(tgt, (int, float)) and not isinstance(tgt, bool) and not math.isfinite(float(tgt)):
                errors.append(f"FAIL-CLOSED: metrics[{idx}].target_value must be finite (got {tgt!r})")
            elif op in (">=", "<=") and tgt is not None and not _is_finite_number(tgt):
                errors.append(f"FAIL-CLOSED: metrics[{idx}].target_value must be a finite number for target_op '{op}'")

    if doc.get("status") not in {"pass", "fail", "gap", "not_run", "plugin_missing", "dry_run_fixture"}:
        errors.append(f"invalid status: {doc.get('status')!r}")

    return len(errors) == 0, errors


def missing_plugin_stub(slot_id: str, title: str, schema_ref: str) -> dict[str, Any]:
    """Honest placeholder when an external thread plugin output is not yet supplied."""
    return {
        "slot_id": slot_id,
        "title": title,
        "plugin_api_version": PLUGIN_API_VERSION,
        "status": "plugin_missing",
        "is_real_measurement": False,
        "schema_ref": schema_ref,
        "metrics": [],
        "checks": [],
        "notes": f"Plugin output not supplied yet; attach JSON matching {schema_ref}.",
        "phi_flags": 0,
    }
