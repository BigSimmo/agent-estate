# Money and limits

_Last updated: 2027-01-01 by Claude. Last checked: 2027-01-01 by Claude (partly: live billing figures)._

What may be spent, how many jobs may run at once, how agents save tokens, and where each rule is enforced or written down. Amounts are quoted only where this repo or `ai-rules` already states them. Last read 20 Dec 2026; Railway, standing allowances, and 22–26 Dec autonomy rules checked against `ai-rules/core-facts.md` and `ai-rules/docs/STANDING-DECISIONS.md` on 27 Dec 2026.

## Spending

| Limit | What it is | Where it lives |
| --- | --- | --- |
| Paperclip monthly cap | AUD 60. Report and alert only. | `ai-rules/docs/STANDING-DECISIONS.md` (Costs and reporting); `ai-rules/core-facts.md` |
| Paperclip spend meter | Daily report at 07:00 Perth, with one unassigned alert per monthly threshold. Remove `PAPERCLIP_SPEND_HUB_ISSUE_ID` from the sweeper environment to switch it off. | `registry/automations/paperclip-spend-meter.json`; `docs/automation-register.json` |
| Paperclip org budget field | `budgetMonthlyCents` is set to 0 when the org is provisioned. What 0 means to Paperclip is not recorded. | `pc/scripts/provision-org.mjs` |
| Railway | US$75 a month, alert only: alerts at 50%, 75% and 90%. Never a hard limit. | `ai-rules/global-rules.md` section 8; `ai-rules/core-facts.md` |
| Standing allowances | A$5 a month per service and A$20 a month in total, with use reported. | `ai-rules/global-rules.md` section 8; `ai-rules/core-facts.md` |
| Prepaid services (Browser Use Cloud, Composio) | Low-balance alert at US$2. Automatic top-up stays off. | `ai-rules/global-rules.md` section 8 |
| Colab units & confirmed GCP credit | Use without asking unless no credit is left/unconfirmed or a job would use lots and lots (24 Dec 2026 20:23–20:37 AWST). Never paid Compute Engine VMs. | `ai-rules/docs/STANDING-DECISIONS.md`; `ai-rules/global-rules.md` |
| Per-run spend | No per-run caps. Monitoring is report and alert only: agents report, remind and prepare; Josh pays. | `ai-rules/global-rules.md` section 8 |
| Included subscriptions | Need no approval (including Supermemory Pro). | `ai-rules/global-rules.md` section 8 |
| Other new paid spend | Needs Josh's yes, once per task, in his typed words, with the service, an estimate and a maximum. | `ai-rules/global-rules.md` section 8; `ai-rules/AGENT-CONTRACT.md` |
| Paid model fallback | MiniMax only. No Anthropic pay-per-use unless Josh sets a cap first. Subagents get no paid fallback. | `ai-rules/global-rules.md` section 8 |
| Billing guard (G17) | The shared MCP guard asks before billing, top-up or payment actions. | master plan item G17 (plan page, not in this repo) |
| Phase estimates | Every phase gets a token and money estimate. Stop for a check at 50% over either. An estimate grants no spending authority. | `ai-rules/AGENT-CONTRACT.md` (Work) |

Reversible non-guard work (merges, installs, settings, planned restarts) needs no yes from Josh when checks pass and a backup and one-step undo exist (22 Dec 2026 18:47 AWST; live ESTOP checked clear first, 24 Dec 2026 18:52 AWST). Guards, ESTOP, patient data/filters (PHI), permanent deletes, billing or new spend beyond caps, and new keys still require Josh's exact words (`JOSH-WORDS:`, 24 Dec 2026 21:25 AWST; same-file approved guard rollout under 26 Dec 2026 19:57 AWST excludes ESTOP and the patient filter).

Not recorded: any exact current balance, or a hard stop on total Paperclip spend.

Runaway token stop (F128, built 21 Dec 2026): `vm/services/paperclip-runaway-stop.mjs`, run by `paperclip-runaway-stop.timer` every 5 minutes on the VM. It reads Paperclip `costs/by-agent` for the last 60 minutes and for the agent's own last 7 days. An agent trips when its last hour is above 20M tokens (or USD 5) AND 4x its usual hourly rate; with under 24 hours of history the floor is raised 4x. Each trip files one unassigned `needs=josh` task with the numbers and the undo, at most once per agent per 6 hours. `PAPERCLIP_RUNAWAY_STOP` is `off`, `report` (default, alert only) or `pause` (also pauses the agent in Paperclip, which cancels its running jobs; at most 2 pause attempts a pass, and only for agents Paperclip lists by name and creation time). It never resumes an agent, stops a pass when the agents list can't be read, and checks ESTOP before every write. Tokens are reported when a run ends, so it reacts to runs that have finished; in pause mode the pause then cancels whatever that agent is still running. Tuning: `PAPERCLIP_RUNAWAY_FLOOR_TOKENS`, `_FLOOR_USD`, `_MULTIPLE`, `_WINDOW_MINUTES`, `_BASELINE_DAYS`, `_BASELINE_SINCE`, `_COOLDOWN_HOURS`, `_MAX_PAUSES`, `_EXEMPT` (names or ids). Undo: `systemctl disable --now paperclip-runaway-stop.timer`; Josh resumes any paused agent in Paperclip (or an agent resumes a named agent on Josh's chat instruction, logged; 22 Dec 2026 18:33 AWST).

ChatGPT credit limit (built 25 Dec 2026; **switched off at Josh's request, 31 Dec 2026**, so the rest of this paragraph describes how it works when on): `vm/services/paperclip-credit-limit.mjs`, run by `paperclip-credit-limit.timer` every 10 minutes on the VM. Josh, 25 Dec 2026 00:12 AWST: "Agents may use up to 1,500 of my existing ChatGPT credits a day. Buy nothing." It reads the account's credit balance through OpenClaw Cloud (`paperclip-credit-balance.service`, no model run) and adds up its fall since midnight in Perth, which covers everything on the account. At 1,100 it pauses `openclaw-cloud`, `codex` and `hermes-local` in Paperclip, each only when it has nothing running, queued or waiting to retry, and resumes them the next day. It resumes only its own pauses, and leaves an agent alone for the day if someone resumes it by hand. At 1,500 it files one unassigned `needs=josh` task. An unreadable balance changes nothing, and after an hour files one task. It cannot stop use outside Paperclip (chats, Hermes and Codex's own scheduled jobs, code reviews), which is why it acts early. `PAPERCLIP_CREDIT_LIMIT` is `off`, `report` (default), `on` or `release`; tuning: `PAPERCLIP_CREDIT_DAILY`, `_PAUSE_AT`, `_AGENTS`. Undo: set `release` until a pass reports `"paused":0`, then `systemctl disable --now paperclip-credit-limit.timer`.

## Job and concurrency limits

| Limit | Default | Override | Enforced in |
| --- | --- | --- | --- |
| PC jobs at once, all PC agents (`maxPcGlobalWip`) | 2 | `PAPERCLIP_PC_GLOBAL_WIP` (live VM override: 4 as of 20 Dec 2026) | `vm/services/paperclip-lease-sidecar.mjs` |
| PC worker poll slots | 4 (range 1 to 8). New claims wait while the PC is under pressure (90% CPU or under 1.5 GiB free, until three samples below 75% CPU with 2 GiB free), but after 15 minutes of waiting the first slot takes one job | `PAPERCLIP_PC_WORKER_SLOTS` (1 restores the old serial worker) | `pc/worker/paperclip-pc-worker.mjs` |
| Cloud lane slots on the PC worker | 1 (range 0 to 4) | `PAPERCLIP_PC_WORKER_CLOUD_SLOTS` (0 turns it off) | `pc/worker/paperclip-pc-worker.mjs` |
| Cloud lane jobs (`maxCloudLaneWip`) | 2 | `PAPERCLIP_CLOUD_LANE_WIP` | sidecar |
| Jobs per project (`maxProjectWip`) | 2 | `PAPERCLIP_PROJECT_WIP` (1 means one per project; live VM override: 4 as of 20 Dec 2026) | sidecar |
| Jobs per repo (`maxRepoWip`) | 1, across projects | not recorded | sidecar |
| OpenClaw local jobs (`maxOpenclawLocalWip`) | 1 | `PAPERCLIP_OPENCLAW_LOCAL_WIP` | sidecar |
| One registration waits for a PC slot | 5 minutes | `PAPERCLIP_QUEUE_TTL_MS`, capped by `maxQueueMs` (30 minutes) | sidecar |
| Total queue wait per task | 30 minutes, then the run ends `queue_wait_exceeded` (exit 75) and one Paperclip task is raised | `PAPERCLIP_MAX_QUEUE_WAIT_MS` | sidecar; `docs/josa-996-queue-budget.md` |
| Run time limit (`maxExecutionMs`) | 30 minutes | not recorded | sidecar |
| Run budget clock | Starts at the lease grant, not when queued | `PAPERCLIP_LEASE_STARTED_AT` | `pc/adapters/run-budget.mjs` |
| Per-agent `maxConcurrentRuns` | Set inside Paperclip per agent. The values are not recorded here. At the cap, new runs sit `queued` with cause `agent_at_capacity`. | Paperclip | `vm/services/paperclip-sweeper.mjs` reports only; see `docs/stale-lock-release.md` |

Standing decision: PC limits stay where the PC can cope, 4 jobs at once as of 20 Dec. When the PC is full, jobs that do not need it go to a cloud agent first (`STANDING-DECISIONS.md`). The sidecar's code default is 2; the live VM was set to a PC cap of 4 and a per-project cap of 4 on 20 Dec (sidecar restart 16:49 AWST, recorded in the B6 build notes, not in this repo). Do not confuse this with the PC worker's poll slots, a separate setting whose default is also 4.

The sidecar logs why runs were left unclaimed (for example `wip_pc_global_limit`, `wip_project_limit`). The latest counts are in `/worker-leases/drain-readiness` as `lastSkipReasons` (`docs/josa-996-queue-budget.md`).

## Token thrift

Josh, 19 Dec 2026: "ultra token conservative across all tasks". Full text: `ai-rules/global-rules.md` section 2a. In short:

- Search before reading. Read line ranges. Cap command output.
- Reuse a check that passed for the same commit and inputs, and label it "reused".
- Batch independent calls. One diagnosis before a retry, and at most one retry.
- Use the lightest capable model. Frontier models only for hard architecture, clinical, privacy or security judgement, and independent review.
- No subagent for a handful of tool calls. Ask children for the conclusion and evidence only.
- Keep replies short (about 150 words). Write a checkpoint before a long session grows heavy.
- Scheduled jobs: cheap deterministic checks first, a model call only when something changed, and exit silently when nothing changed. One owner per recurring job.
- Never skip a required check, review, privacy or safety gate to save tokens. Report savings as unknown unless measured.

Run usage: for PC-adapter runs the run record shows usage 0. Cost events, linked by `heartbeatRunId`, are the only usage source. Paperclip has no write route for run usage (`docs/josa-1302-run-usage-zero.md`).

Model switchboard (F201, built): per-adapter default, light, and subagent model choices live in `pc/adapters/model-switchboard.json` (loaded by `pc/adapters/model-switchboard.mjs`, tested in `pc/adapters/tests/model-switchboard.test.mjs`; see [README.md](../README.md#model-switchboard-f201)).

## Planned, not built

Master plan B12 items (plan page, not in this repo), none with an acceptance test recorded: per-agent token and cost tile (F11, F82), spend tile against caps (F19), budget-aware autonomy (F93), model ladder (F127). Marked Drop: shared result cache (F126), provider fallback (F137).

**Shipped 29 Dec 2026 (3-home task separation):** Personal and billing renewals (including AI/coding subscriptions, domains, hosting, Avant, AHPRA, and CPD) live in Todoist **Renewals & bills** (action tasks) and the Google Calendar **Subscriptions** calendar (quiet all-day date markers, F59) via `pc/scripts/sync-personal-renewals.mjs`. Paperclip's `Money` project is retired; technical API key expiries, OAuth logins, TLS certs, and AI spend-cap alerts stay in Paperclip `Agent Ops`.
