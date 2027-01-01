# Daily rhythm

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: PC and cloud job times)._

What is prepared each day and week, and what runs when. All times are Perth (AWST). Last read 20 Dec 2026.

## The morning brief

Josh's decision (20 Dec 2026, decision card): **one morning brief, at 07:30, in his Claude project chat.** A scheduled Claude task writes it there and a one-line Telegram pointer links to it.

| Step | Time | Where |
| --- | --- | --- |
| Codex's Paperclip routine "Agent Ops · Daily brief" prepares the data (register: the sweeper's own `paperclip-morning-brief` job was retired 20 Dec 2026) | 07:00 | Document `morning-brief-YYYY-MM-DD` on the standing "Daily brief" issue in Paperclip (a data source, not a second brief) |
| The brief Josh reads | 07:30 | Josh's Claude project chat, plus a one-line Telegram pointer |

Also seen in the register seed, not confirmed: a Hermes Cloud "Daily Morning Brief" (estimated daily 07:30) and a ChatGPT "Systems Desk one-way sync" (daily 07:30). Their jobs are not recorded in detail (`registry/automations/`).

### What the brief holds

Handbook list: calendars (work items as times and titles only), Needs you (at most 5, with recommended answers, numbered), drafts waiting to send, Todoist due today, what agents could not fix (at most 3 lines), done since yesterday.

The sweeper's brief code has these sections: Needs you; Spend meter; Deferred due; Put right automatically (only when something was); What broke that agents could not fix (first 3); Held for review; Done since yesterday.

### Sources

- Paperclip issues: needs-you items, deferred dates, failures, held items and completions.
- Spend meter: the daily AUD 60 report, run at 07:00 (`registry/automations/paperclip-spend-meter.json`).
- Calendar and mail: the `morning-brief-additions` Hermes skill adds a calendar line and an inbox line. They are read-only and drafts only. Inbox looks back 7 days. If a source is down, the brief names the gap ("inbox unavailable"), never "all quiet". The skill says it must not create a second morning job (`ai-rules/skills/hermes/josh-ops/morning-brief-additions/SKILL.md`).
- Todoist due today: named in the handbook. The code that reads it is not recorded.

## Weekly and monthly

| When | What | Where |
| --- | --- | --- |
| Sunday 07:00 (in the 07:30 brief) | Sunday review added to the brief: agent scorecard (done, failed, blocked), done log for the week, work blocked more than 3 days, ideas | Sweeper |
| Sunday 07:30 | Handbook drift check. Reports only. Writes one "Weekly laptop dependencies" line into that day's brief document. | PC Codex worker; `ai-rules/scripts/handbook-weekly-routine.md` |
| Sunday 09:00 | 10% spot-audit of Done tasks | Sweeper (`paperclip-weekly-done-spot-audit`) |
| Sunday 10:00 | 10-minute review in the private Agent Ops Daily brief | Hermes Cloud (`cloud-sunday-review`) |
| Sunday 03:30 (paused) | Library cloud sync (paused 27 Dec 2026, EE-20261227-201300qu) | PC task (`pc-library-cloud-sync`) |
| First Sunday of the month | Tidy-up: close idle chats, file reports into the Notion Reports index, prune empty Supermemory spaces | Handbook section 5 |
| 1 Jan, Apr, Jul, Oct at 10:30 | 90-day rule reference scan; one private ai-rules PR proposal, never auto-published | Hermes Cloud (`cloud-quarterly-rule-prune`) |

The Sunday review in the handbook also lists deferred items due, money against caps, and safety checks. The sweeper does not build the money or safety lines itself; the spend meter and register checks cover them.

## Quiet hours

- Contract: 21:00 to 07:00 AWST. Keep working and prepare drafts. Hold outgoing messages to Josh until quiet hours end (`ai-rules/AGENT-CONTRACT.md`).
- Sweeper: 21:00 to 07:00 AWST (aligned with contract). Escalation timing pauses, and new escalation notices wait until after 07:00 (`vm/services/paperclip-sweeper.mjs`).
- Routine owner updates stay outside clinical shifts. Shift times are not recorded.

## What runs when

| Time | Job | Host |
| --- | --- | --- |
| Every minute | Admin request broker (while logged on) | PC |
| Every 5 minutes (UTC clock) | Sweeper: leases, stale locks, escalation, alert auto-close. Edge hub inbox drain. | Paperclip VM, Cloudflare |
| Every 15 minutes | Retry for the agent-approved merge workflow (ai-rules) | GitHub Actions |
| Every 30 minutes | Automation register checker | Paperclip VM |
| Every 4 hours | Refresh Local Chats | Codex |
| 07:00 | Brief data prepared (Codex routine); spend meter (Paperclip VM) | Paperclip |
| 07:30 | Morning brief in the Claude project chat (Telegram pointer) | Claude scheduled task |
| 07:30 | Saved alerts (SearchEverywhere): PC task paused 31 Dec 2026, now a cloud job | Cloud |
| 08:50 | PC rules freshness check (hourly guard tripwire runs separately) | PC |
| 09:00 | OpenClaw local and hosted checks, with deduplicated desktop alerts | PC |
| 09:35 | Codex fills the Automation Hub documents | Codex |
| 13:00 | PC key-leak alarm (and at logon) | PC |
| Monday 10:23 | Weekly backup integrity checks (02:23 UTC) | GitHub Actions |

Most cloud cron jobs for Hermes and OpenClaw are left out of this table. `registry/automations/` lists them as read on 19 Dec 2026, many with only an estimated time, and most are not checked for freshness.

## Capture inbox

The Todoist inbox is the capture inbox, sorted daily. Todoist holds Josh's work and personal life only, never projects or code; the retired Crosswalk inbox is gone (`ai-rules/core-facts.md`, checked 27 Dec 2026).

## Where the register lives

`docs/automation-register.json` is the machine copy; `docs/automation-register.md` is the readable one. The checker raises an "Automation stale" issue when a job's evidence goes stale.
