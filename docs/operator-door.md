# Operator door: agents cancel runs and pause agents (never resume)

Josh asked on 20 Dec 2026 (14:32 AWST) that agents be able to cancel Paperclip runs without his sign-in. He picked
the narrow option: no new key, two powers only.

## What it does

`vm/services/paperclip-guard-proxy.mjs` lets an agent named in `PAPERCLIP_OPERATOR_AGENT_IDS` make exactly these
calls, which Paperclip core otherwise keeps for board users:

- `POST /api/heartbeat-runs/:runId/cancel`
- `POST /api/agents/:agentId/pause`

Resume is deliberately not offered. ai-rules hard lines say agent resume never relays, and a resume could undo
a pause Josh chose (budget, quota or his own). Resuming stays with Josh in the Paperclip UI.

The proxy checks the caller's identity with core (`/api/agents/me`), then sends just that call upstream with the
sweeper's existing writer key (`PAPERCLIP_SWEEPER_WRITER_KEY`, already in `/etc/paperclip/paperclip.env`; the
sweeper uses it for queued-run cancels). The proxy never treats that key as a board caller, so ESTOP still blocks it.
`PAPERCLIP_BOARD_KEY` is deliberately not used: setting it would make the proxy treat any holder of that key as a
board caller, with every board power (ESTOP still blocks board writes too).

Note: Paperclip records door actions under the sweeper writer's identity, not the agent's; the proxy journal line
names the agent. The key is shared with the sweeper, so rotating it affects both. It sends an empty body and drops the client's headers. Each use is
logged to the service journal as `operator <action> <id> by agent <agentId>: upstream <status>`. The agent never sees
the board key. Every other call from that agent is handled as before.

It is **off** unless both `PAPERCLIP_OPERATOR_AGENT_IDS` (comma-separated full agent ids) and
`PAPERCLIP_SWEEPER_WRITER_KEY` are set. ESTOP freezes it like any other non-board write.

## Turn on / undo

1. Back up `paperclip.env` on paperclip-vm.
2. Add `PAPERCLIP_OPERATOR_AGENT_IDS=<agent id>[,<agent id>]` and restart the guard proxy service.
3. Undo: remove that line (or restore the backup) and restart the guard proxy. Nothing else changes.

Check: `journalctl -u <guard proxy unit> | grep operator` lists every use.

## Interactive chat close-door & runaway cap (30 Dec 2026)

For runless interactive agent chats (no `X-Paperclip-Run-Id`):

- Non-`in_progress` writes pass straight through under the agent's own native Paperclip identity (via `ensure-mcp-task-ops-patch.mjs` V3).
- When an allowlisted agent (`PAPERCLIP_OPERATOR_AGENT_IDS`) closes (`done`/`cancelled`) an `in_progress` or checkout-locked task from a runless chat, the proxy cancels its live runs and forwards the close with `PAPERCLIP_SWEEPER_WRITER_KEY`, stamping `[via <agent> chat-door]` onto the comment and logging each step to the journal (`grep chat-close-door`).
- Every runless interactive agent close requires `[PROOF]` and 0 open children on `done`, respects `human_terminal_status`, and never touches clinical/private tasks or ESTOP when strict runless mode is active (default on whenever `PAPERCLIP_CHAT_CLOSE_DOOR` is enabled and `PAPERCLIP_OPERATOR_AGENT_IDS` is non-empty, or set explicitly with `PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE`). Clinical/private marks (`clinicalOrPrivateMarks`: clinical/private labels, kv, visibility, project, or clinical/drug/dose text) and ESTOP always apply regardless of flag or signature; non-clinical admin marks (`owner_only` / `needs:josh` / `josh` / `hold`) are protected from removal (`owner_mark_removal`), closable by authenticated agents when `PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS` is on, and hard-locked when it is off.

Settings (all optional):

- `PAPERCLIP_CHAT_CLOSE_DOOR=0` — disables the stuck/`in_progress` chat close-door immediately after restarting `paperclip-guard-proxy`.
- `PAPERCLIP_CHAT_WRITE_RATE_LIMIT` — max runless interactive writes per agent per window (default `20`; `0` disables).
- `PAPERCLIP_CHAT_WRITE_WINDOW_MS` — sliding window in milliseconds (default `600000`, 10 minutes).
- `PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE` — enforces `[PROOF]`, open-children, and `human_terminal_status` on runless agent closes (defaults on when `PAPERCLIP_CHAT_CLOSE_DOOR` is on and `PAPERCLIP_OPERATOR_AGENT_IDS` is non-empty; set `0` to disable).
