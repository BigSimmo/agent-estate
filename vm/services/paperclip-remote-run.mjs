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

import { setTimeout as delay } from "node:timers/promises";

const SIDECAR = (process.env.PAPERCLIP_REMOTE_RUN_SIDECAR || "http://127.0.0.1:3102").replace(/\/+$/, "");
const POLL_MS = Number(process.env.PAPERCLIP_REMOTE_RUN_POLL_MS || 5000);
// Must outlast the sidecar's registration (12 s token check + roster refresh, 2 x 5 s), or a slow check fails the run.
const requestTimeout = Number(process.env.PAPERCLIP_REMOTE_RUN_REQUEST_TIMEOUT_MS || 30000);
const REQUEST_MS = Number.isInteger(requestTimeout) && requestTimeout > 0 ? Math.min(requestTimeout, 30000) : 30000;
const MAX_STATUS_FAILURES = 3;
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
  try { json = await res.json(); } catch { signal.throwIfAborted(); }
  return { status: res.status, json };
}

async function register(signal) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (REGISTER_ENV.test(k) && typeof v === "string") env[k] = v;
  const timeoutMs = Number(process.env.PAPERCLIP_REMOTE_RUN_TIMEOUT_MS || 0) || undefined;
  return call("POST", "/remote-runs", { runId, env, timeoutMs }, signal);
}

async function main() {
  if (!runId || !token) { log("missing PAPERCLIP_RUN_ID or run token; refusing"); return 2; }
  const stop = new AbortController();
  const path = `/remote-runs/${encodeURIComponent(runId)}`;
  let cancellation;
  const cancel = () => cancellation ??= call("POST", `${path}/cancel`).catch(() => {});
  const onStop = () => {
    if (stop.signal.aborted) return;
    log("stop signal: cancelling PC lease");
    stop.abort();
    void cancel();
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);
  try {
    const r = await register(stop.signal);
    if (r.status === 422) { log("agent is not PC-executable"); return 3; }
    const registrationConflict = r.status === 409;
    if (registrationConflict) {
      log("registration conflict; reading existing run status");
    } else if (![200, 202].includes(r.status) || r.json?.ok !== true) {
      log(`registration not confirmed (HTTP ${r.status}); not resubmitting`);
      if (r.status < 300 || r.status >= 500) await cancel();
      return 4;
    } else {
      log("registered for PC worker");
    }

    let lastStatus;
    let failures = 0;
    for (;;) {
      await delay(POLL_MS, undefined, { signal: stop.signal });
      let s;
      try { s = await call("GET", path, undefined, stop.signal); }
      catch { stop.signal.throwIfAborted(); }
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
      if (st === "done" || st === "failed" || st === "cancelled") {
        if (st === "failed" && code === 75 && ["queue_unclaimed", "queue_wait_exceeded"].includes(s.json.reason)) log("queue_unclaimed");
        // Process output becomes a durable log. Only the quota adapter's typed line belongs here.
        if (st === "failed" && code === 75 && !s.json.reason && typeof s.json.summary === "string") {
          const line = s.json.summary.trimEnd().split("\n").at(-1);
          if (/^\[claude-cli cooldown\] (?:unknown|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z|\d{1,2}(?::\d{2})? *(?:am|pm)?(?: *\([A-Za-z0-9_+/.-]{1,64}\))?)$/i.test(line)) {
            process.stdout.write(line + "\n");
          }
        }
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
