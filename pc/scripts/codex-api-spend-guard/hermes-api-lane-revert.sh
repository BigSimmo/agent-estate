#!/bin/sh
# Hermes Cloud API lane revert (deployed to /opt/data/bin on hermes-cloud). Called by the PC spend guard at the
# US$200 cap: puts the main model back on the ChatGPT plan (openai-codex). Backs up first. Idempotent.
# Takes effect at the next graceful gateway restart; Paperclip dispatches are already blocked by the PC adapter.
set -eu
CFG=${HERMES_CFG:-/opt/data/config.yaml}
cp -p "$CFG" "$CFG.bak-$(date -u +%Y%m%dT%H%M%SZ)-api-revert"
/opt/hermes/.venv/bin/python - "$CFG" <<'PY'
import sys
p = sys.argv[1]; s = open(p).read()
api = "model:\n  default: gpt-6.3-astra\n  provider: openai-api\n"
plan = ("model:\n  default: gpt-6.3-astra-900k\n  provider: openai-codex\n"
        "  base_url: https://chatgpt.com/backend-api/codex\n  api_mode: codex_responses\n")
if s.count(plan) == 1:
    print("already on ChatGPT plan"); sys.exit(0)
if s.count(api) != 1:
    print("model block not recognised; no change"); sys.exit(3)
open(p, "w").write(s.replace(api, plan)); print("reverted to ChatGPT plan (restart pending)")
PY
