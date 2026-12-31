# Documentation map (start here)

Generated from `registry/docs/` by `python registry/docs_check.py map`. Do not edit by hand:
change the area record and regenerate. Each area has one owner and a recheck interval;
the weekly registry run reports areas that are overdue, missing or behind the code they describe.

| Area | What it covers | Owner | Checked | Recheck every |
| --- | --- | --- | --- | --- |
| [Per-repository agent instructions](#agent-instructions) | Each system repository's AGENTS.md, which every coding agent reads first. | claude-duet | not checked | 60 days |
| [Agents: who does what](#agent-roster) | Which agents exist, where they run, how they wake and what each is for. | claude-duet | 2026-12-23 | 30 days |
| [Approvals](#approvals) | How josh's approvals are given, recorded and checked (chat words, signed records, notary). | claude-duet | not checked | 30 days |
| [Scheduled jobs and automations](#automations) | Every cron job and automated task, its host, cadence and freshness limit. | claude-duet | not checked | 30 days |
| [Backups and recovery](#backups-recovery) | Where every backup lives, how long it is kept, the restore drill and rollbacks. | claude-duet | not checked | 30 days |
| [Daily brief and weekly review](#daily-rhythm) | The 07:30 brief, its sources, the weekly review and quiet hours. | claude-duet | not checked | 30 days |
| [Guards and the patient filter](#guards-privacy) | What is guarded, the shared patient-detail filter, hooks, pause and emergency stop. | claude-duet | not checked | 30 days |
| [Hermes (local and cloud)](#hermes) | Hermes's own instructions, profile and the estate's Hermes pieces. | claude-duet | not checked | 30 days |
| [Edge Hub and dashboard](#hub) | The central hub: check-ins, health lights, Needs-you, inbox and the dashboard. | claude-duet | not checked | 30 days |
| [Clinical library and search](#library-search) | The clinical library index, its cloud copy, document conversion and Zotero search. | claude-duet | not checked | 30 days |
| [Mail gateway](#mail) | How agents read mail through the gateway, where sign-ins are stored and mail search. | claude-duet | not checked | 30 days |
| [Memory](#memory) | What agents save to memory, the namespaces, core facts and the recall test. | claude-duet | not checked | 30 days |
| [Money, usage and limits](#money-limits) | Spending caps, per-service allowances, job and concurrency limits and where each is enforced. | claude-duet | not checked | 30 days |
| [Approval relay and Telegram notary](#notary-relay) | How the notary signs approvals relayed from Telegram and how to switch it on or off. | claude-duet | not checked | 30 days |
| [OpenClaw (local and cloud)](#openclaw) | OpenClaw's managed rules, health checks and PC integrations. | claude-duet | not checked | 30 days |
| [Paperclip task tracker](#paperclip) | The master task board: server, workers, leases, queue limits and keys. | claude-duet | not checked | 30 days |
| [PC setup and browser](#pc) | Rebuilding the PC, file tidy and the browser ladder. | claude-duet | not checked | 60 days |
| [Estate registry](#registry) | The inventory of agents, connections, keys, renewals and docs, and its views. | claude-duet | 2026-12-23 | 30 days |
| [Shared rules and agent contract](#rules-core) | The one rule text every agent loads, the agent contract and josh's standing decisions. | claude-duet | not checked | 30 days |
| [Rules rollout to every agent](#rules-rollout) | How a rule change reaches every installed copy (PC sync, cloud pull, SOUL.md, canary). | claude-duet | not checked | 30 days |
| [Shared skills](#skills) | The one skill source, how skills install on each agent and the skill ledger. | claude-duet | 2026-12-23 | 30 days |
| [Telegram routes](#telegram-routes) | Every Telegram route that is kept, its daily test and health light. | claude-duet | not checked | 30 days |
| [Tool servers (MCP)](#tool-servers) | Every tool server, where it runs, who uses it and how it is managed. | claude-duet | not checked | 30 days |

## Per-repository agent instructions
<a id="agent-instructions"></a>

Each system repository's AGENTS.md, which every coding agent reads first.

- [agent-estate/AGENTS.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/AGENTS.md) - agent-instructions
- [edge-platform/AGENTS.md](https://github.com/BigSimmo/edge-platform/blob/HEAD/AGENTS.md) - agent-instructions
- [josh-mcp-gateway/AGENTS.md](https://github.com/BigSimmo/josh-mcp-gateway/blob/HEAD/AGENTS.md) - agent-instructions
- [clinical-rag-mcp/AGENTS.md](https://github.com/BigSimmo/clinical-rag-mcp/blob/HEAD/AGENTS.md) - agent-instructions
- [outlook-local-mcp/AGENTS.md](https://github.com/BigSimmo/outlook-local-mcp/blob/HEAD/AGENTS.md) - agent-instructions
- [zotero-local-mcp/AGENTS.md](https://github.com/BigSimmo/zotero-local-mcp/blob/HEAD/AGENTS.md) - agent-instructions
- [cloud-docling-mcp/AGENTS.md](https://github.com/BigSimmo/cloud-docling-mcp/blob/HEAD/AGENTS.md) - agent-instructions
- [agent-backups/AGENTS.md](https://github.com/BigSimmo/agent-backups/blob/HEAD/AGENTS.md) - agent-instructions
- [agent-backups/hermes-config/AGENTS.md](https://github.com/BigSimmo/agent-backups/blob/HEAD/hermes-config/AGENTS.md) - agent-instructions
- [hermes-agent/AGENTS.md](https://github.com/BigSimmo/hermes-agent/blob/HEAD/AGENTS.md) - agent-instructions

## Agents: who does what
<a id="agent-roster"></a>

Which agents exist, where they run, how they wake and what each is for.

- [ai-rules/docs/AGENT-HANDBOOK.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/AGENT-HANDBOOK.md) - guide (describes: `scripts/handbook-drift.mjs`)
- [agent-estate/registry/views/manual.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/registry/views/manual.md) - generated (describes: `registry/agents`, `registry/build.py`)
- [ai-rules/docs/WHICH-AGENT.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/WHICH-AGENT.md) - guide

## Approvals
<a id="approvals"></a>

How josh's approvals are given, recorded and checked (chat words, signed records, notary).

- [ai-rules/docs/approval-records.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/approval-records.md) - guide (describes: `approval_record.py`, `approval_provenance.py`, `channel_approval.py`)
- [ai-rules/docs/remote-approval.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/remote-approval.md) - guide
- [ai-rules/docs/routine-approvals.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/routine-approvals.md) - guide
- [agent-estate/docs/guard-review.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/guard-review.md) - guide (describes: `tools/guard-review`)
- [agent-estate/docs/maintenance-approval.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/maintenance-approval.md) - guide
- [edge-platform/docs/approval-claims.md](https://github.com/BigSimmo/edge-platform/blob/HEAD/docs/approval-claims.md) - guide (describes: `src/approvals.ts`)

## Scheduled jobs and automations
<a id="automations"></a>

Every cron job and automated task, its host, cadence and freshness limit.

- [agent-estate/docs/automation-register.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/automation-register.md) - guide (describes: `docs/automation-register.json`, `registry/automations`)
- [ai-rules/scripts/handbook-weekly-routine.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/scripts/handbook-weekly-routine.md) - runbook
- [agent-estate/docs/estate-monitoring.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/estate-monitoring.md) - guide

## Backups and recovery
<a id="backups-recovery"></a>

Where every backup lives, how long it is kept, the restore drill and rollbacks.

- [agent-estate/docs/backup-retention.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/backup-retention.md) - guide
- [agent-estate/docs/recovery-runbook.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/recovery-runbook.md) - runbook
- [agent-estate/docs/w5-monthly-restore-drill.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/w5-monthly-restore-drill.md) - runbook
- [agent-estate/pc/scripts/backup-gate/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/pc/scripts/backup-gate/README.md) - runbook (describes: `pc/scripts/backup-gate`)
- [clinical-rag-mcp/ROLLBACK.md](https://github.com/BigSimmo/clinical-rag-mcp/blob/HEAD/ROLLBACK.md) - runbook
- [ward-flow-backup/README.md](https://github.com/BigSimmo/ward-flow-backup/blob/HEAD/README.md) - guide

## Daily brief and weekly review
<a id="daily-rhythm"></a>

The 07:30 brief, its sources, the weekly review and quiet hours.

- [agent-estate/docs/daily-rhythm.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/daily-rhythm.md) - guide (describes: `vm/services/paperclip-sweeper.mjs`, `docs/automation-register.json`)

## Guards and the patient filter
<a id="guards-privacy"></a>

What is guarded, the shared patient-detail filter, hooks, pause and emergency stop.

- [ai-rules/HOOKS.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/HOOKS.md) - guide (describes: `hooks-src`)
- [ai-rules/docs/privacy-tripwire.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/privacy-tripwire.md) - runbook (describes: `guard-tripwire.ps1`)
- [ai-rules/docs/agent-pause.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/agent-pause.md) - runbook (describes: `scripts/agent-pause.mjs`)
- [ai-rules/docs/public-pr-check.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/public-pr-check.md) - runbook
- [agent-estate/docs/hub-estop-relay.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/hub-estop-relay.md) - runbook
- [agent-estate/docs/guard-proxy-install.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/guard-proxy-install.md) - runbook
- [ai-rules/docs/safety-limits.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/safety-limits.md) - guide (describes: `safety-limits.json`)

## Hermes (local and cloud)
<a id="hermes"></a>

Hermes's own instructions, profile and the estate's Hermes pieces.

- [hermes-agent/SOUL.md](https://github.com/BigSimmo/hermes-agent/blob/HEAD/SOUL.md) - agent-instructions
- [ai-rules/hermes-profile.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/hermes-profile.md) - guide
- [agent-estate/hermes/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/hermes/README.md) - guide (describes: `hermes`)

## Edge Hub and dashboard
<a id="hub"></a>

The central hub: check-ins, health lights, Needs-you, inbox and the dashboard.

- [edge-platform/HUB.md](https://github.com/BigSimmo/edge-platform/blob/HEAD/HUB.md) - guide (describes: `src`, `schema.sql`, `migrations`)
- [edge-platform/CLOUD_MCP_SETUP.md](https://github.com/BigSimmo/edge-platform/blob/HEAD/CLOUD_MCP_SETUP.md) - runbook (describes: `cloudflare.config.ts`)
- [edge-platform/AI_GATEWAY_ROUTING.md](https://github.com/BigSimmo/edge-platform/blob/HEAD/AI_GATEWAY_ROUTING.md) - guide
- [edge-platform/IPHONE_SHORTCUT.md](https://github.com/BigSimmo/edge-platform/blob/HEAD/IPHONE_SHORTCUT.md) - guide

## Clinical library and search
<a id="library-search"></a>

The clinical library index, its cloud copy, document conversion and Zotero search.

- [clinical-rag-mcp/README.md](https://github.com/BigSimmo/clinical-rag-mcp/blob/HEAD/README.md) - guide (describes: `pipeline`)
- [cloud-docling-mcp/README.md](https://github.com/BigSimmo/cloud-docling-mcp/blob/HEAD/README.md) - guide (describes: `src`)
- [zotero-local-mcp/README.md](https://github.com/BigSimmo/zotero-local-mcp/blob/HEAD/README.md) - guide (describes: `zotero_mcp_http.py`, `zotero_search.py`)

## Mail gateway
<a id="mail"></a>

How agents read mail through the gateway, where sign-ins are stored and mail search.

- [josh-mcp-gateway/README-MAIL-MCP.md](https://github.com/BigSimmo/josh-mcp-gateway/blob/HEAD/README-MAIL-MCP.md) - guide (describes: `src`)
- [josh-mcp-gateway/AUTH_STORAGE.md](https://github.com/BigSimmo/josh-mcp-gateway/blob/HEAD/AUTH_STORAGE.md) - guide
- [josh-mcp-gateway/EDGE_SEARCH.md](https://github.com/BigSimmo/josh-mcp-gateway/blob/HEAD/EDGE_SEARCH.md) - guide

## Memory
<a id="memory"></a>

What agents save to memory, the namespaces, core facts and the recall test.

- [ai-rules/curated-supermemory-saving.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/curated-supermemory-saving.md) - rules (describes: `curated-memory/runtime`)
- [ai-rules/memory/README.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/memory/README.md) - guide (describes: `memory/recall-questions.json`, `scripts/memory_recall_test.py`, `scripts/memory_retire.py`)
- [ai-rules/curated-memory/README.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/curated-memory/README.md) - guide (describes: `curated-memory/runtime`)
- [ai-rules/core-facts.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/core-facts.md) - rules

## Money, usage and limits
<a id="money-limits"></a>

Spending caps, per-service allowances, job and concurrency limits and where each is enforced.

- [agent-estate/docs/money-and-limits.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/money-and-limits.md) - guide (describes: `vm/services/paperclip-lease-sidecar.mjs`, `docs/josa-996-queue-budget.md`)

## Approval relay and Telegram notary
<a id="notary-relay"></a>

How the notary signs approvals relayed from Telegram and how to switch it on or off.

**Gap:** The switch-on runbook exists only in the project's shared files, not in a repository. Owner: B4 approval relay.

## OpenClaw (local and cloud)
<a id="openclaw"></a>

OpenClaw's managed rules, health checks and PC integrations.

- [ai-rules/openclaw/README.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/openclaw/README.md) - guide (describes: `openclaw`)
- [agent-estate/pc/adapters/tests/openclaw-pc-fixture/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/pc/adapters/tests/openclaw-pc-fixture/README.md) - guide (describes: `pc/adapters/tests/openclaw-pc-fixture/pc_workflow.py`, `pc/adapters/tests/openclaw-pc-fixture/test_pc_workflow.py`)
- [agent-backups/hermes-config/README.md](https://github.com/BigSimmo/agent-backups/blob/HEAD/hermes-config/README.md) - guide

## Paperclip task tracker
<a id="paperclip"></a>

The master task board: server, workers, leases, queue limits and keys.

- [agent-estate/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/README.md) - guide (describes: `vm/services`)
- [agent-estate/docs/paperclip-cloud-worker-runbook.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/paperclip-cloud-worker-runbook.md) - runbook (describes: `pc/worker`, `vm/worker`)
- [agent-estate/docs/josa-996-queue-budget.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/josa-996-queue-budget.md) - guide (describes: `vm/services`)
- [agent-estate/docs/stale-lock-release.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/stale-lock-release.md) - runbook
- [agent-estate/docs/paperclip-key-consumers.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/paperclip-key-consumers.md) - guide
- [agent-estate/docs/operator-door.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/operator-door.md) - guide
- [agent-estate/docs/paperclip-rebuild-runbook.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/paperclip-rebuild-runbook.md) - runbook
- [agent-estate/docs/paperclip-agent-availability.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/paperclip-agent-availability.md) - guide (describes: `vm/services/paperclip-availability.mjs`, `vm/services/paperclip-fallback-chooser.mjs`)

## PC setup and browser
<a id="pc"></a>

Rebuilding the PC, file tidy and the browser ladder.

- [ai-rules/docs/REBUILD-PC.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/REBUILD-PC.md) - runbook
- [agent-estate/pc/scripts/file-tidy/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/pc/scripts/file-tidy/README.md) - runbook (describes: `pc/scripts/file-tidy`)
- [agent-estate/servers/pc/browser-use/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/servers/pc/browser-use/README.md) - guide (describes: `servers/pc/browser-use`)
- [ai-rules/BROWSER-USE-CLOUD.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/BROWSER-USE-CLOUD.md) - guide

## Estate registry
<a id="registry"></a>

The inventory of agents, connections, keys, renewals and docs, and its views.

- [agent-estate/registry/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/registry/README.md) - guide (describes: `registry/build.py`, `registry/docs_check.py`)

## Shared rules and agent contract
<a id="rules-core"></a>

The one rule text every agent loads, the agent contract and josh's standing decisions.

- [ai-rules/global-rules.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/global-rules.md) - rules (describes: `working-rules.md`)
- [ai-rules/core.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/core.md) - generated (describes: `global-rules.md`, `hard-lines.md`)
- [ai-rules/hard-lines.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/hard-lines.md) - rules
- [ai-rules/working-rules.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/working-rules.md) - rules
- [ai-rules/AGENT-CONTRACT.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/AGENT-CONTRACT.md) - rules
- [ai-rules/docs/STANDING-DECISIONS.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/STANDING-DECISIONS.md) - rules (describes: `ledger`)
- [ai-rules/docs/hard-lines-index.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/hard-lines-index.md) - guide (describes: `hard-lines.md`)

## Rules rollout to every agent
<a id="rules-rollout"></a>

How a rule change reaches every installed copy (PC sync, cloud pull, SOUL.md, canary).

- [ai-rules/RULES-ROLLOUT.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/RULES-ROLLOUT.md) - runbook (describes: `sync.sh`, `rules-rollout.py`, `sync-contract.json`, `sync_delivery.py`)
- [ai-rules/docs/cloud-rules-sync.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/cloud-rules-sync.md) - runbook (describes: `cloud`, `scripts/cloud-rules-pull.sh`)
- [ai-rules/MAINTENANCE.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/MAINTENANCE.md) - runbook (describes: `check-rules-freshness.py`, `daily-rules-check.ps1`, `adapter-manifest.json`)
- [ai-rules/remote-copies.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/remote-copies.md) - guide
- [agent-estate/docs/rules-digest.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/rules-digest.md) - runbook (describes: `vm/services/paperclip-rules-digest.mjs`)

## Shared skills
<a id="skills"></a>

The one skill source, how skills install on each agent and the skill ledger.

- [ai-rules/docs/SKILL-LEDGER.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/docs/SKILL-LEDGER.md) - guide (describes: `skills-contract.json`)
- [ai-rules/SKILL-INSTALLATION.md](https://github.com/BigSimmo/ai-rules/blob/HEAD/SKILL-INSTALLATION.md) - runbook (describes: `skill_install.py`)

## Telegram routes
<a id="telegram-routes"></a>

Every Telegram route that is kept, its daily test and health light.

- [agent-estate/docs/telegram-routes.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/telegram-routes.md) - guide (describes: `vm/services/paperclip-sweeper.mjs`, `pc/bridges/openclaw-health-probe.py`)
- [agent-estate/docs/alert-routes.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/alert-routes.md) - guide

## Tool servers (MCP)
<a id="tool-servers"></a>

Every tool server, where it runs, who uses it and how it is managed.

- [agent-estate/docs/tool-servers-inventory.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/docs/tool-servers-inventory.md) - guide
- [agent-estate/servers/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/servers/README.md) - guide (describes: `servers`)
- [agent-estate/vm/mcp-management/README.md](https://github.com/BigSimmo/agent-estate/blob/HEAD/vm/mcp-management/README.md) - guide (describes: `vm/mcp-management`)
- [outlook-local-mcp/README.md](https://github.com/BigSimmo/outlook-local-mcp/blob/HEAD/README.md) - guide (describes: `bin`, `scripts`)
- [mcp-servers/servers/README.md](https://github.com/BigSimmo/mcp-servers/blob/HEAD/servers/README.md) - guide (describes: `servers`)
- [mcp-servers/AGENTS.md](https://github.com/BigSimmo/mcp-servers/blob/HEAD/AGENTS.md) - agent-instructions
