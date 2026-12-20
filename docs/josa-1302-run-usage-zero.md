# JOSA-1302: run record shows usage 0 while cost events are right

## Finding
Paperclip's public API has **no way for an adapter to set usage on a heartbeat run**. Cost events are the only
usage channel an external adapter has, so `pc/adapters/run-usage.mjs` already sends everything it can. No code change.

## Evidence
Source: `paperclipai/paperclip`, `master` at `8da8cafe406a1a9482f68dc5a0b43e704477ac29` (read 20 Dec 2026). The live
server was not called.

- `POST /companies/:companyId/cost-events` (`server/src/routes/costs.ts`, ~line 264) takes `createCostEventSchema`
  (`packages/shared/src/validators/cost.ts`). It accepts `heartbeatRunId`, `inputTokens`, `cachedInputTokens`,
  `outputTokens` and `costCents`, and writes a cost-event row. It does not touch the run's `usageJson`.
- The run routes in `server/src/routes/agents.ts` (`GET /heartbeat-runs/:runId`, `/cancel`, `/events`, `/log`,
  `/provider-trace`, `/watchdog-decisions`, `/runtime-requests/.../resolve`) include no write that accepts usage. There
  is no PATCH or PUT on a run, and nothing on issue completion takes a usage field.
- `heartbeat_runs.usage_json` is written only inside the server, by `persistUsageReceipt` /
  `persistUsageReceiptInTransaction` (`server/src/services/usage-receipts.ts`, ~lines 102, 217, 447), called from the
  native runner path (`server/src/services/native-runtime/native-usage-delivery.ts`) and the accounting worker
  (`server/src/services/run-cost-accounting.ts`). Receipts come from Paperclip's own runner, or from a server-side file
  queue (`usage-receipts.ts` ~line 468). Our PC adapters run as CLI wrappers outside that path.

## Consequence
- Run 75c28319 showing usage zeros while the cost summary matched the Codex session is expected, not a bug in `run-usage.mjs`.
- For PC-adapter runs, **cost totals (cost events, linked by `heartbeatRunId`) are the only source of usage**. Do not
  read the run record's `usageJson` for these runs.
- Revisit only if Paperclip adds a run-usage write route, or if these runs move to the native runner.

Related: open PR 225 (JOSA-1286, `run-usage.mjs` Claude resume). This PR touches no code, so it cannot conflict.
