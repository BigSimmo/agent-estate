# codex-api-spend-guard

**Status: RETIRED 20 Dec 2026.** Josh: "Ok can you disregard the $200 limit", "Just use my codex subscription", "So remove that job".

Paperclip Codex runs and Hermes Cloud are back on the ChatGPT/Codex subscription, not the pay-per-use OpenAI API lane. This folder is kept as the undo path; the code is unchanged.

## Current state

- Both lanes are **off by default**: `PAPERCLIP_CODEX_HOME` and `PAPERCLIP_HERMES_API_LANE` are unset, so `pc/adapters/codex-api-lane.mjs` does no guard check.
- The hourly PC scheduled task `codex-api-spend-guard` has been **removed** on the PC.
- Backup of the task and the change: `C:\Users\joshs\Backups\claude-work\hermes-api-lane-off-20261220\` (see `UNDO.txt` there).
- If the env vars are ever set again, the adapter still fails closed when the guard state is missing, stale, paused or over cap.

## Turn it back on (needs Josh's yes: it spends money)

1. Re-register the scheduled task from the XML saved in the backup folder above.
2. Run `codex-api-spend-guard.ps1 -Init` only if there is no baseline state file yet.
3. Set `PAPERCLIP_CODEX_HOME` (Codex lane) and/or `PAPERCLIP_HERMES_API_LANE=1` (Hermes lane) for the adapters.
4. For Hermes Cloud, switch the model block in `config.yaml` back to the API provider on the host, then restart gracefully.

## Turn it off again (Hermes Cloud)

On `ssh hermes-cloud`, restore `config.yaml` from the newest `*-api-revert` backup (`hermes-api-lane-revert.sh` creates it), then do a graceful gateway restart.

## Tests

- `node --test pc/adapters/codex-api-lane.test.mjs`
- `python -m pytest pc/scripts/codex-api-spend-guard/test_codex_api_spend_guard.py -q`
