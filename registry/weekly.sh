#!/usr/bin/env bash
# Weekly cloud run of the registry checks (JOSA-1158). Read-only: writes only under $OUT.
# Exit code is gate.py's; every other step is recorded in summary.txt and never fails the run.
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

step() { # name outfile cmd...
  local name=$1 file=$2; shift 2
  "$@" > "$OUT/$file" 2> "$OUT/$name.err"
  local rc=$?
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
# Least access (F129): report-only, never fails the run. Use `build.py least-access --strict` to gate.
step least_access least_access.json python3 -B "$HERE/build.py" least-access
rm -f "$LAST_SEEN"

step docs_run docs_run.txt bash "$HERE/docs_run.sh" "$OUT"

cat "$OUT/summary.txt"
exit "$GATE_RC"
