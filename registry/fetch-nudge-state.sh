#!/usr/bin/env bash
# Recover the last usable nudge-state.json from earlier registry-weekly runs (JOSA-1435, after PR 223).
# Walks the most recent completed runs newest-first and takes the first artifact holding a non-empty JSON object, so one
# cancelled or artifact-less run does not reset the 7-day reassign history. A failed run listing stops the job. If runs
# exist but none has usable state, it stops too, unless ALLOW_FRESH_NUDGE_STATE=1 (a manual dispatch choice).
# Env: GITHUB_REPOSITORY, DEST_DIR, GITHUB_ENV (writes NUDGE_STATE_FROM), optional ALLOW_FRESH_NUDGE_STATE, RUN_LIMIT.
set -uo pipefail
: "${GITHUB_REPOSITORY:?}" "${DEST_DIR:?}" "${GITHUB_ENV:?}"
limit="${RUN_LIMIT:-10}"
if ! ids=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow registry-weekly.yml --branch review-base \
  --status completed --limit "$limit" --json databaseId --jq '.[].databaseId'); then
  echo "::error::Could not list earlier registry-weekly runs; refusing to reset nudge history."
  exit 1
fi
if [ -z "$ids" ]; then
  echo "No earlier registry-weekly run; starting nudge state fresh (first run)."
  exit 0
fi
for run_id in $ids; do
  dir="$DEST_DIR/$run_id"
  if gh run download "$run_id" --repo "$GITHUB_REPOSITORY" --name registry-weekly --dir "$dir" 2>/dev/null \
    && [ -s "$dir/nudge-state.json" ] && jq -e 'type == "object"' "$dir/nudge-state.json" >/dev/null 2>&1; then
    echo "NUDGE_STATE_FROM=$dir/nudge-state.json" >> "$GITHUB_ENV"
    echo "Using nudge state from run $run_id."
    exit 0
  fi
  echo "Run $run_id has no usable nudge state; trying an older run."
done
if [ "${ALLOW_FRESH_NUDGE_STATE:-}" = "1" ]; then
  echo "::warning::No usable nudge state in the last $limit runs; starting fresh (allowed by dispatch input)."
  exit 0
fi
echo "::error::Earlier runs exist but none has usable nudge state (artifacts may have expired). Re-run via workflow_dispatch with allow_fresh_nudge_state=true to reset the history on purpose."
exit 1
