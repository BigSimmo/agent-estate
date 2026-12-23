"""Task #38 — Weekly Agent Performance & Value Scorecard (pure-stdlib core).

Runs cleanly on Josh's PC with ZERO ML/numpy imports for weekly automation,
and exposes structured arrays for `scorecard_colab.py` (50k CUDA bootstrap CIs
+ rank-stability Monte Carlo on `t2-ops-score`).

Honesty rules:
  - Missing fields (e.g., token counts when not exported) are marked
    `unavailable_in_export`, NEVER fabricated.
  - Agents with n < 5 non-backlog tasks are flagged `insufficient_n=true`.
  - HTML report is 100% self-contained (zero external CDNs, fonts, or scripts).
"""

from __future__ import annotations

import argparse
import html
import json
import math
import random
import re
import sys
import tempfile
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
PARENT_DIR = SCRIPT_DIR.parent
if str(PARENT_DIR) not in sys.path:
    sys.path.insert(0, str(PARENT_DIR))

from _common import (  # noqa: E402
    first_present,
    parse_iso_ts,
    percentile,
    read_json,
    read_jsonl,
    utc_now_iso,
    wilson_ci,
    write_json,
    write_sha256_manifest,
    write_text_utf8_nobom,
)

DONE_STATUSES = {"done", "completed", "closed", "resolved"}
BLOCKED_STATUSES = {"blocked", "failed", "error", "stalled", "interrupted"}
CANCELLED_STATUSES = {"cancelled", "canceled"}
BACKLOG_STATUSES = {"backlog", "deferred", "icebox"}

DEFAULT_WEIGHTS = {
    "completion_rate": 0.35,
    "low_blocked_rate": 0.25,
    "low_retry_churn": 0.15,
    "low_review_rounds": 0.15,
    "cycle_speed": 0.10,
}

ISSUE_ID_RE = re.compile(r"\b([A-Z]{2,8}-\d+)\b")


def load_agents(input_dir: Path) -> List[Dict[str, Any]]:
    raw = read_json(input_dir / "paperclip_agents.json", default=[])
    if isinstance(raw, dict):
        items = raw.get("agents") or raw.get("items") or raw.get("data") or []
    elif isinstance(raw, list):
        items = raw
    else:
        items = []
    agents: List[Dict[str, Any]] = []
    for row in items:
        if not isinstance(row, dict):
            continue
        aid = str(first_present(row, ("id", "agentId", "agent_id"), "")).strip()
        if not aid:
            continue
        name = str(first_present(row, ("name", "displayName", "slug", "handle"), aid))
        adapter_cfg = row.get("adapterConfig") if isinstance(row.get("adapterConfig"), dict) else {}
        model = str(first_present(row, ("model", "defaultModel"), None) or first_present(adapter_cfg, ("model", "defaultModel"), "unspecified"))
        role = str(first_present(row, ("role", "title", "adapterType"), "agent"))
        status = str(first_present(row, ("status", "state"), "unknown"))
        agents.append({"agent_id": aid, "name": name, "model": model, "role": role, "status": status})
    return agents


def _extract_pr_links(prs: List[Dict[str, Any]]) -> Dict[str, List[Dict[str, Any]]]:
    """Map Paperclip issue identifiers (e.g. JOSA-123) mentioned in PR title/body to PRs."""
    by_issue: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for pr in prs:
        text = f"{pr.get('title', '')} {pr.get('body', '')} {pr.get('branch', '')} {pr.get('head_ref', '')}"
        for m in set(ISSUE_ID_RE.findall(text.upper())):
            by_issue[m].append(pr)
    return by_issue


def _iso_week_key(dt: Optional[datetime]) -> Optional[str]:
    if not dt:
        return None
    iso = dt.isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def extract_agent_samples(
    agents: List[Dict[str, Any]],
    issues: List[Dict[str, Any]],
    prs: List[Dict[str, Any]],
) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """Build per-agent raw binary/numeric sample vectors for bootstrap CIs."""
    agent_map: Dict[str, Dict[str, Any]] = {a["agent_id"]: dict(a) for a in agents}
    pr_by_issue = _extract_pr_links(prs)

    # Track whether telemetry exposes tokens and retries honestly
    has_tokens_any = False
    has_retries_any = False
    has_review_rounds_any = False

    buckets: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    unassigned_count = 0
    weekly: Dict[str, Dict[str, int]] = defaultdict(lambda: {"total": 0, "done": 0, "blocked": 0, "cancelled": 0})

    for iss in issues:
        aid = str(first_present(iss, ("assigneeAgentId", "assignee_agent_id", "agentId"), "")).strip()
        if not aid:
            unassigned_count += 1
            aid = "__unassigned__"
        elif aid not in agent_map:
            agent_map[aid] = {"agent_id": aid, "name": aid[:18], "model": "unspecified", "role": "unlisted", "status": "unknown"}

        status = str(first_present(iss, ("status",), "unknown")).lower()
        is_backlog = status in BACKLOG_STATUSES
        is_done = status in DONE_STATUSES
        has_blocker_field = bool(first_present(iss, ("executionBlocker", "execution_blocker", "interruption", "blockedBy", "blocked_by")))
        is_blocked = (status in BLOCKED_STATUSES) or has_blocker_field
        is_cancelled = status in CANCELLED_STATUSES

        created = parse_iso_ts(first_present(iss, ("createdAt", "created_at")))
        completed = parse_iso_ts(first_present(iss, ("completedAt", "completed_at")))
        if is_done and not completed:
            completed = parse_iso_ts(first_present(iss, ("updatedAt", "updated_at")))
        cycle_hours: Optional[float] = None
        if is_done and created and completed and completed >= created:
            cycle_hours = round((completed - created).total_seconds() / 3600.0, 3)

        # Retry / churn proxy if exported
        retry_val = first_present(iss, ("retryCount", "retry_count", "reopenCount", "reopen_count", "attempts"), None)
        if retry_val is not None:
            has_retries_any = True
            try:
                retries = float(retry_val)
            except (TypeError, ValueError):
                retries = 0.0
        else:
            cmts = iss.get("comments")
            if isinstance(cmts, list) and cmts:
                has_retries_any = True
                retries = float(sum(1 for c in cmts if isinstance(c, dict) and any(k in str(c.get("body", "")).lower() for k in ("retry", "reopen", "409", "exit 75", "failed"))))
            else:
                retries = None  # honest absence

        tok_val = first_present(iss, ("totalTokens", "total_tokens", "tokensUsed", "tokens_used", "tokenUsage"), None)
        if isinstance(tok_val, dict):
            tok_val = first_present(tok_val, ("total", "total_tokens"), None)
        tokens: Optional[float] = None
        if tok_val is not None:
            try:
                tokens = float(tok_val)
                has_tokens_any = True
            except (TypeError, ValueError):
                tokens = None

        ident = str(first_present(iss, ("identifier",), "")).upper()
        linked_prs = pr_by_issue.get(ident, []) if ident else []
        review_rounds: Optional[float] = None
        if linked_prs:
            rr_vals = []
            for p in linked_prs:
                rv = first_present(p, ("review_rounds", "rounds", "review_count"), None)
                if rv is not None:
                    rr_vals.append(float(rv))
            if rr_vals:
                has_review_rounds_any = True
                review_rounds = sum(rr_vals) / len(rr_vals)

        wk = _iso_week_key(created)
        if wk and not is_backlog:
            weekly[wk]["total"] += 1
            if is_done:
                weekly[wk]["done"] += 1
            if is_blocked:
                weekly[wk]["blocked"] += 1
            if is_cancelled:
                weekly[wk]["cancelled"] += 1

        buckets[aid].append({
            "is_backlog": is_backlog,
            "is_done": 1.0 if is_done else 0.0,
            "is_blocked": 1.0 if is_blocked else 0.0,
            "is_cancelled": 1.0 if is_cancelled else 0.0,
            "cycle_hours": cycle_hours,
            "retries": retries,
            "tokens": tokens,
            "review_rounds": review_rounds,
        })

    # Ensure every known Paperclip agent appears even if 0 issues
    records: List[Dict[str, Any]] = []
    for aid, info in sorted(agent_map.items(), key=lambda kv: kv[1]["name"].lower()):
        rows = buckets.get(aid, [])
        active = [r for r in rows if not r["is_backlog"]]
        records.append({
            "info": info,
            "total_issues": len(rows),
            "active_rows": active,
        })

    coverage = {
        "agents_in_roster": len(agents),
        "total_issues_loaded": len(issues),
        "unassigned_issues": unassigned_count,
        "total_prs_loaded": len(prs),
        "token_telemetry_present": has_tokens_any,
        "retry_telemetry_present": has_retries_any,
        "review_round_linkage_present": has_review_rounds_any,
        "weekly_buckets": [
            {"week": wk, **vals} for wk, vals in sorted(weekly.items())
        ],
    }
    return records, coverage


def bootstrap_mean_ci_stdlib(values: Sequence[float], resamples: int, rng: random.Random) -> Tuple[float, float, float]:
    if not values:
        return (0.0, 0.0, 0.0)
    n = len(values)
    mean_obs = sum(values) / n
    if n == 1:
        return (round(mean_obs, 4), round(mean_obs, 4), round(mean_obs, 4))
    boots = []
    for _ in range(resamples):
        s = 0.0
        for _ in range(n):
            s += values[rng.randrange(n)]
        boots.append(s / n)
    return (round(mean_obs, 4), round(percentile(boots, 2.5), 4), round(percentile(boots, 97.5), 4))


def _composite_score(entry: Dict[str, Any], weights: Dict[str, float], median_fleet_cycle: float) -> float:
    comp = float(entry["completion_rate"]["value"])
    low_blk = 1.0 - float(entry["blocked_ratio"]["value"])
    # Missing optional signals default neutral (0.5) and are disclosed cleanly
    ret = entry["avg_retries"]
    if ret["available"] and ret["value"] is not None:
        low_ret = 1.0 / (1.0 + float(ret["value"]))
    else:
        low_ret = 0.5
    rr = entry["avg_review_rounds"]
    if rr["available"] and rr["value"] is not None:
        low_rr = 1.0 / (1.0 + max(0.0, float(rr["value"]) - 1.0) * 0.45)
    else:
        low_rr = 0.5
    cyc = entry["median_cycle_hours"]
    if cyc["available"] and cyc["value"] is not None and median_fleet_cycle > 0:
        cyc_s = 1.0 / (1.0 + (float(cyc["value"]) / max(median_fleet_cycle, 1.0)) * 0.6)
    else:
        cyc_s = 0.5
    score = (
        weights["completion_rate"] * comp
        + weights["low_blocked_rate"] * low_blk
        + weights["low_retry_churn"] * low_ret
        + weights["low_review_rounds"] * low_rr
        + weights["cycle_speed"] * cyc_s
    )
    return round(100.0 * score, 2)


def compute_scorecard_stdlib(
    records: List[Dict[str, Any]],
    coverage: Dict[str, Any],
    resamples: int = 4000,
    seed: int = 20261223,
    mode: str = "stdlib_bootstrap",
    precomputed_cis: Optional[Dict[str, Dict[str, Tuple[float, float, float]]]] = None,
    weight_sensitivity: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    rng = random.Random(seed)
    all_cycles = [
        r["cycle_hours"]
        for rec in records
        for r in rec["active_rows"]
        if r["cycle_hours"] is not None
    ]
    fleet_median_cycle = percentile(all_cycles, 50.0) if all_cycles else 24.0

    agents_out: List[Dict[str, Any]] = []
    model_agg: Dict[str, List[Dict[str, Any]]] = defaultdict(list)

    for rec in records:
        info = rec["info"]
        aid = info["agent_id"]
        active = rec["active_rows"]
        n = len(active)
        done_vec = [r["is_done"] for r in active]
        blk_vec = [r["is_blocked"] for r in active]
        can_vec = [r["is_cancelled"] for r in active]
        cyc_vec = [r["cycle_hours"] for r in active if r["cycle_hours"] is not None]
        ret_vec = [r["retries"] for r in active if r["retries"] is not None]
        tok_vec = [r["tokens"] for r in active if r["tokens"] is not None]
        rr_vec = [r["review_rounds"] for r in active if r["review_rounds"] is not None]

        pre = (precomputed_cis or {}).get(aid, {})

        def ci_for(metric: str, vec: List[float], is_prop: bool = False) -> Dict[str, Any]:
            if not vec:
                return {"value": 0.0 if is_prop else None, "ci95": None, "n": 0, "available": False}
            if metric in pre:
                m, lo, hi = pre[metric]
            elif is_prop and resamples <= 0:
                m = sum(vec) / len(vec)
                lo, hi = wilson_ci(int(sum(vec)), len(vec))
            else:
                m, lo, hi = bootstrap_mean_ci_stdlib(vec, resamples, rng)
            return {"value": round(m, 4), "ci95": [round(lo, 4), round(hi, 4)], "n": len(vec), "available": True}

        done_count = int(sum(done_vec))
        tok_per_done = None
        if tok_vec and done_count > 0:
            tok_per_done = round(sum(tok_vec) / done_count, 1)

        entry = {
            "agent_id": aid,
            "name": info["name"],
            "model": info["model"],
            "role": info["role"],
            "status": info["status"],
            "total_issues": rec["total_issues"],
            "active_or_closed_n": n,
            "done_count": done_count,
            "blocked_count": int(sum(blk_vec)),
            "insufficient_n": n < 5,
            "completion_rate": ci_for("completion_rate", done_vec, is_prop=True),
            "blocked_ratio": ci_for("blocked_ratio", blk_vec, is_prop=True),
            "cancelled_ratio": ci_for("cancelled_ratio", can_vec, is_prop=True),
            "avg_cycle_hours": ci_for("avg_cycle_hours", cyc_vec),
            "median_cycle_hours": {"value": round(percentile(cyc_vec, 50.0), 2) if cyc_vec else None, "n": len(cyc_vec), "available": bool(cyc_vec)},
            "p90_cycle_hours": {"value": round(percentile(cyc_vec, 90.0), 2) if cyc_vec else None, "n": len(cyc_vec), "available": bool(cyc_vec)},
            "avg_retries": ci_for("avg_retries", ret_vec),
            "avg_review_rounds": ci_for("avg_review_rounds", rr_vec),
            "tokens_per_done_task": {
                "value": tok_per_done,
                "available": tok_per_done is not None,
                "note": "ok" if tok_per_done is not None else "unavailable_in_export",
            },
        }
        entry["composite_value_score"] = _composite_score(entry, DEFAULT_WEIGHTS, fleet_median_cycle)
        agents_out.append(entry)
        if aid != "__unassigned__":
            model_agg[info["model"]].extend(active)

    agents_out.sort(key=lambda a: (not a["insufficient_n"], a["composite_value_score"], a["active_or_closed_n"]), reverse=True)
    for rank, a in enumerate(agents_out, 1):
        a["rank"] = rank

    # Aggregate by model
    models_out: List[Dict[str, Any]] = []
    for model_name, rows in sorted(model_agg.items()):
        n = len(rows)
        dv = [r["is_done"] for r in rows]
        bv = [r["is_blocked"] for r in rows]
        cv = [r["cycle_hours"] for r in rows if r["cycle_hours"] is not None]
        rv = [r["review_rounds"] for r in rows if r["review_rounds"] is not None]
        d_m, d_lo, d_hi = bootstrap_mean_ci_stdlib(dv, min(resamples, 4000), rng) if dv else (0.0, 0.0, 0.0)
        b_m, b_lo, b_hi = bootstrap_mean_ci_stdlib(bv, min(resamples, 4000), rng) if bv else (0.0, 0.0, 0.0)
        models_out.append({
            "model": model_name,
            "n": n,
            "completion_rate": {"value": d_m, "ci95": [d_lo, d_hi]},
            "blocked_ratio": {"value": b_m, "ci95": [b_lo, b_hi]},
            "median_cycle_hours": round(percentile(cv, 50.0), 2) if cv else None,
            "avg_review_rounds": round(sum(rv) / len(rv), 2) if rv else None,
        })
    models_out.sort(key=lambda m: m["n"], reverse=True)

    # Fleet summary
    all_active = [r for rec in records for r in rec["active_rows"]]
    fleet_n = len(all_active)
    fleet_done = sum(r["is_done"] for r in all_active)
    fleet_blk = sum(r["is_blocked"] for r in all_active)
    f_comp = bootstrap_mean_ci_stdlib([r["is_done"] for r in all_active], min(resamples, 4000), rng)
    f_blk = bootstrap_mean_ci_stdlib([r["is_blocked"] for r in all_active], min(resamples, 4000), rng)
    fleet_summary = {
        "active_or_closed_n": fleet_n,
        "done_count": int(fleet_done),
        "blocked_count": int(fleet_blk),
        "completion_rate": {"value": f_comp[0], "ci95": [f_comp[1], f_comp[2]]},
        "blocked_ratio": {"value": f_blk[0], "ci95": [f_blk[1], f_blk[2]]},
        "median_cycle_hours": round(fleet_median_cycle, 2) if all_cycles else None,
    }

    return {
        "generated_at": utc_now_iso(),
        "mode": mode,
        "bootstrap_resamples": resamples,
        "seed": seed,
        "composite_weights": DEFAULT_WEIGHTS,
        "data_coverage": coverage,
        "fleet_summary": fleet_summary,
        "agents": agents_out,
        "models": models_out,
        "weekly_trend": coverage["weekly_buckets"],
        "weight_sensitivity": weight_sensitivity,
    }


def _svg_ci_bars(agents: List[Dict[str, Any]], metric_key: str, title: str, color: str) -> str:
    rows = [a for a in agents if a["agent_id"] != "__unassigned__"][:14]
    if not rows:
        return "<p>No agent data.</p>"
    w, label_w, plot_w, row_h = 700, 175, 440, 28
    h = 44 + len(rows) * row_h
    parts = [
        f'<svg viewBox="0 0 {w} {h}" role="img" aria-label="{html.escape(title)}" class="chart">',
        f'<text x="8" y="22" class="chart-title">{html.escape(title)}</text>',
    ]
    for pct in (0, 25, 50, 75, 100):
        x = label_w + (pct / 100.0) * plot_w
        parts.append(f'<line x1="{x:.1f}" y1="32" x2="{x:.1f}" y2="{h - 8}" class="grid"/>')
        parts.append(f'<text x="{x:.1f}" y="30" text-anchor="middle" class="axis">{pct}%</text>')
    for i, a in enumerate(rows):
        y = 44 + i * row_h
        m = a[metric_key]
        val = float(m["value"] or 0.0)
        ci = m["ci95"] or [val, val]
        bx = label_w
        bw = max(2.0, val * plot_w)
        x_lo = label_w + ci[0] * plot_w
        x_hi = label_w + ci[1] * plot_w
        opacity = "0.45" if a["insufficient_n"] else "0.9"
        parts.append(f'<text x="{label_w - 8}" y="{y + 16}" text-anchor="end" class="lbl">{html.escape(a["name"][:22])} (n={a["active_or_closed_n"]})</text>')
        parts.append(f'<rect x="{bx}" y="{y + 5}" width="{bw:.1f}" height="15" rx="3" fill="{color}" fill-opacity="{opacity}"/>')
        parts.append(f'<line x1="{x_lo:.1f}" y1="{y + 12.5}" x2="{x_hi:.1f}" y2="{y + 12.5}" class="whisker"/>')
        parts.append(f'<line x1="{x_lo:.1f}" y1="{y + 8}" x2="{x_lo:.1f}" y2="{y + 17}" class="whisker"/>')
        parts.append(f'<line x1="{x_hi:.1f}" y1="{y + 8}" x2="{x_hi:.1f}" y2="{y + 17}" class="whisker"/>')
        parts.append(f'<text x="{label_w + plot_w + 8}" y="{y + 16}" class="val">{val * 100:.1f}%</text>')
    parts.append("</svg>")
    return "\n".join(parts)


def _svg_weekly_spark(trend: List[Dict[str, Any]]) -> str:
    if not trend:
        return "<p>No weekly date series available.</p>"
    w, h, pad_l, pad_r, pad_t, pad_b = 700, 180, 48, 24, 30, 32
    max_v = max(1, max(t["total"] for t in trend))
    n = len(trend)
    def sx(i: int) -> float:
        return pad_l + (i / max(1, n - 1)) * (w - pad_l - pad_r) if n > 1 else (pad_l + w - pad_r) / 2
    def sy(v: float) -> float:
        return pad_t + (1.0 - v / max_v) * (h - pad_t - pad_b)
    pts_total = " ".join(f"{sx(i):.1f},{sy(t['total']):.1f}" for i, t in enumerate(trend))
    pts_done = " ".join(f"{sx(i):.1f},{sy(t['done']):.1f}" for i, t in enumerate(trend))
    pts_blk = " ".join(f"{sx(i):.1f},{sy(t['blocked']):.1f}" for i, t in enumerate(trend))
    out = [
        f'<svg viewBox="0 0 {w} {h}" role="img" aria-label="Weekly task throughput" class="chart">',
        '<text x="8" y="20" class="chart-title">Weekly Tasks: Created vs Completed vs Blocked</text>',
        f'<line x1="{pad_l}" y1="{sy(0):.1f}" x2="{w - pad_r}" y2="{sy(0):.1f}" class="grid"/>',
        f'<polyline fill="none" stroke="#64748b" stroke-width="2" points="{pts_total}"/>',
        f'<polyline fill="none" stroke="#16a34a" stroke-width="2.5" points="{pts_done}"/>',
        f'<polyline fill="none" stroke="#dc2626" stroke-width="2" points="{pts_blk}"/>',
    ]
    step = max(1, n // 8)
    for i, t in enumerate(trend):
        if i % step == 0 or i == n - 1:
            out.append(f'<text x="{sx(i):.1f}" y="{h - 10}" text-anchor="middle" class="axis">{html.escape(t["week"])}</text>')
    out.append(f'<text x="{pad_l - 6}" y="{pad_t + 4}" text-anchor="end" class="axis">{max_v}</text>')
    out.append(f'<text x="{pad_l - 6}" y="{sy(0):.1f}" text-anchor="end" class="axis">0</text>')
    out.append("</svg>")
    return "\n".join(out)


def render_markdown(data: Dict[str, Any]) -> str:
    fs = data["fleet_summary"]
    cov = data["data_coverage"]
    comp_pct = fs["completion_rate"]["value"] * 100
    blk_pct = fs["blocked_ratio"]["value"] * 100
    light = "🟢" if (comp_pct >= 65 and blk_pct <= 15) else ("🟡" if blk_pct <= 30 else "🔴")
    lines = [
        f"{light} **Fleet scorecard ready: {comp_pct:.1f}% completion and {blk_pct:.1f}% blocked across {fs['active_or_closed_n']} tasks.**",
        "",
        f"💡 **What it means:** {cov['agents_in_roster']} Paperclip agents measured using {data['bootstrap_resamples']:,} bootstrap resamples (95% CIs). "
        f"Missing telemetry is flagged honestly (tokens present: `{cov['token_telemetry_present']}`, retries present: `{cov['retry_telemetry_present']}`, PR review link present: `{cov['review_round_linkage_present']}`).",
        "",
        "## Agent Performance Table (95% Bootstrap CIs)",
        "",
        "| Rank | Agent | Model | n | Done % (95% CI) | Blocked % (95% CI) | Med Cycle (h) | Rev Rounds | Tokens/Done | Score |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for a in data["agents"]:
        flag = " *" if a["insufficient_n"] else ""
        d = a["completion_rate"]
        b = a["blocked_ratio"]
        d_s = f"{d['value']*100:.1f}% [{d['ci95'][0]*100:.0f}-{d['ci95'][1]*100:.0f}]" if d["ci95"] else "n/a"
        b_s = f"{b['value']*100:.1f}% [{b['ci95'][0]*100:.0f}-{b['ci95'][1]*100:.0f}]" if b["ci95"] else "n/a"
        cyc_s = f"{a['median_cycle_hours']['value']:.1f}" if a["median_cycle_hours"]["available"] else "n/a"
        rr_s = f"{a['avg_review_rounds']['value']:.2f}" if a["avg_review_rounds"]["available"] else "n/a"
        tk_s = f"{a['tokens_per_done_task']['value']:.0f}" if a["tokens_per_done_task"]["available"] else "unavailable"
        lines.append(f"| {a['rank']} | {a['name']}{flag} | `{a['model']}` | {a['active_or_closed_n']} | {d_s} | {b_s} | {cyc_s} | {rr_s} | {tk_s} | {a['composite_value_score']:.1f} |")
    lines += [
        "",
        "*\\* Small sample (`n < 5`) — treat confidence intervals cautiously.*",
        "",
        "## Honest Data Gaps",
        f"- Unassigned issues skipped from agent ranking: **{cov['unassigned_issues']}**",
        f"- Token efficiency per completed task: **{'measured' if cov['token_telemetry_present'] else 'not present in sanitised Paperclip export (never fabricated)'}**",
        f"- Retry / reopen churn: **{'measured' if cov['retry_telemetry_present'] else 'not present in sanitised Paperclip export'}**",
        "",
        f"Generated: `{data['generated_at']}` | Mode: `{data['mode']}` | Seed: `{data['seed']}`",
    ]
    return "\n".join(lines) + "\n"


def render_html(data: Dict[str, Any]) -> str:
    fs = data["fleet_summary"]
    cov = data["data_coverage"]
    comp_pct = fs["completion_rate"]["value"] * 100
    blk_pct = fs["blocked_ratio"]["value"] * 100
    light_cls = "green" if (comp_pct >= 65 and blk_pct <= 15) else ("amber" if blk_pct <= 30 else "red")
    light_label = "Healthy" if light_cls == "green" else ("Needs attention" if light_cls == "amber" else "High blocker rate")

    rows_html = []
    for a in data["agents"]:
        d = a["completion_rate"]
        b = a["blocked_ratio"]
        d_s = f"{d['value']*100:.1f}% <span class='ci'>[{d['ci95'][0]*100:.0f}–{d['ci95'][1]*100:.0f}]</span>" if d["ci95"] else "n/a"
        b_s = f"{b['value']*100:.1f}% <span class='ci'>[{b['ci95'][0]*100:.0f}–{b['ci95'][1]*100:.0f}]</span>" if b["ci95"] else "n/a"
        cyc_s = f"{a['median_cycle_hours']['value']:.1f} h" if a["median_cycle_hours"]["available"] else "—"
        rr_s = f"{a['avg_review_rounds']['value']:.2f}" if a["avg_review_rounds"]["available"] else "—"
        tk_s = f"{a['tokens_per_done_task']['value']:,.0f}" if a["tokens_per_done_task"]["available"] else "not exported"
        n_tag = f"{a['active_or_closed_n']} <span class='badge'>low n</span>" if a["insufficient_n"] else str(a["active_or_closed_n"])
        rows_html.append(
            f"<tr><td>{a['rank']}</td><td><strong>{html.escape(a['name'])}</strong></td>"
            f"<td><code>{html.escape(a['model'])}</code></td><td>{n_tag}</td>"
            f"<td>{d_s}</td><td>{b_s}</td><td>{cyc_s}</td><td>{rr_s}</td>"
            f"<td>{tk_s}</td><td><strong>{a['composite_value_score']:.1f}</strong></td></tr>"
        )

    svg_comp = _svg_ci_bars(data["agents"], "completion_rate", "Completion Rate by Agent (with 95% bootstrap CI)", "#16a34a")
    svg_blk = _svg_ci_bars(data["agents"], "blocked_ratio", "Blocked Ratio by Agent (with 95% bootstrap CI)", "#dc2626")
    svg_wk = _svg_weekly_spark(data["weekly_trend"])

    return f"""<!DOCTYPE html>
<html lang="en-AU">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Weekly Agent Performance &amp; Value Scorecard</title>
<style>
  :root {{ --bg:#f8fafc; --card:#ffffff; --ink:#0f172a; --muted:#475569; --line:#e2e8f0; --green:#16a34a; --amber:#d97706; --red:#dc2626; }}
  @media (prefers-color-scheme: dark) {{ :root {{ --bg:#0b1220; --card:#111b2e; --ink:#e2e8f0; --muted:#94a3b8; --line:#1e293b; }} }}
  body {{ margin:0; font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif; background:var(--bg); color:var(--ink); padding:24px; }}
  .wrap {{ max-width:1080px; margin:0 auto; }}
  .card {{ background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px 20px; margin-bottom:18px; }}
  h1 {{ margin:0 0 6px; font-size:22px; }}
  h2 {{ margin:0 0 10px; font-size:16px; }}
  .pill {{ display:inline-block; padding:2px 10px; border-radius:999px; font-weight:600; font-size:12px; color:#fff; }}
  .pill.green {{ background:var(--green); }} .pill.amber {{ background:var(--amber); }} .pill.red {{ background:var(--red); }}
  .kpis {{ display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; margin-top:12px; }}
  .kpi {{ border:1px solid var(--line); border-radius:8px; padding:10px 12px; }}
  .kpi .v {{ font-size:24px; font-weight:700; }}
  .kpi .k {{ font-size:12px; color:var(--muted); }}
  table {{ width:100%; border-collapse:collapse; font-size:13px; }}
  th,td {{ text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); }}
  th {{ color:var(--muted); font-weight:600; cursor:pointer; user-select:none; }}
  .ci {{ color:var(--muted); font-size:11px; }}
  .badge {{ font-size:10px; background:#fef3c7; color:#92400e; padding:1px 5px; border-radius:4px; }}
  code {{ font-size:12px; background:rgba(148,163,184,0.16); padding:1px 5px; border-radius:4px; }}
  .chart {{ width:100%; height:auto; display:block; margin-bottom:12px; }}
  .chart-title {{ fill:var(--ink); font-size:13px; font-weight:600; }}
  .lbl {{ fill:var(--ink); font-size:11px; }}
  .axis {{ fill:var(--muted); font-size:10px; }}
  .val {{ fill:var(--ink); font-size:11px; font-weight:600; }}
  .grid {{ stroke:var(--line); stroke-width:1; }}
  .whisker {{ stroke:var(--ink); stroke-width:1.4; }}
  .note {{ color:var(--muted); font-size:12px; }}
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <span class="pill {light_cls}">{html.escape(light_label)}</span>
    <h1>Weekly Agent Performance &amp; Value Scorecard</h1>
    <p class="note">Five-second summary: {fs['completion_rate']['value']*100:.1f}% of {fs['active_or_closed_n']} active/closed tasks are complete and {fs['blocked_ratio']['value']*100:.1f}% are blocked or hit a blocker. Generated {html.escape(data['generated_at'])} ({html.escape(data['mode'])}, {data['bootstrap_resamples']:,} resamples, zero external assets).</p>
    <div class="kpis">
      <div class="kpi"><div class="k">Agents in roster</div><div class="v">{cov['agents_in_roster']}</div></div>
      <div class="kpi"><div class="k">Active / closed tasks</div><div class="v">{fs['active_or_closed_n']}</div></div>
      <div class="kpi"><div class="k">Completion rate</div><div class="v">{comp_pct:.1f}%</div></div>
      <div class="kpi"><div class="k">Blocked ratio</div><div class="v">{blk_pct:.1f}%</div></div>
      <div class="kpi"><div class="k">Median cycle time</div><div class="v">{f"{fs['median_cycle_hours']:.1f} h" if fs['median_cycle_hours'] is not None else "n/a"}</div></div>
    </div>
  </div>

  <div class="card">
    <h2>Visual Comparison (95% Bootstrap CIs)</h2>
    {svg_comp}
    {svg_blk}
    {svg_wk}
  </div>

  <div class="card">
    <h2>Agent Scorecard (click a heading to sort)</h2>
    <table id="tbl">
      <thead><tr><th>Rank</th><th>Agent</th><th>Model</th><th>n</th><th>Done %</th><th>Blocked %</th><th>Med Cycle</th><th>Rev Rounds</th><th>Tokens/Done</th><th>Score</th></tr></thead>
      <tbody>{''.join(rows_html)}</tbody>
    </table>
    <p class="note">Data gaps disclosed honestly — tokens exported: <code>{cov['token_telemetry_present']}</code>, retries exported: <code>{cov['retry_telemetry_present']}</code>, PR review linkage: <code>{cov['review_round_linkage_present']}</code>, unassigned tasks: <code>{cov['unassigned_issues']}</code>. Faint bars indicate small sample (<code>n &lt; 5</code>).</p>
  </div>
</div>
<script>
document.querySelectorAll('#tbl th').forEach((th, idx) => {{
  let asc = false;
  th.addEventListener('click', () => {{
    const tb = document.querySelector('#tbl tbody');
    const rows = Array.from(tb.querySelectorAll('tr'));
    asc = !asc;
    rows.sort((a, b) => {{
      const av = a.children[idx].innerText.trim(), bv = b.children[idx].innerText.trim();
      const am = av.replace(/,/g, '').match(/-?\\d+(?:\\.\\d+)?/), bm = bv.replace(/,/g, '').match(/-?\\d+(?:\\.\\d+)?/);
      if (am && bm && /^[0-9.+\\-]/.test(av)) return asc ? parseFloat(am[0]) - parseFloat(bm[0]) : parseFloat(bm[0]) - parseFloat(am[0]);
      return asc ? av.localeCompare(bv) : bv.localeCompare(av);
    }});
    rows.forEach(r => tb.appendChild(r));
  }});
}});
</script>
</body>
</html>
"""


def write_scorecard_bundle(data: Dict[str, Any], out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    write_json(out_dir / "scorecard_data.json", data)
    write_text_utf8_nobom(out_dir / "scorecard_report.md", render_markdown(data))
    write_text_utf8_nobom(out_dir / "scorecard_report.html", render_html(data))
    write_sha256_manifest(out_dir)


def run_self_test() -> None:
    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        in_dir = d / "in"
        out_dir = d / "out"
        in_dir.mkdir()
        (in_dir / "paperclip_agents.json").write_text(
            json.dumps([
                {"id": "ag-1", "name": "codex-worker", "model": "gpt-5.4"},
                {"id": "ag-2", "name": "hermes-cloud", "model": "claude-sonnet"},
            ]),
            encoding="utf-8",
        )
        (in_dir / "paperclip_issues.jsonl").write_text(
            "\n".join([
                json.dumps({"identifier": "JOSA-1", "status": "done", "assigneeAgentId": "ag-1", "createdAt": "2026-12-10T00:00:00Z", "completedAt": "2026-12-10T06:00:00Z"}),
                json.dumps({"identifier": "JOSA-2", "status": "done", "assigneeAgentId": "ag-1", "createdAt": "2026-12-11T00:00:00Z", "completedAt": "2026-12-11T04:00:00Z"}),
                json.dumps({"identifier": "JOSA-3", "status": "blocked", "assigneeAgentId": "ag-2", "executionBlocker": "exit 75", "createdAt": "2026-12-12T00:00:00Z"}),
            ]) + "\n",
            encoding="utf-8",
        )
        (in_dir / "github_prs.jsonl").write_text(
            json.dumps({"repo": "BigSimmo/ai-rules", "number": 750, "title": "Fix JOSA-1", "review_rounds": 2}) + "\n",
            encoding="utf-8",
        )
        agents = load_agents(in_dir)
        issues = read_jsonl(in_dir / "paperclip_issues.jsonl")
        prs = read_jsonl(in_dir / "github_prs.jsonl")
        recs, cov = extract_agent_samples(agents, issues, prs)
        sc = compute_scorecard_stdlib(recs, cov, resamples=500, seed=7)
        write_scorecard_bundle(sc, out_dir)
        assert (out_dir / "scorecard_report.html").exists()
        html_txt = (out_dir / "scorecard_report.html").read_text(encoding="utf-8")
        assert "http://" not in html_txt and "https://" not in html_txt, "HTML must have zero external refs!"
        assert sc["data_coverage"]["token_telemetry_present"] is False
    print("scorecard.py --self-test: OK (pure stdlib, 0 ML imports, self-contained HTML)")


def main() -> None:
    p = argparse.ArgumentParser(description="Task #38 Agent Performance & Value Scorecard (pure stdlib)")
    p.add_argument("--input-dir", help="Sanitised telemetry directory")
    p.add_argument("--out-dir", help="Output directory for JSON/MD/HTML scorecard")
    p.add_argument("--bootstraps", type=int, default=4000, help="Bootstrap resamples (default 4000)")
    p.add_argument("--seed", type=int, default=20261223, help="RNG seed")
    p.add_argument("--self-test", action="store_true", help="Run embedded smoke test and exit")
    args = p.parse_args()

    if args.self_test:
        run_self_test()
        return
    if not args.input_dir or not args.out_dir:
        p.error("--input-dir and --out-dir are required unless --self-test is set")

    in_dir = Path(args.input_dir)
    agents = load_agents(in_dir)
    issues = read_jsonl(in_dir / "paperclip_issues.jsonl")
    prs = read_jsonl(in_dir / "github_prs.jsonl")
    recs, cov = extract_agent_samples(agents, issues, prs)
    sc = compute_scorecard_stdlib(recs, cov, resamples=args.bootstraps, seed=args.seed)
    write_scorecard_bundle(sc, Path(args.out_dir))
    print(f"[scorecard] DONE -> {args.out_dir} ({len(sc['agents'])} agents)")


if __name__ == "__main__":
    main()
