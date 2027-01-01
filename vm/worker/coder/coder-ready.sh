#!/usr/bin/env bash
# May the coder worker take a job now? The limits must still hold and both programs must be signed in.
# The worker runs it at most once a minute, and again after a failed job. While it fails, the PC gets the jobs.
set -uo pipefail
C="${CODER_DIR:-/opt/paperclip/coder}"
"$C/coder-selfcheck.sh" >/dev/null || exit 1
timeout 20 node "$C/node_modules/@openai/codex/bin/codex.js" login status >/dev/null 2>&1 || { echo "Codex is not signed in" >&2; exit 1; }
timeout 20 "$C/node_modules/.bin/claude" auth status >/dev/null 2>&1 || { echo "Claude is not signed in" >&2; exit 1; }
