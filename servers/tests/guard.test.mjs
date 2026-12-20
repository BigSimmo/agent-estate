import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const GUARD_TS = path.resolve(TEST_DIR, "../workers/shared/guard.ts");
const out = path.join(mkdtempSync(path.join(tmpdir(), "guard-")), "guard.mjs");
writeFileSync(out, stripTypeScriptTypes(readFileSync(GUARD_TS, "utf8")));
const { guardMcpRequest } = await import(pathToFileURL(out).href);

const TEAM = "example-team.cloudflareaccess.com";
const ENV = { EDGE_HUB_URL: "https://edge.example.invalid", ACCESS_TEAM_DOMAIN: TEAM, READ_ONLY_MODE: "true" };
const TOOLS = ["control_health", "control_estop_status", "comms_recent_webhooks", "control_deadman_status"];
// Synthetic identities only.
const MAP = { "synthetic-token-a.access": "dot", "synthetic-token-op.access": "pc-operator" };

function b64(o) {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}
function jwt(claims) {
  const now = Math.floor(Date.now() / 1000);
  return `${b64({ alg: "RS256" })}.${b64({ iss: `https://${TEAM}`, exp: now + 600, ...claims })}.c2ln`;
}
function call(tool, claims, headers = {}) {
  return guardMcpRequest(
    new Request("https://x.invalid/mcp", {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": jwt(claims), "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool } }),
    }),
    ENV,
    { serviceName: "t", registeredTools: TOOLS, identityProfiles: MAP },
  );
}

test("low-privilege token cannot raise itself to pc-operator via header", async () => {
  const res = await call("comms_recent_webhooks", { common_name: "synthetic-token-a.access" }, { "X-Portal-Client": "pc-operator" });
  assert.equal(res?.status, 403);
  assert.equal((await res.json()).error, "client_profile_escalation");
});

test("low-privilege token cannot raise via X-Edge-Client-Id either", async () => {
  const res = await call("comms_recent_webhooks", { common_name: "synthetic-token-a.access" }, { "X-Edge-Client-Id": "hermes-cloud" });
  assert.equal(res?.status, 403);
});

test("omitting client headers still enforces the mapped profile", async () => {
  const res = await call("comms_recent_webhooks", { common_name: "synthetic-token-a.access" });
  assert.equal(res?.status, 403);
  assert.equal((await res.json()).error, "client_tool_denied");
  assert.equal(await call("control_health", { common_name: "synthetic-token-a.access" }), null);
});

test("unmapped service-token identity is rejected (fail closed), with or without header", async () => {
  for (const headers of [{}, { "X-Portal-Client": "dot" }]) {
    const res = await call("control_health", { common_name: "unmapped.access" }, headers);
    assert.equal(res?.status, 403);
    assert.equal((await res.json()).error, "unmapped_access_identity");
  }
});

test("identity without common_name or mapping is rejected", async () => {
  const res = await call("control_health", { sub: "abc" });
  assert.equal(res?.status, 403);
});

test("header may narrow to an equal or lower profile", async () => {
  assert.equal(await call("control_health", { common_name: "synthetic-token-op.access" }, { "X-Portal-Client": "dot" }), null);
  assert.equal(await call("control_health", { common_name: "synthetic-token-a.access" }, { "X-Portal-Client": "dot" }), null);
  const res = await call("comms_recent_webhooks", { common_name: "synthetic-token-op.access" }, { "X-Portal-Client": "dot" });
  assert.equal(res?.status, 403, "narrowed profile must restrict the operator token");
});

test("mcp-portal-<profile> common names still bind to that profile", async () => {
  assert.equal(await call("control_health", { common_name: "mcp-portal-dot" }), null);
  const res = await call("control_health", { common_name: "mcp-portal-dot" }, { "X-Portal-Client": "pc-operator" });
  assert.equal(res?.status, 403);
});

test("always-denied tools stay denied for pc-operator", async () => {
  const res = await call("patient_lookup", { common_name: "synthetic-token-op.access" });
  assert.equal(res?.status, 403);
});

test("shipped default map is empty, so real service tokens are rejected until mapped", async () => {
  const res = await guardMcpRequest(
    new Request("https://x.invalid/mcp", {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": jwt({ common_name: "any.access" }), "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "control_health" } }),
    }),
    ENV,
    { serviceName: "t", registeredTools: TOOLS },
  );
  assert.equal(res?.status, 403);
});
