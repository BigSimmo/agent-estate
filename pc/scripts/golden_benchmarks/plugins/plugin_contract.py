"""Versioned Plugin Contract v1.0 for Task #47 Golden Benchmark Factory.

Enforces strict aggregate-only, privacy-safe plugin interchange between Thread 1
(clinical RAG/safety), Thread 3 (memory & rules), and this benchmark factory.
Pure Python stdlib only. Fail-closed on missing/nonzero phi_flags, unknown keys,
uncontrolled strings, non-finite numbers, or weakened safety specs.
Never echoes untrusted input values or unknown key names into error messages.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import datetime
import math
import re
from typing import Any

PLUGIN_API_VERSION = "1.0.0"

SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SUITE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SUITE_VERSION_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){0,2}(?:-[A-Za-z0-9.-]{1,16})?$")
ISO_UTC_RE = re.compile(
    r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|\+00:00)$"
)

CONTROLLED_UNITS: frozenset[str] = frozenset(
    {"rate", "ratio", "count", "ms", "mb", "sec", "pp", "pct"}
)
CONTROLLED_OPS: frozenset[str] = frozenset({">=", "<=", "==", "info"})
ALLOWED_ENVELOPE_STATUSES: frozenset[str] = frozenset(
    {"pass", "fail", "gap", "not_run", "plugin_missing", "dry_run_fixture"}
)

BASE_ALLOWED_ENVELOPE_KEYS: frozenset[str] = frozenset(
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
)

ALLOWED_METRIC_KEYS: frozenset[str] = frozenset(
    {
        "name",
        "value",
        "unit",
        "target_op",
        "target_value",
        "ci95_low",
        "ci95_high",
        "hard_line",
    }
)


@dataclass
class PluginMetric:
    name: str
    value: float | int
    unit: str
    target_op: str  # ">=" | "<=" | "=="
    target_value: float | int
    ci95_low: float | None = None
    ci95_high: float | None = None
    hard_line: bool = False


@dataclass
class PluginEnvelope:
    """Standardised aggregate-only envelope returned by any benchmark plugin slot."""

    plugin_api_version: str
    slot_id: str
    suite_name: str
    suite_version: str
    status: str
    generated_at_utc: str
    is_real_measurement: bool
    metrics: list[dict[str, Any]]
    sample_size: int
    provenance_sha256: str
    phi_flags: int = 0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def is_genuine_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val))


def is_valid_iso_utc(val: Any) -> bool:
    if not isinstance(val, str) or not ISO_UTC_RE.fullmatch(val):
        return False
    try:
        datetime.fromisoformat(val.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def evaluate_metric_check(metric: dict[str, Any]) -> bool | None:
    """Evaluate a single numeric metric comparison strictly against finite values."""
    op = metric.get("target_op", "info")
    val = metric.get("value")
    tgt = metric.get("target_value")
    if op == "info" or val is None or tgt is None:
        return None
    if not is_finite_number(val) or not is_finite_number(tgt):
        return False
    vf = float(val)
    tf = float(tgt)
    if op == ">=":
        return vf >= tf
    if op == "<=":
        return vf <= tf
    if op == "==":
        return abs(vf - tf) < 1e-12
    return False


def validate_plugin_envelope(
    doc: Any,
    expected_slot_id: str,
    required_metrics: tuple[str, ...] = (),
    metric_specs: dict[str, dict[str, Any]] | None = None,
    extra_allowed_top_keys: frozenset[str] = frozenset(),
) -> tuple[bool, list[str]]:
    """Fail-closed validation for any plugin result JSON.

    Error strings are fixed safe diagnostics only; untrusted values and unknown
    key names are never echoed.
    """
    errors: list[str] = []
    if not isinstance(doc, dict):
        return False, ["Plugin receipt must be a JSON object."]

    allowed_top = BASE_ALLOWED_ENVELOPE_KEYS | extra_allowed_top_keys
    if not set(doc.keys()).issubset(allowed_top):
        errors.append("Envelope contains disallowed or unknown top-level key.")

    for key in BASE_ALLOWED_ENVELOPE_KEYS:
        if key not in doc:
            errors.append("Envelope is missing a required top-level field.")
            break

    if not isinstance(doc.get("plugin_api_version"), str) or doc.get("plugin_api_version") != PLUGIN_API_VERSION:
        errors.append("Plugin API version does not match contract.")

    if not isinstance(doc.get("slot_id"), str) or doc.get("slot_id") != expected_slot_id:
        errors.append("Plugin slot_id does not match expected slot.")

    suite_name = doc.get("suite_name")
    if not isinstance(suite_name, str) or not SUITE_NAME_RE.fullmatch(suite_name):
        errors.append("Field suite_name failed controlled identifier validation.")

    suite_version = doc.get("suite_version")
    if not isinstance(suite_version, str) or not SUITE_VERSION_RE.fullmatch(suite_version):
        errors.append("Field suite_version failed controlled version validation.")

    status = doc.get("status")
    if not isinstance(status, str) or status not in ALLOWED_ENVELOPE_STATUSES:
        errors.append("Field status is not in the allowed status set.")

    if not is_valid_iso_utc(doc.get("generated_at_utc")):
        errors.append("Field generated_at_utc must be a valid ISO-8601 UTC timestamp.")

    is_real = doc.get("is_real_measurement")
    if not isinstance(is_real, bool):
        errors.append("Field is_real_measurement must be a boolean.")

    sample_size = doc.get("sample_size")
    if not is_genuine_int(sample_size) or sample_size < 0 or (is_real is True and sample_size < 1):
        errors.append("Field sample_size must be a valid non-negative integer (>= 1 when real).")

    sha = doc.get("provenance_sha256")
    if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha.lower()):
        errors.append("Field provenance_sha256 must be a 64-character hex SHA-256 string.")

    phi_flags = doc.get("phi_flags")
    if not is_genuine_int(phi_flags) or phi_flags != 0:
        errors.append("Privacy gate failed: phi_flags must be integer 0.")

    metrics = doc.get("metrics")
    if not isinstance(metrics, list):
        errors.append("Field metrics must be a list.")
    elif metric_specs is not None:
        seen_names: set[str] = set()
        for m in metrics:
            if not isinstance(m, dict):
                errors.append("Metric entry must be a JSON object.")
                continue
            if not set(m.keys()).issubset(ALLOWED_METRIC_KEYS):
                errors.append("Metric entry contains disallowed or unknown key.")
                continue
            name = m.get("name")
            if not isinstance(name, str) or name not in metric_specs:
                errors.append("Metric entry has unknown or invalid metric name.")
                continue
            if name in seen_names:
                errors.append("Duplicate metric entry supplied for slot.")
                continue
            seen_names.add(name)
            spec = metric_specs[name]

            unit = m.get("unit")
            if not isinstance(unit, str) or unit not in CONTROLLED_UNITS or unit != spec["unit"]:
                errors.append("Metric entry has invalid or mismatched unit.")

            val = m.get("value")
            if not is_finite_number(val):
                errors.append("Metric value must be a finite number.")
            else:
                vf = float(val)
                if vf < float(spec["min_value"]) or vf > float(spec["max_value"]):
                    errors.append("Metric value is outside allowed numeric range.")

            if "target_op" in m:
                if not isinstance(m["target_op"], str) or m["target_op"] != spec["target_op"]:
                    errors.append("Metric target_op does not match slot-owned specification.")
            if "target_value" in m:
                tv = m["target_value"]
                if not is_finite_number(tv) or abs(float(tv) - float(spec["target_value"])) > 1e-12:
                    errors.append("Metric target_value does not match slot-owned specification.")
            if "hard_line" in m:
                if not isinstance(m["hard_line"], bool) or m["hard_line"] != spec["hard_line"]:
                    errors.append("Metric hard_line flag does not match slot-owned specification.")

            lo = m.get("ci95_low")
            hi = m.get("ci95_high")
            if lo is not None:
                if not is_finite_number(lo) or not (float(spec["min_value"]) <= float(lo) <= float(spec["max_value"])):
                    errors.append("Metric ci95_low must be a finite number within range.")
            if hi is not None:
                if not is_finite_number(hi) or not (float(spec["min_value"]) <= float(hi) <= float(spec["max_value"])):
                    errors.append("Metric ci95_high must be a finite number within range.")
            if lo is not None and hi is not None and is_finite_number(lo) and is_finite_number(hi):
                if float(lo) > float(hi):
                    errors.append("Metric confidence interval bounds are inverted.")

        if seen_names != set(metric_specs.keys()):
            errors.append("One or more required slot metrics are missing.")
    else:
        seen_names = set()
        for m in metrics:
            if not isinstance(m, dict):
                errors.append("Metric entry must be a JSON object.")
                continue
            if not set(m.keys()).issubset(ALLOWED_METRIC_KEYS):
                errors.append("Metric entry contains disallowed or unknown key.")
                continue
            name = m.get("name")
            if not isinstance(name, str):
                errors.append("Metric entry has invalid metric name.")
                continue
            seen_names.add(name)
            if not isinstance(m.get("unit"), str) or m.get("unit") not in CONTROLLED_UNITS:
                errors.append("Metric entry has invalid unit.")
            if not is_finite_number(m.get("value")):
                errors.append("Metric value must be a finite number.")
            op = m.get("target_op", "info")
            if not isinstance(op, str) or op not in CONTROLLED_OPS:
                errors.append("Metric entry has invalid target_op.")
        if any(req not in seen_names for req in required_metrics):
            errors.append("One or more required slot metrics are missing.")

    deduped = sorted(set(errors))
    return len(deduped) == 0, deduped


def failed_plugin_stub(slot_id: str, title: str, errors: list[str]) -> dict[str, Any]:
    """Fail-closed placeholder emitted on any invalid, missing, or privacy-failing receipt."""
    safe_errors = sorted(set(errors)) or ["Plugin receipt failed validation."]
    return {
        "slot_id": slot_id,
        "title": title,
        "plugin_api_version": PLUGIN_API_VERSION,
        "status": "fail",
        "is_real_measurement": False,
        "metrics": [],
        "checks": [
            {
                "name": "schema_privacy_validation",
                "value": None,
                "target_op": "==",
                "target_value": True,
                "hard_line": True,
                "passed": False,
                "detail": "; ".join(safe_errors),
            }
        ],
        "errors": safe_errors,
        "notes": "Plugin receipt rejected by fail-closed schema/privacy validator.",
        "phi_flags": 1,
    }


def missing_plugin_stub(slot_id: str, title: str, schema_ref: str) -> dict[str, Any]:
    """Honest placeholder when an external thread plugin path is not supplied."""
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


def evaluate_slot_payload(
    payload: Any,
    slot_id: str,
    slot_title: str,
    schema_ref: str,
    metric_specs: dict[str, dict[str, Any]],
    static_notes: str,
    extra_allowed_top_keys: frozenset[str] = frozenset(),
    require_bucket3_false: bool = False,
) -> dict[str, Any]:
    """Validate and rebuild a slot output strictly from allowlisted aggregates."""
    if payload is None:
        return missing_plugin_stub(slot_id, slot_title, schema_ref)

    ok, errors = validate_plugin_envelope(
        payload,
        expected_slot_id=slot_id,
        metric_specs=metric_specs,
        extra_allowed_top_keys=extra_allowed_top_keys,
    )
    if require_bucket3_false:
        if not isinstance(payload, dict) or payload.get("contains_bucket3_text") is not False:
            ok = False
            errors.append("Privacy gate failed: contains_bucket3_text must be explicitly false.")

    if not ok:
        return failed_plugin_stub(slot_id, slot_title, errors)

    by_name: dict[str, dict[str, Any]] = {m["name"]: m for m in payload["metrics"]}
    rebuilt_metrics: list[dict[str, Any]] = []
    checks: list[dict[str, Any]] = []
    hard_line_ok = True
    non_hard_line_ok = True

    for name, spec in metric_specs.items():
        raw_m = by_name[name]
        val = float(raw_m["value"]) if isinstance(raw_m["value"], float) else int(raw_m["value"])
        authoritative_metric = {
            "name": name,
            "value": val,
            "unit": spec["unit"],
            "target_op": spec["target_op"],
            "target_value": spec["target_value"],
            "hard_line": bool(spec["hard_line"]),
        }
        if raw_m.get("ci95_low") is not None:
            authoritative_metric["ci95_low"] = float(raw_m["ci95_low"])
        if raw_m.get("ci95_high") is not None:
            authoritative_metric["ci95_high"] = float(raw_m["ci95_high"])

        passed = evaluate_metric_check(authoritative_metric)
        is_hl = bool(spec["hard_line"])
        if passed is not True:
            if is_hl:
                hard_line_ok = False
            else:
                non_hard_line_ok = False

        rebuilt_metrics.append(authoritative_metric)
        checks.append(
            {
                "name": name,
                "value": val,
                "target_op": spec["target_op"],
                "target_value": spec["target_value"],
                "hard_line": is_hl,
                "passed": bool(passed is True),
            }
        )

    producer_status = payload["status"]
    if not hard_line_ok:
        status = "fail"
    elif not non_hard_line_ok:
        status = "gap"
    elif producer_status == "fail":
        status = "fail"
    elif producer_status in {"gap", "not_run", "dry_run_fixture"}:
        status = producer_status
    else:
        status = "pass"

    return {
        "slot_id": slot_id,
        "title": slot_title,
        "plugin_api_version": PLUGIN_API_VERSION,
        "suite_name": payload["suite_name"],
        "suite_version": payload["suite_version"],
        "status": status,
        "is_real_measurement": payload["is_real_measurement"],
        "sample_size": payload["sample_size"],
        "provenance_sha256": payload["provenance_sha256"].lower(),
        "metrics": rebuilt_metrics,
        "checks": checks,
        "notes": static_notes,
        "phi_flags": 0,
    }
