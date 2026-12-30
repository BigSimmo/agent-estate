# Paperclip `2026.1221.0` Upgrade Readiness & Patch Compatibility Report

Prepared 2026-12-30 (read-only analysis only — **no live VM upgrade executed**).  
Generated reports: [2026.1207.0.json](upgrade-2026.1221-readiness/2026.1207.0.json) · [2026.1214.0.json](upgrade-2026.1221-readiness/2026.1214.0.json) · [2026.1221.0.json](upgrade-2026.1221-readiness/2026.1221.0.json).  
Tools: [check-patches.mjs](../tools/patch-compat/check-patches.mjs) · [upgrade-paperclip-staged.mjs](../tools/patch-compat/upgrade-paperclip-staged.mjs) · [patch-compat-weekly.yml](../.github/workflows/patch-compat-weekly.yml).

## Executive Summary

- **4 of 6** `@paperclipai/server` VM overlays apply cleanly on `2026.1221.0` (`ensure-dot-accept-window-patch`, `ensure-mcp-operator-patch`, `ensure-mcp-task-ops-patch` with `--allow-unverified-sha`, and `patch-claude-process-quota`).
- **2 of 6** `@paperclipai/server` VM overlays are **`broken`** on `2026.1221.0`:
  1. `vm/services/patch-dot-offer-expiry.mjs`: hard-gated to `2026.1207.0` (blocks `2026.1214.0` and `2026.1221.0`) **and** has real anchor drift in `services/heartbeat/run-completion.js` line 1150 on `2026.1221.0` (`permanentWorkspaceProviderCode`, `runnerRevisionWaitOutcome`, and `runtimeUpdateWaitScheduled` were added to `keepIdleOnFailure`).
  2. `vm/mcp-owner-change/ensure-mcp-owner-change-patch.mjs` (currently **uninstalled**): broken on **all three** releases (`1207`, `1214`, `1221`) because its `routes/public-mcp.js` tool-call anchor (`if (!call && agentConnection) throw ...`) does not match the shipped ternary expression.
- **Upgrade verdict**: **HOLD** `2026.1221.0` on the VM until `patch-dot-offer-expiry.mjs` is updated (or replaced if upstream handles expired Dot offers natively), the live VM `routes/issues.js` SHA / `josa-1617` delta is reconciled, and the M4 orphan-drain hook is ready.
- **Database migrations**: `2026.1221.0` adds schema fields for `company-emergency-stop` (`stopReason`, `stoppedAt`, `pauseReason = "emergency_stop"`) and `ai-billing-policy` (`companies.aiBillingPolicy`), and replaces `cases`/`workflows` routes with `records`. As documented in [paperclip-rebuild-runbook.md](paperclip-rebuild-runbook.md), `@paperclipai/server` refuses to boot against a stale schema without migrations (`PAPERCLIP_MIGRATION_AUTO_APPLY=true` in `dist/index.js:225,259,275`).

---

## Per-Patch Compatibility Matrix

Produced by `node tools/patch-compat/check-patches.mjs --package-dir <unpacked>/package --json-out docs/upgrade-2026.1221-readiness/<ver>.json` (verified identical against `--version 2026.1221.0` via `npm pack`).

| Patch | Target(s) | `2026.1207.0` | `2026.1214.0` | `2026.1221.0` | Evidence / Notes |
| --- | --- | --- | --- | --- | --- |
| `vm/dot-reliability/ensure-dot-accept-window-patch.mjs` | `modules/external-agents/dot.js` | **applies** | **applies** | **applies** | Anchor `acceptByUnixMs: Date.now() + 10 * 60_000` still matches once (`node --check` passes). Direct `--apply` writes backup to hardcoded `/root/audit-fix-backups/dot-accept-window` (root required). |
| `vm/mcp-operator/ensure-mcp-operator-patch.mjs` | `services/public-mcp/capabilities.js`, `routes/public-mcp.js`, adds `operator-capabilities.js` | **applies** | **applies** | **applies** | All 5 anchors match once and output passes `node --check`. Full runtime `app.js` import load skipped in tarball-only check (requires installed `node_modules`). |
| `vm/mcp-owner-change/ensure-mcp-owner-change-patch.mjs` | `services/public-mcp/capabilities.js`, `routes/public-mcp.js`, adds 3 files | **broken** | **broken** | **broken** | Uninstalled patch. Anchor mismatch in `routes/public-mcp.js` on all 3 versions: expects `if (!call && agentConnection) throw new McpOAuthError(...)`, whereas shipped code uses `: agentConnection ? (() => { throw new McpOAuthError(...); })() : await execute(...)`. |
| `vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs` | `routes/issues.js` | **applies**\* | **applies**\* | **applies**\* | All 5 hunks apply cleanly and pass `node --check` with `--allow-unverified-sha`. \*`KNOWN_LIVE_SHA256` (`504bcee0a60a…`) matches the pre-`josa-1617` live hotfixed file ([manifest.json](../vm/proposals/josa-1617-exact-catalogue/manifest.json)), not pristine tarballs (`bbbfd0f1ac76…` / `1845c735218b…` / `02125d6757b0…`). |
| `vm/services/patch-claude-process-quota.mjs` | `adapters/process/execute.js` | **applies** | **applies** | **applies** | Subprocess `--apply` succeeds cleanly and passes `node --check` on all 3 versions. |
| `vm/services/patch-dot-offer-expiry.mjs` | `services/native-runtime/native-session-executor.js`, `services/continuation-cause.js`, `services/heartbeat/run-completion.js`, `services/heartbeat/agent-status.js` | **applies** | **broken** (gate only) | **broken** (gate + drift) | Hard version check `version !== "2026.1207.0"` rejects `1214` and `1221`. On `1214`, all 4 files' anchors still match (`allAnchorsMatch: true`). On `1221`, `services/heartbeat/run-completion.js:1150` drifted (`keepIdleOnFailure` expanded with `Boolean(permanentWorkspaceProviderCode)`, `runnerRevisionWaitOutcome === "scheduled"`, and `runtimeUpdateWaitScheduled`). |
| `pc/scripts/ensure-claude-acp-quota-patch.mjs` | `@paperclipai/adapter-claude-local` `dist/server/acp.js` | non-server-target | non-server-target | non-server-target | Targets adapter package, not `@paperclipai/server`; imports excluded `./patch-common.mjs`. |
| `pc/scripts/ensure-durable-prp-limit-patch.mjs` | PC runtime (`durable-prp-control-plane.js`) | non-server-target | non-server-target | non-server-target | PC-only; imports excluded `./patch-common.mjs`. Target file still exists in `1207`/`1214`/`1221`. |
| `pc/scripts/ensure-mcp-oauth-resource-patch.mjs` | PC runtime (`oauth.js`) | non-server-target | non-server-target | non-server-target | PC-only; imports excluded `./patch-common.mjs`. Target file still exists in `1207`/`1214`/`1221`. |
| `pc/scripts/ensure-oauth-reliability-patch.mjs` | PC runtime (`oauth.js`) | non-server-target | non-server-target | non-server-target | PC-only; imports excluded `./patch-common.mjs`. Target file still exists in `1207`/`1214`/`1221`. |
| `pc/scripts/ensure-windows-codex-auth-patch.mjs` | PC runtime (11 files) | non-server-target | non-server-target | non-server-target | PC-only; imports excluded `./patch-common.mjs`. **Important static finding below.** |

### PC MCP `2026.1117.0` Unification Note

- Per [vm/proposals/josa-1617-exact-catalogue/README.md](../vm/proposals/josa-1617-exact-catalogue/README.md) and [manifest.json](../vm/proposals/josa-1617-exact-catalogue/manifest.json), the Windows MCP facility is still pinned at **`2026.1117.0`** while the VM runs `2026.1207.0` (with `2026.1214.0` used in the restore drill).
- Unifying the PC MCP runtime forward alongside the VM upgrade requires verifying the 5 PC overlays with the PC-local `patch-common.mjs` (absent from git) and `pc/scripts/check-vendor-patch.mjs`.
- **Additional drift spotted during static regex inspection of `pc/scripts/ensure-windows-codex-auth-patch.mjs` against `@paperclipai/server`**:
  - `nativeResponsePresentationQuery` (`services/native-runtime/native-response-presentation-query.js:45`): matches `2026.1207.0`, **does NOT match `2026.1214.0` or `2026.1221.0`** because upstream switched from separate `#>> '{prpEvent,payload,kind}'` / `channel` predicates to JSONB containment `#> '{prpEvent,payload}' @> '{"kind":"agentMessage","channel":"final"}'::jsonb`.
  - The other probed anchors in `browserLogin`, `credentialFile`, `discovery`, `publicMcp`, `nativeSessionExecutor`, `heartbeatRunSummary`, `nativeRunFinalizer` (`convRe`), and `heartbeat.canStartNewExternalBotWork` still match across `1207`, `1214`, and `1221`.
  - Because `patch-common.mjs` is excluded from git, PC-side `oauth.js` and `durable-prp-control-plane.js` replacements must be tested directly on the PC before upgrading the PC runtime.

---

## Native `2026.1221.0` Feature Overlap Analysis

Every new module below was inspected directly in the unpacked `@paperclipai/server@2026.1221.0` package and compared against current `agent-estate` files.

| `2026.1221.0` Native Feature (File) | Overlapping `agent-estate` File(s) & Lines | Gap / Exact Comparison | Recommendation |
| --- | --- | --- | --- |
| Company emergency stop (`dist/services/company-emergency-stop.js`, `POST /api/companies/:companyId/emergency-stop`, `GET .../stop-status`, `POST .../emergency-resume` in `dist/routes/companies.js:1208-1240`) | [paperclip-hub-estop-relay.mjs](../vm/services/paperclip-hub-estop-relay.mjs) (`:1-80`), [paperclip-guard-proxy.mjs](../vm/services/paperclip-guard-proxy.mjs) (`:833-850`) | Native stop pauses the company in DB (`pauseReason = "emergency_stop"`), fences active agent stops, cancels queued/retry/running runs (`errorCode: "company_emergency_stop"`), and reports `verifiedStopped` across runs, browser sessions, controller leases, and environment leases. It does **not** poll `edge.joshsimpson.me`, write the local fail-closed `ESTOP` marker during hub outages, or freeze non-Paperclip writers. | **Simplify (later)** — keep the hub ESTOP relay and guard-proxy marker check as the outer fail-closed freeze; optionally wire the relay to also call `emergency-stop` so queued runs/leases drain natively inside Paperclip. |
| Subscription-only AI billing policy (`dist/services/ai-billing-policy.js`, wired into `execution-configuration.js:17`, `run-preparation.js:24`, `routes/ai-connections.js:20`) | [paperclip-paid-pause.mjs](../vm/services/paperclip-paid-pause.mjs) (`:1-100`) | Native policy blocks paid API keys (`PAID_AI_API_KEY_ENV_VARS`), cloud routing flags (`CLAUDE_CODE_USE_BEDROCK`, etc.), OpenRouter, and paid Google credits when `companies.aiBillingPolicy === "subscription_only"`. It does **not** track monthly AUD spend against `spendCapAud` or pause `paid=true` backlog tasks at 100% spend cap. | **Keep** `paperclip-paid-pause.mjs` (enable native `subscription_only` as defense-in-depth if all seats run on subscriptions). |
| Stranded succeeded `in_progress` recovery (`dist/services/recovery/stranded-succeeded-in-progress.js`, imported in `services/recovery/service.js:52`) | [paperclip-sweeper.mjs](../vm/services/paperclip-sweeper.mjs) (`:31,37-39,3002,3132,3611,3792`), [paperclip-friction-recover.mjs](../vm/services/paperclip-friction-recover.mjs) (`:1-45`), [paperclip-proof-close.mjs](../vm/services/paperclip-proof-close.mjs) (`:1-45`), [paperclip-repeat-block.mjs](../vm/services/paperclip-repeat-block.mjs) (`:1-45`) | Native recovery handles `in_progress` issues whose run succeeded with a 30m idle backoff (`DEFAULT_STRANDED_SUCCEEDED_IDLE_MS`), max 2 attempts (`DEFAULT_STRANDED_SUCCEEDED_MAX_ATTEMPTS`), and cap 10 per sweep. It does **not** implement `[PROOF]`-validated silent closes, `[repeat-block]` loop detection, `[retry-cap I87]` recovery, Perth quiet hours, or `needs=josh` digests. | **Simplify** — monitor native stranded-run recovery on `1221` and simplify overlapping sweeper re-wake heuristics; **keep** `proof-close`, `repeat-block`, and `friction-recover`. |
| Dot terminal assignment fencing (`dist/modules/external-agents/dot-assignment-fencing.js`, called from `dot.js:183` and `admission.js:26`) | [ensure-windows-codex-auth-patch.mjs](../pc/scripts/ensure-windows-codex-auth-patch.mjs) (`:335-366`), [ensure-dot-accept-window-patch.mjs](../vm/dot-reliability/ensure-dot-accept-window-patch.mjs), [patch-dot-offer-expiry.mjs](../vm/services/patch-dot-offer-expiry.mjs) | Native `fenceTerminalDotAssignments` fences `offered`/`accepted` assignments for terminal runs and emits `dot.assignment_fenced` + `authority_revoked` mailbox items (covering both `openai_dot` and `grok_bot`). However, `dot.js` still uses `10 * 60_000` (10 min) accept timeout, and `continuation-cause.js` does not include `dot_offer_unaccepted`. | **Keep** `ensure-dot-accept-window-patch`; **update** `patch-dot-offer-expiry` anchor + version gate; **evaluate retiring** `heartbeatDotTerminalReconcile` in `ensure-windows-codex-auth-patch.mjs` after live verification. |
| Credential & URL telemetry scrubbing (`dist/credential-names.js`, `dist/telemetry-url-scrub.js`, wired into `sentry.js:86`, `middleware/logger.js:5`, `middleware/http-log-redaction.js:1`) | [paperclip-guard-proxy.mjs](../vm/services/paperclip-guard-proxy.mjs) (`:330-406`), [paperclip-phi.mjs](../vm/services/paperclip-phi.mjs) (`:1-40,113,416-418`) | Native scrubbers strip secret query params, URL userinfo, invite tokens, and OTel URL attributes. They do **not** scan request/response JSON bodies for WA Health patient identifiers (`patient-filter.mjs`) or enforce `store_send` redaction stubs. | **Keep** `paperclip-guard-proxy.mjs` redaction and `paperclip-phi.mjs` (complementary defense-in-depth). |
| Runaway token velocity stop | [paperclip-runaway-stop.mjs](../vm/services/paperclip-runaway-stop.mjs) (`:1-100`) | No native per-agent 1h-vs-7d-baseline token-burn anomaly stopper found in `2026.1221.0`. | **Keep** `paperclip-runaway-stop.mjs`. |
| Issue routes & MCP task-ops (`dist/routes/issues.js`) | [ensure-mcp-task-ops-patch.mjs](../vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs), [paperclip-guard-proxy.mjs](../vm/services/paperclip-guard-proxy.mjs) (`:568-591`) | All 5 `mcp-task-ops` hunks are still required (none adopted upstream). `routes/issues.js:10479` still exposes only `POST /issues/:id/children`, **not** `GET /issues/:id/children`, and has no `expectedIssueContent` precondition. | **Keep** both `ensure-mcp-task-ops-patch.mjs` and the `parentIds` list query in `paperclip-guard-proxy.mjs:573-591`. |
| Public MCP tool catalogue (`dist/services/public-mcp/expanded-capabilities.js`) | [ensure-mcp-operator-patch.mjs](../vm/mcp-operator/ensure-mcp-operator-patch.mjs), [paperclip-guard-proxy.mjs](../vm/services/paperclip-guard-proxy.mjs) (`:191-200`) | Still exposes the exact same **23** tools as `2026.1214.0` (zero added/removed; no cancel-run, pause-agent, resume-agent, or service-status tools). | **Keep** `ensure-mcp-operator-patch.mjs` and the guard-proxy operator door. |
| Exact document revisions (`dist/services/documents.js:366-375`) | [vm/proposals/josa-1617-exact-catalogue/README.md](../vm/proposals/josa-1617-exact-catalogue/README.md) | `baseRevisionId` enforcement already exists in `documents.js` on `1207` (`:356`), `1214` (`:370`), and `1221` (`:366`). Confirm whether any remaining `josa-1617` exact-catalogue contract (deleted-doc conflict / UUID pinning) is still unmerged upstream. | **Verify before retiring** `josa-1617` hotfix. |
| Native inbound chat stop & Telegram channel hardening (`dist/services/chat-channels/inbound/stop.js`, `dist/services/chat-channels/telegram/*`) | [paperclip-orphan-reconciler.mjs](../vm/services/paperclip-orphan-reconciler.mjs) (`:1-80`) | `1221` adds significant native Telegram polling/card/interaction infrastructure and `stopActiveConversationWork`. Our estate still uses custom external relays and orphan reconciliation for GitHub PRs, Hermes jobs, and `Task:` capture. | **Keep** `paperclip-orphan-reconciler.mjs`; evaluate native Telegram channel separately after upgrade. |
| `cases`/`workflows` replaced by `records` (`dist/routes/records.js`, `dist/services/records/*`) | None found in `agent-estate` | Breaking upstream API removal of `routes/cases.js`, `routes/case-handoffs.js`, `routes/workflows.js`. Check any external automations/prompts before upgrading. | **Verify** zero callers use `/cases` or `/workflows`. |

---

## Staged Upgrade & Rollback Runbook (NOT Executed)

Do **not** execute against the live VM until all prerequisites below are cleared.

### 1. Prerequisites before maintenance window

1. Rebase/update `vm/services/patch-dot-offer-expiry.mjs` for `2026.1221.0` (`services/heartbeat/run-completion.js:1150` anchor + version gate) — **or** decide to drop it if native fencing suffices.
2. Decide on `vm/mcp-owner-change/ensure-mcp-owner-change-patch.mjs` (fix its `routes/public-mcp.js` anchor if installing later; it is currently uninstalled).
3. Record live VM `routes/issues.js` SHA-256 and confirm whether `josa-1617` exact-catalogue hotfix needs rebasing onto `2026.1221.0` before passing `--allow-unverified-sha` to `ensure-mcp-task-ops-patch.mjs`.
4. Confirm zero active automations call removed `cases` / `workflows` routes.
5. Prepare the M4 orphan-drain command hook (passed via `--orphan-drain-cmd`; intentionally not created here).
6. Take a fresh PostgreSQL `pg_dump` and verify backup freshness per [paperclip-rebuild-runbook.md](paperclip-rebuild-runbook.md).
7. Re-run `check-patches.mjs` until `broken=0` (or explicitly exclude retired patches):
   ```bash
   node tools/patch-compat/check-patches.mjs \
     --version 2026.1221.0 \
     --json-out /tmp/compat-1221.json \
     --md-out /tmp/compat-1221.md
   ```

### 2. Dry-run staged upgrade plan

```bash
node tools/patch-compat/upgrade-paperclip-staged.mjs \
  --target-version 2026.1221.0 \
  --runtime-dir /home/paperclip/.paperclip/runtime \
  --backup-dir /root/audit-fix-backups/paperclip-upgrade \
  --service paperclip.service \
  --health-url http://127.0.0.1:3100/api/health \
  --compat-report /tmp/compat-1221.json \
  --orphan-drain-cmd "<M4 orphan-drain command>" \
  --patches "vm/dot-reliability/ensure-dot-accept-window-patch.mjs,vm/mcp-operator/ensure-mcp-operator-patch.mjs,vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs,vm/services/patch-claude-process-quota.mjs"
```

Verify every step in the printed `plan:` and `rollback-plan:`. Zero commands execute without `--execute`.

### 3. Maintenance window execution (owner-approved)

1. Confirm ESTOP/hold state and pause external dispatchers.
2. Run a verified database backup (`pg_dump -Fc`) outside the runtime directory (remember `2026.1221.0` introduces schema migrations for `emergency_stop`, `ai_billing_policy`, and `records` — **PostgreSQL rollback requires restoring the `pg_dump` if destructive migrations ran**).
3. Re-run the command from step 2 with `--execute` (preflight blocks automatically if `--compat-report` lists any `broken` server patch or a mismatched version).
4. Note: `ensure-mcp-operator-patch.mjs` loads `app.js` with full runtime `node_modules` during apply; verify it prints `applied` and `--check` exits `0`.
5. Post-upgrade checks:
   - `GET http://127.0.0.1:3100/api/health` returns HTTP 200.
   - Run `--check` on every applied VM overlay.
   - Confirm `paperclip-guard-proxy` (`:3101`) answers health and still blocks closes without `[PROOF]` / with open children.
   - Run one controlled probe task per seat before lifting the hold.

### 4. Rollback

- **Automatic (package/patch/health failure)**: `upgrade-paperclip-staged.mjs --execute` automatically reinstalls the previous pinned `@paperclipai/server@<prev>`, re-applies `--rollback-patches`, restarts `paperclip.service`, and re-checks `--health-url`.
- **Manual full rollback (including DB schema)**:
  1. Stop `paperclip.service`.
  2. Restore the runtime tarball from `/root/audit-fix-backups/paperclip-upgrade/` (or `npm install --save-exact @paperclipai/server@<prev>`).
  3. Restore the pre-upgrade `pg_dump` if `2026.1221.0` migrations altered or dropped tables/columns incompatible with `<prev>` (follow [paperclip-rebuild-runbook.md](paperclip-rebuild-runbook.md)).
  4. Re-apply `<prev>` overlays and run `--check` on each.
  5. Start `paperclip.service` and verify `/api/health` HTTP 200 and guard-proxy `:3101`.
