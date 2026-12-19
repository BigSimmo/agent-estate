"""Codex API lane spend guard (josh 20 Dec 2026: "Run Codex Paperclip jobs on API credits, US$200 cap.").

Reads org costs with the read-only admin key (env OPENAI_ADMIN_KEY, injected by the .ps1 wrapper, never
printed), counts spend since the lane baseline, and writes ~/.paperclip/codex-api-spend.json, which
run-codex.mjs reads before every Paperclip codex run (codex-api-lane.mjs, fails closed).
Counts the whole org (all keys) toward the cap: conservative.
Exit codes: 0 ok, 10 warn (>= warn), 20 paused (>= cap), 1 error (state left unchanged -> goes stale -> lane blocks).
"""
import argparse, json, os, sys, time, urllib.request, urllib.error
from datetime import datetime, timezone

HOME = os.path.expanduser("~")
STATE = os.path.join(HOME, ".paperclip", "codex-api-spend.json")
BASE = os.path.join(HOME, ".paperclip", "codex-api-spend-baseline.json")
API = "https://api.openai.com/v1/organization/costs"


def iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def day_start(ts):
    return int(ts // 86400 * 86400)


def fetch_costs(key, start, fetch=None):
    """Sum USD across daily buckets from start (UTC day boundary) to now, following pagination."""
    total, page, buckets = 0.0, None, 0
    while True:
        url = f"{API}?start_time={start}&bucket_width=1d&limit=180" + (f"&page={page}" if page else "")
        body = fetch(url, key) if fetch else _get(url, key)
        for b in body.get("data", []):
            buckets += 1
            for r in b.get("results", []):
                total += float((r.get("amount") or {}).get("value") or 0)
        if not body.get("has_more"):
            return total, buckets
        page = body.get("next_page")


def _get(url, key):
    req = urllib.request.Request(url, headers={"Authorization": "Bearer " + key})
    with urllib.request.urlopen(req, timeout=30) as f:
        return json.load(f)


def compute(spend_since_day, baseline_day_spend, cap, warn):
    spend = max(0.0, round(spend_since_day - baseline_day_spend, 4))
    paused = spend >= cap
    level = "paused" if paused else ("warn" if spend >= warn else "ok")
    return spend, paused, level


def write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf8") as f:
        json.dump(obj, f, indent=2)
    os.replace(tmp, path)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--init", action="store_true", help="record the baseline (lane turn-on)")
    ap.add_argument("--cap", type=float, default=200.0)
    ap.add_argument("--warn", type=float, default=180.0)
    a = ap.parse_args(argv)
    key = os.environ.get("OPENAI_ADMIN_KEY", "").strip()
    if not key:
        print("ERROR no OPENAI_ADMIN_KEY"); return 1
    now = time.time()
    try:
        if a.init:
            if os.path.exists(BASE):
                print("ERROR baseline exists; refusing to reset it"); return 1
            ds = day_start(now)
            day_spend, _ = fetch_costs(key, ds)
            write_json(BASE, {"baselineAt": iso(now), "baselineDayStart": ds, "baselineDaySpendUsd": round(day_spend, 4),
                              "capUsd": a.cap, "approval": "josh 2026-12-20 00:07:24 AWST: Run Codex Paperclip jobs on API credits, US$200 cap."})
        with open(BASE, encoding="utf8") as f:
            base = json.load(f)
        since, buckets = fetch_costs(key, int(base["baselineDayStart"]))
        spend, paused, level = compute(since, float(base["baselineDaySpendUsd"]), a.cap, a.warn)
    except (urllib.error.URLError, OSError, ValueError, KeyError) as e:
        print(f"ERROR {type(e).__name__}"); return 1
    write_json(STATE, {"checkedAt": iso(now), "baselineAt": base["baselineAt"], "spendUsd": spend, "capUsd": a.cap,
                       "warnUsd": a.warn, "paused": paused, "level": level, "buckets": buckets,
                       "note": "org-wide OpenAI costs since baseline; costs API lags by hours"})
    print(f"{level.upper()} spend_since_baseline_usd={spend:.2f} cap={a.cap:.0f}")
    return {"ok": 0, "warn": 10, "paused": 20}[level]


if __name__ == "__main__":
    sys.exit(main())
