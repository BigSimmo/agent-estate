# Tool Servers (`servers/`)

_Last updated: 2026-12-27 by an agent. Last checked: 2027-01-01 by Claude._

Source-only rescue snapshot of the A13 read-only MCP Workers and C115 MCP portal configuration (rescued from Antigravity scratch `a13-c115-prep` under Paperclip `JOSA-1131` / `B15-K11`).

> **Frozen pre-PR3 snapshot — superseded by `BigSimmo/edge-platform/a13-c115/`.**
> Canonical deployable source for the 3 read-only A13 Workers (`josh-mcp-control`, `josh-mcp-comms`, `josh-mcp-broker`), shared guard, and C115 portal config now lives in `BigSimmo/edge-platform/a13-c115/`. Merging or editing files under `servers/` does not deploy to Cloudflare; no deploy workflow or live cutover is wired to this directory. Keep `package.json` deploy guards and live Cloudflare bindings untouched.

## Inventory

| Path | What it is | Live deploy route |
| --- | --- | --- |
| `servers/workers/josh-mcp-broker/` | Read-only A13 broker MCP Worker (`broker_*`: health, route table, agent capabilities, queue backlog, workflow effect status, Q75 manifest summary; uses `../shared/guard.ts`). | Cloudflare Worker `https://mcp-broker.joshsimpson.me` (upstream `a13-broker` behind `mcp-portal.joshsimpson.me`; `cf` CLI via `cloudflare.config.ts`) |
| `servers/workers/josh-mcp-comms/` | Read-only A13 comms MCP Worker (`comms_*`: non-PHI operational webhooks, guideline watchers, alert channel metadata, draft-policy confirmation; zero mailbox access; uses `../shared/guard.ts`). | Cloudflare Worker `https://mcp-comms.joshsimpson.me` (upstream `a13-comms` behind `mcp-portal.joshsimpson.me`; `cf` CLI via `cloudflare.config.ts`) |
| `servers/workers/josh-mcp-control/` | Read-only A13 control MCP Worker (`control_*`: estate health, ESTOP status, monitor summary, dead-man heartbeat, prod-window status, version info; uses `../shared/guard.ts`). | Cloudflare Worker `https://mcp-control.joshsimpson.me` (upstream `a13-control` behind `mcp-portal.joshsimpson.me`; `cf` CLI via `cloudflare.config.ts`) |
| `servers/workers/shared/guard.ts` | Shared fail-closed Cloudflare Access JWT assertion validator, per-client tool allow-lists, and always-denied tool guard imported by all three A13 Workers and `servers/portal/policy.ts`. | Bundled with each A13 Worker (`../../shared/guard.ts`); not deployed standalone |
| `servers/portal/` | Declarative C115 Cloudflare Zero Trust MCP Server Portal config (`portal-config.json`), policy evaluator (`policy.ts`), and rollout checklist (`deploy-checklist.md`). | Cloudflare Zero Trust managed MCP Server Portal `josh-estate-mcp-portal` at `https://mcp-portal.joshsimpson.me` (DNS CNAME to `gateway.agents.cloudflare.com`) |

## Exclusions and hygiene

- **No secrets or runtime state:** `.dev.vars`, `.env*`, `node_modules/`, `.wrangler/`, `.cloudflare/` build artifacts, and token/secret files are excluded. Only non-secret binding names and public config belong here.
- **`paperclip-hub` is excluded:** Per the root `README.md` import-exclusion list (`pc/bridges/cf-worker/src/index.js`), `paperclip-hub` is not imported here.

## Verification

```bash
node --test servers/tests/workers-parse.test.mjs
```
