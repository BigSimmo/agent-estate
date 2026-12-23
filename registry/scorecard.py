"""Full local+cloud AI estate scoring engine (scorecard-v1). Read-only; standard library only.

Implements the canonical 12-component x 100-point rubric (210 sub-metrics, 1,200 pts),
universal dimension weights (D1=25, D2=25, D3=15, D4=15, D5=10, D6=10), 7-tag truth provenance,
3-class exponential freshness decay, non-compensatory P0/P1/P2 veto caps, Inverse Quadratic
Power Mean (M_-2), and 15-edge blast-radius coupling penalty.

Public-output safety: asserts zero secrets, emails, credential names, raw user paths, or
structured patient identifiers before emitting any scorecard JSON.
"""
import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sys

HERE = Path(__file__).resolve().parent
RUBRIC_PATH = HERE / "scorecard_rubric.json"
POLICY_BASELINE = "2026-12-23"
SCHEMA_URL = "https://github.com/BigSimmo/agent-estate/schemas/scorecard-v1.json"
AWST = timezone(timedelta(hours=8))

COMPONENTS = {
    "C1":  {"tier": 1, "w": 0.11}, "C2":  {"tier": 2, "w": 0.08},
    "C3":  {"tier": 2, "w": 0.08}, "C4":  {"tier": 1, "w": 0.10},
    "C5":  {"tier": 1, "w": 0.12}, "C6":  {"tier": 1, "w": 0.11},
    "C7":  {"tier": 3, "w": 0.05}, "C8":  {"tier": 2, "w": 0.08},
    "C9":  {"tier": 2, "w": 0.08}, "C10": {"tier": 1, "w": 0.10},
    "C11": {"tier": 3, "w": 0.05}, "C12": {"tier": 3, "w": 0.04},
}
EDGES = [
    ("C5", "C1", 0.80), ("C5", "C2", 0.80), ("C5", "C3", 0.80), ("C5", "C10", 0.90),
    ("C6", "C1", 0.70), ("C6", "C3", 0.80), ("C6", "C4", 0.70),
    ("C4", "C1", 0.90), ("C4", "C3", 0.80), ("C4", "C9", 0.70), ("C4", "C10", 0.70),
    ("C1", "C11", 0.60), ("C2", "C9", 0.60), ("C8", "C1", 0.50), ("C8", "C11", 0.60),
]
TAG_PARAMS = {
    "VERIFIED-LIVE":   (1.00, 1.00),
    "MIRROR-VERIFIED": (0.85, 0.85),
    "IN-FLIGHT":       (0.50, 0.60),
    "CONFIG-ONLY":     (0.40, 0.55),
    "UNVERIFIABLE":    (0.25, 0.65),
    "DRIFTED-BROKEN":  (1.00, 0.25),
    "MISSING-GAP":     (1.00, 0.00),
}
CADENCE = {"L": (1.0, 48.0), "W": (24.0, 168.0), "M": (168.0, 720.0)}
DIM_WEIGHTS = {"D1": 25, "D2": 25, "D3": 15, "D4": 15, "D5": 10, "D6": 10}
VALID_MODES = ("Rapid", "Efficient Deep", "Full Deep")
MAX_SUNDAY_LINE = 78

UNSAFE_PATTERNS = (
    ("email", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("openai-key", re.compile(r"\bsk-[A-Za-z0-9_-]{10,}\b")),
    ("github-token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{10,}\b")),
    ("age-secret", re.compile(r"AGE-SECRET-KEY-[A-Z0-9]+")),
    ("private-key", re.compile(r"BEGIN [A-Z ]*PRIVATE KEY")),
    ("bearer-token", re.compile(r"\bBearer\s+[A-Za-z0-9._-]{8,}\b")),
    ("win-user-path", re.compile(r"[A-Za-z]:\\Users\\[^\\\s]+", re.I)),
    ("unix-home-path", re.compile(r"(?:/Users/|/home/)[A-Za-z0-9._-]+")),
    ("structured-id", re.compile(r"\b(?:UMRN|MRN|Medicare|DVA)\s*[:#]?\s*\d{6,}", re.I)),
)


def load_rubric(path=RUBRIC_PATH):
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return data


def freshness(age_h: float, cls: str) -> float:
    if cls not in CADENCE:
        raise ValueError(f"unknown cadence class {cls!r}")
    age = max(0.0, float(age_h))
    g, h = CADENCE[cls]
    return 1.0 if age <= g else 2.0 ** (-(age - g) / h)


def score_submetric(max_pts: int, raw_ratio: float, tag: str, age_h: float, cls: str):
    if tag not in TAG_PARAMS:
        raise ValueError(f"unknown provenance tag {tag!r}")
    if not 0.0 <= raw_ratio <= 1.0:
        raise ValueError(f"raw_ratio must be in [0, 1], got {raw_ratio}")
    c_tag, rho_tag = TAG_PARAMS[tag]
    f = freshness(age_h, cls)
    rho_eff = rho_tag * (0.55 + 0.45 * f)
    return max_pts * min(raw_ratio, rho_eff), 100.0 * c_tag * f


def evaluate_estate(raw_scores, comp_confs, vetoes, parked=(), pc_asleep_deferred=False):
    active = [c for c in COMPONENTS if c not in set(parked)]
    if not active:
        raise ValueError("at least one active component is required")
    w_sum = sum(COMPONENTS[c]["w"] for c in active)
    w_norm = {c: COMPONENTS[c]["w"] / w_sum for c in active}
    capped = {}
    for c in active:
        v = vetoes.get(c, [])
        cap = 100.0
        if any(x.startswith("P0") for x in v):
            cap = min(cap, 25.0)
        if any(x.startswith("P1") for x in v):
            cap = min(cap, 55.0)
        if any(x.startswith("P2") for x in v):
            cap = min(cap, 75.0)
        if "PC_ASLEEP_CAP" in v:
            cap = min(cap, 79.0)
        capped[c] = round(min(raw_scores[c], cap), 1)
    p_mean = (sum(w_norm[c] * (max(capped[c], 1.0) ** -2) for c in active)) ** -0.5
    couple = sum(
        k * w_norm[v] * ((70.0 - capped[u]) / 70.0) * ((capped[v] - capped[u]) / 100.0)
        for u, v, k in EDGES
        if u in capped and v in capped and capped[u] < 70.0 and capped[v] > capped[u]
    )
    pi_couple = min(15.0, 60.0 * couple)
    c_sys = sum(w_norm[c] * comp_confs[c] for c in active)
    any_p0 = any(any(x.startswith("P0") for x in vetoes.get(c, [])) for c in active)
    p1_all = [c for c in active if any(x.startswith("P1") for x in vetoes.get(c, []))]
    p1_t1 = [c for c in p1_all if COMPONENTS[c]["tier"] == 1]
    p2_t1 = [
        c for c in active
        if COMPONENTS[c]["tier"] == 1 and any(x.startswith("P2") for x in vetoes.get(c, []))
    ]
    sys_cap = 49.0 if any_p0 else 54.0 if len(p1_t1) >= 2 else 74.0 if p1_all else 100.0
    if c_sys < 75.0 or p2_t1:
        sys_cap = min(sys_cap, 79.0)
    s_sys = round(max(0.0, min(p_mean - pi_couple, sys_cap)), 1)
    if any_p0 or len(p1_t1) >= 2 or s_sys < 55.0:
        light = "RED"
    elif s_sys >= 80.0 and c_sys >= 75.0 and not p1_all and not p2_t1 and not pc_asleep_deferred:
        light = "GREEN"
    else:
        light = "YELLOW"
    return {
        "s_sys": s_sys,
        "c_sys": round(c_sys, 1),
        "light": light,
        "p_mean": round(p_mean, 2),
        "pi_couple": round(pi_couple, 2),
        "sys_cap": sys_cap,
        "capped": capped,
    }


def maturity_band(score: float) -> str:
    if score >= 90.0:
        return "Exemplary Autonomous"
    if score >= 80.0:
        return "Healthy Operational"
    if score >= 70.0:
        return "Functional with Gaps / Drift"
    if score >= 55.0:
        return "Degraded / Stale / Unverified"
    return "Critical / Unsafe / Outage"


def assert_public_safe(obj, path="$"):
    """Fail closed if any string value matches a secret, email, private path, or ID pattern."""
    if isinstance(obj, str):
        for label, rx in UNSAFE_PATTERNS:
            if rx.search(obj):
                raise ValueError(f"public-safety check failed ({label}) at {path}")
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            assert_public_safe(item, f"{path}[{i}]")
    elif isinstance(obj, dict):
        for k, v in obj.items():
            assert_public_safe(k, f"{path}.<key>")
            assert_public_safe(v, f"{path}.{k}")


def format_sunday_line(summary: dict) -> str:
    score = summary["compositeScore"]
    delta = summary.get("deltaVsPrevious")
    conf = round(summary["evidenceConfidencePct"])
    vetoes = summary["activeVetoes"]
    v_str = f"{len(vetoes['P0'])} P0, {len(vetoes['P1'])} P1, {len(vetoes['P2'])} P2"
    delta_str = f" ({delta:+.1f})" if delta is not None else ""
    line = f"Estate score: {score:.1f}/100{delta_str} | Confidence {conf}% | Vetoes: {v_str}"
    if len(line) > MAX_SUNDAY_LINE:
        line = f"Estate: {score:.1f}/100{delta_str} | Conf {conf}% | {v_str}"
    if len(line) > MAX_SUNDAY_LINE:
        raise ValueError(f"sundayReviewLine exceeds {MAX_SUNDAY_LINE} chars: {line!r}")
    return line


def format_josh_card(scorecard: dict) -> str:
    s = scorecard["summary"]
    light = s["statusLight"]
    score = s["compositeScore"]
    conf = round(s["evidenceConfidencePct"])
    delta = s.get("deltaVsPrevious")
    d_text = f" ({delta:+.1f} vs last run)" if delta is not None else ""
    p0 = len(s["activeVetoes"]["P0"])
    p1 = len(s["activeVetoes"]["P1"])
    p2 = len(s["activeVetoes"]["P2"])
    if light == "GREEN":
        headline = f"🟢 **Your AI system scored {score:.1f}/100{d_text} and is healthy.**"
        meaning = f"💡 **What it means:** all core checks passed with {conf}% proof freshness and no safety blocks."
        action = "👉 **You need to:** do nothing. Weekly checks will keep watching automatically."
    elif light == "RED":
        headline = f"🔴 **Your AI system scored {score:.1f}/100{d_text} with an urgent safety hold.**"
        meaning = f"💡 **What it means:** {p0} critical and {p1} major issues need immediate attention ({conf}% freshness)."
        action = "👉 **You need to:** pause risky tasks and review the flagged items first."
    else:
        headline = f"🟡 **Your AI system scored {score:.1f}/100{d_text} with open gaps to close.**"
        meaning = f"💡 **What it means:** core checks run, with {p1} major and {p2} minor flags ({conf}% freshness)."
        action = "👉 **You need to:** do nothing right now. Next checks will clear or escalate them."
    return f"{headline}\n\n{meaning}\n\n{action}"


def _parse_iso_utc(ts: str) -> datetime:
    dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _component_cap_from_vetoes(vlist):
    cap = 100.0
    if any(x.startswith("P0") for x in vlist):
        cap = min(cap, 25.0)
    if any(x.startswith("P1") for x in vlist):
        cap = min(cap, 55.0)
    if any(x.startswith("P2") for x in vlist):
        cap = min(cap, 75.0)
    if "PC_ASLEEP_CAP" in vlist:
        cap = min(cap, 79.0)
    return cap


def _group_vetoes(vetoes: dict, parked_set: set):
    out = {"P0": [], "P1": [], "P2": []}
    for cid in COMPONENTS:
        if cid in parked_set:
            continue
        for code in vetoes.get(cid, []):
            for sev in ("P0", "P1", "P2"):
                if code.startswith(sev):
                    out[sev].append(f"{cid}:{code}")
    return out


def _build_scorecard_from_observations(obs: dict, rubric: dict, previous: dict = None) -> dict:
    mode = obs.get("mode", "Rapid")
    if mode not in VALID_MODES:
        raise ValueError(f"invalid mode {mode!r}; expected one of {VALID_MODES}")
    gen_utc_str = obs.get("generatedAtUtc") or datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    gen_utc = _parse_iso_utc(gen_utc_str)
    gen_awst = gen_utc.astimezone(AWST)
    audit_id = obs.get("auditId") or f"audit-{gen_awst.strftime('%Y-%m-%dT%H-%M-%S+0800')}"
    pc_state = obs.get("pcState") or {
        "status": "ONLINE",
        "lastHeartbeatAgeHours": 0.0,
        "deferredWindowActive": False,
        "maxDeferredHours": 18,
    }
    parked_comps = list(obs.get("parkedComponents", []))
    parked_set = set(parked_comps)
    parked_items = list(obs.get("parkedItems", ["grokbot", "Summarizer"]))
    vetoes_in = obs.get("vetoes", {})

    comp_meta = {c["id"]: c for c in rubric["components"]}
    sub_by_comp = {cid: [] for cid in COMPONENTS}
    for sm in rubric["submetrics"]:
        sub_by_comp[sm["component"]].append(sm)

    obs_subs = obs.get("submetrics", {})
    raw_scores = {}
    comp_confs = {}
    components_out = []

    for cid in COMPONENTS:
        meta = comp_meta[cid]
        if cid in parked_set:
            components_out.append({
                "id": cid,
                "name": meta["name"],
                "tier": meta["tier"],
                "weight": meta["weight"],
                "status": "PARKED",
                "rawScore": 0.0,
                "vetoCapApplied": 100.0,
                "finalScore": 0.0,
                "confidencePct": 0.0,
                "dimensions": {d: 0.0 for d in DIM_WEIGHTS},
                "activeVetoes": [],
                "submetrics": [],
            })
            continue

        dims = {d: 0.0 for d in DIM_WEIGHTS}
        conf_weighted = 0.0
        sm_out = []
        for sm in sub_by_comp[cid]:
            sid = sm["id"]
            rec = obs_subs.get(sid)
            if rec is None:
                ratio = 0.5
                tag = "UNVERIFIABLE"
                obs_utc_str = gen_utc.isoformat(timespec="seconds").replace("+00:00", "Z")
                age_h = 0.0
                probe_ref = "unprobed"
            else:
                ratio = float(rec["rawAnchorRatio"])
                tag = rec["provenanceTag"]
                obs_utc_str = rec.get("observedUtc", gen_utc.isoformat(timespec="seconds").replace("+00:00", "Z"))
                if "ageHours" in rec and rec["ageHours"] is not None:
                    age_h = max(0.0, float(rec["ageHours"]))
                else:
                    age_h = max(0.0, (gen_utc - _parse_iso_utc(obs_utc_str)).total_seconds() / 3600.0)
                probe_ref = str(rec.get("probeRef", "manual"))
            eff, conf = score_submetric(sm["maxPoints"], ratio, tag, age_h, sm["cadenceClass"])
            f = freshness(age_h, sm["cadenceClass"])
            dims[sm["dimension"]] += eff
            conf_weighted += sm["maxPoints"] * conf
            sm_out.append({
                "id": sid,
                "dimension": sm["dimension"],
                "maxPoints": sm["maxPoints"],
                "speed": sm["speed"],
                "cadenceClass": sm["cadenceClass"],
                "rawAnchorRatio": round(ratio, 4),
                "provenanceTag": tag,
                "observedUtc": obs_utc_str,
                "ageHours": round(age_h, 2),
                "freshness": round(f, 4),
                "effectivePoints": round(eff, 3),
                "confidencePct": round(conf, 2),
                "probeRef": probe_ref,
            })

        raw_score = sum(dims.values())
        comp_conf = conf_weighted / 100.0
        raw_scores[cid] = raw_score
        comp_confs[cid] = comp_conf
        vlist = list(vetoes_in.get(cid, []))
        vcap = _component_cap_from_vetoes(vlist)
        components_out.append({
            "id": cid,
            "name": meta["name"],
            "tier": meta["tier"],
            "weight": meta["weight"],
            "status": "ACTIVE",
            "rawScore": round(raw_score, 1),
            "vetoCapApplied": vcap,
            "finalScore": round(min(raw_score, vcap), 1),
            "confidencePct": round(comp_conf, 1),
            "dimensions": {d: round(v, 2) for d, v in dims.items()},
            "activeVetoes": vlist,
            "submetrics": sm_out,
        })

    ev = evaluate_estate(
        raw_scores,
        comp_confs,
        vetoes_in,
        parked=parked_comps,
        pc_asleep_deferred=bool(pc_state.get("deferredWindowActive", False)),
    )
    prev_score = previous.get("summary", {}).get("compositeScore") if isinstance(previous, dict) else None
    delta = round(ev["s_sys"] - float(prev_score), 1) if prev_score is not None else None
    summary = {
        "compositeScore": ev["s_sys"],
        "deltaVsPrevious": delta,
        "maturityBand": maturity_band(ev["s_sys"]),
        "statusLight": ev["light"],
        "evidenceConfidencePct": ev["c_sys"],
        "powerMeanPMinus2": ev["p_mean"],
        "couplingPenalty": ev["pi_couple"],
        "systemVetoCap": ev["sys_cap"],
        "activeVetoes": _group_vetoes(vetoes_in, parked_set),
        "parkedItems": parked_items,
    }
    trends_payload = obs.get("trendsPayload") or {"metrics": []}
    card = {
        "$schema": SCHEMA_URL,
        "schemaVersion": "1.0.0",
        "policyBaseline": POLICY_BASELINE,
        "auditId": audit_id,
        "generatedAtUtc": gen_utc.isoformat(timespec="seconds").replace("+00:00", "Z"),
        "generatedAtAwst": gen_awst.isoformat(timespec="seconds"),
        "mode": mode,
        "pcState": pc_state,
        "summary": summary,
        "components": components_out,
        "trendsPayload": trends_payload,
        "sundayReviewLine": format_sunday_line(summary),
    }
    assert_public_safe(card)
    return card


def validate_scorecard(card: dict, rubric: dict) -> list:
    errors = []
    req = (
        "schemaVersion", "policyBaseline", "auditId", "generatedAtUtc",
        "generatedAtAwst", "mode", "pcState", "summary", "components",
        "trendsPayload", "sundayReviewLine",
    )
    for k in req:
        if k not in card:
            errors.append(f"missing top-level field {k!r}")
    if card.get("schemaVersion") != "1.0.0":
        errors.append("schemaVersion must be '1.0.0'")
    if card.get("mode") not in VALID_MODES:
        errors.append(f"invalid mode {card.get('mode')!r}")
    sline = card.get("sundayReviewLine", "")
    if not isinstance(sline, str) or not sline or len(sline) > MAX_SUNDAY_LINE or "\n" in sline or "\r" in sline:
        errors.append(f"sundayReviewLine must be 1 line <= {MAX_SUNDAY_LINE} chars")

    valid_ids = {sm["id"]: sm for sm in rubric["submetrics"]}
    seen_comps = set()
    raw_scores = {}
    comp_confs = {}
    vetoes = {}
    parked = []

    for c in card.get("components", []):
        cid = c.get("id")
        if cid not in COMPONENTS:
            errors.append(f"unknown component id {cid!r}")
            continue
        if cid in seen_comps:
            errors.append(f"duplicate component {cid}")
        seen_comps.add(cid)
        if c.get("status") == "PARKED":
            parked.append(cid)
            continue
        dims = c.get("dimensions", {})
        if set(dims) != set(DIM_WEIGHTS):
            errors.append(f"{cid}: dimensions must be D1..D6")
        else:
            dsum = sum(float(dims[d]) for d in DIM_WEIGHTS)
            if abs(dsum - float(c["rawScore"])) > 0.15:
                errors.append(f"{cid}: dimensions sum {dsum:.2f} != rawScore {c['rawScore']}")
        for sm in c.get("submetrics", []):
            if sm["id"] not in valid_ids:
                errors.append(f"{cid}: unknown submetric id {sm['id']!r}")
            elif sm["maxPoints"] != valid_ids[sm["id"]]["maxPoints"]:
                errors.append(f"{sm['id']}: maxPoints mismatch")
            if sm["provenanceTag"] not in TAG_PARAMS:
                errors.append(f"{sm['id']}: unknown provenanceTag {sm['provenanceTag']!r}")
        raw_scores[cid] = float(c["rawScore"])
        comp_confs[cid] = float(c["confidencePct"])
        vetoes[cid] = list(c.get("activeVetoes", []))

    if raw_scores:
        ev = evaluate_estate(
            raw_scores, comp_confs, vetoes, parked=parked,
            pc_asleep_deferred=bool(card.get("pcState", {}).get("deferredWindowActive", False)),
        )
        s = card.get("summary", {})
        if abs(ev["s_sys"] - float(s.get("compositeScore", -1))) > 0.2:
            errors.append(f"compositeScore {s.get('compositeScore')} != recomputed {ev['s_sys']}")
        if ev["light"] != s.get("statusLight"):
            errors.append(f"statusLight {s.get('statusLight')} != recomputed {ev['light']}")

    try:
        assert_public_safe(card)
    except ValueError as exc:
        errors.append(str(exc))
    return errors


def _read_json_optional(path: Path):
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def registry_snapshot(out_dir: Path, as_of: str, history_path: Path = None, rubric: dict = None) -> dict:
    """Zero-network registry-scope snapshot for weekly.sh; marks unprobed live checks UNVERIFIABLE."""
    rubric = rubric or load_rubric()
    gen_utc = f"{as_of}T00:00:00Z"

    build_status = _read_json_optional(out_dir / "build_status.json")
    docs_report = _read_json_optional(out_dir / "docs_report.json")
    fact_check = _read_json_optional(out_dir / "fact_check.json")
    redundancy = _read_json_optional(HERE / "redundancy.json")

    obs_subs = {}
    vetoes = {}

    def put(sid, ratio, tag, ref):
        obs_subs[sid] = {
            "rawAnchorRatio": max(0.0, min(1.0, float(ratio))),
            "provenanceTag": tag,
            "observedUtc": gen_utc,
            "ageHours": 0.0,
            "probeRef": ref,
        }

    if isinstance(build_status, dict) and isinstance(build_status.get("counts"), dict):
        counts = build_status["counts"]
        total = max(1, int(counts.get("total", 0)))
        stale = int(counts.get("stale", total))
        expired = int(counts.get("expired", 0))
        within14 = int(counts.get("expiring14", 0))
        stale_ratio = stale / total
        reg_ratio = 1.0 if stale_ratio < 0.10 else 0.85 if stale_ratio < 0.25 else 0.70 if stale_ratio < 0.50 else 0.40
        put("C11-D4-1", reg_ratio, "VERIFIED-LIVE", "registry/build.py status")
        exp_ratio = 0.0 if expired > 0 else 0.70 if within14 > 0 else 1.0
        put("C6-D4-1", exp_ratio, "VERIFIED-LIVE", "registry/build.py status")
        if within14 > 0:
            vetoes.setdefault("C6", []).append("P2-03")
        if expired > 0:
            vetoes.setdefault("C6", []).append("P1-02")

    if isinstance(docs_report, dict) and isinstance(docs_report.get("counts"), dict):
        dc = docs_report["counts"]
        total_areas = max(1, sum(int(v) for v in dc.values() if isinstance(v, (int, float))))
        ok = int(dc.get("ok", 0))
        review_due = int(dc.get("review-due", 0))
        missing = int(dc.get("missing", 0))
        if missing >= 5:
            ratio = 0.0
        elif review_due >= total_areas:
            ratio = 0.40
        elif ok >= total_areas:
            ratio = 1.0
        elif ok >= total_areas - 3:
            ratio = 0.85
        else:
            ratio = 0.70
        put("C7-D4-2", ratio, "VERIFIED-LIVE", "registry/docs_check.py report")

    if isinstance(fact_check, dict):
        conflicts = fact_check.get("conflicts") or []
        fc_ratio = 0.85 if len(conflicts) == 0 else 0.40
        put("C5-D4-1", fc_ratio, "MIRROR-VERIFIED", "registry/fact_check.py")

    if isinstance(redundancy, dict) and isinstance(redundancy.get("entries"), list):
        entries = redundancy["entries"]
        gaps = sum(1 for e in entries if e.get("secondary") == "GAP")
        proven = sum(1 for e in entries if e.get("secondary_proven") is True)
        ratio = 0.40 if gaps >= 8 else 0.70 if proven < 4 else 0.85 if proven < len(entries) else 1.0
        put("C8-D1-3", ratio, "CONFIG-ONLY", "registry/redundancy.json")
        put("C8-D4-2", 0.85, "VERIFIED-LIVE", "registry/redundancy.json")
        if gaps > 0:
            vetoes.setdefault("C8", []).append("P2-04")

    # Never pretend unprobed live hosts are healthy in weekly CI snapshot mode.
    obs = {
        "mode": "Efficient Deep",
        "generatedAtUtc": gen_utc,
        "auditId": f"registry-weekly-{as_of}",
        "pcState": {
            "status": "ONLINE",
            "lastHeartbeatAgeHours": 0.0,
            "deferredWindowActive": False,
            "maxDeferredHours": 18,
        },
        "vetoes": vetoes,
        "parkedItems": ["grokbot", "Summarizer"],
        "submetrics": obs_subs,
    }
    previous = None
    history_rows = []
    if history_path is not None and history_path.is_file():
        for line in history_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                history_rows.append(json.loads(line))
            except ValueError:
                continue
        prior = [r for r in history_rows if r.get("t") != as_of]
        if prior:
            previous = {"summary": {"compositeScore": prior[-1]["compositeScore"]}}

    card = _build_scorecard_from_observations(obs, rubric, previous=previous)

    new_row = {
        "t": as_of,
        "compositeScore": card["summary"]["compositeScore"],
        "statusLight": card["summary"]["statusLight"],
        "confidencePct": card["summary"]["evidenceConfidencePct"],
        "components": {c["id"]: c["finalScore"] for c in card["components"] if c["status"] == "ACTIVE"},
    }
    merged = [r for r in history_rows if r.get("t") != as_of] + [new_row]
    if len(merged) >= 3:
        card["trendsPayload"] = {
            "metrics": [
                {
                    "id": "score:estate-composite-green",
                    "kind": "score",
                    "threshold": 80,
                    "series": [{"t": r["t"], "v": r["compositeScore"]} for r in merged[-12:]],
                }
            ]
        }
    if history_path is not None:
        assert_public_safe(new_row)
        history_path.parent.mkdir(parents=True, exist_ok=True)
        history_path.write_text(
            "\n".join(json.dumps(r, sort_keys=True) for r in merged) + "\n",
            encoding="utf-8",
            newline="\n",
        )
    assert_public_safe(card)
    return card


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_eval = sub.add_parser("evaluate", help="Compute scorecard-v1 JSON from observations JSON")
    p_eval.add_argument("observations")
    p_eval.add_argument("--previous", help="Previous scorecard-v1 JSON for deltaVsPrevious")
    p_eval.add_argument("--out", help="Write scorecard-v1 JSON to file instead of stdout")
    p_eval.add_argument("--trends-out", help="Write trendsPayload JSON for trends.py")
    p_eval.add_argument("--card", action="store_true", help="Print 5-second executive card to stderr")

    p_val = sub.add_parser("validate", help="Validate scorecard-v1 JSON schema, math and public safety")
    p_val.add_argument("scorecard")

    p_reg = sub.add_parser("registry-snapshot", help="Zero-network public snapshot for registry/weekly.sh")
    p_reg.add_argument("--out-dir", required=True)
    p_reg.add_argument("--as-of", required=True)
    p_reg.add_argument("--history", help="Path to rolling scorecard-history.jsonl")

    args = parser.parse_args(argv)
    rubric = load_rubric()

    if args.cmd == "evaluate":
        obs = json.loads(Path(args.observations).read_text(encoding="utf-8"))
        prev = json.loads(Path(args.previous).read_text(encoding="utf-8")) if args.previous else None
        card = _build_scorecard_from_observations(obs, rubric, previous=prev)
        text = json.dumps(card, indent=2, ensure_ascii=False) + "\n"
        if args.out:
            Path(args.out).write_text(text, encoding="utf-8", newline="\n")
        else:
            print(text, end="")
        if args.trends_out:
            Path(args.trends_out).write_text(
                json.dumps(card["trendsPayload"], indent=2) + "\n", encoding="utf-8", newline="\n"
            )
        if args.card:
            print(format_josh_card(card), file=sys.stderr)
        return 0

    if args.cmd == "validate":
        card = json.loads(Path(args.scorecard).read_text(encoding="utf-8"))
        errs = validate_scorecard(card, rubric)
        if errs:
            for e in errs:
                print(f"ERROR: {e}", file=sys.stderr)
            return 1
        print("OK")
        return 0

    if args.cmd == "registry-snapshot":
        hist = Path(args.history) if args.history else None
        card = registry_snapshot(Path(args.out_dir), args.as_of, history_path=hist, rubric=rubric)
        print(json.dumps(card, indent=2, ensure_ascii=False))
        return 0

    return 2


if __name__ == "__main__":
    sys.exit(main())
