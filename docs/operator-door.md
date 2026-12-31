# Operator door: agents cancel runs and pause agents (never resume)

_Last updated: 2026-12-30 by an agent. Last checked: 2027-01-01 by Claude (partly: live settings)._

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
- Every runless interactive agent close requires `[PROOF]` and 0 open children on `done`, respects `human_terminal_status`, and never touches clinical/private/`owner_only` tasks or ESTOP when strict runless mode is active (default on whenever `PAPERCLIP_CHAT_CLOSE_DOOR` is enabled and either closure or operator IDs are configured, or set explicitly with `PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE`). Clinical/private/`owner_only` marks and ESTOP always apply regardless of flag.

Settings (all optional):

- `PAPERCLIP_CHAT_CLOSE_DOOR=0` — disables the stuck/`in_progress` chat close-door immediately after restarting `paperclip-guard-proxy`.
- `PAPERCLIP_CHAT_WRITE_RATE_LIMIT` — max runless interactive writes per agent per window (default `20`; `0` disables).
- `PAPERCLIP_CHAT_WRITE_WINDOW_MS` — sliding window in milliseconds (default `600000`, 10 minutes).
- `PAPERCLIP_GUARD_STRICT_RUNLESS_CLOSE` — enforces `[PROOF]`, open-children, and `human_terminal_status` on runless agent closes (defaults on when `PAPERCLIP_CHAT_CLOSE_DOOR` is on and either closure or operator IDs are configured; set `0` to disable).

## Task administration for the eleven workers (JOSA-2139)

Set `PAPERCLIP_CHAT_CLOSE_AGENT_IDS` to the eleven workers. This list replaces the operator list for locked-task closures only. With no list, the legacy operator route remains. Pause and standalone cancellation permissions remain separate. The privileged close accepts only status, comment and commentClientRequestId. Configure `PAPERCLIP_CHAT_WRITE_RATE_LIMIT=60` and `PAPERCLIP_CHAT_WRITE_WINDOW_MS=600000` per interactive agent.

The scoped route requires a reason and an authenticated, single-use v2 owner receipt naming exactly one issue, the close action and the step `interrupt-task-at-close`. This step expressly covers any execution on that task at closure, including a replacement checkout. A stale read cannot prove that the task will still be idle at write time. If Josh authorises only a particular run, leave the task with that owner. Never infer interruption consent from an ordinary closure, a comment or an agent assertion. Verify receipt delivery before enabling the scoped route. No new receipt is required for ordinary unlocked edits.

Verify Josh's task-specific direction once in the originating chat and record source, time, target, scope and expiry. Check the active owner and run again before acting. Interrupt live work only on explicit direction for that task, through the authorised owner-directed workflow. Record administrative closure as cancelled with the reason and evidence of the instruction. Record the disposition of each open child and leave it unchanged unless separately directed. Reserve done for verified completion. Keep formal review decisions with the authenticated owner channel. Re-read actor, task and run before reporting or retrying. Protected task rules and ESTOP remain in force.
