#!/usr/bin/env node
// B6 gate test: proof that the cloud agents finish work through the cloud worker, ideally while the PC is asleep.
//
// Usage:
//   PAPERCLIP_API_URL=... PAPERCLIP_API_KEY=... node vm/verification/cloud-cutover-gate.mjs \
//     --company-id <uuid> [--seats hermes-cloud,openclaw-cloud] [--project-id <uuid>] [--timeout-min 240] \
//     [--poll-sec 60] [--agent-ids hermes-cloud=<id>,...] [--sidecar-status-url <url>] [--pc-checkin-url <url>] \
//     [--out report.json] [--dry-run]
// Exit 0 = every check passed, 1 = a check failed, 2 = bad input.
//
// Board paths reused from the repo: GET /api/companies/:cid/agents (paperclip-lease-sidecar.mjs),
// POST /api/companies/:cid/issues (paperclip-spend-meter.mjs), GET /api/issues/:id and /api/issues/:id/comments
// (paperclip-sweeper.mjs), GET /api/issues/:id/runs and /api/heartbeat-runs/:id (paperclip-sweeper.mjs).
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_SEATS = ["hermes-cloud", "openclaw-cloud"];
const SIDECAR_MAX_AGE_MS = 5 * 60 * 1000;
const TERMINAL_BAD = new Set(["cancelled", "canceled", "failed"]);

class InputError extends Error {}

export function parseArgs(argv, env) {
  const f = { seats: DEFAULT_SEATS, timeoutMin: 240, pollSec: 60, dryRun: false };
  const valued = new Set(["seats", "company-id", "project-id", "timeout-min", "poll-sec", "agent-ids",
    "sidecar-status-url", "pc-checkin-url", "out"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") { f.dryRun = true; continue; }
    if (!a.startsWith("--") || !valued.has(a.slice(2))) throw new InputError(`unknown argument: ${a}`);
    const v = argv[++i];
    if (v === undefined) throw new InputError(`${a} needs a value`);
    const k = a.slice(2);
    if (k === "seats") f.seats = v.split(",").map((s) => s.trim()).filter(Boolean);
    else if (k === "company-id") f.companyId = v;
    else if (k === "project-id") f.projectId = v;
    else if (k === "timeout-min") f.timeoutMin = Number(v);
    else if (k === "poll-sec") f.pollSec = Number(v);
    else if (k === "agent-ids") f.agentIds = Object.fromEntries(v.split(",").map((p) => p.split("=").map((s) => s.trim())));
    else if (k === "sidecar-status-url") f.sidecarUrl = v;
    else if (k === "pc-checkin-url") f.pcUrl = v;
    else if (k === "out") f.out = v;
  }
  if (!f.companyId) throw new InputError("--company-id is required");
  if (!f.seats.length) throw new InputError("--seats is empty");
  for (const s of f.seats) if (!DEFAULT_SEATS.includes(s)) throw new InputError(`unknown seat: ${s}`);
  if (!(f.timeoutMin > 0)) throw new InputError("--timeout-min must be > 0");
  if (!(f.pollSec >= 0)) throw new InputError("--poll-sec must be >= 0");
  f.apiUrl = (env.PAPERCLIP_API_URL || "").replace(/\/+$/, "");
  f.apiKey = env.PAPERCLIP_API_KEY || "";
  f.workerToken = env.PAPERCLIP_WORKER_TOKEN || "";
  if (!f.apiUrl) throw new InputError("PAPERCLIP_API_URL is required");
  if (!f.apiKey) throw new InputError("PAPERCLIP_API_KEY is required");
  if (f.sidecarUrl && !f.workerToken) throw new InputError("--sidecar-status-url needs PAPERCLIP_WORKER_TOKEN");
  return f;
}

export function makeRedactor(secrets) {
  const list = secrets.filter((s) => s && s.length >= 4);
  return (text) => {
    let t = String(text);
    for (const s of list) t = t.split(s).join("[REDACTED]");
    return t.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toMs = (v) => {
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v; // seconds or milliseconds
  if (typeof v === "string" && v) { const n = Date.parse(v); return Number.isNaN(n) ? null : n; }
  return null;
};
const rows = (j, key) => (Array.isArray(j) ? j : Array.isArray(j?.[key]) ? j[key] : []);

// Origin marking. vm/worker/paperclip-cloud-worker.mjs stamps PC_TASK_ORIGIN (plus PC_TASK_VIA) into the child
// environment of every run it hands to an adapter (originForLease; a non-empty value means "cloud", and it fails
// closed to "hermes-cloud"). The board never receives that env directly, so the only place it can be read back is the
// run record: we look at the run's contextSnapshot.env / env / resultJson.env and top-level PC_TASK_ORIGIN, and as a
// last resort the issue's kvLabels['pc-task-origin']. If none carries a value containing "cloud", the check fails
// with "origin marking not observable"; we never infer it from the assignee.
export function originFromRun(run) {
  const holders = [run?.contextSnapshot?.env, run?.env, run?.resultJson?.env, run?.result?.env, run];
  for (const h of holders) {
    const v = h?.PC_TASK_ORIGIN;
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}
const isCloudOrigin = (o) => typeof o === "string" && /cloud/i.test(o);

export async function runGate(flags, { log = console.log, fetchFn = fetch, now = () => Date.now() } = {}) {
  const redact = makeRedactor([flags.apiKey, flags.workerToken]);
  const hdr = (token) => ({ authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" });
  async function call(method, url, body, token = flags.apiKey) {
    let res;
    try {
      res = await fetchFn(url, { method, headers: hdr(token), body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new Error(redact(`${method} ${url} failed: ${e.message}`));
    }
    const text = await res.text();
    if (!res.ok) throw new Error(redact(`${method} ${url} -> HTTP ${res.status}: ${text.slice(0, 300)}`));
    try { return text ? JSON.parse(text) : null; } catch { throw new Error(redact(`${method} ${url}: non-JSON response`)); }
  }
  const api = (p) => `${flags.apiUrl}${p}`;
  const cid = encodeURIComponent(flags.companyId);
  const report = { gate: "cloud_cutover_gate", startedAt: new Date(now()).toISOString(), seats: [], pass: false };
  const finish = () => report;

  // Agent ids: look up by name, else --agent-ids.
  let roster = [];
  try { roster = rows(await call("GET", api(`/api/companies/${cid}/agents`)), "agents"); }
  catch (e) { if (!flags.agentIds) { report.error = e.message; return finish(); } }
  const agentFor = (seat) => roster.find((a) => a?.name === seat || a?.slug === seat)?.id || flags.agentIds?.[seat];

  const probeStart = now();
  const probes = [];
  for (const seat of flags.seats) {
    const entry = { seat, pass: false, checks: {}, reasons: [] };
    report.seats.push(entry);
    const agentId = agentFor(seat);
    if (!agentId) { entry.reasons.push("agent not found"); continue; }
    const title = `[gate] cloud cutover probe ${seat} ${new Date(now()).toISOString()}`;
    try {
      const issue = await call("POST", api(`/api/companies/${cid}/issues`), {
        title, assigneeAgentId: agentId, status: "todo", ...(flags.projectId ? { projectId: flags.projectId } : {}),
        description: "Gate probe. Reply to this issue with a comment containing the exact text GATE-OK, then finish (mark done) this task. Do nothing else.",
      });
      entry.issueId = issue?.id;
      if (!entry.issueId) throw new Error("create returned no id");
      entry.createdAt = issue.createdAt || null;
      probes.push(entry);
    } catch (e) { entry.reasons.push(`create failed: ${redact(e.message)}`); }
  }

  const deadline = now() + flags.timeoutMin * 60 * 1000;
  const pending = new Set(probes);
  while (pending.size) {
    for (const e of [...pending]) {
      try {
        const issue = await call("GET", api(`/api/issues/${encodeURIComponent(e.issueId)}`));
        e.status = issue?.status;
        if (e.status === "done") { e.completedAtMs = toMs(issue.completedAt) ?? now(); e.issueLabels = issue.kvLabels; pending.delete(e); }
        else if (TERMINAL_BAD.has(e.status)) { e.reasons.push(`issue ended ${e.status}`); pending.delete(e); }
      } catch (err) { e.lastError = redact(err.message); }
    }
    if (!pending.size) break;
    if (now() >= deadline) {
      for (const e of pending) e.reasons.push(`timeout after ${flags.timeoutMin} min (status ${e.status ?? "unknown"}${e.lastError ? `; ${e.lastError}` : ""})`);
      break;
    }
    await sleep(Math.min(flags.pollSec * 1000, Math.max(0, deadline - now())) || 10);
  }

  for (const e of probes) {
    e.checks.done = e.status === "done";
    if (!e.checks.done) { if (!e.reasons.length) e.reasons.push(`not done (${e.status})`); continue; }
    try {
      const comments = rows(await call("GET", api(`/api/issues/${encodeURIComponent(e.issueId)}/comments`)), "comments");
      e.checks.gateOk = comments.some((c) => typeof c?.body === "string" && c.body.includes("GATE-OK"));
      if (!e.checks.gateOk) e.reasons.push("no comment contains GATE-OK");
    } catch (err) { e.checks.gateOk = false; e.reasons.push(`comments unreadable: ${redact(err.message)}`); }
    try {
      let runs = rows(await call("GET", api(`/api/issues/${encodeURIComponent(e.issueId)}/runs`)), "runs");
      let origin = runs.map(originFromRun).find(isCloudOrigin);
      if (!origin) { // list rows may be summaries; read the full record of each run
        for (const r of runs) {
          const id = r?.id || r?.runId;
          if (!id) continue;
          try { origin = originFromRun(await call("GET", api(`/api/heartbeat-runs/${encodeURIComponent(id)}`))); } catch { /* try next */ }
          if (isCloudOrigin(origin)) break;
        }
      }
      if (!isCloudOrigin(origin)) origin = isCloudOrigin(e.issueLabels?.["pc-task-origin"]) ? e.issueLabels["pc-task-origin"] : null;
      e.origin = origin;
      e.checks.origin = Boolean(origin);
      if (!origin) e.reasons.push("origin marking not observable");
    } catch (err) { e.checks.origin = false; e.reasons.push(`origin marking not observable (${redact(err.message)})`); }
    e.pass = e.checks.done && e.checks.gateOk && e.checks.origin;
  }

  if (flags.sidecarUrl) {
    const s = { pass: false };
    try {
      const j = await call("GET", flags.sidecarUrl, null, flags.workerToken);
      const at = toMs(j?.lastPoll?.cloud?.at);
      s.lastPollCloudAt = at ? new Date(at).toISOString() : null;
      if (at == null) s.reason = "lastPoll.cloud missing";
      else if (now() - at > SIDECAR_MAX_AGE_MS) s.reason = "lastPoll.cloud older than 5 minutes";
      else s.pass = true;
    } catch (err) { s.reason = redact(err.message); }
    report.sidecar = s;
  }

  if (flags.pcUrl) {
    let checkin = null;
    try {
      const j = await call("GET", flags.pcUrl);
      checkin = toMs(j?.lastSeen ?? j?.last_checkin_at ?? j?.lastCheckinAt);
    } catch (err) { report.pcError = redact(err.message); }
    const starts = [probeStart, ...probes.map((p) => toMs(p.createdAt)).filter((v) => v != null)];
    const completions = report.seats.map((s) => s.completedAtMs);
    report.pcLastCheckin = checkin ? new Date(checkin).toISOString() : null;
    report.pcAsleepProof = checkin != null && checkin < Math.min(...starts) &&
      completions.length > 0 && completions.every((c) => c != null && checkin < c);
  }

  for (const s of report.seats) { s.completedAt = s.completedAtMs ? new Date(s.completedAtMs).toISOString() : null; delete s.completedAtMs; delete s.issueLabels; delete s.lastError; }
  report.pass = report.seats.length > 0 && report.seats.every((s) => s.pass) &&
    (!flags.sidecarUrl || report.sidecar.pass) && (!flags.pcUrl || report.pcAsleepProof === true) && !report.error;
  report.finishedAt = new Date(now()).toISOString();
  return finish();
}

export function proofLines(report) {
  return report.seats.map((s) =>
    `[PROOF] cloud_cutover_gate seat=${s.seat} status=${s.pass ? "PASS" : "FAIL"} issue=${s.issueId ?? "none"}` +
    ` done=${Boolean(s.checks.done)} gateOk=${Boolean(s.checks.gateOk)} origin=${s.origin ?? "none"}` +
    (s.reasons.length ? ` reason="${s.reasons.join("; ").replace(/"/g, "'")}"` : ""));
}

async function main() {
  let flags;
  try { flags = parseArgs(process.argv.slice(2), process.env); }
  catch (e) { console.error(`input error: ${e.message}`); process.exit(2); }
  const redact = makeRedactor([flags.apiKey, flags.workerToken]);
  if (flags.dryRun) {
    console.log(JSON.stringify({ dryRun: true, apiUrl: flags.apiUrl, companyId: flags.companyId, seats: flags.seats,
      timeoutMin: flags.timeoutMin, pollSec: flags.pollSec, sidecar: Boolean(flags.sidecarUrl), pcCheckin: Boolean(flags.pcUrl),
      plan: ["look up agents", ...flags.seats.map((s) => `create probe issue for ${s}`), "poll until done/timeout",
        "check done + GATE-OK comment + cloud origin marking", ...(flags.sidecarUrl ? ["check sidecar lastPoll.cloud"] : []),
        ...(flags.pcUrl ? ["check PC asleep proof"] : [])] }, null, 2));
    return;
  }
  let report;
  try { report = await runGate(flags); }
  catch (e) { report = { gate: "cloud_cutover_gate", pass: false, seats: [], error: redact(e.message) }; }
  const out = redact(JSON.stringify(report, null, 2));
  console.log(out);
  for (const l of proofLines(report)) console.log(redact(l));
  if (flags.out) writeFileSync(flags.out, out + "\n");
  process.exit(report.pass ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main();
