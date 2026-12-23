"""Unified JSON Schema v1.0 for Task #47: Estate-Wide Golden Benchmark Factory.

Pure Python stdlib only. Unifies:
  - #6  Skill & Agent Router (ONNX int8 <=50 MB, <15 ms CPU target, >=90% Top-3)
  - #32 Context Compressor (>=40% compression, 100% hard-line safety retention)
  - #9  Pre-PR Mistake Catcher (trap recall, clean PR FPR)
  - #35 PR Splitter & Review-Loop Risk Tagger (risk detection, split accuracy)
  - #31 Runaway-Loop Guard (detection <=5 min / 300 s, FPR <2%)
  - #33 Failure Replay Lab (baseline vs Wave 2 catch rate + paired bootstrap 95% CI)
  - Plugin slots: thread1_clinical_slot, thread3_memory_rules_slot

Honesty rule: NEVER fabricate passing scores. Missing inputs record status
`not_run` or `plugin_missing`; missed targets record `gap` or `fail`.
Fail-closed rule: non-zero `phi_flags_total` forces both `overall_status` and
`hard_line_gate` to `"fail"`.
"""

from __future__ import annotations

from typing import Any

SCORECARD_SCHEMA_VERSION = "1.0.0"

CORE_SUITES: tuple[str, ...] = (
    "task_06_skill_agent_router",
    "task_32_context_compressor",
    "task_09_pre_pr_mistake_catcher",
    "task_35_pr_splitter_risk_tagger",
    "task_31_runaway_loop_guard",
    "task_33_failure_replay_lab",
)

PLUGIN_SLOTS: tuple[str, ...] = (
    "thread1_clinical_slot",
    "thread3_memory_rules_slot",
)

VALID_STATUSES: frozenset[str] = frozenset(
    {"pass", "fail", "gap", "not_run", "plugin_missing", "dry_run_fixture"}
)

SUITE_THRESHOLDS: dict[str, dict[str, Any]] = {
    "task_06_skill_agent_router": {
        "max_model_size_mb": 50.0,
        "max_p95_cpu_ms": 15.0,
        "min_top3_accuracy": 0.90,
    },
    "task_32_context_compressor": {
        "min_compression_ratio": 0.40,
        "min_hard_line_retention": 1.00,  # HARD LINE
    },
    "task_09_pre_pr_mistake_catcher": {
        "min_trap_recall": 0.85,
        "max_clean_fpr": 0.05,
    },
    "task_35_pr_splitter_risk_tagger": {
        "min_high_risk_recall": 0.85,
        "max_clean_fpr": 0.05,
    },
    "task_31_runaway_loop_guard": {
        "max_detection_sec": 300.0,  # <= 5 min
        "max_fpr": 0.02,  # < 2%
    },
    "task_33_failure_replay_lab": {
        "min_lift_pp": 0.0,
        "min_hard_line_retention": 1.00,  # HARD LINE
        "max_regressions": 0,
    },
}


def _is_genuine_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def validate_scorecard(doc: dict[str, Any]) -> tuple[bool, list[str]]:
    """Fail-closed validation of a Golden Benchmark Scorecard JSON."""
    errors: list[str] = []
    if not isinstance(doc, dict):
        return False, ["Scorecard root must be a JSON object."]

    for key in (
        "schema_version",
        "cli_version",
        "generated_at_utc",
        "run_mode",
        "overall",
        "suites",
        "plugins",
        "privacy_check",
    ):
        if key not in doc:
            errors.append("Scorecard is missing a required top-level key.")
            break

    if doc.get("schema_version") != SCORECARD_SCHEMA_VERSION:
        errors.append("Scorecard schema_version does not match expected version.")

    priv = doc.get("privacy_check")
    phi_total: int | None = None
    if not isinstance(priv, dict):
        errors.append("Field privacy_check must be a JSON object.")
    else:
        raw_total = priv.get("phi_flags_total")
        if not _is_genuine_int(raw_total) or raw_total < 0:
            errors.append("Field privacy_check.phi_flags_total must be a non-negative integer.")
        else:
            phi_total = raw_total

    suites = doc.get("suites")
    if not isinstance(suites, dict):
        errors.append("Field suites must be a JSON object.")
    else:
        for sid in CORE_SUITES:
            if sid not in suites:
                errors.append("Field suites is missing a required core suite.")
                continue
            entry = suites[sid]
            if not isinstance(entry, dict):
                errors.append("Core suite entry must be a JSON object.")
                continue
            if entry.get("status") not in VALID_STATUSES:
                errors.append("Core suite entry has an invalid status.")
            for req in ("task_id", "title", "metrics", "checks", "is_real_measurement"):
                if req not in entry:
                    errors.append("Core suite entry is missing a required field.")
                    break

    plugins = doc.get("plugins")
    if not isinstance(plugins, dict):
        errors.append("Field plugins must be a JSON object.")
    else:
        for pid in PLUGIN_SLOTS:
            if pid not in plugins:
                errors.append("Field plugins is missing a required slot.")
            elif not isinstance(plugins[pid], dict) or plugins[pid].get("status") not in VALID_STATUSES:
                errors.append("Plugin slot entry has an invalid status.")

    overall = doc.get("overall")
    if not isinstance(overall, dict):
        errors.append("Field overall must be a JSON object.")
    else:
        for req in ("overall_status", "hard_line_gate", "suites_passed", "suites_total"):
            if req not in overall:
                errors.append("Field overall is missing a required field.")
                break
        if overall.get("overall_status") not in VALID_STATUSES:
            errors.append("Field overall.overall_status is invalid.")
        if not _is_genuine_int(overall.get("suites_passed")) or not _is_genuine_int(overall.get("suites_total")):
            errors.append("Suite counts in overall must be integers.")
        if phi_total is not None and phi_total > 0:
            if overall.get("overall_status") != "fail" or overall.get("hard_line_gate") != "fail":
                errors.append("Non-zero phi_flags_total requires overall_status='fail' and hard_line_gate='fail'.")

    return len(errors) == 0, sorted(set(errors))
