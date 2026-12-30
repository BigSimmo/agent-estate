#!/usr/bin/env bash
# Weekly cloud run of the registry checks (JOSA-1158). Read-only: writes only under $OUT.
# Exit code is gate.py's (or check_renewals.py's when FAIL_ON_OVERDUE_RENEWALS=1); other steps record in summary.txt.
set -uo pipefail
OUT=${1:-registry-weekly-out}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$OUT"
TODAY=$(date -u +%F)
: > "$OUT/summary.txt"
echo "registry weekly run as of $TODAY" >> "$OUT/summary.txt"

python3 -B "$HERE/gate.py" > "$OUT/gate.txt" 2>&1
GATE_RC=$?
echo "gate: exit $GATE_RC" >> "$OUT/summary.txt"

LAST_STEP_RC=0
step() { # name outfile cmd...
  local name=$1 file=$2; shift 2
  "$@" > "$OUT/$file" 2> "$OUT/$name.err"
  local rc=$?
  LAST_STEP_RC=$rc
  [ -s "$OUT/$name.err" ] || rm -f "$OUT/$name.err"
  echo "$name: exit $rc" >> "$OUT/summary.txt"
}

LAST_SEEN=$(mktemp)
echo '{}' > "$LAST_SEEN"
step sweep sweep.json python3 -B "$HERE/sweep.py" --as-of "$TODAY"
# Carry nudge state between weekly runs so the 7-day reassign rule can fire (B7 F80).
# NUDGE_STATE_FROM (optional) is last run's nudge-state.json; the updated state is written under $OUT.
STATE="$OUT/nudge-state.json"
if [ -n "${NUDGE_STATE_FROM:-}" ] && [ -s "$NUDGE_STATE_FROM" ] && ! [ "$NUDGE_STATE_FROM" -ef "$STATE" ]; then
  cp "$NUDGE_STATE_FROM" "$STATE"
fi
step nudge nudge.json python3 -B "$HERE/nudge.py" --as-of "$TODAY" --state "$STATE" --write-state
step retire_proposals retire_proposals.json python3 -B "$HERE/retire_proposals.py" --last-seen "$LAST_SEEN" --as-of "$TODAY"
step exists_check exists_check.json python3 -B "$HERE/exists_check.py"
step fact_check fact_check.json python3 -B "$HERE/fact_check.py" --root "$HERE/.."
step build_status build_status.json python3 -B "$HERE/build.py" status --as-of "$TODAY"
# The weekly artifact is public. Keep per-agent holdings in the private report.
step least_access least_access.json python3 -B "$HERE/build.py" least-access --summary-only
step renewals_overdue renewals_overdue.json python3 -B "$HERE/check_renewals.py" --as-of "$TODAY" --format json --fail-on-overdue
RENEWALS_RC=$LAST_STEP_RC
step renewals_overdue_md renewals_overdue.md python3 -B "$HERE/check_renewals.py" --as-of "$TODAY" --format markdown
RENEWALS_OVERDUE_COUNT=$(python3 -B -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get("counts",{}).get("overdue","unknown"))' "$OUT/renewals_overdue.json" 2>/dev/null || echo "unknown")
echo "renewals_overdue_count: $RENEWALS_OVERDUE_COUNT" >> "$OUT/summary.txt"
rm -f "$LAST_SEEN"

step docs_run docs_run.txt bash "$HERE/docs_run.sh" "$OUT"

# Carry rolling scorecard history between weekly runs so trends.py can forecast score drops.
SCORECARD_HISTORY="$OUT/scorecard-history.jsonl"
if [ -n "${SCORECARD_HISTORY_FROM:-}" ] && [ -s "$SCORECARD_HISTORY_FROM" ] && ! [ "$SCORECARD_HISTORY_FROM" -ef "$SCORECARD_HISTORY" ]; then
  cp "$SCORECARD_HISTORY_FROM" "$SCORECARD_HISTORY"
fi
step scorecard scorecard-latest.json python3 -B "$HERE/scorecard.py" registry-snapshot --out-dir "$OUT" --as-of "$TODAY" --history "$SCORECARD_HISTORY"

cat "$OUT/summary.txt"
if [ "$GATE_RC" -ne 0 ]; then
  exit "$GATE_RC"
fi
if [ "${FAIL_ON_OVERDUE_RENEWALS:-0}" = "1" ] && [ "$RENEWALS_RC" -ne 0 ]; then
  exit "$RENEWALS_RC"
fi
exit 0
