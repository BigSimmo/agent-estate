# Telegram routes

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: outside check timing)._

Every Telegram route found in the repos on 20 Dec 2026, and what each is for. Josh decided on 19 Dec to keep and repair every Telegram route (`ai-rules/core-facts.md`: "Telegram approval routes are kept (Josh, 19 Dec 18:09)"; `edge-platform/HUB.md`: the route is kept).

No tokens, chat ids or bot names are listed here. Secrets live in Cloudflare Secrets Store and VM environment files, not in Git.

## Summary

| # | Route | Direction | From | Used for |
| --- | --- | --- | --- | --- |
| 1 | Ops alerts | Out | Edge Hub Worker | Outages, ESTOP changes, failed backups, key rejected, webhook, email and guideline notices |
| 2 | Daily digest | Out | Edge Hub Worker | Routine alerts, one message at 07:30 |
| 3 | Approval bot (DM commands) | In and out | Edge Hub Worker | `/status`, `/stop`, `/go`, `/rag`, `/pc`, `/kill`, `/restore`, `/help`, voice notes |
| 4 | Telegram webhook | In | Edge Hub Worker | Receives bot updates, checked with a secret header |
| 5 | Approval notary | Pass-through | `josh-approval-notary` Worker | Turns Josh's typed reply to an ask into a signed approval record |
| 6 | Paperclip sweeper pager | Out | Paperclip VM | Escalations, weekly spot-check, weekly backlog digest |
| 7 | Hermes alert route | Out | PC and Hermes | RED and INFO alerts, for example the OpenClaw health probe |
| 8 | `Task:` capture | In | Josh's messages | Orphan reconciler files `[Telegram Task]` issues |
| 9 | Healthchecks.io | Out (outside) | External service | Pages Josh if the hub or sweeper stops pinging |
| 10 | Hermes gateway | In and out | Hermes | Josh talks to Hermes in Telegram |
| 11 | Comms MCP channel list | Read only | `josh-mcp-comms` | Names two channels; sending is off |
| 12 | Alert routes watch | Out | Paperclip VM | Server disks, emergency stop, a broken alert route, and one silent test a day ([install notes](alert-routes.md)) |
| 13 | Agent bots | In and out | `josh-telegram-bots` Worker (edge-platform `telegram-bots/`) | Private Telegram bots for Grok, Dot and Claude |

## Detail

**1. Ops alerts.** `src/telegram.ts` (`sendTelegramMessage`) posts to the Bot API. `src/monitor.ts` (`sendTelegramAlert`) is the entry point for: incidents down, flapping and recovery (`incidents.ts`), dead-man alarm, failed Paperclip backup and restore (`paperclipBackups.ts`), Paperclip key rejected (`paperclipAuth.ts`), GitHub, Cloudflare and other webhook notices (`webhooks.ts`), triaged inbound email (`email.ts`), guideline page changes (`watchers.ts`) and URL research ready (`workflow.ts`). After one failed repair a connection raises one Paperclip task plus one RED ping, and one OK ping on recovery.

**2. Daily digest.** `src/alertBudget.ts` sends outages, ESTOP, guard trips, patient-detail stops, key leaks and failed backups at once. Routine items queue and go out as one message and one Paperclip task at 07:30 (23:30 UTC), flushed by the existing 5-minute cron. Under ESTOP everything sends at once (`HUB.md`, Alert budget).

**3. Approval bot.** `src/botCommands.ts` replies in a DM. `/stop` and `/go` set and clear the global ESTOP. ESTOP changes and a corrupt ESTOP state also message here (`src/estop.ts`). `/rag` asks public guidelines only. `/pc` runs allowlisted draft-only mail actions. `/kill` and `/restore` pause and resume the remote PC bridge. Voice notes up to 8 MiB are transcribed, non-clinical only.

**4. Webhook.** `handleTelegramWebhook` in `src/webhooks.ts` rejects a call without the right secret header.

**5. Approval notary.** `src/notaryWorker.ts` (`josh-approval-notary`, behind a `tg-notary` custom domain) sits between an agent's own bot and Telegram. It signs a record only for Josh's typed reply to a marked ask, in his private chat, from an allowlisted owner id. Limits: typed replies only, polling bots only, direct callers are not seen (`HUB.md`, Approval notary).

**6. Sweeper pager.** `sendTelegram` in `vm/services/paperclip-sweeper.mjs` uses the VM's notify settings. It sends new escalations (held during quiet hours and sent after 07:00), the weekly Done spot-check and the weekly unowned-backlog digest. A failed send is returned, not thrown.

**7. Hermes alert route.** `pc/bridges/openclaw-health-probe.py` writes an alert file to the Hermes alert route: RED when OpenClaw starts failing, INFO on recovery, no repeats. It runs hourly via the `Paperclip_Cloud_Watch` task.

**8. Task capture.** `vm/services/paperclip-orphan-reconciler.mjs` turns Josh's `Task:` messages into Paperclip issues. It is a capture route only, not an approval route.

**9. Health lights.** The hub pings an external Healthchecks.io check each 5-minute cycle (period 5 minutes, grace 15 minutes). The sweeper has a matching check with longer timings, set by its own timer (`README.md`). Both alert through Josh's existing Telegram integration.

**10. Hermes gateway.** Agents set the Bot API base URL for Hermes at `platforms.telegram.extra.base_url` (`HUB.md`). Hermes has a Telegram platform and tool preset (`hermes-agent/cli-config.yaml.example`). The adapter code was not read for this doc.

**11. Comms MCP.** `edge-platform/a13-c115/workers/mcp-comms/src/index.ts` lists two channel ids and reports `sendingEnabled: false`.

## Approval over Telegram

The agent contract lets any chat Josh uses, Telegram included, carry his approval. Hard lines need his typed words naming the exact step. It never covers clearing ESTOP or resuming an agent (`ai-rules/AGENT-CONTRACT.md`). Older plans that removed or moved Telegram approval (`ai-rules/cloud/PLAN-HERMES-NO-TELEGRAM.md`, `PLAN-HERMES-OWNER-RELAY.md`) are history. `ai-rules/docs/AGENT-HANDBOOK.md` is aligned: Telegram carries alerts and verified owner approvals via `channel_approval.py`, while ESTOP release and agent resume remain owner-only.

## Not recorded

- A daily Telegram test message. None is scheduled. The nearest are the 07:30 digest and the 5-minute dead-man pings. A live-alert proof exists (`HUB.md`, repair-then-alert), but it is manual and sends a real alert.
- Which routes are currently broken, and what repair is under way. This repo holds no per-route health status.
- The Windows tasks `Antigravity_Telegram_Bridge` and `Antigravity_Telegram_Watchdog` exist (`registry/automations/`). Their schedule and purpose are not recorded.
- The Telegram Premium renewal date is in `registry/renewals/` and is not repeated here.
