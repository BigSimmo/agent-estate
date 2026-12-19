import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DEFAULT_RUNTIME_DIR = "C:\\Users\\joshs\\.paperclip\\runtime";
export const OAUTH_BACKUP_DIR = "C:\\Users\\joshs\\Backups\\claude-work\\paperclip-oauth-patch-backups";
export const CODEX_BACKUP_DIR = "C:\\Users\\joshs\\Backups\\claude-work\\paperclip-codex-auth-fix";

export const DURABLE_PRP_LIMIT_MARKER = "/* PAPERCLIP_DURABLE_PRP_JSON_LIMIT_PATCH_V1 */";
export const MCP_REFRESH_MARKER = "/* PAPERCLIP_MCP_OFFLINE_REFRESH_PATCH_V1 */";
export const MCP_REFRESH_V2_MARKER = "/* PAPERCLIP_MCP_OFFLINE_REFRESH_PATCH_V2 */";
export const MCP_REFRESH_V3_MARKER = "/* PAPERCLIP_MCP_OFFLINE_REFRESH_PATCH_V3 */";
export const OAUTH_RESOURCE_MARKER = "/* PAPERCLIP_MCP_PERSONAL_RESOURCE_DEFAULT_PATCH_V2 */";
export const OAUTH_TTL_MARKER = "/* PAPERCLIP_OAUTH_ACCESS_TTL_PATCH_V1 */";
export const OAUTH_CACHE_MARKER = "/* PAPERCLIP_OAUTH_REFRESH_CACHE_PATCH_V2 */";
export const OAUTH_GRACE_MARKER = "/* PAPERCLIP_OAUTH_REFRESH_GRACE_PATCH_V2 */";
export const OAUTH_GRACE_V3_MARKER = "/* PAPERCLIP_OAUTH_REFRESH_GRACE_PATCH_V3 */";
export const OAUTH_NORMAL_EXPIRY_V3_MARKER = "/* PAPERCLIP_OAUTH_REFRESH_EXPIRY_PATCH_V3 */";
export const OAUTH_STORE_MARKER = "/* PAPERCLIP_OAUTH_REFRESH_STORE_PATCH_V2 */";

export function resolveRuntimeDir(explicitRuntimeDir = null) {
  const raw = explicitRuntimeDir || process.env.PAPERCLIP_RUNTIME_DIR || DEFAULT_RUNTIME_DIR;
  return path.resolve(raw);
}

export function serverDistFromRuntime(runtimeDir = resolveRuntimeDir()) {
  return path.join(runtimeDir, "node_modules", "@paperclipai", "server", "dist");
}

export function isLiveRuntimeTarget(targetPath, liveDefaultTarget) {
  return path.resolve(targetPath).toLowerCase() === path.resolve(liveDefaultTarget).toLowerCase();
}

export function backupLiveFile(filePath, backupDir, prefix, originalContent) {
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(backupDir, `${prefix}-${stamp}.js`);
  fs.writeFileSync(backupPath, originalContent, "utf8");
  return backupPath;
}

export function runNodeSyntaxCheck(filePath) {
  try {
    execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.stderr?.toString("utf8") || err?.message || "syntax_error" };
  }
}

export function parsePatchCliArgs(argv, resolveDefaultTarget) {
  let mode = "apply";
  let explicitTarget = null;
  let explicitRuntimeDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--self-test") {
      mode = "self-test";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg === "--target") {
      const next = argv[i + 1];
      if (!next) throw new Error("--target requires a file path");
      explicitTarget = path.resolve(next);
      i += 1;
    } else if (arg === "--runtime-dir") {
      const next = argv[i + 1];
      if (!next) throw new Error("--runtime-dir requires a directory path");
      explicitRuntimeDir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  const runtimeDir = resolveRuntimeDir(explicitRuntimeDir);
  const target = explicitTarget || (resolveDefaultTarget ? resolveDefaultTarget(runtimeDir) : runtimeDir);
  return { mode, runtimeDir, target };
}

// ---------------------------------------------------------------------------
// Consolidated durable-prp-control-plane.js patcher (2026.1117.0 & 2026.1207.0)
// ---------------------------------------------------------------------------
const DURABLE_PRP_LIMIT_RE =
  /const\s+(MAX_CANONICAL_JSON_NODES|MAX_RUNNER_INPUT_JSON_NODES)\s*=\s*(?:10_000|100_000)\s*;(?:\s*\/\*[^*]*\*\/)?/;

export function durablePrpTarget(runtimeDir = resolveRuntimeDir()) {
  return path.join(
    serverDistFromRuntime(runtimeDir),
    "vendor",
    "paperclip-runner",
    "control-plane",
    "durable-prp-control-plane.js",
  );
}

export function createDurablePrpSpec(runtimeDir = resolveRuntimeDir()) {
  const file = durablePrpTarget(runtimeDir);
  return {
    key: "durablePrp",
    file,
    marker: DURABLE_PRP_LIMIT_MARKER,
    apply(source) {
      const m = DURABLE_PRP_LIMIT_RE.exec(source);
      if (!m) {
        return { ok: false, anchor: "durablePrp.maxCanonicalJsonNodes" };
      }
      const varName = m[1];
      const replacement = `const ${varName} = 100_000; ${DURABLE_PRP_LIMIT_MARKER}`;
      return { ok: true, updated: source.replace(DURABLE_PRP_LIMIT_RE, replacement) };
    },
  };
}

export async function selfTestDurablePrp(target) {
  if (!fs.existsSync(target)) {
    return { ok: false, status: "missing", target };
  }
  const source = fs.readFileSync(target, "utf8");
  if (!source.includes(DURABLE_PRP_LIMIT_MARKER)) {
    return { ok: false, status: "unpatched", target };
  }
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    return { ok: false, status: "syntax-error", target };
  }
  const { durableRecoveryInternals } = await import(pathToFileURL(target).href);
  const medium = Array.from({ length: 15_000 }, (_, i) => i);
  const serialized = durableRecoveryInternals.canonicalJson(medium);
  let oversizedRejected = false;
  try {
    const oversized = Array.from({ length: 100_005 }, (_, i) => i);
    durableRecoveryInternals.canonicalJson(oversized);
  } catch (err) {
    oversizedRejected = err instanceof Error && err.message === "durable_prp_canonical_json_too_large";
  }
  const ok = typeof serialized === "string" && serialized.length > 0 && oversizedRejected;
  return {
    ok,
    status: "self-test",
    target,
    checks: { medium_15k_serialized: typeof serialized === "string" && serialized.length > 0, oversized_100k_rejected: oversizedRejected },
  };
}

// ---------------------------------------------------------------------------
// Consolidated services/public-mcp/oauth.js patch specs
// ---------------------------------------------------------------------------
export function oauthTarget(runtimeDir = resolveRuntimeDir()) {
  return path.join(serverDistFromRuntime(runtimeDir), "services", "public-mcp", "oauth.js");
}

const RESOURCE_REPLACEMENT = `    ${OAUTH_RESOURCE_MARKER}
    function withResource(input) {
        if (!input || typeof input !== "object" || Array.isArray(input))
            return input;
        const next = { ...input };
        const rawResource = typeof next.resource === "string" ? next.resource.trim().replace(/\\/+$/, "") : "";
        const expectedResource = config.resource.replace(/\\/+$/, "");
        const allowedAliases = !agentConnection ? new Set([
            expectedResource,
            "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip",
            "https://paperclip.joshsimpson.me/mcp/paperclip",
        ]) : new Set([expectedResource]);
        if ((!rawResource && (museAgentConnection || !agentConnection)) || (!agentConnection && allowedAliases.has(rawResource))) {
            next.resource = config.resource;
        }
        if (!agentConnection && typeof next.scope === "string" && next.scope.trim() === "") {
            delete next.scope;
        }
        return next;
    }`;

const RESOURCE_V1_RE =
  /[ \t]*\/\* PAPERCLIP_MCP_PERSONAL_RESOURCE_DEFAULT_PATCH_V1 \*\/[\s\S]*?return next;\r?\n    \}/;
const RESOURCE_UPSTREAM_RE =
  /[ \t]*function withResource\(input\) \{\r?\n[ \t]*return museAgentConnection && input && typeof input === "object" && !Array\.isArray\(input\) && !\("resource" in input\)\r?\n[ \t]*\? \{ \.\.\.input, resource: config\.resource \} : input;\r?\n[ \t]*\}/;

export function applyOauthResourcePatch(source) {
  if (source.includes(OAUTH_RESOURCE_MARKER)) return { ok: true, updated: source };
  if (RESOURCE_V1_RE.test(source)) {
    return { ok: true, updated: source.replace(RESOURCE_V1_RE, RESOURCE_REPLACEMENT) };
  }
  if (RESOURCE_UPSTREAM_RE.test(source)) {
    return { ok: true, updated: source.replace(RESOURCE_UPSTREAM_RE, RESOURCE_REPLACEMENT) };
  }
  return { ok: false, anchor: "withResource" };
}

export function selfTestOauthResourceSource(source, version) {
  const start = source.indexOf(OAUTH_RESOURCE_MARKER);
  const end = source.indexOf("\n    const authorizationOrigin", start);
  if (start < 0 || end <= start) {
    return { ok: false, status: "slice-error", version };
  }
  const fnSlice = source.slice(start, end);
  function evalWithMode({ agentConnection, museAgentConnection }) {
    const ctx = {
      config: { resource: "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip" },
      agentConnection,
      museAgentConnection,
    };
    vm.runInNewContext(fnSlice, ctx);
    return ctx.withResource;
  }
  const personalFn = evalWithMode({ agentConnection: false, museAgentConnection: false });
  const dotFn = evalWithMode({ agentConnection: true, museAgentConnection: false });
  const checks = {
    personal_omitted_resource: personalFn({ client_id: "c1" }).resource === "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip",
    personal_blank_resource: personalFn({ client_id: "c1", resource: "   " }).resource === "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip",
    personal_worker_alias: personalFn({ client_id: "c1", resource: "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip/" }).resource === "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip",
    personal_tunnel_alias: personalFn({ client_id: "c1", resource: "https://paperclip.joshsimpson.me/mcp/paperclip/" }).resource === "https://paperclip-hub.joshsimpson.workers.dev/mcp/paperclip",
    personal_evil_preserved: personalFn({ client_id: "c1", resource: "https://evil.example/mcp" }).resource === "https://evil.example/mcp",
    personal_blank_scope_deleted: !("scope" in personalFn({ client_id: "c1", scope: "  " })),
    dot_omitted_stays_omitted: !("resource" in dotFn({ client_id: "c1" })),
    dot_tunnel_alias_not_rewritten: dotFn({ client_id: "c1", resource: "https://paperclip.joshsimpson.me/mcp/paperclip" }).resource === "https://paperclip.joshsimpson.me/mcp/paperclip",
  };
  return { ok: Object.values(checks).every(Boolean), status: "self-test", version, checks };
}

const TTL_RE = /const accessLifetime = (?:15|240) \* minute;(?:\s*\/\* PAPERCLIP_OAUTH_ACCESS_TTL_PATCH_V1 \*\/)?/;
const TTL_REPLACEMENT = `const accessLifetime = 240 * minute; ${OAUTH_TTL_MARKER}`;
const BOARD_AUTH_RE = /([ \t]*)const boardAuth = boardAuthService\(db\);/;
const GRACE_UPSTREAM_OR_PREV_RE =
  /([ \t]*)if \(token\.usedAt\) \{\r?\n(?:[ \t]*\/\* PAPERCLIP_OAUTH_REFRESH_GRACE_PATCH_V[12] \*\/[\s\S]*?)?([ \t]*)if \(museAgentConnection\)\r?\n[ \t]*await notifyDeliveryWork\(tx, DELIVERY_QUEUES\.museMaintenance, "\*"\);\r?\n[ \t]*await tx\.update\(mcpOauthGrants\)\.set\(\{ revokedAt: new Date\(\) \}\)\.where\(eq\(mcpOauthGrants\.id, grant\.id\)\);\r?\n[ \t]*revokedGrant = grant;\r?\n[ \t]*await tx\.insert\(activityLog\)\.values\(\{\r?\n[ \t]*companyId: grant\.companyId, actorType: "system", actorId: "mcp_oauth",\r?\n[ \t]*action: "mcp\.connection_revoked", entityType: "mcp_connection", entityId: grant\.id,\r?\n[ \t]*details: \{ clientId: grant\.clientId, reason: "refresh_token_replay" \},\r?\n[ \t]*\}\);\r?\n[ \t]*return null;\r?\n[ \t]*\}/;
const NORMAL_EXPIRY_RE =
  /([ \t]*)if \(token\.expiresAt \? token\.expiresAt <= new Date\(\) : !dotAgentConnection \|\| grant\.purpose !== "agent"\)\r?\n([ \t]*)return null;/;
const STORE_RE =
  /([ \t]*)await tx\.update\(mcpOauthTokens\)\.set\(\{ usedAt: new Date\(\) \}\)\.where\(eq\(mcpOauthTokens\.id, token\.id\)\);\r?\n[ \t]*return issueTokens\(tx, grant\);/;

function buildCacheBlock(indent) {
  return [
    `${indent}const boardAuth = boardAuthService(db);`,
    `${indent}${OAUTH_CACHE_MARKER}`,
    `${indent}const REFRESH_GRACE_TTL_MS = 180_000;`,
    `${indent}const REFRESH_GRACE_CACHE_MAX = 200;`,
    `${indent}const refreshGraceCache = new Map();`,
    `${indent}function storeRefreshGraceResult(tokenHash, issued) {`,
    `${indent}    const nowMs = Date.now();`,
    `${indent}    for (const [k, entry] of refreshGraceCache) {`,
    `${indent}        if (!entry || entry.expiresAt <= nowMs)`,
    `${indent}            refreshGraceCache.delete(k);`,
    `${indent}    }`,
    `${indent}    while (refreshGraceCache.size >= REFRESH_GRACE_CACHE_MAX) {`,
    `${indent}        const oldestKey = refreshGraceCache.keys().next().value;`,
    `${indent}        if (oldestKey === undefined)`,
    `${indent}            break;`,
    `${indent}        refreshGraceCache.delete(oldestKey);`,
    `${indent}    }`,
    `${indent}    refreshGraceCache.set(tokenHash, { result: issued, expiresAt: nowMs + REFRESH_GRACE_TTL_MS });`,
    `${indent}    return issued;`,
    `${indent}}`,
  ].join("\n");
}

function buildGraceReplacement(indent, innerIndent) {
  return [
    `${indent}if (token.usedAt) {`,
    `${innerIndent}${OAUTH_GRACE_V3_MARKER}`,
    `${innerIndent}const usedAgeMs = Date.now() - new Date(token.usedAt).getTime();`,
    `${innerIndent}if (Number.isFinite(usedAgeMs) && usedAgeMs <= REFRESH_GRACE_TTL_MS) {`,
    `${innerIndent}    if (token.expiresAt ? token.expiresAt <= new Date() : !((dotAgentConnection && grant.purpose === "agent") || (!agentConnection && grant.purpose === "personal")))`,
    `${innerIndent}        return null;`,
    `${innerIndent}    await actorForGrant(grant, tx);`,
    `${innerIndent}    if (input.scope !== undefined && input.scope !== grant.scopes.join(" ")) {`,
    `${innerIndent}        throw new McpOAuthError("invalid_scope", "Refresh cannot change the consented scopes; reconnect instead.");`,
    `${innerIndent}    }`,
    `${innerIndent}    const cached = refreshGraceCache.get(tokenHash);`,
    `${innerIndent}    if (cached && cached.expiresAt > Date.now()) {`,
    `${innerIndent}        return cached.result;`,
    `${innerIndent}    }`,
    `${innerIndent}    const reissued = await issueTokens(tx, grant);`,
    `${innerIndent}    return storeRefreshGraceResult(tokenHash, reissued);`,
    `${innerIndent}}`,
    `${innerIndent}if (museAgentConnection)`,
    `${innerIndent}    await notifyDeliveryWork(tx, DELIVERY_QUEUES.museMaintenance, "*");`,
    `${innerIndent}await tx.update(mcpOauthGrants).set({ revokedAt: new Date() }).where(eq(mcpOauthGrants.id, grant.id));`,
    `${innerIndent}revokedGrant = grant;`,
    `${innerIndent}await tx.insert(activityLog).values({`,
    `${innerIndent}    companyId: grant.companyId, actorType: "system", actorId: "mcp_oauth",`,
    `${innerIndent}    action: "mcp.connection_revoked", entityType: "mcp_connection", entityId: grant.id,`,
    `${innerIndent}    details: { clientId: grant.clientId, reason: "refresh_token_replay" },`,
    `${innerIndent}});`,
    `${innerIndent}return null;`,
    `${indent}}`,
  ].join("\n");
}

function buildStoreReplacement(indent) {
  return [
    `${indent}await tx.update(mcpOauthTokens).set({ usedAt: new Date() }).where(eq(mcpOauthTokens.id, token.id));`,
    `${indent}${OAUTH_STORE_MARKER}`,
    `${indent}const issued = await issueTokens(tx, grant);`,
    `${indent}return storeRefreshGraceResult(tokenHash, issued);`,
  ].join("\n");
}

export function hasAllOauthReliabilityMarkers(source) {
  return (
    source.includes(OAUTH_TTL_MARKER) &&
    source.includes(OAUTH_CACHE_MARKER) &&
    source.includes(OAUTH_GRACE_V3_MARKER) &&
    source.includes(OAUTH_NORMAL_EXPIRY_V3_MARKER) &&
    source.includes(OAUTH_STORE_MARKER)
  );
}

export function applyOauthReliabilityPatch(source) {
  let updated = source;
  if (!updated.includes(OAUTH_TTL_MARKER)) {
    if (!TTL_RE.test(updated)) return { ok: false, anchor: "accessLifetime" };
    updated = updated.replace(TTL_RE, TTL_REPLACEMENT);
  }
  if (!updated.includes(OAUTH_CACHE_MARKER)) {
    const cm = BOARD_AUTH_RE.exec(updated);
    if (!cm) return { ok: false, anchor: "boardAuthCache" };
    updated = updated.replace(BOARD_AUTH_RE, buildCacheBlock(cm[1]));
  }
  if (!updated.includes(OAUTH_GRACE_V3_MARKER)) {
    const m = GRACE_UPSTREAM_OR_PREV_RE.exec(updated);
    if (!m) return { ok: false, anchor: "refreshUsedAt" };
    updated = updated.replace(GRACE_UPSTREAM_OR_PREV_RE, buildGraceReplacement(m[1], m[2]));
  }
  if (!updated.includes(OAUTH_NORMAL_EXPIRY_V3_MARKER)) {
    const nm = NORMAL_EXPIRY_RE.exec(updated);
    if (!nm) return { ok: false, anchor: "refreshNormalExpiry" };
    updated = updated.replace(
      NORMAL_EXPIRY_RE,
      `${nm[1]}${OAUTH_NORMAL_EXPIRY_V3_MARKER}\n${nm[1]}if (token.expiresAt ? token.expiresAt <= new Date() : !((dotAgentConnection && grant.purpose === "agent") || (!agentConnection && grant.purpose === "personal")))\n${nm[2]}return null;`
    );
  }
  if (!updated.includes(OAUTH_STORE_MARKER)) {
    const sm = STORE_RE.exec(updated);
    if (!sm) return { ok: false, anchor: "storeRefreshResult" };
    updated = updated.replace(STORE_RE, buildStoreReplacement(sm[1]));
  }
  return hasAllOauthReliabilityMarkers(updated) ? { ok: true, updated } : { ok: false, anchor: "postCheck" };
}

export function createOauthOfflineRefreshSpec(runtimeDir = resolveRuntimeDir()) {
  const file = oauthTarget(runtimeDir);
  return {
    key: "oauth",
    file,
    marker: MCP_REFRESH_V3_MARKER,
    apply(source) {
      const anchor =
        /([ \t]*)(?:\/\* PAPERCLIP_MCP_OFFLINE_REFRESH_PATCH_V[12] \*\/[\s\S]*?)?const access = secret\("pcmcp_at_"\);\r?\n[ \t]*const refresh = (?:grant\.scopes\.includes\("offline_access"\)|allowRefresh) \? secret\("pcmcp_rt_"\) : null;\r?\n[ \t]*await tx\.insert\(mcpOauthTokens\)\.values\(\[[\s\S]*?\r?\n[ \t]*\]\);/;
      if (!anchor.test(source)) return { ok: false, anchor: "oauth.issueTokens" };
      const updated = source.replace(
        anchor,
        `$1${MCP_REFRESH_V3_MARKER}
$1const permanentRotatingRefresh = (!agentConnection && grant.purpose === "personal") || (dotAgentConnection && grant.purpose === "agent");
$1let allowRefresh = grant.scopes.includes("offline_access");
$1if (!allowRefresh && permanentRotatingRefresh) {
$1    const [clientRow] = await tx.select({ grantTypes: mcpOauthClients.grantTypes }).from(mcpOauthClients).where(eq(mcpOauthClients.id, grant.clientId)).limit(1);
$1    allowRefresh = Array.isArray(clientRow?.grantTypes) && clientRow.grantTypes.includes("refresh_token");
$1}
$1const access = secret("pcmcp_at_");
$1const refresh = allowRefresh ? secret("pcmcp_rt_") : null;
$1await tx.insert(mcpOauthTokens).values([
$1    { grantId: grant.id, revocationRevision: indexed.revision, tokenHash: hashMcpSecret(access), kind: "access", expiresAt: new Date(Date.now() + accessLifetime) },
$1    ...(refresh ? [{ grantId: grant.id, revocationRevision: indexed.revision, tokenHash: hashMcpSecret(refresh), kind: "refresh",
$1            expiresAt: permanentRotatingRefresh ? null : new Date(Date.now() + refreshLifetime) }] : []),
$1]);`
      );
      return { ok: true, updated };
    },
  };
}
