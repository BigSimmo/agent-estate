#!/usr/bin/env node
// Doors gate: per-agent portal reach, a search with the PC off, and PC-asleep evidence.
// Privacy: only pass/fail, counts per source and source names are ever recorded.
// Search result text (titles, snippets, bodies, URLs) is parsed in memory and discarded.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createRedactor, mcpRpcCall } from "./mcp-portal-proof.mjs";

const DEFAULT_PORTAL = "https://mcp-portal.joshsimpson.me/mcp";
const USAGE = `Usage: node vm/verification/doors-gate.mjs [options]
  --portal-url <url>       MCP portal (default: ${DEFAULT_PORTAL})
  --agents <csv>           Agent names; tokens in CF_ACCESS_CLIENT_ID_<NAME> / CF_ACCESS_CLIENT_SECRET_<NAME>
  --probe-tool <name>      Harmless tool to call per agent (mail_* refused)
  --probe-args <json>      Probe arguments (default: {})
  --gateway-url <url>      Gateway MCP endpoint; auth in GATEWAY_CF_ACCESS_CLIENT_ID / _SECRET
  --search-tool <name>     Search tool (mail_* refused)
  --query <text>           Fixed harmless query
  --expect-sources <csv>   Sources that must appear in results
  --pc-checkin-url <url>   JSON with lastSeen | last_checkin_at | lastCheckinAt
  --pc-idle-min <min>      Minimum PC idle minutes (default: 30)
  --out <path>             Write JSON report
  --request-timeout-ms <ms> (default: 15000)
Exit: 0 all pass, 1 fail, 2 bad input.
`;

class InputError extends Error {}

const csv = (v, flag) => {
  const parts = String(v ?? "").split(",").map((s) => s.trim());
  if (parts.length === 0 || parts.some((p) => !p)) throw new InputError(`${flag} requires a non-empty comma list`);
  return parts;
};

export function parseArgs(argv) {
  const cfg = {
    portalUrl: DEFAULT_PORTAL, probeArgs: {}, pcIdleMin: 30, requestTimeoutMs: 15000,
    agents: null, probeTool: null, gatewayUrl: null, searchTool: null, query: null,
    expectSources: null, pcCheckinUrl: null, out: null, help: false
  };
  const flags = {
    "--portal-url": "portalUrl", "--agents": "agents", "--probe-tool": "probeTool", "--probe-args": "probeArgs",
    "--gateway-url": "gatewayUrl", "--search-tool": "searchTool", "--query": "query",
    "--expect-sources": "expectSources", "--pc-checkin-url": "pcCheckinUrl", "--pc-idle-min": "pcIdleMin",
    "--out": "out", "--request-timeout-ms": "requestTimeoutMs"
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "-h" || a === "--help") { cfg.help = true; continue; }
    const key = flags[a];
    if (!key) throw new InputError(`Unknown argument: ${a}`);
    const v = argv[++i];
    if (v === undefined || v === "") throw new InputError(`${a} requires a value`);
    cfg[key] = v;
  }
  if (cfg.help) return cfg;
  for (const [flag, key] of [["--agents", "agents"], ["--probe-tool", "probeTool"], ["--gateway-url", "gatewayUrl"],
    ["--search-tool", "searchTool"], ["--query", "query"], ["--expect-sources", "expectSources"]]) {
    if (!cfg[key]) throw new InputError(`${flag} is required`);
  }
  cfg.agents = csv(cfg.agents, "--agents");
  cfg.expectSources = csv(cfg.expectSources, "--expect-sources");
  if (typeof cfg.probeArgs === "string") {
    try { cfg.probeArgs = JSON.parse(cfg.probeArgs); } catch { throw new InputError("--probe-args must be valid JSON"); }
  }
  if (cfg.probeArgs === null || typeof cfg.probeArgs !== "object" || Array.isArray(cfg.probeArgs)) {
    throw new InputError("--probe-args must be a JSON object");
  }
  for (const k of ["pcIdleMin", "requestTimeoutMs"]) {
    cfg[k] = Number(cfg[k]);
    if (!Number.isFinite(cfg[k]) || cfg[k] <= 0) throw new InputError(`--${k === "pcIdleMin" ? "pc-idle-min" : "request-timeout-ms"} must be a positive number`);
  }
  for (const [flag, tool] of [["--probe-tool", cfg.probeTool], ["--search-tool", cfg.searchTool]]) {
    if (/^mail_/i.test(tool)) throw new InputError(`${flag} must not be a mail_ tool`);
  }
  for (const [flag, u] of [["--portal-url", cfg.portalUrl], ["--gateway-url", cfg.gatewayUrl], ["--pc-checkin-url", cfg.pcCheckinUrl]]) {
    if (u === null) continue;
    try { new URL(u); } catch { throw new InputError(`${flag} is not a valid URL`); }
  }
  return cfg;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const envName = (agent) => agent.toUpperCase().replace(/-/g, "_");
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,40}$/;

// Open an MCP session and call one tool. Returns { ok, stage, error, result } (result stays in memory only).
export async function mcpSession({ url, headers, tool, toolArgs, timeoutMs, redact, wantList = true }) {
  const base = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers };
  const common = { url, timeoutMs, redact };
  const init = await mcpRpcCall({
    ...common, method: "initialize", id: 1, headers: base,
    params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "doors-gate", version: "1.0.0" } }
  });
  if (!init.ok) return { ok: false, stage: "initialize", error: init.error, httpStatus: init.httpStatus };
  const sh = init.sessionId ? { ...base, "Mcp-Session-Id": init.sessionId } : base;
  if (wantList) {
    const list = await mcpRpcCall({ ...common, method: "tools/list", id: 2, headers: sh, params: {} });
    if (!list.ok) return { ok: false, stage: "tools/list", error: list.error, httpStatus: list.httpStatus };
    if (!Array.isArray(list.result?.tools)) return { ok: false, stage: "tools/list", error: "tools/list result.tools is not an array" };
  }
  const call = await mcpRpcCall({ ...common, method: "tools/call", id: 3, headers: sh, params: { name: tool, arguments: toolArgs } });
  if (!call.ok) return { ok: false, stage: "tools/call", error: call.error, httpStatus: call.httpStatus };
  if (call.result?.isError === true) return { ok: false, stage: "tools/call", error: "tool returned isError=true" };
  return { ok: true, result: call.result };
}

// Parse a tool result into JSON data (structuredContent, else JSON text content). In-memory only.
export function resultData(result) {
  if (isObj(result?.structuredContent)) return result.structuredContent;
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (isObj(item) && typeof item.text === "string") {
      try { return JSON.parse(item.text); } catch { /* try next */ }
    }
  }
  return null;
}

// Accepted shapes (results counted, never read):
//  - flat: { results|items|hits: [ { source: "x", ... } ] } or a bare array of such items
//  - grouped by key: { results|sources|groups|by_source|grouped: { x: [ ... ] } }
//  - grouped list: [ { source: "x", results|items: [ ... ] } ] (count = array length)
export function countBySource(data) {
  const counts = {};
  const add = (name, n) => {
    const key = typeof name === "string" && SAFE_NAME.test(name) ? name : "other";
    counts[key] = (counts[key] ?? 0) + n;
  };
  const fromArray = (arr) => {
    for (const item of arr) {
      if (!isObj(item) || typeof item.source !== "string") continue;
      const nested = [item.results, item.items, item.hits].find(Array.isArray);
      add(item.source, nested ? nested.length : 1);
    }
  };
  const fromGroups = (obj) => {
    for (const [name, val] of Object.entries(obj)) {
      if (Array.isArray(val)) add(name, val.length);
      else if (isObj(val)) {
        const nested = [val.results, val.items, val.hits].find(Array.isArray);
        if (nested) add(name, nested.length);
      }
    }
  };
  const visit = (node) => {
    if (Array.isArray(node)) return fromArray(node);
    if (!isObj(node)) return;
    let matched = false;
    for (const key of ["results", "items", "hits", "sources", "groups", "by_source", "grouped"]) {
      const v = node[key];
      if (Array.isArray(v)) { fromArray(v); matched = true; }
      else if (isObj(v)) {
        const before = Object.keys(counts).length;
        fromGroups(v);
        if (Object.keys(counts).length > before || Object.keys(v).length === 0) matched = true;
        else visit(v);
      }
    }
    if (!matched) fromGroups(node);
  };
  visit(data);
  return counts;
}

function parseTime(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return parseTime(Number(v));
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

async function fetchCheckin(cfg, headers) {
  let res;
  try {
    res = await fetch(cfg.pcCheckinUrl, { headers: { Accept: "application/json", ...headers }, redirect: "manual", signal: AbortSignal.timeout(cfg.requestTimeoutMs) });
  } catch { return { error: "check-in request failed" }; }
  if (res.status !== 200) return { error: `check-in HTTP ${res.status}` };
  let json;
  try { json = await res.json(); } catch { return { error: "check-in response is not JSON" }; }
  for (const o of [json, json?.data]) {
    if (!isObj(o)) continue;
    for (const k of ["lastSeen", "last_checkin_at", "lastCheckinAt"]) {
      const t = parseTime(o[k]);
      if (t !== null) return { lastCheckinMs: t };
    }
  }
  return { error: "check-in has no lastSeen / last_checkin_at / lastCheckinAt" };
}

export async function runGate(cfg, env = process.env) {
  const secrets = [];
  const gwHeaders = {};
  const gwId = env.GATEWAY_CF_ACCESS_CLIENT_ID, gwSecret = env.GATEWAY_CF_ACCESS_CLIENT_SECRET;
  secrets.push(gwId, gwSecret);
  const agentTokens = {};
  for (const a of cfg.agents) {
    const id = env[`CF_ACCESS_CLIENT_ID_${envName(a)}`], secret = env[`CF_ACCESS_CLIENT_SECRET_${envName(a)}`];
    agentTokens[a] = { id, secret };
    secrets.push(id, secret);
  }
  const redact = createRedactor(secrets);
  if (gwId && gwSecret) { gwHeaders["CF-Access-Client-Id"] = gwId; gwHeaders["CF-Access-Client-Secret"] = gwSecret; }

  const checks = [];
  const timeoutMs = cfg.requestTimeoutMs;

  // 1. Per-agent reach
  for (const agent of cfg.agents) {
    const { id, secret } = agentTokens[agent];
    if (!id || !secret) { checks.push({ check: `agent-reach:${agent}`, status: "FAIL", detail: "no token" }); continue; }
    const r = await mcpSession({
      url: cfg.portalUrl, headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret },
      tool: cfg.probeTool, toolArgs: cfg.probeArgs, timeoutMs, redact
    });
    checks.push(r.ok
      ? { check: `agent-reach:${agent}`, status: "PASS", detail: "initialize, tools/list, probe ok" }
      : { check: `agent-reach:${agent}`, status: "FAIL", detail: redact(`${r.stage} failed: ${r.error}`) });
  }

  // 3 (evidence gathered first so "PC off" is judged at the moment the search runs)
  let pc;
  if (!cfg.pcCheckinUrl) pc = { error: "not checked (no --pc-checkin-url)" };
  else pc = await fetchCheckin(cfg, gwHeaders);

  // 2. Search
  let searchCheck;
  const searchStart = Date.now();
  if (!gwId || !gwSecret) {
    searchCheck = { check: "search", status: "FAIL", detail: "no gateway token" };
  } else {
    const r = await mcpSession({
      url: cfg.gatewayUrl, headers: gwHeaders, tool: cfg.searchTool,
      toolArgs: { query: cfg.query }, timeoutMs, redact
    });
    if (!r.ok) {
      // Error text from the search path is never echoed: it could carry result content.
      searchCheck = { check: "search", status: "FAIL", detail: `${r.stage} failed${r.httpStatus ? ` (HTTP ${r.httpStatus})` : ""}` };
    } else {
      const data = resultData(r.result);
      const counts = data === null ? {} : countBySource(data);
      const missing = cfg.expectSources.filter((s) => !(counts[s] > 0));
      searchCheck = {
        check: "search", status: missing.length === 0 ? "PASS" : "FAIL",
        detail: missing.length === 0 ? "all expected sources present" : `missing=${missing.join(",")}`,
        counts, expectSources: cfg.expectSources
      };
    }
  }
  checks.push(searchCheck);

  let pcCheck;
  if (pc.error) pcCheck = { check: "pc-off", status: "FAIL", detail: pc.error };
  else {
    const idleMin = (searchStart - pc.lastCheckinMs) / 60000;
    const off = idleMin >= cfg.pcIdleMin;
    pcCheck = {
      check: "pc-off", status: off ? "PASS" : "FAIL", idleMinutes: Number(idleMin.toFixed(1)),
      detail: off ? `PC idle ${idleMin.toFixed(1)} min >= ${cfg.pcIdleMin}` : `PC awake: idle ${idleMin.toFixed(1)} min < ${cfg.pcIdleMin}`
    };
  }
  checks.push(pcCheck);

  const allPass = checks.every((c) => c.status === "PASS");
  const report = {
    gate: "doors_gate", generatedAt: new Date().toISOString(), status: allPass ? "PASS" : "FAIL",
    checks: {
      agentReach: Object.fromEntries(checks.filter((c) => c.check.startsWith("agent-reach:")).map((c) => [c.check.slice(12), { status: c.status, detail: c.detail }])),
      search: searchCheck, pcOff: pcCheck
    }
  };
  const lines = checks.map((c) => `[PROOF] doors_gate check=${c.check} status=${c.status} ${JSON.stringify(c.detail)}${c.counts ? ` counts=${JSON.stringify(c.counts)}` : ""}`);
  return { exitCode: allPass ? 0 : 1, report, lines, redact };
}

async function main() {
  let cfg;
  try { cfg = parseArgs(process.argv.slice(2)); } catch (err) {
    if (!(err instanceof InputError)) throw err;
    console.error(`[PROOF] doors_gate status=REFUSED reason=${JSON.stringify(err.message)}`);
    process.exitCode = 2;
    return;
  }
  if (cfg.help) { process.stdout.write(USAGE); process.exitCode = 0; return; }
  const { exitCode, report, lines, redact } = await runGate(cfg);
  const json = redact(JSON.stringify(report, null, 2));
  if (cfg.out) {
    mkdirSync(dirname(resolve(cfg.out)), { recursive: true });
    writeFileSync(resolve(cfg.out), `${json}\n`);
  }
  console.log(json);
  for (const l of lines) console.log(redact(l));
  process.exitCode = exitCode;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error("Fatal error in doors gate"); process.exitCode = 1; });
}
