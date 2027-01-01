#!/usr/bin/env node
// Paperclip process-adapter shim (runs on the cloud VM).
//
// Paperclip spawns this for PC-executed agents with the heartbeat run's identity in env
// (PAPERCLIP_RUN_ID, PAPERCLIP_API_KEY run token, PAPERCLIP_TASK_ID, PAPERCLIP_WAKE_*).
// It registers the run with the lease sidecar, which hands it to the PC worker, and stays
// alive until the PC reports back, so the run is open for the whole time the agent works
// and the agent's comments/updates carry a valid run id.
//
// Exit code mirrors the PC adapter's exit code. SIGTERM (run cancelled/timed out) cancels
// the PC lease. The run token is never logged.

import { launchBlocked, launchOutOfUsage, NEVER_STARTED, refusedOutput, usageParked } from "./paperclip-availability.mjs";
import { setTimeout as delay } from "node:timers/promises";

const SIDECAR = (process.env.PAPERCLIP_REMOTE_RUN_SIDECAR || "http://127.0.0.1:3102").replace(/\/+$/, "");
const BOARD = (process.env.PAPERCLIP_REMOTE_RUN_BOARD || "http://127.0.0.1:3101").replace(/\/+$/, "");
const POLL_MS = Number(process.env.PAPERCLIP_REMOTE_RUN_POLL_MS || 5000);
// Must outlast the sidecar's registration (20 s token check + roster refresh, 2 x 5 s), or a slow check fails the run.
const requestTimeout = Number(process.env.PAPERCLIP_REMOTE_RUN_REQUEST_TIMEOUT_MS || 30000);
const REQUEST_MS = Number.isInteger(requestTimeout) && requestTimeout > 0 ? Math.min(requestTimeout, 30000) : 30000;
const MAX_STATUS_FAILURES = 3;
// Transient sidecar outages (restart, network blip) are ridden out with backoff inside this window before they count as failure.
const outageEnv = Number(process.env.PAPERCLIP_REMOTE_RUN_OUTAGE_MS || 90000);
const OUTAGE_MS = Number.isFinite(outageEnv) ? Math.max(1000, outageEnv) : 90000;
const BACKOFF_BASE_MS = Number(process.env.PAPERCLIP_REMOTE_RUN_BACKOFF_MS) > 0 ? Number(process.env.PAPERCLIP_REMOTE_RUN_BACKOFF_MS) : 1000;
const BACKOFF_CAP_MS = Math.max(BACKOFF_BASE_MS, 15000);
// A status poll can publish lease_lost at TTL expiry before the worker's proven success lands.
// Keep reading for this window so a later done result can still become the launcher exit.
const lateGraceEnv = Number(process.env.PAPERCLIP_REMOTE_RUN_LATE_GRACE_MS || 300000);
const LATE_GRACE_MS = Number.isFinite(lateGraceEnv) && lateGraceEnv >= 0 ? lateGraceEnv : 300000;
const REGISTER_ENV = /^PAPERCLIP_(TASK_ID|ISSUE_ID|AGENT_ID|COMPANY_ID|WAKE_[A-Z_]+|LINKED_ISSUE_IDS|APPROVAL_[A-Z_]+)$/;

const runId = process.env.PAPERCLIP_RUN_ID || "";
const token = process.env.PAPERCLIP_API_KEY || "";
const log = (m) => process.stderr.write(`[remote-run] ${m}\n`);

async function call(method, path, body, stopSignal) {
  const timeout = AbortSignal.timeout(REQUEST_MS);
  const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
  const res = await fetch(`${SIDECAR}${path}`, {
    method, signal, redirect: "error",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { try { signal.throwIfAborted(); } catch (e) { e.bodyStalled = true; throw e; } }
  return { status: res.status, json };
}

// Connect-refused/reset or timeout (never a caller abort), or a gateway-class HTTP status.
function transientError(err, stopSignal) {
  // A stalled body means the request reached the sidecar; its outcome is unknown, so it is not retried.
  if (stopSignal?.aborted || err?.bodyStalled) return false;
  const codes = [err?.code, err?.cause?.code, err?.name, err?.cause?.name];
  // A bare TypeError is a programming error; only fetch connection failures carry a code.
  return codes.some((c) => ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "UND_ERR_SOCKET", "TimeoutError", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(c));
}
const transientStatus = (s) => [502, 503, 504].includes(s);
const backoff = (attempt) => Math.round(Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt) * (0.5 + Math.random() / 2));

async function register(signal) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (REGISTER_ENV.test(k) && typeof v === "string") env[k] = v;
  const timeoutMs = Number(process.env.PAPERCLIP_REMOTE_RUN_TIMEOUT_MS || 0) || undefined;
  return call("POST", "/remote-runs", { runId, env, timeoutMs }, signal);
}

// This agent is out of usage. Mark its task blocked, or Paperclip restarts the same refused job several times over.
// The sweeper then moves the task to an agent with usage, or gives it back when this one's usage returns.
// Best effort. True only once the task is read back as parked.
async function parkForUsage() {
  const agentId = process.env.PAPERCLIP_AGENT_ID;
  const board = async (method, path, body) => {
    const res = await fetch(`${BOARD}/api/${path}`, {
      method, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "X-Paperclip-Run-Id": runId },
      body: body && JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  try {
    let id = process.env.PAPERCLIP_TASK_ID || process.env.PAPERCLIP_ISSUE_ID;
    if (!id && agentId) {
      // Paperclip does not always name the task when it starts a run, so ask the run itself (JOSA-2501).
      const run = await board("GET", `heartbeat-runs/${encodeURIComponent(runId)}`);
      const context = run?.contextSnapshot || run?.context_snapshot || {};
      if (run?.id === runId && run.agentId === agentId) id = run.issueId || context.issueId || context.taskId;
    }
    if (!id || !agentId) { log("task not parked: no task named"); return false; }
    const path = `issues/${encodeURIComponent(id)}`;
    // Paperclip can lift the first block set during a task's own run, so look again and set it once more.
    for (let attempt = 0; attempt < 3; attempt++) {
      const json = await board("GET", path);
      const issue = json?.issue ?? json;
      if (attempt && issue?.id === id && issue.assigneeAgentId === agentId && usageParked(issue)) return true;
      if (attempt === 2) return false;
      if (issue?.id !== id || issue.assigneeAgentId !== agentId || issue.assigneeUserId ||
          !["todo", "in_progress"].includes(issue.status)) {
        if (!attempt) log("task not parked: it is no longer this agent's open task");
        return false;
      }
      await board("PATCH", path, { status: "blocked", unblockDescriptor: { owner: { agentId },
        action: "This agent has run out of usage. The task moves to another agent, or restarts here when usage returns." } });
      log("task parked: out of usage");
    }
  } catch (err) { log(`task could not be parked${/^HTTP \d{3}$/.test(err?.message) ? `: ${err.message}` : ""}`); }
  return false;
}

// The agent was never started and its task is safely parked, so this run ends cleanly. Ended as a failure, Paperclip
// treats it as work with an unknown outcome and lets no other agent start the task (JOSA-2512).
async function endUnstarted() {
  if (!launchOutOfUsage(process.env) || !await parkForUsage()) return 69;
  process.stderr.write(`${NEVER_STARTED}\n`);
  return 0;
}

async function main() {
  if (!runId || !token) { log("missing PAPERCLIP_RUN_ID or run token; refusing"); return 2; }
  // Only a due recovery trial needs the authenticated run lookup. Pin it to
  // the local board proxy and never forward this run's identity on redirects.
  const blocked = await launchBlocked(process.env, async () => {
    const res = await fetch("http://127.0.0.1:3101/api/heartbeat-runs/" + encodeURIComponent(runId), {
      redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { authorization: "Bearer " + token, "X-Paperclip-Run-Id": runId },
    });
    return res.ok ? res.json() : null;
  });
  if (blocked) { log("availability_hold"); return endUnstarted(); }
  const stop = new AbortController();
  const path = `/remote-runs/${encodeURIComponent(runId)}`;
  let cancellation;
  const cancel = () => cancellation ??= (async () => {
    const result = await call("POST", `${path}/cancel`);
    // Only the original process can collect its own cancellation. A concurrent
    // completion is not ours to discard. Leave it for normal result handling.
    if (result.status !== 200 || result.json?.ok !== true || result.json.status !== "cancelled") return;
    const receipt = await call("GET", path);
    if (receipt.status !== 200 || receipt.json?.runId !== runId || receipt.json?.status !== "cancelled" ||
        receipt.json?.ok !== true) log("cancellation receipt unconfirmed");
  })().catch(() => log("cancellation receipt unconfirmed"));
  const onStop = () => {
    if (stop.signal.aborted) return;
    log("stop signal: cancelling PC lease");
    stop.abort();
    void cancel();
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  try {
    let r;
    for (let attempt = 0, since = 0;; attempt++) {
      try { r = await register(stop.signal); }
      catch (err) {
        if (!transientError(err, stop.signal)) throw err;
        since ||= Date.now();
        if (Date.now() - since >= OUTAGE_MS) throw err;
        log("sidecar unreachable during registration; retrying");
        await delay(backoff(attempt), undefined, { signal: stop.signal });
        continue;
      }
      if (transientStatus(r.status)) {
        since ||= Date.now();
        if (Date.now() - since >= OUTAGE_MS) break;
        log(`registration HTTP ${r.status}${r.json?.error ? ` ${r.json.error}` : ""}; retrying`);
        await delay(backoff(attempt), undefined, { signal: stop.signal });
        continue;
      }
      break;
    }
    if (r.status === 422) { log("agent is not PC-executable"); return 3; }
    const registrationConflict = r.status === 409;
    if (registrationConflict) {
      log("registration conflict; reading existing run status");
    } else if (![200, 202].includes(r.status) || r.json?.ok !== true) {
      log(`registration not confirmed (HTTP ${r.status}${r.json?.error ? ` ${r.json.error}` : ""}); not resubmitting`);
      if (r.status < 300 || r.status >= 500) await cancel();
      return 4;
    } else {
      log("registered for PC worker");
    }

    let lastStatus;
    let failures = 0;
    let outageSince = 0;
    let outageAttempt = 0;
    let leaseLostSince = 0;
    for (;;) {
      await delay(POLL_MS, undefined, { signal: stop.signal });
      let s;
      let transient = false;
      try { s = await call("GET", path, undefined, stop.signal); transient = transientStatus(s.status); }
      catch (err) { stop.signal.throwIfAborted(); transient = transientError(err, stop.signal); }
      if (transient) {
        outageSince ||= Date.now();
        if (Date.now() - outageSince < OUTAGE_MS) {
          await delay(backoff(outageAttempt++), undefined, { signal: stop.signal });
          continue;
        }
      } else { outageSince = 0; outageAttempt = 0; }
      if (s?.status === 404 || s?.status === 409) {
        // A missing in-memory record does not prove the worker stopped.
        log("run status lost; outcome unknown, reconciliation required; not resubmitting");
        return 4;
      }
      const st = s?.json?.status;
      if (s?.status !== 200 || s.json?.ok !== true || s.json.runId !== runId ||
          !["queued", "leased", "done", "failed", "cancelled"].includes(st)) {
        if (++failures >= MAX_STATUS_FAILURES || [401, 403].includes(s?.status)) {
          if (registrationConflict) {
            log("existing run status not confirmed; reconciliation required");
            return 4;
          }
          log("run status not confirmed; requesting cancellation; reconciliation may be required");
          await cancel();
          return 4;
        }
        continue;
      }
      failures = 0;
      if (st !== lastStatus) { log(`status: ${st}`); lastStatus = st; }
      const code = s.json.exitCode;
      if (st === "done" && code !== 0) {
        log("invalid success result; reconciliation required");
        return 4;
      }
      if (st === "failed" && s.json.outcomeKind === "lease_lost") {
        leaseLostSince ||= Date.now();
        if (Date.now() - leaseLostSince < LATE_GRACE_MS) continue;
      }
      if (st === "done" || st === "failed" || st === "cancelled") {
        if (st === "failed" && code === 75 && ["queue_unclaimed", "queue_wait_exceeded"].includes(s.json.reason)) log("queue_unclaimed");
        if (st === "failed" && code === 69 && s.json.reason === "availability_hold") { log("availability_hold"); return endUnstarted(); }
        // Process output becomes a durable log. Only the quota adapter's typed line belongs here.
        if (st === "failed" && code === 75 && !s.json.reason && typeof s.json.summary === "string") {
          const line = s.json.summary.trimEnd().split("\n").at(-1);
          if (/^\[claude-cli cooldown\] (?:unknown|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z|\d{1,2}(?::\d{2})? *(?:am|pm)?(?: *\([A-Za-z0-9_+/.-]{1,64}\))?)$/i.test(line)) {
            process.stdout.write(line + "\n");
          }
        }
        if (st === "failed" && refusedOutput(s.json.summary)) await parkForUsage();
        return st === "done" ? 0 : Number.isInteger(code) && code > 0 && code <= 255 ? code : 1;
      }
    }
  } catch {
    if (!stop.signal.aborted) log("registration outcome unknown; requesting cancellation; not resubmitting");
    await cancel();
    return 4;
  } finally {
    if (stop.signal.aborted) await cancel();
    process.off("SIGTERM", onStop);
    process.off("SIGINT", onStop);
    if (stop.signal.aborted) return 143;
  }
}

// Set exitCode and let the event loop drain (process.exit() with sockets mid-close can crash on Windows).
main().then((code) => { process.exitCode = code; }, () => { log("unexpected shim error"); process.exitCode = 1; });
