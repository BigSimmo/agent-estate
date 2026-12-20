#!/usr/bin/env bash
# Documentation freshness run (plan F113/F15): daily from docs-freshness.yml, weekly from weekly.sh.
# Writes docs_report.json (and docs_checkin.json when the hub key is set) under $OUT; appends to summary.txt.
set -uo pipefail
OUT=${1:-docs-out}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$OUT"
TODAY=$(TZ=Australia/Perth date +%F)
touch "$OUT/summary.txt"
# Documentation freshness (plan F113/F15): clone every registered repository this run can read.
# Public repositories need no token; private ones need the optional read-only DOCS_READ_TOKEN.
# Anything not cloned is reported as "unchecked", never as healthy.
DOCS_ROOT=$(mktemp -d)
hdr=""
trap 'rm -rf "$DOCS_ROOT"; [ -z "$hdr" ] || rm -f "$hdr"' EXIT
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
python3 -B "$HERE/docs_check.py" report --repos-root "$DOCS_ROOT" --as-of "$TODAY" > "$OUT/docs_report.json"
echo "docs_report: exit $?" >> "$OUT/summary.txt"
# Counts-only hub check-in (agent docs-register), when its own check-in key is provided to this run.
# HUB_CHECKIN_KEY works only for POST /api/checkin as agent "docs-register"; never the main hub token.
if [ -n "${HUB_CHECKIN_KEY:-}" ] && [ -s "$OUT/docs_report.json" ]; then
  python3 -B "$HERE/docs_check.py" checkin --report "$OUT/docs_report.json" \
    --version "$(git -C "$HERE" rev-parse HEAD 2>/dev/null || echo unknown)" > "$OUT/docs_checkin.json"
  hdr=$(mktemp); chmod 600 "$hdr"
  printf 'Authorization: Bearer %s\n' "$HUB_CHECKIN_KEY" > "$hdr"
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -H @"$hdr" -H 'Content-Type: application/json' \
    --data-binary @"$OUT/docs_checkin.json" https://edge.joshsimpson.me/api/checkin 2>/dev/null || echo 000)
  rm -f "$hdr"
  echo "docs_checkin: http $code" >> "$OUT/summary.txt"
else
  echo "docs_checkin: skipped (no hub key)" >> "$OUT/summary.txt"
fi

