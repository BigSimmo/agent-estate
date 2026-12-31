#!/usr/bin/env node
// B6 gate test: proof that the cloud agents finish work through the cloud worker, ideally while the PC is asleep.
//
// Usage:
//   PAPERCLIP_API_URL=... PAPERCLIP_API_KEY=... [PAPERCLIP_WORKER_TOKEN=...] [PAPERCLIP_PC_CHECKIN_TOKEN=...] \
//   node vm/verification/cloud-cutover-gate.mjs \
//     --company-id <uuid> [--seats hermes-cloud,openclaw-cloud] [--project-id <uuid>] [--timeout-min 240] \
//     [--poll-sec 60] [--agent-ids hermes-cloud=<id>,...] [--sidecar-status-url <loopback url>] [--worker-telemetry-file /var/log/paperclip-worker/bridge-telemetry.jsonl] \
//     [--pc-checkin-url <url>] [--min-duration-min 240] [--probe-interval-min 60] [--sidecar-max-age-sec 120] \
//     [--http-timeout-sec 15] [--out report.json] [--dry-run]
// Exit 0 = every check passed, 1 = a check failed, 2 = bad input.
//
// Soak mode (--min-duration-min N): the gate cannot PASS before N minutes of wall time. The full probe set is re-run
// every --probe-interval-min (<= 60) and once more at the end, and on EVERY poll the sidecar must report
// pcClaimsCloudAgents === false and a fresh cloud lastPoll entry. Any miss aborts the run at once with exit 1.
// Tokens: the board key goes only to PAPERCLIP_API_URL, the worker token (PAPERCLIP_WORKER_TOKEN) only to the loopback
// sidecar, and the hub check-in token (PAPERCLIP_PC_CHECKIN_TOKEN) only to --pc-checkin-url. None is ever printed.
//
// Board paths reused from the repo: GET /api/companies/:cid/agents (paperclip-lease-sidecar.mjs),
// POST /api/companies/:cid/issues (paperclip-spend-meter.mjs), GET /api/issues/:id and /api/issues/:id/comments
// (paperclip-sweeper.mjs), GET /api/issues/:id/runs and /api/heartbeat-runs/:id (paperclip-sweeper.mjs).
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_SEATS = ["hermes-cloud", "openclaw-cloud"];
const DEFAULT_SIDECAR_MAX_AGE_SEC = 120;
const DEFAULT_HTTP_TIMEOUT_SEC = 15;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const TERMINAL_BAD = new Set(["cancelled", "canceled", "failed"]);

class InputError extends Error {}

export function parseArgs(argv, env) {
  const f = { seats: DEFAULT_SEATS, timeoutMin: 240, pollSec: 60, dryRun: false, minDurationMin: 0,
    probeIntervalMin: 60, sidecarMaxAgeSec: DEFAULT_SIDECAR_MAX_AGE_SEC, httpTimeoutSec: DEFAULT_HTTP_TIMEOUT_SEC };
  const valued = new Set(["seats", "company-id", "project-id", "timeout-min", "poll-sec", "agent-ids",
    "sidecar-status-url", "worker-telemetry-file", "pc-checkin-url", "out", "min-duration-min", "probe-interval-min", "sidecar-max-age-sec",
    "http-timeout-sec"]);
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
    else if (k === "worker-telemetry-file") f.telemetryFile = v;
    else if (k === "pc-checkin-url") f.pcUrl = v;
    else if (k === "out") f.out = v;
    else if (k === "min-duration-min") f.minDurationMin = Number(v);
    else if (k === "probe-interval-min") f.probeIntervalMin = Number(v);
    else if (k === "sidecar-max-age-sec") f.sidecarMaxAgeSec = Number(v);
    else if (k === "http-timeout-sec") f.httpTimeoutSec = Number(v);
  }
  if (!f.companyId) throw new InputError("--company-id is required");
  if (!f.seats.length) throw new InputError("--seats is empty");
  for (const s of f.seats) if (!DEFAULT_SEATS.includes(s)) throw new InputError(`unknown seat: ${s}`);
  if (!(f.timeoutMin > 0)) throw new InputError("--timeout-min must be > 0");
  if (!(f.pollSec > 0)) throw new InputError("--poll-sec must be > 0");
  if (!(f.minDurationMin >= 0)) throw new InputError("--min-duration-min must be >= 0");
  if (!(f.probeIntervalMin > 0 && f.probeIntervalMin <= 60)) throw new InputError("--probe-interval-min must be > 0 and <= 60");
  if (!(f.sidecarMaxAgeSec > 0)) throw new InputError("--sidecar-max-age-sec must be > 0");
  if (!(f.httpTimeoutSec > 0)) throw new InputError("--http-timeout-sec must be > 0");
  if (f.sidecarUrl) assertLoopbackUrl(f.sidecarUrl, "--sidecar-status-url");
  if (f.telemetryFile && !f.sidecarUrl) throw new InputError("--worker-telemetry-file needs --sidecar-status-url");
  if (f.minDurationMin > 0 && !f.sidecarUrl) throw new InputError("--min-duration-min needs --sidecar-status-url (per-poll sidecar checks)");
  f.apiUrl = (env.PAPERCLIP_API_URL || "").replace(/\/+$/, "");
  f.apiKey = env.PAPERCLIP_API_KEY || "";
  f.workerToken = env.PAPERCLIP_WORKER_TOKEN || "";
  f.pcCheckinToken = env.PAPERCLIP_PC_CHECKIN_TOKEN || "";
  if (!f.apiUrl) throw new InputError("PAPERCLIP_API_URL is required");
  if (!f.apiKey) throw new InputError("PAPERCLIP_API_KEY is required");
  if (f.sidecarUrl && !f.workerToken) throw new InputError("--sidecar-status-url needs PAPERCLIP_WORKER_TOKEN (set it in the environment)");
  if (f.pcUrl && !f.pcCheckinToken) throw new InputError("--pc-checkin-url needs PAPERCLIP_PC_CHECKIN_TOKEN (a hub token separate from the board key and worker token)");
  if (f.pcUrl && [f.apiKey, f.workerToken].includes(f.pcCheckinToken)) throw new InputError("PAPERCLIP_PC_CHECKIN_TOKEN must differ from the board key and worker token");
  return f;
}

export function assertLoopbackUrl(raw, label) {
  let u;
  try { u = new URL(raw); } catch { throw new InputError(`${label} is not a valid URL`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new InputError(`${label} must be http(s)`);
  if (!LOOPBACK_HOSTS.has(u.hostname)) throw new InputError(`${label} must be loopback only (127.0.0.1, ::1 or localhost), got host ${u.hostname}`);
  if (u.username || u.password) throw new InputError(`${label} must not contain credentials`);
}

export function makeRedactor(secrets) {
  const list = secrets.filter((s) => s && s.length >= 4);
  return (text) => {
    let t = String(text);
    for (const s of list) t = t.split(s).join("[REDACTED]");
    return t.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
  };
}

// Abortable sleep: resolves early (never rejects) when the signal aborts, and never leaves a live timer behind.
const realSleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener("abort", done); resolve(); }
  signal?.addEventListener("abort", done, { once: true });
});
class GateAbort extends Error {}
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
// NOTE (JOSA-1258): PC_TASK_ORIGIN says who ASKED for the run (agent-made work is marked "hermes-cloud" on the PC
// worker too), not WHERE it ran. Where it ran comes from the sidecar instead: with --sidecar-status-url every poll
// requires pcClaimsCloudAgents === false (so the PC profile cannot claim cloud seats), and any lease seen on a probe
// issue must have workerProfile 'cloud' (a missing profile counts as PC, as in the sidecar); otherwise it fails.
// The VM cloud worker's own run log (bridge-telemetry.jsonl, written only by adapters the cloud worker runs on the
// VM). A probe counts if a line names its identifier, the same seat as worker, a good outcome, and a time no earlier
// than the probe's creation. Unreadable file or no such line -> false (fail closed).
const TELEMETRY_OK = new Set(["ok", "result_received"]);
// Strict UTC ISO time (as Paperclip and the worker write it): impossible dates (2026-02-30), numbers, overflow -> null.
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;
export function strictIsoMs(v) {
  if (typeof v !== "string") return null;
  const m = ISO_UTC.exec(v);
  if (!m) return null;
  const n = Date.parse(v);
  if (!Number.isFinite(n)) return null;
  const d = new Date(n);
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() + 1 !== +m[2] || d.getUTCDate() !== +m[3] ||
    d.getUTCHours() !== +m[4] || d.getUTCMinutes() !== +m[5] || d.getUTCSeconds() !== +m[6]) return null;
  return n;
}
export function cloudTelemetryMatch(text, { identifier, seat, createdAt }) {
  if (typeof text !== "string" || !identifier || !seat) return false;
  const since = strictIsoMs(createdAt);
  if (since == null) return false; // no probe creation time, no way to tie a log line to this probe
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r?.issue !== identifier || r?.worker !== seat || !TELEMETRY_OK.has(r?.outcome)) continue;
    const at = strictIsoMs(r?.ts);
    if (at == null || at < since) continue;
    return true;
  }
  return false;
}

export function originFromRun(run) {
  const holders = [run?.contextSnapshot?.env, run?.env, run?.resultJson?.env, run?.result?.env, run];
  for (const h of holders) {
    const v = h?.PC_TASK_ORIGIN;
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}
const isCloudOrigin = (o) => typeof o === "string" && /cloud/i.test(o);

export function cloudLastPoll(status) {
  // Only the cloud worker's own polls count: 'cloud:cloud' (cloud profile, cloud lane) or bare 'cloud'.
  // A PC worker polling its cloud lane is keyed 'pc:cloud' and must not count. Freshest wins.
  const lp = status?.lastPoll;
  if (!lp || typeof lp !== "object") return null;
  let best = null;
  for (const [k, v] of Object.entries(lp)) {
    if (k !== "cloud" && k !== "cloud:cloud") continue;
    const at = toMs(v?.at);
    if (at != null && (best == null || at > best)) best = at;
  }
  return best;
}

export function cloudLeaseHeartbeat(status, seats) {
  const leases = Array.isArray(status?.activeLeases) ? status.activeLeases : [];
  let best = null;
  for (const l of leases) {
    if (!seats.includes(l?.agentSlug)) continue;
    const at = toMs(l?.lastHeartbeatAt);
    if (at != null && (best == null || at > best)) best = at;
  }
  return best;
}

// The adapters close a task only on a [PROOF] line, and this must read as one step: the proof validator takes
// ", then" (or numbered lines) as several steps and refuses a single proof line, so the probe ends "blocked".
export const PROBE_DESCRIPTION =
  "Cutover gate probe: a routing check that changes nothing. Run the read-only command `date -u` once in your own shell. " +
  "Your reply is the whole deliverable: the time it printed and the exact text GATE-OK. " +
  "Paperclip's wrapper posts your reply and sets the task status, so post no comment and make no change to this task yourself. " +
  "If the command exited 0, end the reply with this line on its own:\n" +
  "[PROOF] command=\"date -u\" exit_code=0 scope=assignment\n" +
  "If it did not run, say so and leave that line out.";

export async function runGate(flags, { log = console.log, fetchFn = fetch, now = () => Date.now(), sleepFn = realSleep, onReport = () => {}, stopSignal } = {}) {
  const redact = makeRedactor([flags.apiKey, flags.workerToken, flags.pcCheckinToken]);
  const life = new AbortController(); // aborted on every exit path so no request or timer outlives the gate
  const signal = stopSignal ? AbortSignal.any([life.signal, stopSignal]) : life.signal;
  const httpMs = (flags.httpTimeoutSec ?? DEFAULT_HTTP_TIMEOUT_SEC) * 1000;
  const maxAgeMs = (flags.sidecarMaxAgeSec ?? DEFAULT_SIDECAR_MAX_AGE_SEC) * 1000;
  const minMs = (flags.minDurationMin ?? 0) * 60 * 1000;
  const intervalMs = (flags.probeIntervalMin ?? 60) * 60 * 1000;
  const sleep = async (ms) => {
    await sleepFn(ms, signal);
    if (signal.aborted) throw new GateAbort("aborted");
  };
  const hdr = (token) => ({ authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" });
  async function call(method, url, body, token = flags.apiKey) {
    let res;
    try {
      res = await fetchFn(url, {
        method, headers: hdr(token), body: body ? JSON.stringify(body) : undefined, redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(httpMs), signal]),
      });
    } catch (e) {
      const why = e?.name === "TimeoutError" ? `timed out after ${httpMs / 1000}s` : e?.name === "AbortError" ? "aborted" : e.message;
      throw new Error(redact(`${method} ${url} failed: ${why}`));
    }
    let text;
    try { text = await res.text(); } catch (e) { throw new Error(redact(`${method} ${url} failed reading body: ${e?.name === "TimeoutError" ? "timeout" : e.message}`)); }
    if (!res.ok) throw new Error(redact(`${method} ${url} -> HTTP ${res.status}: ${text.slice(0, 300)}`));
    try { return text ? JSON.parse(text) : null; } catch { throw new Error(redact(`${method} ${url}: non-JSON response`)); }
  }
  const api = (p) => `${flags.apiUrl}${p}`;
  const cid = encodeURIComponent(flags.companyId);
  const start = now();
  const report = { gate: "cloud_cutover_gate", startedAt: new Date(start).toISOString(), seats: [], pass: false, rounds: 0 };
  onReport(report); // lets main() write a partial report if the process is stopped by a signal
  if (flags.sidecarUrl) report.sidecar = { pass: false, checks: 0 };
  let watchedProbes = new Set();
  try {
    return await body();
  } catch (e) {
    if (!(e instanceof GateAbort)) report.error = redact(e.message);
    else report.abortReason = e.message;
    for (const s of report.seats) if (!s.pass && !s.reasons.length) s.reasons.push(`aborted: ${e.message}`);
    return await finalize();
  } finally {
    life.abort(); // cancel unfinished probes/requests and wake any sleeper
  }

  // One sidecar observation. Any miss throws GateAbort so the whole run fails at once.
  async function checkSidecar() {
    if (!flags.sidecarUrl) return;
    const s = report.sidecar;
    s.checks++;
    let j;
    try { j = await call("GET", flags.sidecarUrl, null, flags.workerToken); }
    catch (err) { s.reason = redact(err.message); throw new GateAbort(`sidecar unreachable: ${s.reason}`); }
    for (const e of watchedProbes) {
      // Every lease on the probe counts: one cloud lease must not hide a PC lease listed after it.
      for (const lease of (Array.isArray(j?.activeLeases) ? j.activeLeases : []).filter((l) => l?.issueId === e.issueId)) {
        // The sidecar counts a lease with no recorded profile as a PC lease; so does the gate ("legacy").
        const prof = lease.workerProfile || "legacy";
        e.leaseProfiles = [...new Set([...(e.leaseProfiles || []), prof])];
        if (prof !== "cloud") e.ranOnPc = true;
      }
    }
    const at = cloudLastPoll(j);
    s.lastPollCloudAt = at ? new Date(at).toISOString() : null;
    s.pcClaimsCloudAgents = j?.pcClaimsCloudAgents;
    let reason = null;
    if (j?.ok !== true) reason = "sidecar status not ok";
    else if (j.pcClaimsCloudAgents !== false) reason = `pcClaimsCloudAgents is ${JSON.stringify(j.pcClaimsCloudAgents)}, expected false`;
    else {
      // A busy cloud worker stops polling while every slot runs a task, so a fresh heartbeat on a
      // cloud seat's lease also proves it is alive (only the cloud worker holds those once flipped).
      const beat = cloudLeaseHeartbeat(j, flags.seats);
      s.cloudLeaseHeartbeatAt = beat ? new Date(beat).toISOString() : null;
      const fresh = (t) => t != null && now() - t <= maxAgeMs;
      if (!fresh(at) && !fresh(beat)) reason = at == null && beat == null
        ? "cloud lastPoll missing and no cloud-seat lease heartbeat"
        : `cloud lastPoll older than ${maxAgeMs / 1000}s and no fresh cloud-seat lease heartbeat`;
    }
    if (reason) { s.reason = reason; throw new GateAbort(reason); }
  }

  async function runRound(round) {
    const roundSeats = [];
    const probes = [];
    for (const seat of flags.seats) {
      const entry = { seat, round, pass: false, checks: {}, reasons: [] };
      report.seats.push(entry);
      roundSeats.push(entry);
      const agentId = agentFor(seat);
      if (!agentId) { entry.reasons.push("agent not found"); continue; }
      const title = `[gate] cloud cutover probe ${seat} ${new Date(now()).toISOString()}`;
      try {
        const issue = await call("POST", api(`/api/companies/${cid}/issues`), {
          title, assigneeAgentId: agentId, status: "todo", ...(flags.projectId ? { projectId: flags.projectId } : {}),
          description: PROBE_DESCRIPTION,
        });
        entry.issueId = issue?.id;
        if (!entry.issueId) throw new Error("create returned no id");
        entry.createdAt = issue.createdAt || null;
        entry.identifier = typeof issue.identifier === "string" ? issue.identifier : null;
        probes.push(entry);
      } catch (e) { entry.reasons.push(`create failed: ${redact(e.message)}`); }
    }

    const deadline = now() + flags.timeoutMin * 60 * 1000;
    const pending = new Set(probes);
    // Every probe of the round stays watched until the round is judged: a PC lease seen on a probe after the board
    // shows it done still disqualifies it (Codex review on PR 326).
    watchedProbes = new Set(probes);
    while (pending.size) {
      await checkSidecar();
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
      } catch (err) { e.origin = null; e.originError = redact(err.message); }
      // Location (see the JOSA-1258 note above originFromRun): the guard is pcClaimsCloudAgents === false on every
      // poll; on top of that a probe seen leased to a non-cloud profile fails. A fast probe may finish between polls,
      // so not seeing its lease is "not disproven", reported separately as locationObserved.
      e.checks.location = flags.sidecarUrl ? !e.ranOnPc : null;
      e.checks.locationObserved = Boolean(e.leaseProfiles?.includes("cloud"));
      if (e.ranOnPc) e.reasons.push("probe was leased to the PC worker profile");
      // Cloud evidence. Paperclip 2026.1207.0 never stores the worker's child env, so on the live board the origin
      // marking is absent (B6 gate run 21 Dec 02:30 AWST: both probes ran on the cloud yet failed only here). The
      // sidecar's own record is the stronger proof: with --sidecar-status-url, a lease on the probe seen with
      // workerProfile 'cloud' and none on any other profile, on top of pcClaimsCloudAgents === false on every poll,
      // shows where the run happened. Without the sidecar, or if the lease was never seen, a cloud origin marking is
      // still required; neither is ever inferred from the assignee.
      // A fast probe can finish between sidecar polls (hermes-cloud took ~12 s on 21 Dec), so when no lease was seen,
      // --worker-telemetry-file lets the VM cloud worker's own run log stand in, still only with the sidecar guard on.
      const sidecarCloud = Boolean(flags.sidecarUrl) && e.checks.locationObserved && !e.ranOnPc;
      let telemetryCloud = false;
      if (!e.origin && !sidecarCloud && flags.telemetryFile && flags.sidecarUrl && !e.ranOnPc) {
        // The adapter writes its log line after it marks the issue done (and after a completion readback), so a
        // missing line is retried until the probe deadline before it counts as a fail.
        // The sidecar is re-checked on every retry and once more before the log is accepted, so a PC claim (or a
        // stale cloud poll) that appears while waiting still aborts the gate (Hermes Cloud review JOSA-1501).
        for (;;) {
          await checkSidecar();
          if (now() > deadline) break; // a line that only appears after the deadline never counts
          try { telemetryCloud = cloudTelemetryMatch(readFileSync(flags.telemetryFile, "utf8"), e); e.telemetryError = undefined; }
          catch (err) { e.telemetryError = redact(err.message); }
          if (telemetryCloud || now() >= deadline) break;
          await sleep(Math.min(5000, Math.max(0, deadline - now())) || 10);
        }
        if (telemetryCloud) {
          await checkSidecar();
          if (e.ranOnPc || now() > deadline) telemetryCloud = false;
          if (!telemetryCloud && !e.ranOnPc) e.telemetryError = "worker log line found only at or after the probe deadline";
        }
      }
      e.checks.origin = Boolean(e.origin) || sidecarCloud || telemetryCloud;
      e.originSource = e.origin ? "marking" : sidecarCloud ? "sidecar-lease" : telemetryCloud ? "cloud-worker-log" : null;
      if (!e.checks.origin) {
        e.reasons.push(`origin marking not observable${e.originError ? ` (${e.originError})` : ""}` +
          (flags.sidecarUrl ? " and no cloud lease seen on the probe" : "") +
          (flags.telemetryFile ? ` and no matching cloud worker log line${e.telemetryError ? ` (${e.telemetryError})` : ""}` : ""));
      }
      e.pass = e.checks.done && e.checks.gateOk && e.checks.origin && e.checks.location !== false;
    }
    // One last sidecar look with every probe still watched: any non-cloud lease seen at any point fails its probe.
    if (flags.sidecarUrl && probes.length) {
      await checkSidecar();
      for (const e of probes) {
        if (e.ranOnPc && e.pass) { e.pass = false; e.checks.location = false; e.reasons.push("probe was leased to the PC worker profile"); }
      }
    }
    for (const e of roundSeats) if (!e.pass && !e.reasons.length) e.reasons.push("probe did not pass");
    report.rounds = round;
    return roundSeats;
  }

  // Agent ids: look up by name, else --agent-ids.
  var roster, agentFor, probeStart;
  async function body() {
    roster = [];
    try { roster = rows(await call("GET", api(`/api/companies/${cid}/agents`)), "agents"); }
    catch (e) { if (!flags.agentIds) { report.error = e.message; return finalize(); } }
    agentFor = (seat) => roster.find((a) => a?.name === seat || a?.slug === seat)?.id || flags.agentIds?.[seat];
    probeStart = now();

    await checkSidecar();
    const minEnd = start + minMs;
    let round = 0;
    for (;;) {
      round++;
      const startedAt = now();
      const res = await runRound(round);
      if (!res.every((e) => e.pass) || startedAt >= minEnd) break; // a failing round ends the soak at once
      // Idle (polling the sidecar every poll) until the next hourly round, or until the minimum duration is reached.
      const nextAt = Math.min(startedAt + intervalMs, minEnd);
      while (now() < nextAt) {
        await sleep(Math.max(10, Math.min(flags.pollSec * 1000, nextAt - now())));
        await checkSidecar();
      }
    }
    return finalize();
  }

  async function finalize() {
    if (stopSignal?.aborted) return report;
    if (flags.sidecarUrl) report.sidecar.pass = report.sidecar.checks > 0 && !report.sidecar.reason;
    await cancelUnfinishedProbes();
    if (flags.pcUrl) return finalizePc().then(done);
    return done();
  }
  function done() {
    const elapsedMs = now() - start;
    report.elapsedMin = Math.round((elapsedMs / 60000) * 100) / 100;
    report.minDurationMet = elapsedMs >= minMs;
    for (const s of report.seats) { s.completedAt = s.completedAtMs ? new Date(s.completedAtMs).toISOString() : null; delete s.completedAtMs; delete s.issueLabels; delete s.lastError; }
    report.pass = report.seats.length > 0 && report.seats.every((s) => s.pass) && report.minDurationMet &&
      (!flags.sidecarUrl || report.sidecar.pass) && (!flags.pcUrl || report.pcAsleepProof === true) &&
      !report.error && !report.abortReason;
    report.finishedAt = new Date(now()).toISOString();
    return report;
  }
  // Leave no live probe behind on the board: an unfinished probe is cancelled (best effort, short timeout).
  async function cancelUnfinishedProbes() {
    for (const e of report.seats) {
      if (!e.issueId || e.status === "done" || TERMINAL_BAD.has(e.status)) continue;
      try {
        await call("PATCH", api(`/api/issues/${encodeURIComponent(e.issueId)}`),
          { status: "cancelled", comment: "Gate probe cancelled: the cloud cutover gate ended before this probe finished." });
        e.probeCancelled = true;
      } catch (err) { e.probeCancelled = false; e.cancelError = redact(err.message); }
    }
  }
  async function finalizePc() {
    let checkin = null;
    try {
      const j = await call("GET", flags.pcUrl, null, flags.pcCheckinToken);
      checkin = toMs(j?.lastSeen ?? j?.last_checkin_at ?? j?.lastCheckinAt);
    } catch (err) { report.pcError = redact(err.message); }
    const starts = [probeStart ?? start, ...report.seats.map((p) => toMs(p.createdAt)).filter((v) => v != null)];
    const completions = report.seats.map((s) => s.completedAtMs);
    report.pcLastCheckin = checkin ? new Date(checkin).toISOString() : null;
    report.pcAsleepProof = checkin != null && checkin < Math.min(...starts) &&
      completions.length > 0 && completions.every((c) => c != null && checkin < c);
  }
}

export function proofLines(report) {
  return report.seats.map((s) =>
    `[PROOF] cloud_cutover_gate seat=${s.seat} status=${s.pass ? "PASS" : "FAIL"} issue=${s.issueId ?? "none"}` +
    ` done=${Boolean(s.checks.done)} gateOk=${Boolean(s.checks.gateOk)} origin=${s.origin ?? (s.originSource ?? "none")}` +
    (s.reasons.length ? ` reason="${s.reasons.join("; ").replace(/"/g, "'")}"` : ""));
}

async function main() {
  let flags;
  try { flags = parseArgs(process.argv.slice(2), process.env); }
  catch (e) { console.error(`input error: ${e.message}`); process.exitCode = 2; return; }
  const redact = makeRedactor([flags.apiKey, flags.workerToken, flags.pcCheckinToken]);
  if (flags.dryRun) {
    console.log(JSON.stringify({ dryRun: true, apiUrl: flags.apiUrl, companyId: flags.companyId, seats: flags.seats,
      timeoutMin: flags.timeoutMin, pollSec: flags.pollSec, minDurationMin: flags.minDurationMin,
      probeIntervalMin: flags.probeIntervalMin, sidecarMaxAgeSec: flags.sidecarMaxAgeSec, httpTimeoutSec: flags.httpTimeoutSec, sidecar: Boolean(flags.sidecarUrl), pcCheckin: Boolean(flags.pcUrl),
      plan: ["look up agents", ...flags.seats.map((s) => `create probe issue for ${s}`), "poll until done/timeout",
        "check done + GATE-OK comment + cloud origin (marking, or a cloud lease seen by the sidecar)", ...(flags.sidecarUrl ? ["check sidecar pcClaimsCloudAgents === false and fresh cloud lastPoll on every poll"] : []),
        ...(flags.pcUrl ? ["check PC asleep proof"] : [])] }, null, 2));
    return;
  }
  // Fail fast on an unwritable --out, rather than after a 4-hour pass (which would look like a failure).
  if (flags.out) {
    try { writeFileSync(flags.out, ""); }
    catch (e) { console.error(`cannot write --out: ${redact(e.message)}`); process.exitCode = 2; return; }
  }
  // A stop signal (e.g. the wrapper's systemctl stop) must not leave the gate looking like a pass.
  let partial = null;
  const stop = new AbortController();
  const signalHandlers = [];
  for (const sig of ["SIGTERM", "SIGINT"]) {
    const onSignal = () => {
      console.error(`gate stopped by ${sig}`);
      if (flags.out && partial) {
        const probes = partial.seats.filter((e) => e.issueId && e.status !== "done").map((e) => e.issueId);
        const out = { ...partial, pass: false, abortReason: `stopped by ${sig}`, liveProbeIssues: probes };
        try { writeFileSync(flags.out, redact(JSON.stringify(out, null, 2)) + "\n"); } catch { /* best effort */ }
      }
      // Let Node drain the aborted fetch handles before exit. Forcing exit here crashes libuv on Windows.
      process.exitCode = 1;
      stop.abort();
    };
    signalHandlers.push([sig, onSignal]);
    process.once(sig, onSignal);
  }
  let report;
  try { report = await runGate(flags, { onReport: (r) => { partial = r; }, stopSignal: stop.signal }); }
  catch (e) { report = { gate: "cloud_cutover_gate", pass: false, seats: [], error: redact(e.message) }; }
  finally { for (const [sig, fn] of signalHandlers) process.off(sig, fn); }
  if (stop.signal.aborted) return; // Keep the interrupted report written by the signal handler.
  const out = redact(JSON.stringify(report, null, 2));
  console.log(out);
  for (const l of proofLines(report)) console.log(redact(l));
  if (flags.out) {
    try { writeFileSync(flags.out, out + "\n"); }
    catch (e) { console.error(`could not write --out (verdict unchanged): ${redact(e.message)}`); }
  }
  process.exitCode = report.pass ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main();
