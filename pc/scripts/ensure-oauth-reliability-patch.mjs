import fs from "node:fs";
import vm from "node:vm";
import {
  OAUTH_BACKUP_DIR,
  OAUTH_CACHE_MARKER,
  OAUTH_GRACE_MARKER,
  OAUTH_GRACE_V3_MARKER,
  OAUTH_NORMAL_EXPIRY_V3_MARKER,
  OAUTH_STORE_MARKER,
  OAUTH_TTL_MARKER,
  applyOauthReliabilityPatch,
  backupLiveFile,
  hasAllOauthReliabilityMarkers,
  isLiveRuntimeTarget,
  oauthTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
} from "./patch-common.mjs";

const PATCH_VERSION = 3;

function checkMode(target) {
  if (!fs.existsSync(target)) {
    console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
    process.exit(1);
  }
  const source = fs.readFileSync(target, "utf8");
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    console.log(JSON.stringify({ ok: false, status: "syntax-error", version: PATCH_VERSION }));
    process.exit(1);
  }
  if (hasAllOauthReliabilityMarkers(source)) {
    console.log(JSON.stringify({ ok: true, status: "patched", version: PATCH_VERSION }));
    process.exit(0);
  }
  const partial =
    source.includes(OAUTH_TTL_MARKER) ||
    source.includes(OAUTH_CACHE_MARKER) ||
    source.includes(OAUTH_GRACE_MARKER) ||
    source.includes(OAUTH_GRACE_V3_MARKER) ||
    source.includes(OAUTH_NORMAL_EXPIRY_V3_MARKER) ||
    source.includes(OAUTH_STORE_MARKER) ||
    source.includes("PAPERCLIP_OAUTH_REFRESH_GRACE_PATCH_V1");
  console.log(JSON.stringify({ ok: false, status: partial ? "partial" : "missing", version: PATCH_VERSION }));
  process.exit(1);
}

async function selfTestMode(target) {
  if (!fs.existsSync(target)) {
    console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
    process.exit(1);
  }
  const source = fs.readFileSync(target, "utf8");
  if (!hasAllOauthReliabilityMarkers(source)) {
    console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
    process.exit(1);
  }
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    console.log(JSON.stringify({ ok: false, status: "syntax-error", version: PATCH_VERSION }));
    process.exit(1);
  }

  const ttlStart = source.indexOf("const minute = 60_000;");
  const ttlEnd = source.indexOf("export const hashMcpSecret", ttlStart);
  if (ttlStart < 0 || ttlEnd <= ttlStart) {
    console.log(JSON.stringify({ ok: false, status: "slice-error-ttl", version: PATCH_VERSION }));
    process.exit(1);
  }
  const ttlCtx = {};
  vm.runInNewContext(`${source.slice(ttlStart, ttlEnd)}\nthis.accessLifetime = accessLifetime;`, ttlCtx);

  const cacheMarkerIdx = source.indexOf(OAUTH_CACHE_MARKER);
  const cacheStart = source.indexOf("const REFRESH_GRACE_TTL_MS", cacheMarkerIdx);
  const cacheFnEnd = source.indexOf("async function fenceAgentGrant", cacheStart);
  if (cacheMarkerIdx < 0 || cacheStart < 0 || cacheFnEnd <= cacheStart) {
    console.log(JSON.stringify({ ok: false, status: "slice-error-cache", version: PATCH_VERSION }));
    process.exit(1);
  }
  const cacheBlock = source.slice(cacheStart, cacheFnEnd);

  const graceMarkerIdx = source.indexOf(OAUTH_GRACE_V3_MARKER);
  const blockStart = source.lastIndexOf("if (token.usedAt)", graceMarkerIdx);
  const logIdx = source.indexOf("mcp.connection_revoked", graceMarkerIdx);
  const blockEnd = logIdx >= 0 ? source.indexOf("return null;", logIdx) : -1;
  const closeIdx = blockEnd >= 0 ? source.indexOf("}", blockEnd) : -1;
  if (graceMarkerIdx < 0 || blockStart < 0 || closeIdx <= blockStart) {
    console.log(JSON.stringify({ ok: false, status: "slice-error-grace", version: PATCH_VERSION }));
    process.exit(1);
  }
  const graceBlock = source.slice(blockStart, closeIdx + 1);

  async function runGraceSim(usedAt, preseeded, { expiresAt = new Date(Date.now() + 3_600_000), purpose = "personal", scopes = ["paperclip:read"], agentConnection = false } = {}) {
    let grantRevoked = false;
    let loggedReplay = false;
    let issuedCount = 0;
    const tx = {
      update: () => ({ set: () => ({ where: async () => { grantRevoked = true; } }) }),
      insert: () => ({ values: async () => { loggedReplay = true; } }),
    };
    const fn = new Function(
      "token",
      "tokenHash",
      "input",
      "agentConnection",
      "dotAgentConnection",
      "actorForGrant",
      "issueTokens",
      "McpOAuthError",
      "museAgentConnection",
      "notifyDeliveryWork",
      "tx",
      "DELIVERY_QUEUES",
      "mcpOauthGrants",
      "grant",
      "eq",
      "activityLog",
      "preseeded",
      `${cacheBlock}
      if (preseeded) { storeRefreshGraceResult(preseeded.hash, preseeded.issued); }
      let revokedGrant = null;
      return (async () => {
        ${graceBlock}
        return "continued";
      })().then((r) => ({ r, revokedGrant, cacheSize: refreshGraceCache.size, cachedEntry: refreshGraceCache.get(tokenHash) || null }));`
    );
    const { r, revokedGrant, cacheSize, cachedEntry } = await fn(
      { usedAt, expiresAt },
      "hash-1",
      { scope: undefined },
      agentConnection,
      false,
      async () => ({ type: "board" }),
      async () => {
        issuedCount += 1;
        return { access_token: `reissued_at_${issuedCount}`, refresh_token: `reissued_rt_${issuedCount}`, expires_in: 14400 };
      },
      class FakeMcpOAuthError extends Error {},
      false,
      async () => {},
      tx,
      { museMaintenance: "m" },
      { id: "id" },
      { id: "g1", companyId: "c1", clientId: "cl1", purpose, scopes },
      () => {},
      {},
      preseeded
    );
    return { r, grantRevoked, loggedReplay, issuedCount, cacheSize, cachedEntry, hasRevokedGrant: Boolean(revokedGrant) };
  }

  const recentCachedSim = await runGraceSim(new Date(Date.now() - 10_000), {
    hash: "hash-1",
    issued: { access_token: "cached_at", refresh_token: "cached_rt", expires_in: 14400 },
  });
  const recentMissSim = await runGraceSim(new Date(Date.now() - 10_000), null);
  const personalNullExpSim = await runGraceSim(new Date(Date.now() - 10_000), null, { expiresAt: null, purpose: "personal", agentConnection: false });
  const staleSim = await runGraceSim(new Date(Date.now() - 240_000), null);

  const checks = {
    access_ttl_240m: ttlCtx.accessLifetime === 240 * 60_000,
    fresh_refresh_populates_cache: recentMissSim.cacheSize === 1 && Boolean(recentMissSim.cachedEntry?.result?.access_token),
    recent_retry_returns_cached_idempotent_tokens_without_revoking:
      recentCachedSim.r?.access_token === "cached_at" &&
      recentCachedSim.r?.refresh_token === "cached_rt" &&
      recentCachedSim.issuedCount === 0 &&
      !recentCachedSim.grantRevoked &&
      !recentCachedSim.loggedReplay &&
      !recentCachedSim.hasRevokedGrant,
    recent_retry_cache_miss_reissues_without_revoking:
      recentMissSim.r?.access_token === "reissued_at_1" &&
      recentMissSim.issuedCount === 1 &&
      !recentMissSim.grantRevoked &&
      !recentMissSim.loggedReplay &&
      !recentMissSim.hasRevokedGrant,
    personal_permanent_null_expiry_accepted:
      personalNullExpSim.r?.access_token === "reissued_at_1" &&
      !personalNullExpSim.grantRevoked &&
      source.includes(OAUTH_NORMAL_EXPIRY_V3_MARKER),
    stale_replay_over_180s_still_revokes_and_returns_null:
      staleSim.r === null && staleSim.grantRevoked && staleSim.loggedReplay && staleSim.hasRevokedGrant,
  };
  const ok = Object.values(checks).every(Boolean);
  console.log(JSON.stringify({ ok, status: "self-test", version: PATCH_VERSION, checks }));
  process.exit(ok ? 0 : 1);
}

function applyMode(target) {
  if (!fs.existsSync(target)) {
    console.error(JSON.stringify({ ok: false, status: "missing-target", version: PATCH_VERSION }));
    process.exit(2);
  }
  const original = fs.readFileSync(target, "utf8");
  if (hasAllOauthReliabilityMarkers(original) && runNodeSyntaxCheck(target).ok) {
    console.log(JSON.stringify({ ok: true, status: "already-patched", version: PATCH_VERSION }));
    process.exit(0);
  }
  const res = applyOauthReliabilityPatch(original);
  if (!res.ok) {
    console.error(JSON.stringify({ ok: false, status: "upstream-drift", anchor: res.anchor }));
    process.exit(2);
  }
  if (isLiveRuntimeTarget(target, oauthTarget())) {
    backupLiveFile(target, OAUTH_BACKUP_DIR, "oauth-reliability", original);
  }
  fs.writeFileSync(target, res.updated, "utf8");
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    fs.writeFileSync(target, original, "utf8");
    console.error(JSON.stringify({ ok: false, status: "syntax-error-restored", version: PATCH_VERSION }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, status: "patched", version: PATCH_VERSION }));
  process.exit(0);
}

const { mode, target } = parsePatchCliArgs(process.argv.slice(2), oauthTarget);
if (mode === "check") {
  checkMode(target);
} else if (mode === "self-test") {
  await selfTestMode(target);
} else {
  applyMode(target);
}
