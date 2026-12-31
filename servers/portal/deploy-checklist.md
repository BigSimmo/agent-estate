# C115 Portal & A13 Workers — Sitting S3 $0 Deploy Checklist (Zero Deploy Executed)

> **Superseded, kept as history.** The canonical source is now `BigSimmo/edge-platform/a13-c115/` (see [servers/README.md](../README.md)). Do not deploy from this checklist.

- **Scope:** `L2-23` (A13 3 read-only Workers) + `L2-24` (C115 MCP Server Portal)
- **Tooling baseline:** `cf v0.15.0`, `wrangler 4.164.0+` (each Worker uses `cloudflare.config.ts`, so use `cf`, not `wrangler`)
- **Hard lines:**
  - Zero live deploy before Josh's Sitting S3 approval and `L2-19` Cloudflare Access/2FA readiness
  - **$0 Free Tier only:** Workers Free (`100,000 req/day`) + Zero Trust Free (`<=50` seats)
  - Create Cloudflare Access Applications & Service Tokens **before** deploying Workers (fail-closed)
  - Zero `Q79` / `prescribing.tools` / second-Supabase targets; zero PHI / WA Health mail / B3 docs
  - Never print Service Token secrets to stdout or logs; store directly into 1Password vault `Agent API Keys`

---

## Pre-Flight Checks (Local + Read-Only)

```powershell
# 0a. Run local unit tests & config/TS checks (must exit 0)
Push-Location "C:\Users\joshs\.gemini\antigravity\brain\1f1130c7-c26e-4561-8da8-0da9738f83f5\scratch\a13-c115-prep"; npm test; Pop-Location

# 0b. Verify Cloudflare CLI auth & $0 account tier (S3 only, after L2-19)
cf auth whoami
cf accounts get
```

---

## Step 1 — Create 5 Dedicated Service Tokens & 4 Fail-Closed Access Apps (`$0` Zero Trust Free)

Mint one Service Token per client (`dot`, `hermes-cloud`, `openclaw`, `grok`, `pc-operator`). Capture output only into memory/1Password (never print `client_secret` in terminal history):

```powershell
foreach ($client in @("dot", "hermes-cloud", "openclaw", "grok", "pc-operator")) {
  cf zero-trust access service-tokens create --name "mcp-portal-$client" --duration "8760h" --dry-run
  # On live S3 approval, remove --dry-run and pipe JSON directly to 1Password `Agent API Keys`
}
```

Create the 4 Access Applications (`mcp-control.joshsimpson.me`, `mcp-comms.joshsimpson.me`, `mcp-broker.joshsimpson.me`, `mcp-portal.joshsimpson.me`) with Service Token policy (`non_identity` / `service_auth`) — plus MFA/2FA interactive policy for Josh on `mcp-portal.joshsimpson.me`:

```powershell
foreach ($hostDomain in @(
  "mcp-control.joshsimpson.me",
  "mcp-comms.joshsimpson.me",
  "mcp-broker.joshsimpson.me",
  "mcp-portal.joshsimpson.me"
)) {
  $body = @{
    name             = "A13/C115 $hostDomain"
    domain           = $hostDomain
    type             = "self_hosted"
    session_duration = "24h"
  } | ConvertTo-Json -Compress
  cf zero-trust access applications create --body $body --dry-run
}
# Attach Service Token allow policy to each app via `cf zero-trust access policies create`
```

---

## Step 2 — 1-Shot `$0` Deploy of the 3 Read-Only A13 Workers (`L2-23`)

Run from each Worker directory (install dependencies locally once with `npm ci` / `npm install --no-audit --no-fund`, verify `npx tsc --noEmit`, dry-run first, then `cf deploy` on Sitting S3 approval):

```powershell
$base = "C:\Users\joshs\.gemini\antigravity\brain\1f1130c7-c26e-4561-8da8-0da9738f83f5\scratch\a13-c115-prep\workers"
foreach ($svc in @("mcp-control", "mcp-comms", "mcp-broker")) {
  Push-Location "$base\$svc"
  npm install --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { Pop-Location; break }
  npx tsc --noEmit; if ($LASTEXITCODE -ne 0) { Pop-Location; break }
  cf deploy --dry-run --tag "s3-prep" --message "A13 read-only $svc"; if ($LASTEXITCODE -ne 0) { Pop-Location; break }
  # On live S3 approval, run without --dry-run:
  # cf deploy --tag "s3-live" --message "L2-23 read-only deploy"
  Pop-Location
}
```

---

## Step 3 — Register 3 Upstreams & Create C115 MCP Server Portal (`L2-24`)

Register the 3 upstream servers and bind them to `josh-estate-mcp-portal` (`--code-mode off` so per-client allow-lists and read-only guardrails remain deterministic):

```powershell
# 3a. Register each upstream A13 MCP server (supply Access Service Token JSON via env/1Password, never inline literals)
foreach ($srv in @(
  @{ id = "a13-control"; name = "A13 Control MCP"; hostname = "https://mcp-control.joshsimpson.me/mcp" },
  @{ id = "a13-comms";   name = "A13 Comms MCP";   hostname = "https://mcp-comms.joshsimpson.me/mcp" },
  @{ id = "a13-broker";  name = "A13 Broker MCP";  hostname = "https://mcp-broker.joshsimpson.me/mcp" }
)) {
  cf mcp servers create `
    --id $srv.id `
    --name $srv.name `
    --hostname $srv.hostname `
    --auth-type "bearer" `
    --auth-credentials $env:A13_UPSTREAM_ACCESS_HEADERS_JSON `
    --dry-run
}

# 3b. Create the C115 MCP Server Portal fronting all 3 upstreams
$portalServers = @(
  @{ server_id = "a13-control" },
  @{ server_id = "a13-comms" },
  @{ server_id = "a13-broker" }
) | ConvertTo-Json -Compress

cf mcp portals create `
  --id "josh-estate-mcp-portal" `
  --name "Josh Estate Read-Only MCP Portal" `
  --hostname "mcp-portal.joshsimpson.me" `
  --code-mode "off" `
  --servers $portalServers `
  --dry-run
```

---

## Step 4 — Post-Deploy Fail-Closed Verification & Q75 Manifest Merge

```powershell
# 4a. Unauthenticated requests MUST fail closed (302 from Access or 403 from Worker)
foreach ($u in @(
  "https://mcp-control.joshsimpson.me/mcp",
  "https://mcp-comms.joshsimpson.me/mcp",
  "https://mcp-broker.joshsimpson.me/mcp",
  "https://mcp-portal.joshsimpson.me/mcp"
)) {
  $code = curl.exe -s -o NUL -w "%{http_code}" -X POST $u -H "Content-Type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  Write-Output "$u -> HTTP $code (expected 302 or 403)"
}

# 4b. Verify explicit denial of edge_pc_cmd_enqueue & patient_lookup with valid Service Token (expected HTTP 403)
# 4c. Verify >=3 agents (dot, hermes-cloud, openclaw) reach control_health / comms_health / broker_health (HTTP 200) while PC sleeps
# 4d. Merge q75-manifest-entry.json into canonical Q75 manifest
```

---

## Step 5 — Instant Rollback (If Any Gate Fails)

```powershell
# Disable portal & delete workers if needed
cf mcp portals delete "josh-estate-mcp-portal"
cf workers delete "josh-mcp-control"
cf workers delete "josh-mcp-comms"
cf workers delete "josh-mcp-broker"
```
