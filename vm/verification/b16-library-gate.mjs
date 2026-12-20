#!/usr/bin/env node
// B16 L1 gate (JOSA-1325): read-only checks for library, search and saving.
// Reuses doors-gate / mcp-portal-proof helpers; no second copy of the MCP client or source counting.
// Endpoint, tool names, canaries and tokens come from env NAMES (see USAGE). Output is only
// check ids, PASS/FAIL/PENDING, source names and counts. Result text is parsed in memory and dropped.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { countBySource, mcpSession, resultData } from "./doors-gate.mjs";
import { createRedactor } from "./mcp-portal-proof.mjs";

const USAGE = `Usage: node vm/verification/b16-library-gate.mjs [--json] [--dry-run] [--only <check-id>[,<check-id>...]]
  --only runs just the named checks (ids: search-reach, work-attachment-privacy, library-daily-test, save-round-trip);
  the other checks are not run and need no env. An unknown id exits 2.
Env (names only): B16_SEARCH_URL, B16_GATEWAY_TOKEN (gateway bearer key; preferred, the gateway's tool
  routes take only bearer/OAuth) or the older GATEWAY_CF_ACCESS_CLIENT_ID + GATEWAY_CF_ACCESS_CLIENT_SECRET pair,
  B16_CANARY_TITLE, B16_ATTACH_CANARY_NAME, B16_LIBRARY_TITLE,
  B16_SEARCH_TOOL (search_everywhere), B16_LIBRARY_TOOL (library_search), B16_MEMORY_TOOL (memory_search),
  B16_SAVE_ENTRY_TOOL (unset = save round trip is expected-pending), B16_TIMEOUT_MS (15000)
Exit: 0 no FAIL (PENDING allowed), 1 any FAIL, 2 bad input.
`;
export const REQUIRED_SOURCES = ["library", "drive", "notion", "mail"];
const CHECKS = ["search-reach", "work-attachment-privacy", "library-daily-test", "save-round-trip"];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function loadConfig(env) {
  return {
    url: env.B16_SEARCH_URL, token: env.B16_GATEWAY_TOKEN, id: env.GATEWAY_CF_ACCESS_CLIENT_ID, secret: env.GATEWAY_CF_ACCESS_CLIENT_SECRET,
    canary: env.B16_CANARY_TITLE, attach: env.B16_ATTACH_CANARY_NAME, libraryTitle: env.B16_LIBRARY_TITLE,
    searchTool: env.B16_SEARCH_TOOL || "search_everywhere", libraryTool: env.B16_LIBRARY_TOOL || "library_search",
    memoryTool: env.B16_MEMORY_TOOL || "memory_search", saveTool: env.B16_SAVE_ENTRY_TOOL || "",
    timeoutMs: Number(env.B16_TIMEOUT_MS) > 0 ? Number(env.B16_TIMEOUT_MS) : 15000
  };
}

async function query(cfg, redact, tool, q) {
  const r = await mcpSession({
    url: cfg.url, headers: authHeaders(cfg),
    tool, toolArgs: { query: q }, timeoutMs: cfg.timeoutMs, redact, wantList: false
  });
  if (!r.ok) return { error: `${r.stage} failed${r.httpStatus ? ` (HTTP ${r.httpStatus})` : ""}` };
  const data = resultData(r.result);
  return data === null ? { error: "unparseable response" } : { data };
}

const fail = (check, detail, extra = {}) => ({ check, status: "FAIL", detail, ...extra });
const missingConfig = (cfg, names) => names.filter(([, v]) => !v).map(([n]) => n);
// A bearer key wins; otherwise the Cloudflare Access pair (both halves) is used.
export function authHeaders(cfg) {
  if (cfg.token) return { Authorization: `Bearer ${cfg.token}` };
  return { "CF-Access-Client-Id": cfg.id, "CF-Access-Client-Secret": cfg.secret };
}
const AUTH_NAME = "B16_GATEWAY_TOKEN (or GATEWAY_CF_ACCESS_CLIENT_ID+GATEWAY_CF_ACCESS_CLIENT_SECRET)";
const authOk = (cfg) => Boolean(cfg.token || (cfg.id && cfg.secret));

// Reusable by B15: one query for a canary title must reach every required source.
export async function searchReach(cfg, redact) {
  const miss = missingConfig(cfg, [["B16_SEARCH_URL", cfg.url], [AUTH_NAME, authOk(cfg)], ["B16_CANARY_TITLE", cfg.canary]]);
  if (miss.length) return fail("search-reach", `missing env: ${miss.join(",")}`);
  const r = await query(cfg, redact, cfg.searchTool, cfg.canary);
  if (r.error) return fail("search-reach", r.error);
  const counts = countBySource(r.data);
  const missing = REQUIRED_SOURCES.filter((s) => !(counts[s] > 0));
  return { check: "search-reach", status: missing.length ? "FAIL" : "PASS", detail: missing.length ? `missing=${missing.join(",")}` : "all sources present", counts };
}

// Counts every hit regardless of any `source` field. Returns null when the shape is unrecognised,
// so the caller can fail closed instead of reading "no source" as "no hit".
const NESTED = ["results", "items", "hits"];
const GROUPED = ["results", "sources", "groups", "by_source", "grouped"];
export function countAllHits(data) {
  const nestedOf = (o) => NESTED.map((k) => o[k]).find(Array.isArray);
  if (Array.isArray(data)) {
    return data.reduce((n, item) => n + (isObj(item) && nestedOf(item) ? nestedOf(item).length : 1), 0);
  }
  if (!isObj(data)) return null;
  const list = nestedOf(data);
  if (list) return countAllHits(list);
  const group = GROUPED.map((k) => data[k]).find(isObj);
  if (!group) return null;
  let n = 0;
  for (const val of Object.values(group)) {
    if (Array.isArray(val)) n += val.length;
    else if (isObj(val) && nestedOf(val)) n += nestedOf(val).length;
    else return null;
  }
  return n;
}

async function attachmentPrivacy(cfg, redact) {
  const miss = missingConfig(cfg, [["B16_SEARCH_URL", cfg.url], [AUTH_NAME, authOk(cfg)], ["B16_ATTACH_CANARY_NAME", cfg.attach]]);
  if (miss.length) return fail("work-attachment-privacy", `missing env: ${miss.join(",")}`);
  const leaks = {};
  for (const [label, tool] of [["search", cfg.searchTool], ["library_search", cfg.libraryTool], ["memory_search", cfg.memoryTool]]) {
    const r = await query(cfg, redact, tool, cfg.attach);
    if (r.error) return fail("work-attachment-privacy", `${label}: ${r.error}`);
    const n = countAllHits(r.data);
    if (n === null) return fail("work-attachment-privacy", `${label}: unrecognised response shape`);
    if (n > 0) leaks[label] = n;
  }
  const leaked = Object.keys(leaks);
  return { check: "work-attachment-privacy", status: leaked.length ? "FAIL" : "PASS", detail: leaked.length ? `leak in ${leaked.join(",")}` : "no hits from search, library_search, memory_search", counts: leaks };
}

async function libraryDaily(cfg, redact) {
  const miss = missingConfig(cfg, [["B16_SEARCH_URL", cfg.url], [AUTH_NAME, authOk(cfg)], ["B16_LIBRARY_TITLE", cfg.libraryTitle]]);
  if (miss.length) return fail("library-daily-test", `missing env: ${miss.join(",")}`);
  const r = await query(cfg, redact, cfg.libraryTool, cfg.libraryTitle);
  if (r.error) return fail("library-daily-test", r.error);
  const items = [r.data?.results, r.data?.items, r.data?.hits, r.data].find(Array.isArray) ?? [];
  const want = cfg.libraryTitle.trim().toLowerCase();
  const rank = items.slice(0, 5).findIndex((i) => isObj(i) && typeof i.title === "string" && i.title.trim().toLowerCase() === want);
  return { check: "library-daily-test", status: rank >= 0 ? "PASS" : "FAIL", detail: rank >= 0 ? `found at rank ${rank + 1} of top 5` : "not in top 5", total: items.length };
}

function saveRoundTrip(cfg) {
  if (!cfg.saveTool) return { check: "save-round-trip", status: "PENDING", detail: "expected-pending: L3 not built" };
  return fail("save-round-trip", "save entry point configured but read-only round-trip verification is not implemented");
}

export async function runGate(cfg, { dryRun = false, only = null } = {}) {
  const selected = only ? CHECKS.filter((c) => only.includes(c)) : CHECKS;
  if (dryRun) {
    const checks = selected.map((check) => ({ check, status: "DRY-RUN", detail: "no request made" }));
    return { exitCode: 0, report: { gate: "b16_library_gate", dryRun: true, status: "DRY-RUN", checks } };
  }
  const redact = createRedactor([cfg.token, cfg.id, cfg.secret].filter(Boolean));
  const runners = {
    "search-reach": () => searchReach(cfg, redact),
    "work-attachment-privacy": () => attachmentPrivacy(cfg, redact),
    "library-daily-test": () => libraryDaily(cfg, redact),
    "save-round-trip": () => saveRoundTrip(cfg)
  };
  const checks = [];
  for (const id of selected) checks.push(await runners[id]());
  const bad = checks.some((c) => c.status === "FAIL");
  return { exitCode: bad ? 1 : 0, report: { gate: "b16_library_gate", dryRun: false, status: bad ? "FAIL" : "PASS", checks } };
}

async function main() {
  const argv = process.argv.slice(2);
  let only = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--only") {
      const v = argv[++i];
      only = (v ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!only.length || only.some((x) => !CHECKS.includes(x))) { console.error(`[PROOF] b16_library_gate status=REFUSED reason="unknown check id"`); process.exit(2); }
    } else rest.push(argv[i]);
  }
  const flags = new Set(rest);
  const unknown = [...flags].filter((f) => !["--json", "--dry-run", "--help"].includes(f));
  if (unknown.length) { console.error(`[PROOF] b16_library_gate status=REFUSED reason="unknown flag"`); process.exit(2); }
  if (flags.has("--help")) { process.stdout.write(USAGE); process.exit(0); }
  const { exitCode, report } = await runGate(loadConfig(process.env), { dryRun: flags.has("--dry-run"), only });
  if (flags.has("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    for (const c of report.checks) console.log(`[PROOF] b16_library_gate check=${c.check} status=${c.status} ${JSON.stringify(c.detail)}${c.counts ? ` counts=${JSON.stringify(c.counts)}` : ""}`);
    console.log(`[PROOF] b16_library_gate status=${report.status}`);
  }
  // Set the code and let Node exit on its own once sockets close: a forced exit while network handles are still
  // closing trips a libuv assertion on some Windows Node 24 builds.
  process.exitCode = exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error("Fatal error in b16 library gate"); process.exitCode = 1; });
}
