#!/usr/bin/env python3
"""Task #35 Offline One-Concern PR Splitter & Review-Loop Risk Tagger (pure Python stdlib).

Predicts multi-round review risk (e.g., 7-round loops like ai-rules PR 750 / agent-estate PR 344)
from diff size, mixed concern clusters, high-risk registry/guard files, and live-write paths.
Outputs a concrete ordered PR split plan before opening a PR.

Zero local ML dependencies; optionally loads `splitter_model.json` trained on Colab GPU.

Usage:
  python pr_splitter.py --diff changes.patch [--files a.py b.py] [--pr-body body.md]
                        [--repo ai-rules] [--model splitter_model.json] [--format json|text]
"""
from __future__ import annotations

import argparse
import collections
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

CONCERN_RULES: list[tuple[str, str, str]] = [
    ("guard_estop_safety", "top", r"(estop|e-stop|hardstop|hard-stop|hard-line|hardline|protect-ward|shared-guard|guard-adapter|shell-gate|shell-guard|emergency-stop|(?<![a-z])guards?(?![a-z]))"),
    ("phi_privacy_secrets", "top", r"(patient[-_]?filter|phi|redact|sensitive-patterns|secret|credential|onepassword|agentvault|privacy|oauth|\.pem)"),
    ("merge_review_gate", "high", r"(agent_approved_merge|guard-review|review_hygiene|check-rules-approval|pr-labels|owner-approval|signer)"),
    ("rules_policy_manifest", "high", r"(global-rules|working-rules|agent-contract|adapter-manifest|refresh-manifest|standing-decisions|core\.md|rules\.json|sync-contract|hooks\.md|agents\.md|claude\.md|gemini\.md)"),
    ("ci_workflows_hooks", "high", r"(\.github/workflows/|\.githooks/|hooks-src/|hooks-samples/|\.claude/hooks/|\.codex/hooks/|\.gemini/)"),
    ("paperclip_sidecar_vm", "medium", r"(paperclip|sidecar|pc-worker|sweeper|lease|vm/services/|deploy-v2)"),
    ("automation_registry", "medium", r"(automation-register|registry/automations/|cron|watchdog|schedule)"),
    ("skills_prompts", "low", r"(^skills/|/skills/|skills-contract|skill_ledger|skill-ledger|prompt[-_]?vault)"),
    ("clinical_rag_logic", "high", r"(clinical|rag|psychsift|dosing|guideline|citation)"),
]

DOC_RE = re.compile(r"\.(?:md|txt|rst)$", re.I)
TEST_RE = re.compile(r"(?:^|/)test[-_][^/]*\.(?:mjs|cjs|js|ts|py)$|\.(?:test|spec|e2e)\.[a-z0-9]+$|_test\.py$|/(?:tests|fixtures)/", re.I)
LIVE_WRITE_PATH_RE = re.compile(r"(sidecar|worker|deploy|sync|merge|apply|migrate|proxy|write|cron|watchdog|sweeper|autopilot)", re.I)

DEFAULT_MODEL = {
    "calibration_mode": "builtin_prior",
    "loop_rounds_threshold": 3,
    "feature_names": [
        "file_count_log",
        "churn_log",
        "dir_spread_log",
        "concern_count",
        "multi_concern_flag",
        "high_concern_flag",
        "has_top_risk_surface",
        "has_gate_or_rules",
        "has_live_write_path",
        "has_docs_and_code_mix",
        "semantic_dispersion",
    ],
    "feature_mean": [0.0] * 11,
    "feature_std": [1.0] * 11,
    "weights": {
        "file_count_log": 0.42,
        "churn_log": 0.30,
        "dir_spread_log": 0.25,
        "concern_count": 0.55,
        "multi_concern_flag": 0.90,
        "high_concern_flag": 1.15,
        "has_top_risk_surface": 1.05,
        "has_gate_or_rules": 0.65,
        "has_live_write_path": 0.55,
        "has_docs_and_code_mix": 0.15,
        "semantic_dispersion": 0.60,
    },
    "bias": -2.45,
}

# Slice priority order: isolate top-risk surfaces first (in report mode), then gates/rules, then code, then support
SLICE_ORDER = {
    "guard_estop_safety": 1,
    "phi_privacy_secrets": 2,
    "merge_review_gate": 3,
    "rules_policy_manifest": 4,
    "ci_workflows_hooks": 5,
    "clinical_rag_logic": 6,
    "paperclip_sidecar_vm": 7,
    "automation_registry": 8,
    "skills_prompts": 9,
    "misc_code": 10,
    "tests_fixtures": 11,
    "docs_runbooks": 12,
}


MONOTONIC_RISK_FEATURES = (
    "file_count_log",
    "churn_log",
    "dir_spread_log",
    "concern_count",
    "multi_concern_flag",
    "high_concern_flag",
    "has_top_risk_surface",
    "has_gate_or_rules",
    "has_live_write_path",
    "has_docs_and_code_mix",
)


def parse_diff_summary(diff_text: str) -> tuple[list[str], int, int]:
    """Extract changed file paths from unified diff, including deletes and renames."""
    files: list[str] = []
    seen: set[str] = set()
    adds = dels = 0
    prev_minus = ""
    diff_git_b = ""

    def _record(raw: str) -> None:
        p = raw.strip().strip('"')
        if not p or p == "/dev/null":
            return
        p = re.sub(r"^[ab]/", "", p)
        if p and p not in seen:
            seen.add(p)
            files.append(p)

    for ln in (diff_text or "").splitlines():
        if ln.startswith("diff --git "):
            # Flush pending previous header if it had no +++ / rename line
            prev_minus = ""
            diff_git_b = ""
            m = re.match(r'^diff --git\s+"?(?:a/)?(.+?)"?\s+"?(?:b/)?(.+?)"?$', ln)
            if m:
                diff_git_b = m.group(2)
        elif ln.startswith("rename to "):
            _record(ln[len("rename to "):])
            diff_git_b = ""
        elif ln.startswith("rename from "):
            continue
        elif ln.startswith("--- "):
            p = ln[4:].strip().strip('"')
            prev_minus = "" if p == "/dev/null" else re.sub(r"^a/", "", p)
        elif ln.startswith("+++ "):
            p = ln[4:].strip().strip('"')
            if p == "/dev/null":
                # Pure file deletion: preserve the deleted file path from --- line (or diff --git)
                if prev_minus:
                    _record(prev_minus)
                elif diff_git_b:
                    _record(diff_git_b)
            else:
                _record(p)
            prev_minus = ""
            diff_git_b = ""
        elif ln.startswith("+") and not ln.startswith("+++"):
            adds += 1
        elif ln.startswith("-") and not ln.startswith("---"):
            dels += 1
    if diff_git_b:
        _record(diff_git_b)
    return files, adds, dels


def classify_file(path: str) -> tuple[str, str]:
    low = path.lower().replace("\\", "/")
    if TEST_RE.search(low):
        return "tests_fixtures", "low"
    rule_doc = re.search(r"(global-rules|working-rules|agent-contract|hooks\.md|hard-lines|standing-decisions|agents\.md|claude\.md|gemini\.md|core\.md)", low)
    if DOC_RE.search(low) and not rule_doc:
        return "docs_runbooks", "low"
    for name, risk, pat in CONCERN_RULES:
        if re.search(pat, low):
            return name, risk
    return "misc_code", "low"


def estimate_lexical_dispersion(files: list[str]) -> float:
    if len(files) < 2:
        return 0.0
    token_sets = [set(re.split(r"[/._-]+", f.lower())) - {"", "py", "mjs", "js", "ts", "md", "json"} for f in files]
    sims = []
    for i in range(len(token_sets)):
        for j in range(i + 1, len(token_sets)):
            u = token_sets[i] | token_sets[j]
            sims.append((len(token_sets[i] & token_sets[j]) / len(u)) if u else 0.0)
    return round(1.0 - (sum(sims) / max(1, len(sims))), 4)


def predict_loop_risk(model: dict[str, Any], feats: dict[str, float]) -> tuple[float, str, bool]:
    """Score review-loop risk; detect collinear sign inversions and fall back to monotonic prior."""
    w_raw = model.get("weights") or {}
    has_inversion = any(float(w_raw.get(k, 0.0)) < 0.0 for k in MONOTONIC_RISK_FEATURES)
    if has_inversion and model is not DEFAULT_MODEL:
        active = DEFAULT_MODEL
        eff_mode = "monotonic_prior_safeguard_collinear_inversion"
    else:
        active = model
        eff_mode = str(model.get("calibration_mode", "builtin_prior"))

    names = active["feature_names"]
    means = active.get("feature_mean") or [0.0] * len(names)
    stds = active.get("feature_std") or [1.0] * len(names)
    w = active["weights"]
    z = float(active.get("bias", 0.0))
    for nm, mu, sd in zip(names, means, stds):
        sd_safe = sd if abs(sd) > 1e-6 else 1.0
        val = feats.get(nm, 0.0)
        if nm == "semantic_dispersion" and active.get("calibration_mode") == "gpu_trained_logistic" and mu < 0.25 and sd_safe < 0.15:
            val = mu
        z += float(w.get(nm, 0.0)) * ((val - mu) / sd_safe)
    z = max(-30.0, min(30.0, z))
    return round(1.0 / (1.0 + math.exp(-z)), 4), eff_mode, has_inversion


def build_split_plan(
    by_concern: dict[str, list[str]],
    concern_risks: dict[str, str],
    total_churn: int,
    loop_prob: float,
) -> tuple[bool, list[dict[str, Any]], list[str]]:
    substantive = sorted([c for c in by_concern if c not in ("docs_runbooks", "tests_fixtures")], key=lambda c: SLICE_ORDER.get(c, 99))
    has_high_or_top = any(concern_risks.get(c) in ("high", "top") for c in substantive)
    reasons: list[str] = []

    if len(substantive) >= 2:
        reasons.append(f"Touches {len(substantive)} distinct substantive concerns: {', '.join(substantive)}")
    if has_high_or_top and len(substantive) >= 2:
        reasons.append("Bundles high/top-risk safety surface with other concerns (review-loop trigger)")
    if total_churn >= 500:
        reasons.append(f"Large diff churn ({total_churn} lines); splitting shrinks review surface per round")
    if loop_prob >= 0.65:
        reasons.append(f"Predicted multi-round loop risk is high ({loop_prob:.2f})")

    should_split = len(substantive) >= 2 or (total_churn >= 600 and len(by_concern) >= 2)
    if not should_split:
        all_files = sorted(f for flist in by_concern.values() for f in flist)
        return (
            False,
            [
                {
                    "pr_index": 1,
                    "concern": substantive[0] if substantive else (next(iter(by_concern), "empty")),
                    "risk_tier": "top" if any(v == "top" for v in concern_risks.values()) else ("high" if any(v == "high" for v in concern_risks.values()) else "low"),
                    "suggested_title_prefix": f"Single PR ({substantive[0] if substantive else 'chore'})",
                    "files": all_files,
                    "merge_after": None,
                    "shipping_note": "Keep one concern per PR; run pre_pr_check.py before opening.",
                }
            ],
            reasons or ["Single cohesive concern; no split needed."],
        )

    slices: list[dict[str, Any]] = []
    # Pair tests and docs cleanly with the PR they support if only 1 substantive PR; otherwise attach tests to their matching PR or trailing low-risk PR
    test_files = list(by_concern.get("tests_fixtures", []))
    doc_files = list(by_concern.get("docs_runbooks", []))

    for idx, concern in enumerate(substantive, start=1):
        flist = sorted(by_concern[concern])
        # Co-locate obvious matching test files with their concern slice
        matched_tests = []
        stem_hints = {Path(p).stem.lower().replace("-", "").replace("_", "") for p in flist if len(Path(p).stem) >= 4}
        for tf in list(test_files):
            tnorm = Path(tf).stem.lower().replace("test", "").replace("-", "").replace("_", "")
            if any(h and (h in tnorm or tnorm in h) for h in stem_hints):
                matched_tests.append(tf)
                test_files.remove(tf)
        rtier = concern_risks.get(concern, "low")
        note = (
            "Isolate top/high-risk safety surface; independent review required (max 2 rounds). Ship live-write automation in `report` mode."
            if rtier in ("top", "high")
            else "Ordinary scope; merges on green checks + self-review."
        )
        slices.append(
            {
                "pr_index": idx,
                "concern": concern,
                "risk_tier": rtier,
                "suggested_title_prefix": f"PR {idx}/{len(substantive)}: {concern.replace('_', ' ')}",
                "files": flist + sorted(matched_tests),
                "merge_after": f"PR {idx - 1}" if (idx > 1 and rtier not in ("top", "high")) else None,
                "shipping_note": note,
            }
        )

    # Trailing low-risk PR for leftover docs/tests if present
    leftovers = sorted(test_files + doc_files)
    if leftovers:
        if len(leftovers) <= 2 and slices and slices[-1]["risk_tier"] == "low":
            slices[-1]["files"].extend(leftovers)
        else:
            slices.append(
                {
                    "pr_index": len(slices) + 1,
                    "concern": "docs_and_tests_followup",
                    "risk_tier": "low",
                    "suggested_title_prefix": f"PR {len(slices) + 1}: docs & tests follow-up",
                    "files": leftovers,
                    "merge_after": f"PR {len(slices)}" if slices else None,
                    "shipping_note": "Docs/tests never require outside review (Agent Contract, 22 Dec 2026).",
                }
            )
    return True, slices, reasons


def analyze_pr(files: list[str], adds: int, dels: int, repo: str, model: dict[str, Any]) -> dict[str, Any]:
    # Strip ONLY a leading "./" prefix, never the dot from dotdirs (.github/, .githooks/, .claude/, .gemini/)!
    norm_files = [re.sub(r"^(?:\./)+", "", f.replace("\\", "/")) for f in files if f]
    by_concern: dict[str, list[str]] = collections.defaultdict(list)
    concern_risks: dict[str, str] = {}
    rank = {"low": 0, "medium": 1, "high": 2, "top": 3}

    for f in norm_files:
        c, r = classify_file(f)
        by_concern[c].append(f)
        if rank.get(r, 0) > rank.get(concern_risks.get(c, "low"), 0):
            concern_risks[c] = r

    substantive = set(by_concern.keys()) - {"docs_runbooks", "tests_fixtures"}
    low_joined = " ".join(norm_files).lower()
    dirs = {str(Path(p).parent).replace("\\", "/") for p in norm_files if p}
    disp = estimate_lexical_dispersion(norm_files)

    feats = {
        "file_count_log": math.log1p(len(norm_files)),
        "churn_log": math.log1p(adds + dels),
        "dir_spread_log": math.log1p(len(dirs)),
        "concern_count": float(len(substantive)),
        "multi_concern_flag": 1.0 if len(substantive) >= 2 else 0.0,
        "high_concern_flag": 1.0 if len(substantive) >= 3 else 0.0,
        "has_top_risk_surface": 1.0 if any(c in substantive for c in ("guard_estop_safety", "phi_privacy_secrets")) else 0.0,
        "has_gate_or_rules": 1.0 if any(c in substantive for c in ("merge_review_gate", "rules_policy_manifest", "ci_workflows_hooks")) else 0.0,
        "has_live_write_path": 1.0 if LIVE_WRITE_PATH_RE.search(low_joined) else 0.0,
        "has_docs_and_code_mix": 1.0 if ("docs_runbooks" in by_concern and bool(substantive)) else 0.0,
        "semantic_dispersion": disp,
    }
    prob, eff_mode, inversion_detected = predict_loop_risk(model, feats)
    bucket = "5plus_rounds_loop_risk" if prob >= 0.72 else ("3-4_rounds" if prob >= 0.40 else "1-2_rounds")
    overall_tier = "top" if any(v == "top" for v in concern_risks.values()) else ("high" if any(v == "high" for v in concern_risks.values()) else "low")
    should_split, split_plan, reasons = build_split_plan(by_concern, concern_risks, adds + dels, prob)

    return {
        "schema_version": "1.0",
        "advisory_only": True,
        "blocking": False,
        "repo": repo or "unspecified",
        "calibration_mode": model.get("calibration_mode", "builtin_prior"),
        "effective_calibration_mode": eff_mode,
        "raw_model_collinear_inversion_detected": inversion_detected,
        "file_count": len(norm_files),
        "total_added": adds,
        "total_deleted": dels,
        "overall_risk_tier": overall_tier,
        "review_loop_risk_score": prob,
        "predicted_rounds_bucket": bucket,
        "should_split": should_split,
        "reasons": reasons,
        "concerns": {k: sorted(v) for k, v in sorted(by_concern.items())},
        "features": {k: round(v, 4) for k, v in feats.items()},
        "split_plan": split_plan,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Offline One-Concern PR Splitter & Review-Loop Risk Tagger (pure stdlib)")
    parser.add_argument("--diff", type=str, default=None, help="Unified diff file path, or '-' for stdin")
    parser.add_argument("--files", nargs="*", default=[], help="Changed file paths")
    parser.add_argument("--additions", type=int, default=0, help="Override additions when using --files only")
    parser.add_argument("--deletions", type=int, default=0, help="Override deletions when using --files only")
    parser.add_argument("--repo", type=str, default="")
    parser.add_argument(
        "--model",
        type=Path,
        default=Path(__file__).resolve().parent / "splitter_model.json",
        help="splitter_model.json path (defaults to co-located model if present)",
    )
    parser.add_argument("--format", choices=["json", "text"], default="json")
    args = parser.parse_args()

    diff_text = ""
    if args.diff == "-":
        diff_text = sys.stdin.read()
    elif args.diff:
        diff_text = Path(args.diff).read_text(encoding="utf-8", errors="replace")

    files, adds, dels = parse_diff_summary(diff_text)
    for f in args.files:
        if f not in files:
            files.append(f)
    if adds == 0 and args.additions:
        adds = args.additions
    if dels == 0 and args.deletions:
        dels = args.deletions

    model = DEFAULT_MODEL
    if args.model and args.model.exists():
        model = json.loads(args.model.read_text(encoding="utf-8"))

    res = analyze_pr(files, adds, dels, args.repo, model)
    if args.format == "json":
        print(json.dumps(res, indent=2))
    else:
        print(
            f"PR Splitter [ADVISORY] | risk={res['overall_risk_tier']} | loop_score={res['review_loop_risk_score']:.2f} "
            f"({res['predicted_rounds_bucket']}) | should_split={res['should_split']}"
        )
        for r in res["reasons"]:
            print(f"  - {r}")
        for s in res["split_plan"]:
            dep = f" [merge after {s['merge_after']}]" if s["merge_after"] else ""
            print(f"  [{s['suggested_title_prefix']}] tier={s['risk_tier']}{dep} ({len(s['files'])} files)")
            for fp in s["files"][:8]:
                print(f"      {fp}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
