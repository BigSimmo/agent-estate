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
step nudge nudge.json python3 -B "$HERE/nudge.py" --as-of "$TODAY"
step retire_proposals retire_proposals.json python3 -B "$HERE/retire_proposals.py" --last-seen "$LAST_SEEN" --as-of "$TODAY"
step exists_check exists_check.json python3 -B "$HERE/exists_check.py"
step build_status build_status.json python3 -B "$HERE/build.py" status --as-of "$TODAY"
rm -f "$LAST_SEEN"

# Documentation freshness (plan F113/F15): clone every registered repository this run can read.
# Public repositories need no token; private ones need the optional read-only DOCS_READ_TOKEN.
# Anything not cloned is reported as "unchecked", never as healthy.
DOCS_ROOT=$(mktemp -d)
for repo in $(python3 -B -c "import sys; sys.path.insert(0, '$HERE'); import docs_check; print(' '.join(docs_check.REPOS))"); do
  if [ -n "${DOCS_READ_TOKEN:-}" ]; then
    auth=$(printf 'x-access-token:%s' "$DOCS_READ_TOKEN" | base64 | tr -d '\n')
    [ -n "${GITHUB_ACTIONS:-}" ] && echo "::add-mask::$auth"
    # Header goes in through the environment, not the command line, so other processes can't read it.
    GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=http.https://github.com/.extraheader \
      GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $auth" \
      git clone -q --filter=blob:none "https://github.com/BigSimmo/$repo.git" "$DOCS_ROOT/$repo" > /dev/null 2>&1 || true
  else
    GIT_TERMINAL_PROMPT=0 git clone -q --filter=blob:none "https://github.com/BigSimmo/$repo.git" "$DOCS_ROOT/$repo" > /dev/null 2>&1 || true
  fi
done
step docs_report docs_report.json python3 -B "$HERE/docs_check.py" report --repos-root "$DOCS_ROOT" --as-of "$TODAY"
rm -rf "$DOCS_ROOT"
# Counts-only check-in for the hub "Rules and docs" tile, when the hub key is provided to this run.
if [ -n "${EDGE_HUB_TOKEN:-}" ] && [ -s "$OUT/docs_report.json" ]; then
  python3 -B "$HERE/docs_check.py" checkin --report "$OUT/docs_report.json" \
    --version "$(git -C "$HERE" rev-parse --short HEAD 2>/dev/null || echo unknown)" > "$OUT/docs_checkin.json"
  hdr=$(mktemp); chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$EDGE_HUB_TOKEN" > "$hdr"
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H @"$hdr" -H 'Content-Type: application/json' \
    --data-binary @"$OUT/docs_checkin.json" https://edge.joshsimpson.me/api/checkin 2>/dev/null || echo 000)
  rm -f "$hdr"
  echo "docs_checkin: http $code" >> "$OUT/summary.txt"
else
  echo "docs_checkin: skipped (no hub key)" >> "$OUT/summary.txt"
fi

cat "$OUT/summary.txt"
exit "$GATE_RC"
