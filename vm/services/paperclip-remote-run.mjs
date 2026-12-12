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

const SIDECAR = (process.env.PAPERCLIP_REMOTE_RUN_SIDECAR || "http://127.0.0.1:3102").replace(/\/+$/, "");
const POLL_MS = Number(process.env.PAPERCLIP_REMOTE_RUN_POLL_MS || 5000);
const REGISTER_ENV = /^PAPERCLIP_(TASK_ID|ISSUE_ID|AGENT_ID|COMPANY_ID|WAKE_[A-Z_]+|LINKED_ISSUE_IDS|APPROVAL_[A-Z_]+)$/;

const runId = process.env.PAPERCLIP_RUN_ID || "";
const token = process.env.PAPERCLIP_API_KEY || "";
const log = (m) => process.stderr.write(`[remote-run] ${m}\n`);

async function call(method, path, body) {
  const res = await fetch(`${SIDECAR}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  return { status: res.status, json };
}

async function register() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (REGISTER_ENV.test(k) && typeof v === "string") env[k] = v;
  const timeoutMs = Number(process.env.PAPERCLIP_REMOTE_RUN_TIMEOUT_MS || 0) || undefined;
  return call("POST", "/remote-runs", { runId, env, timeoutMs });
}

async function main() {
  if (!runId || !token) { log("missing PAPERCLIP_RUN_ID or run token; refusing"); return 2; }
  let cancelled = false;
  const onStop = async () => {
    if (cancelled) return;
    cancelled = true;
    log("stop signal: cancelling PC lease");
    await call("POST", `/remote-runs/${encodeURIComponent(runId)}/cancel`).catch(() => {});
    process.exit(143);
  };
  process.on("SIGTERM", onStop);
  process.on("SIGINT", onStop);

  let r = await register();
  if (r.status === 422) { log(`agent is not PC-executable (${r.json?.agentSlug || "unknown"})`); return 3; }
  if (r.status >= 300) { log(`register failed: HTTP ${r.status} ${r.json?.error || ""}`); return 4; }
  log(`queued for PC worker (${r.json?.agentSlug || "agent"})`);

  let lastStatus = "queued";
  for (;;) {
    await new Promise((res) => setTimeout(res, POLL_MS));
    let s;
    try { s = await call("GET", `/remote-runs/${encodeURIComponent(runId)}`); }
    catch (e) { log(`sidecar unreachable: ${e.message}; retrying`); continue; }
    if (s.status === 404) {
      // Sidecar restarted and lost its in-memory queue: register again (idempotent by run id).
      log("sidecar lost the run; re-registering");
      r = await register();
      if (r.status >= 300) { log(`re-register failed: HTTP ${r.status}`); return 4; }
      continue;
    }
    if (s.status !== 200) { log(`status check HTTP ${s.status}; retrying`); continue; }
    const st = s.json?.status;
    if (st !== lastStatus) { log(`status: ${st}`); lastStatus = st; }
    if (st === "done" || st === "failed" || st === "cancelled") {
      if (s.json?.summary) process.stdout.write(String(s.json.summary) + "\n");
      if (st === "done") return 0;
      return Number.isInteger(s.json?.exitCode) && s.json.exitCode !== 0 ? s.json.exitCode : 1;
    }
  }
}

// Set exitCode and let the event loop drain (process.exit() with sockets mid-close can crash on Windows).
main().then((code) => { process.exitCode = code; }, (err) => { log(`error: ${err.message}`); process.exitCode = 1; });
