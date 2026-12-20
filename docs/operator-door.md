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
