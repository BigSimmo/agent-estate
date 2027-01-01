#!/usr/bin/env bash
# May the coder worker take a job now? The limits must still hold, both programs must load josh's shared rules, and both
# must be signed in.
# The worker runs it at most once a minute, and again after a failed job. While it fails, the PC gets the jobs.
set -uo pipefail
C="${CODER_DIR:-/opt/paperclip/coder}"
RULES="${CODER_RULES:-/opt/ai-rules/core.md}"
"$C/coder-selfcheck.sh" >/dev/null || exit 1
# The shared rules, which the server pulls every 15 minutes. Linked again each time, so a job can't leave others behind.
[ -s "$RULES" ] || { echo "the shared rules are missing: $RULES" >&2; exit 1; }
rm -f "$HOME/.codex/AGENTS.override.md"
for f in "$HOME/.claude/CLAUDE.md" "$HOME/.codex/AGENTS.md"; do
  mkdir -p "$(dirname "$f")" && ln -sfn "$RULES" "$f" && cmp -s "$RULES" "$f" || { echo "the shared rules are not linked at $f" >&2; exit 1; }
done
timeout 20 node "$C/node_modules/@openai/codex/bin/codex.js" login status >/dev/null 2>&1 || { echo "Codex is not signed in" >&2; exit 1; }
timeout 20 "$C/node_modules/.bin/claude" auth status >/dev/null 2>&1 || { echo "Claude is not signed in" >&2; exit 1; }
