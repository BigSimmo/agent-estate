#!/usr/bin/env node
// Paperclip cloud worker (Linux, runs on the Paperclip VM as systemd unit paperclip-cloud-worker; JOSA-560 phase 1).
//
// Claims server-created remote runs for hermes-cloud and openclaw-cloud ONLY, from the lease sidecar, with the same
// lease protocol as the PC worker (GET /worker-leases/poll, POST .../heartbeat, .../complete, .../release): 60 s
// heartbeat, mandatory confirmation before spawn, fencing on lost renewal, a run timeout, ESTOP checks, the same exit
// codes (124 timeout, 143 fenced/stopped), the same sanitised run environment and origin marking. The adapter does the
// work; this process only runs it and reports. Nothing here reads or prints a secret: the worker key comes from a
// root-only file (or env) and is stripped from the child environment.
//
// The same program is also the coder worker (PAPERCLIP_WORKER_ROLE=coder, unit paperclip-coder-worker): codex and
// claude-cli, under its own Linux user with its own key. See docs/paperclip-coder-worker.md.
//
// Rollback = set PAPERCLIP_PC_CLAIMS_CLOUD_AGENTS=1 on the sidecar (the PC worker claims these seats again) and stop
// this unit. See docs/paperclip-cloud-worker-runbook.md.

import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { HubCheckin } from "./hub-checkin.mjs";
import { estopFile, readEstop } from "../services/paperclip-ops-common.mjs";
import { checkPaperclipPhi, redactForStoreSend } from "../services/paperclip-phi.mjs";

const localLeaseClient = new URL("./paperclip-lease-client.mjs", import.meta.url);
const { createLeaseClient } = await import(
  existsSync(localLeaseClient) ? localLeaseClient.href : new URL("../services/paperclip-lease-client.mjs", import.meta.url).href
);

export const DEFAULT_SIDECAR_URL = "http://127.0.0.1:3102";
export const DEFAULT_API_URL = "http://127.0.0.1:3101"; // guard proxy: the adapters' Paperclip API
export const DEFAULT_TOKEN_FILE = "/run/paperclip-secrets/cloud-worker.key";
export const DEFAULT_ADAPTERS_DIR = "/opt/paperclip/worker/adapters";
export const DEFAULT_RUNS_DIR = "/var/lib/paperclip-worker/runs";
export const DEFAULT_CLOUD_INTAKE = "/opt/paperclip/worker/cloud-intake.mjs";
export const DEFAULT_POLL_WAIT_SEC = 15;
export const DEFAULT_HEARTBEAT_MS = 60_000;
export const DEFAULT_POST_EXIT_MS = 3_000;
export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
export const MAX_OUTPUT_CHARS = 1_000_000;
const MAX_COMPLETION_BYTES = 256 * 1024; // Sidecar cap for the whole UTF-8 JSON request body.
const COMPLETION_TIMEOUT_MS = 15_000; // Leave time to record an unresolved completion before shutdown exits.
const COMPLETION_RETRY_MS = 2_000;
const COMPLETION_RETRY_FOR_MS = 150_000; // Well inside the lease, which outlives the last heartbeat by its TTL.
const HEARTBEAT_TIMEOUT_MS = 10_000;
const RELEASE_TIMEOUT_MS = 10_000;
const READY_FOR_MS = 60_000; // How long a passed readiness check counts. A failed job or a failed clear-up cancels it.
const UNRESOLVED_COMPLETION_MARKER = ".completion-unresolved";
const UNRESOLVED_RELEASE_MARKER = ".release-unresolved";

// The only seats this worker runs. A lease for anything else is handed back, never executed.
export const CLOUD_AGENT_ADAPTERS = Object.freeze({
  "hermes-cloud": "run-hermes-cloud.mjs",
  "openclaw-cloud": "run-openclaw.mjs",
});
export const CLOUD_AGENT_ARGS = Object.freeze({
  "openclaw-cloud": ["--target", "cloud"],
});
export const CLOUD_AGENT_SLUGS = new Set(Object.keys(CLOUD_AGENT_ADAPTERS));
/** The seats of the coder worker. The two roles never share a seat. */
export const CODER_AGENT_ADAPTERS = Object.freeze({
  "codex": "run-codex.mjs",
  "claude-cli": "run-claude.mjs",
});

/** An unknown role stops the worker: guessing could run the wrong seats under the wrong user. */
export function adaptersForRole(role) {
  const name = String(role ?? "").trim().toLowerCase() || "cloud";
  if (name === "cloud") return { role: name, adapters: CLOUD_AGENT_ADAPTERS };
  if (name === "coder") return { role: name, adapters: CODER_AGENT_ADAPTERS };
  throw new Error(`Unknown worker role: ${name}`);
}

export function readTokenFile(file) {
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

export function resolveAgentAdapterScript(agentSlug, adaptersDir = DEFAULT_ADAPTERS_DIR, adapters = CLOUD_AGENT_ADAPTERS) {
  const slug = String(agentSlug ?? "").trim().toLowerCase();
  if (!Object.hasOwn(adapters, slug)) throw new Error(`Unsupported cloud agent slug: ${slug || "(empty)"}`);
  return path.join(adaptersDir, adapters[slug]);
}

/** The brief handed over when the server did not create the run (no run identity): same shape as the PC worker's. */
export function buildAdapterTaskEnv({ lease, issue, workDir, apiUrl, companyId }) {
  const identifier = lease?.identifier || issue?.identifier || "";
  const title = lease?.issueTitle || issue?.title || "";
  const description = String(issue?.description || "");
  const prompt = [
    `Paperclip task ${identifier}: ${title}`.trim(),
    description ? `\n${description}` : "",
    `\nWork ONLY inside ${workDir}. Do not push or close the issue; the cloud worker reports the result.`,
  ].join("\n");
  const env = {
    PAPERCLIP_PROMPT: prompt,
    PAPERCLIP_WORKSPACE_CWD: workDir,
    PAPERCLIP_WAKE_REASON: lease?.wakeReason || "issue_assigned",
  };
  if (lease?.issueId || issue?.id) env.PAPERCLIP_ISSUE_ID = String(lease?.issueId || issue?.id);
  if (lease?.agentId) env.PAPERCLIP_AGENT_ID = String(lease.agentId);
  if (companyId || issue?.companyId) env.PAPERCLIP_COMPANY_ID = String(companyId || issue?.companyId);
  if (apiUrl) env.PAPERCLIP_API_URL = String(apiUrl);
  return env;
}

// ---- origin marking (same rule as the PC worker; the rules live in ai-rules/cloud-intake.mjs, deployed beside this file)

export const ORIGIN_ENV_KEYS = Object.freeze(["PC_TASK_ORIGIN", "PC_TASK_VIA", "PC_TASK_APPROVED_ID", "HERMES_TASK_ORIGIN"]);
const FAIL_CLOSED_ORIGIN = Object.freeze({ PC_TASK_ORIGIN: "hermes-cloud", PC_TASK_VIA: "paperclip" });

export function paperclipOriginTask(issue) {
  if (!issue || typeof issue !== "object") return null;
  const creators = [];
  if (issue.createdByAgentId) creators.push(`agent ${issue.createdByAgentId}`);
  else if (issue.createdByUserId) creators.push("josh");
  const markers = [...String(issue.description || "").matchAll(/^\s*pc-task-origin:\s*(.+?)\s*$/gim)].map((m) => m[1]);
  return { createdBy: [...creators, ...markers] };
}

export async function originForLease({ issue, intakePath = DEFAULT_CLOUD_INTAKE, importFn = (u) => import(u), isStopping = () => false } = {}) {
  const task = paperclipOriginTask(issue);
  const via = "paperclip";
  let env;
  try {
    const intake = await importFn(pathToFileURL(intakePath).href);
    if (isStopping()) return null;
    env = intake.originEnv(task ?? undefined, { board: "paperclip", via });
    if (!env || typeof env !== "object") throw new Error("no answer");
  } catch {
    // No intake module, or it failed: mark the run as not Josh's (fail closed).
    env = { ...FAIL_CLOSED_ORIGIN, PC_TASK_VIA: via };
  }
  return { env, cloud: Boolean(env.PC_TASK_ORIGIN), refuse: null };
}

// ---- run environment

export const REMOTE_RUN_ENV_ALLOWLIST =
  /^PAPERCLIP_(RUN_ID|API_KEY|TASK_ID|ISSUE_ID|AGENT_ID|COMPANY_ID|WAKE_[A-Z_]+|LINKED_ISSUE_IDS|APPROVAL_[A-Z_]+)$/;

export const STRIPPED_ENV_KEYS = [
  "PAPERCLIP_RUN_ID",
  "PAPERCLIP_API_KEY",
  "PAPERCLIP_WORKER_TOKEN",
  "PAPERCLIP_WORKER_TOKEN_FILE",
  "EDGE_HUB_CHECKIN_KEY",
  "EDGE_HUB_CHECKIN_KEY_FILE",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "MINIMAX_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "COHERE_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "TOGETHER_API_KEY",
  "PERPLEXITY_API_KEY",
  "OP_SERVICE_ACCOUNT_TOKEN",
];

export function buildSanitizedChildEnv({ baseEnv = process.env, leaseId, extraEnv = {} } = {}) {
  if (!leaseId || typeof leaseId !== "string") throw new Error("leaseId is required for child env");
  const childEnv = { ...baseEnv, ...extraEnv };
  for (const key of STRIPPED_ENV_KEYS) delete childEnv[key];
  childEnv.PAPERCLIP_WORKER_LEASE_ID = leaseId;
  return childEnv;
}

export function sanitizeSegment(raw, fallback = "task") {
  const cleaned = String(raw ?? "").trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

export function resolveRunDir({ runsDir = DEFAULT_RUNS_DIR, issueKey, runId }) {
  return path.join(runsDir, `${sanitizeSegment(issueKey, "JOSA-0")}-${sanitizeSegment(runId, "run")}`);
}

/** Reap stale run directories except evidence awaiting completion reconciliation. */
export function reapOldRunDirs({ runsDir = DEFAULT_RUNS_DIR, maxAgeMs = 24 * 60 * 60 * 1000, nowMs = Date.now() } = {}) {
  const reaped = [];
  if (!existsSync(runsDir)) return reaped;
  for (const entry of readdirSync(runsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(runsDir, entry.name);
    if (existsSync(path.join(full, UNRESOLVED_COMPLETION_MARKER)) ||
        existsSync(path.join(full, UNRESOLVED_RELEASE_MARKER))) continue;
    try {
      if (nowMs - statSync(full).mtimeMs > maxAgeMs) {
        rmSync(full, { recursive: true, force: true });
        reaped.push(full);
      }
    } catch {
      /* best effort */
    }
  }
  return reaped;
}

// ---- child process

function killTree(child, signal = "SIGKILL") {
  if (!child?.pid) return;
  try {
    // detached children lead their own process group, so the whole tree goes.
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already gone */ }
  }
}

/** The other processes in this service's own control group: everything a job started, even in a session of its own. */
export function strayPids({ pid = process.pid, readFn = (f) => readFileSync(f, "utf8") } = {}) {
  const group = /^0::(\/.+\.service)$/m.exec(readFn("/proc/self/cgroup"))?.[1];
  if (!group) return null; // Not running as a service: nothing here is known to be ours alone.
  return readFn(`/sys/fs/cgroup${group}/cgroup.procs`).split("\n").map(Number).filter((p) => p > 0 && p !== pid);
}

/**
 * Kill whatever a job left running. Claude Code and Codex start commands in sessions of their own, which killTree does
 * not reach. Repeats because a process can start another while it is being stopped. Returns true when none is left.
 */
export async function killStrays({ listFn = strayPids, killFn = (p) => process.kill(p, "SIGKILL"), passes = 20, waitMs = 100 } = {}) {
  for (let i = 0; i < passes; i += 1) {
    let pids;
    try { pids = listFn(); } catch { return false; }
    if (!pids) return false;
    if (!pids.length) return true;
    for (const p of pids) { try { killFn(p); } catch { /* already gone */ } }
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return false;
}

const tail = (s, n = MAX_OUTPUT_CHARS) => (s.length > n ? s.slice(s.length - n) : s);

/**
 * Run the adapter: shell false, own process group, run timeout (124), abort on fencing/shutdown (143), and the same
 * short post-exit wait as the PC worker so a grandchild holding the pipes cannot hang the lease.
 */
export function runIsolatedChild({
  executable, args = [], cwd, env, timeoutMs = DEFAULT_TIMEOUT_MS, postExitMs = DEFAULT_POST_EXIT_MS,
  spawnFn = spawn, abortSignal = null,
}) {
  return new Promise((resolve) => {
    const child = spawnFn(executable, args, { cwd, env, shell: false, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let fenced = false;
    let postExitTimer = null;
    child.stdout?.on("data", (c) => { stdout = tail(stdout + c.toString("utf8")); });
    child.stderr?.on("data", (c) => { stderr = tail(stderr + c.toString("utf8")); });

    const onAbort = () => { fenced = true; killTree(child); };
    if (abortSignal) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    const timeoutTimer = setTimeout(() => { timedOut = true; killTree(child, "SIGTERM"); setTimeout(() => killTree(child), 5000).unref?.(); }, timeoutMs);
    timeoutTimer.unref?.();

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (postExitTimer) clearTimeout(postExitTimer);
      abortSignal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode: fenced ? 143 : timedOut ? 124 : typeof code === "number" ? code : 1,
        stdout, stderr, timedOut, fenced, pid: child.pid ?? null,
      });
    };
    child.on("error", (err) => {
      stderr = `${stderr}\n[cloud-worker] spawn error: ${err.code || err.message}`.trim();
      finish(1);
    });
    child.on("exit", (code) => {
      if (settled) return;
      postExitTimer = setTimeout(() => {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
        finish(code);
      }, postExitMs);
      postExitTimer.unref?.();
    });
    child.on("close", (code) => finish(code));
  });
}

// ---- the worker

export class PaperclipCloudWorker {
  constructor(options = {}) {
    const env = options.env || process.env;
    this.sidecarUrl = String(options.sidecarUrl || env.PAPERCLIP_LEASE_SIDECAR_URL || DEFAULT_SIDECAR_URL).replace(/\/+$/, "");
    this.apiUrl = String(options.apiUrl || env.PAPERCLIP_CLOUD_WORKER_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
    this.workerToken = String(
      options.workerToken || env.PAPERCLIP_WORKER_TOKEN ||
      readTokenFile(options.workerTokenFile ?? env.PAPERCLIP_WORKER_TOKEN_FILE ?? DEFAULT_TOKEN_FILE) || "",
    ).trim();
    ({ role: this.role, adapters: this.adapters } = adaptersForRole(options.role ?? env.PAPERCLIP_WORKER_ROLE));
    this.workerId = String(options.workerId || `${this.role}-${os.hostname()}`);
    this.runsDir = options.runsDir || env.PAPERCLIP_CLOUD_WORKER_RUNS_DIR || DEFAULT_RUNS_DIR;
    this.adaptersDir = options.adaptersDir || env.PAPERCLIP_CLOUD_WORKER_ADAPTERS_DIR || DEFAULT_ADAPTERS_DIR;
    this.estopPath = options.estopPath || estopFile();
    this.pollWaitSec = options.pollWaitSec ?? DEFAULT_POLL_WAIT_SEC;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.postExitMs = options.postExitMs ?? DEFAULT_POST_EXIT_MS;
    this.keepRuns = options.keepRuns ?? env.PAPERCLIP_CLOUD_WORKER_KEEP_RUNS === "1";
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.spawnFn = options.spawnFn || spawn;
    this.cloudIntakePath = options.cloudIntakePath || env.PAPERCLIP_CLOUD_INTAKE || DEFAULT_CLOUD_INTAKE;
    this.importFn = options.importFn;
    this.baseEnv = options.baseEnv || process.env;
    this.logFn = options.logFn || ((msg) => process.stdout.write(`${redactForStoreSend(msg)}\n`));
    this.active = new Map(); // leaseId -> AbortController for confirmation and child execution
    this.checkin = options.checkin || new HubCheckin({
      env, fetchFn: this.fetchFn, logFn: (m) => this.logFn(m),
      version: env.PAPERCLIP_CLOUD_WORKER_VERSION, activeCountFn: () => this.active.size,
    });
    // Coder role only: clear up after every job, and check the limits and both sign-ins before taking one.
    this.killStraysFn = options.killStraysFn || (this.role === "coder" ? killStrays : null);
    const readyCmd = env.PAPERCLIP_WORKER_READY_CMD;
    this.readyFn = options.readyFn || (readyCmd ? () => new Promise((resolve) => {
      execFile(readyCmd, { timeout: 60_000 }, (err, stdout, stderr) => resolve({ ok: !err, detail: String(stderr || "").trim().slice(0, 300) }));
    }) : null);
    this.readyForMs = options.readyForMs ?? READY_FOR_MS;
    this.readyAt = null;
    this.stopping = false;
    this.completionRetryMs = options.completionRetryMs ?? COMPLETION_RETRY_MS;
    this.completionRetryForMs = options.completionRetryForMs ?? COMPLETION_RETRY_FOR_MS;
    this.running = 0; // includes an in-flight poll and any settlement following it
    this.unresolvedReleases = 0;
    this.unresolvedCompletions = 0;
    this.preservedRunDirs = [];
  }

  _leaseClient() {
    return createLeaseClient({
      sidecarUrl: this.sidecarUrl,
      workerToken: this.workerToken,
      workerId: this.workerId,
      fetchFn: (...args) => this.fetchFn(...args),
      timeoutMs: HEARTBEAT_TIMEOUT_MS,
    });
  }

  _headers() {
    const h = { "content-type": "application/json" };
    if (this.workerToken) h.authorization = `Bearer ${this.workerToken}`;
    return h;
  }

  boot() {
    mkdirSync(this.runsDir, { recursive: true });
    const reaped = reapOldRunDirs({ runsDir: this.runsDir });
    this.logFn(`[cloud-worker] Booted workerId=${this.workerId}; reaped=${reaped.length}`);
    return { reaped };
  }

  /** ESTOP marker present (any readable or unreadable file there is a stop; same reader as the sidecar). */
  estopActive() {
    return readEstop(this.estopPath);
  }

  async pollOnce({ runnerOverride = null } = {}) {
    if (this.stopping) return { status: "stopping" };
    this.running += 1;
    try {
      return await this._pollOnce(runnerOverride);
    } finally {
      this.running -= 1;
    }
  }

  async _pollOnce(runnerOverride) {
    const estop = this.estopActive();
    if (estop.active) {
      this.logFn(`[cloud-worker] Poll skipped: ESTOP active (${estop.reason})`);
      return { status: "frozen", reason: "estop_freeze_active", estop };
    }
    if (this.readyFn && !(this.readyAt !== null && Date.now() - this.readyAt < this.readyForMs)) {
      const ready = await this.readyFn();
      if (this.stopping) return { status: "stopping" };
      // Not polling is what hands the work back: the sidecar gives a quiet worker's jobs to the PC.
      if (!ready.ok) {
        this.logFn(`[cloud-worker] Not taking jobs: the readiness check failed (${ready.detail || "no detail"})`);
        return { status: "not_ready" };
      }
      this.readyAt = Date.now();
    }
    const polled = await this._leaseClient().poll({ waitSec: this.pollWaitSec });
    if (polled.status === "poll_error") return { status: "poll_error", statusCode: polled.statusCode };
    if (polled.status !== "leased") return { status: "idle" };
    return await this._executeLease(polled.lease, { issue: polled.issue, runnerOverride });
  }

  async sendHeartbeat(leaseId, stopSignal) {
    const hb = await this._leaseClient().heartbeat(leaseId, {
      stopSignal,
      timeoutMs: HEARTBEAT_TIMEOUT_MS,
      strictExpiry: true,
      raceAbort: false,
    });
    if (hb.expiresAt) {
      this.checkin.touchPoll();
      return { status: hb.status, expiresAt: hb.expiresAt };
    }
    return { status: hb.status, fenced: hb.fenced };
  }

  async _release({ leaseId, runId, issueId }, { exitCode, reason }, runDir) {
    const rel = await this._leaseClient().release(
      leaseId,
      { exitCode, reason },
      { expectedRunId: runId, expectedIssueId: issueId, requireDisposition: false, timeoutMs: RELEASE_TIMEOUT_MS },
    );
    const statusCode = rel.statusCode;
    const outcome = { reason, leaseId, ...(runDir && { runDir, runDirPreserved: true }) };
    if (runDir) this.preservedRunDirs.push(runDir);
    if (rel.ok) return { ...outcome, status: "released", closed: true };
    // An unverified release stays unresolved for the life of the worker: a later drain must
    // still report it rather than claim the seat is idle.
    this.unresolvedReleases += 1;
    if (runDir) {
      try {
        writeFileSync(path.join(runDir, UNRESOLVED_RELEASE_MARKER), "", { flag: "wx" });
      } catch (err) {
        if (err.code !== "EEXIST") this.logFn(`[cloud-worker] Lease ${leaseId}: could not mark run directory for retention`);
      }
    }
    this.logFn(`[cloud-worker] Lease ${leaseId}: release unresolved (${statusCode === null ? "no HTTP response" : `HTTP ${statusCode}`})`);
    return { ...outcome, status: "release_unresolved", statusCode, closed: false };
  }

  async _releaseForShutdown(lease, runDir) {
    if (this.estopActive().active) return { status: "frozen", reason: "estop_freeze_active", leaseId: lease.leaseId, closed: false };
    return this._release(lease, { exitCode: 143, reason: "worker_shutdown" }, runDir);
  }

  async executeLease(lease, options = {}) {
    if (this.stopping) return { status: "stopping", leaseId: lease.leaseId, closed: false };
    this.running += 1;
    try {
      return await this._executeLease(lease, options);
    } finally {
      this.running -= 1;
    }
  }

  async _executeLease(lease, { issue = null, runnerOverride = null } = {}) {
    const leaseId = lease.leaseId;
    if (this.stopping) return this._releaseForShutdown(lease);
    if (this.estopActive().active) return { status: "frozen", reason: "estop_freeze_active", leaseId, closed: false };
    const slug = String(lease.agentSlug || "").trim().toLowerCase();

    // Defence in depth: the sidecar already routes only cloud seats here. Anything else goes back untouched.
    if (!Object.hasOwn(this.adapters, slug)) {
      this.logFn(`[cloud-worker] Lease ${leaseId} is for "${slug || "(none)"}", not a ${this.role} seat; releasing it unrun`);
      return this._release(lease, { exitCode: 3, reason: "agent_not_cloud_executable" });
    }

    const issueKey = lease.identifier || lease.issueKey || issue?.identifier || "JOSA-0";
    const runDir = resolveRunDir({ runsDir: this.runsDir, issueKey, runId: lease.runId || leaseId });
    mkdirSync(runDir, { recursive: true });

    const childEnv = buildSanitizedChildEnv({
      baseEnv: this.baseEnv,
      leaseId,
      extraEnv: {
        ...buildAdapterTaskEnv({ lease, issue, workDir: runDir, apiUrl: this.apiUrl, companyId: lease.companyId }),
        ...Object.fromEntries(Object.entries(lease.extraEnv || {}).filter(([k]) => !ORIGIN_ENV_KEYS.includes(k))),
        PAPERCLIP_ESTOP_FILE: this.estopPath,
      },
    });
    const origin = await originForLease({ issue, intakePath: this.cloudIntakePath, importFn: this.importFn, isStopping: () => this.stopping });
    if (this.stopping) return this._releaseForShutdown(lease, runDir);

    // Server-created remote run: hand the adapter that run's own identity (run id + run token) so its comments and
    // updates are attributed exactly as if Paperclip had spawned it itself. The adapter then reads the task itself.
    if (lease.kind === "remote_run" && lease.runEnv && typeof lease.runEnv === "object") {
      for (const [k, v] of Object.entries(lease.runEnv)) {
        if (REMOTE_RUN_ENV_ALLOWLIST.test(k) && typeof v === "string") childEnv[k] = v;
      }
      delete childEnv.PAPERCLIP_PROMPT;
    }
    // A longer per-agent run limit must also reach the adapter's own wrapper timeout; leave 60 s for it to report.
    if (Number(lease.timeoutMs) > DEFAULT_TIMEOUT_MS && !childEnv.PAPERCLIP_WRAPPER_TIMEOUT_MS) {
      childEnv.PAPERCLIP_WRAPPER_TIMEOUT_MS = String(Number(lease.timeoutMs) - 60 * 1000);
    }
    // Applied last: nothing from the lease or the server can clear or replace the mark.
    if (origin.cloud) {
      delete childEnv.PC_TASK_APPROVED_ID;
      Object.assign(childEnv, origin.env);
    }

    const executable = process.execPath;
    const args = [resolveAgentAdapterScript(slug, this.adaptersDir, this.adapters), ...(CLOUD_AGENT_ARGS[slug] || []), ...(Array.isArray(lease.args) ? lease.args : [])];

    if (this.estopActive().active) return { status: "frozen", reason: "estop_freeze_active", leaseId, closed: false };
    const abortController = new AbortController();
    this.active.set(leaseId, abortController);
    // Poll delivery does not prove the lease is still ours; confirm after preparing the adapter.
    const confirmation = await this.sendHeartbeat(leaseId, abortController.signal);
    const stopped = this.estopActive().active;
    if (this.stopping || stopped || !(confirmation.expiresAt > Date.now())) {
      this.active.delete(leaseId);
      if (stopped) return { status: "frozen", reason: "estop_freeze_active", leaseId, closed: false };
      if (this.stopping && !confirmation.fenced) return this._releaseForShutdown(lease, runDir);
      this.logFn(`[cloud-worker] Lease ${leaseId}: pre-spawn heartbeat did not confirm ownership`);
      return confirmation.fenced
        ? { status: "fenced", fencedStatus: confirmation.status, leaseId, closed: false }
        : { status: "lease_unconfirmed", statusCode: confirmation.status, leaseId, closed: false };
    }
    let fencedStatus = null;
    let expiresAt = confirmation.expiresAt;
    let expiryTimer;
    let renewing = false;
    const fence = (status) => {
      if (abortController.signal.aborted) return;
      fencedStatus = status;
      abortController.abort();
      this.logFn(`[cloud-worker] Lease ${leaseId} fenced (${status}); stopping the child, keeping ${runDir}`);
    };
    const armExpiry = () => {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => fence("lease_expired"), expiresAt - Date.now());
      expiryTimer.unref?.();
    };
    // Enforce the last confirmed expiry independently of a heartbeat in flight.
    armExpiry();
    const hbTimer = setInterval(async () => {
      if (abortController.signal.aborted) return;
      if (this.estopActive().active) return fence("estop");
      if (Date.now() >= expiresAt) return fence("lease_expired");
      if (renewing) return;
      renewing = true;
      const hb = await this.sendHeartbeat(leaseId, abortController.signal);
      renewing = false;
      if (abortController.signal.aborted) return;
      if (Date.now() >= expiresAt) return fence("lease_expired");
      if (hb.fenced) return fence(hb.status);
      if (!(hb.expiresAt > Date.now())) return fence("renewal_unconfirmed");
      expiresAt = hb.expiresAt;
      armExpiry();
    }, this.heartbeatMs);
    hbTimer.unref?.();

    // On a stop, do not wait for the adapter's own exit before stopping what it started.
    const clearUp = () => { void this.killStraysFn?.(); };
    abortController.signal.addEventListener("abort", clearUp, { once: true });
    let runResult;
    try {
      runResult = runnerOverride
        ? await runnerOverride({ lease, issue, runDir, childEnv, executable, args, abortSignal: abortController.signal })
        : await runIsolatedChild({
            executable, args, cwd: runDir, env: childEnv, timeoutMs: lease.timeoutMs || DEFAULT_TIMEOUT_MS,
            postExitMs: this.postExitMs, spawnFn: this.spawnFn, abortSignal: abortController.signal,
          });
      if (this.estopActive().active) fence("estop");
      else if (Date.now() >= expiresAt) fence("lease_expired");
    } finally {
      abortController.signal.removeEventListener("abort", clearUp);
      if (this.killStraysFn && !(await this.killStraysFn())) {
        // Never run a second job beside what is left of this one. The stop below ends the whole control group.
        this.logFn(`[cloud-worker] Lease ${leaseId}: could not clear up after the job; taking no more jobs`);
        this.readyFn = async () => ({ ok: false, detail: "the last job left something running" });
        this.readyAt = null;
      }
      if (runResult?.exitCode !== 0) this.readyAt = null;
      // Heartbeats stay up through completion so a slow ownership proof cannot expire the lease.
    }

    const stopRenewal = () => {
      clearInterval(hbTimer);
      clearTimeout(expiryTimer);
      abortController.abort();
      this.active.delete(leaseId);
    };
    try {

    // Stopped by shutdown (systemd stop): hand the lease back now so the shim fails fast instead of waiting out the TTL.
    if (this.stopping && !fencedStatus) return this._releaseForShutdown(lease, runDir);
    if (fencedStatus || runResult?.fenced) {
      this.preservedRunDirs.push(runDir);
      return { status: "fenced", fencedStatus: fencedStatus || 409, leaseId, runDir, runDirPreserved: true, closed: false };
    }

    // Option A patient-details tier on what goes back to Paperclip. A hit withholds the text; the run still closes.
    let exitCode = runResult?.exitCode ?? 1;
    let summary = String(runResult?.stdout || "");
    const phi = checkPaperclipPhi({ title: lease.issueTitle || issue?.title || "", body: summary, exitCode });
    if (phi.blocked) {
      this.logFn(`[cloud-worker] Lease ${leaseId}: result withheld by the patient-details filter (${phi.reasons.join(",")})`);
      summary = "[cloud-worker] Result withheld: it matched the patient-details filter. The adapter's own issue comment is unaffected.";
      exitCode = exitCode === 0 ? 1 : exitCode;
    }

    const completion = { workerId: this.workerId, exitCode, worktreePath: runDir, summary };
    let body = JSON.stringify(completion);
    const withheldForSize = Buffer.byteLength(body) > MAX_COMPLETION_BYTES;
    if (withheldForSize && !phi.blocked) {
      // The sidecar maps zero to done. Preserve the adapter result locally, not as delivery proof.
      if (completion.exitCode === 0) completion.exitCode = 1;
      completion.summary = "[cloud-worker] Result withheld: the completion exceeded the sidecar size limit.";
      body = JSON.stringify(completion);
    }
    const bodyTooLarge = withheldForSize && Buffer.byteLength(body) > MAX_COMPLETION_BYTES;
    if (!bodyTooLarge) {
      const renewed = await this.sendHeartbeat(leaseId, abortController.signal);
      if (renewed.expiresAt > Date.now()) {
        expiresAt = renewed.expiresAt;
        armExpiry();
      }
    }
    const retryUntil = Date.now() + this.completionRetryForMs;
    const completed = bodyTooLarge ? null : await this._leaseClient().complete(leaseId, body, {
      expectedRunId: lease.runId,
      expectedIssueId: lease.issueId,
      timeoutMs: COMPLETION_TIMEOUT_MS,
      retryMs: this.completionRetryMs,
      retryForMs: this.completionRetryForMs,
      retryUntil,
      canContinueRetry: () => !this.stopping && !this.estopActive().active,
      requireRetryLeaseId: true,
    });
    if (!completed?.ok) {
      this.preservedRunDirs.push(runDir);
      try {
        writeFileSync(path.join(runDir, UNRESOLVED_COMPLETION_MARKER), "", { flag: "wx" });
      } catch (err) {
        if (err.code !== "EEXIST") this.logFn(`[cloud-worker] Lease ${leaseId}: could not mark ${runDir} to survive boot housekeeping`);
      }
      const statusCode = completed?.statusCode ?? null;
      const reason = bodyTooLarge ? "completion_body_too_large" : completed.reason;
      this.logFn(`[cloud-worker] Lease ${leaseId}: completion unresolved (${reason}${statusCode === null ? "" : `; HTTP ${statusCode}`}); keeping ${runDir}`);
      const outcome = { statusCode, reason, leaseId, runDir, exitCode, runDirPreserved: true, closed: false };
      if (completed?.fenced) return { ...outcome, status: "fenced", fencedStatus: statusCode };
      // An unconfirmed settlement stays unresolved for the life of the worker: a later drain
      // must still report it rather than claim the seat is idle.
      this.unresolvedCompletions += 1;
      return { ...outcome, status: "completion_unresolved" };
    }
    const receipt = completed.receipt;
    // The sidecar acknowledged this completion although Paperclip had already cancelled the run (the run's own
    // terminal write closed the task first). The work is done; say so, because the board shows the run cancelled.
    if (receipt.lateAfterCancel === true) {
      this.logFn(`[cloud-worker] Lease ${leaseId}: completion accepted after Paperclip cancelled the run (the task was already closed by this run)`);
    }
    if (receipt.lateAfterExpiry === true) {
      this.logFn(`[cloud-worker] Lease ${leaseId}: completion accepted after the lease expired`);
    }
    if (exitCode === 0 && !withheldForSize && !this.keepRuns) rmSync(runDir, { recursive: true, force: true });
    return {
      status: phi.blocked || withheldForSize ? "withheld" : exitCode === 0 ? "completed" : "failed",
      leaseId, runDir, exitCode, closed: true,
    };
    } finally {
      stopRenewal();
    }
  }

  /** Stop claiming, kill running children, and give the loops a moment to hand their leases back. */
  async shutdown(graceMs = 20_000) {
    this.stopping = true;
    this.checkin.stop?.();
    for (const ac of this.active.values()) ac.abort();
    const deadline = Date.now() + graceMs;
    let remaining;
    while (this.running > 0 && (remaining = deadline - Date.now()) > 0) {
      await new Promise((r) => setTimeout(r, Math.min(100, remaining)));
    }
    const pending = this.running;
    const { unresolvedReleases, unresolvedCompletions } = this;
    return {
      status: pending || unresolvedReleases || unresolvedCompletions ? "drain_unresolved" : "drained",
      pending, unresolvedReleases, unresolvedCompletions,
    };
  }
}

async function main() {
  const flags = new Set(process.argv.slice(2));
  const worker = new PaperclipCloudWorker();

  if (flags.has("--dry-run")) {
    const adapters = Object.fromEntries(Object.keys(worker.adapters).map((s) => [s, existsSync(resolveAgentAdapterScript(s, worker.adaptersDir, worker.adapters))]));
    const health = await worker.fetchFn(`${worker.sidecarUrl}/healthz`).then((r) => r.ok, () => false);
    process.stdout.write(`${JSON.stringify({
      ok: true, mode: "dry-run", workerId: worker.workerId, sidecar: worker.sidecarUrl, sidecarHealthy: health,
      tokenPresent: Boolean(worker.workerToken), adapters, estop: worker.estopActive(),
    })}\n`);
    return;
  }

  if (!worker.workerToken) {
    process.stderr.write("[cloud-worker] Fatal: no worker key (PAPERCLIP_WORKER_TOKEN or PAPERCLIP_WORKER_TOKEN_FILE); refusing to start\n");
    process.exit(78); // EX_CONFIG
  }
  worker.boot();
  worker.checkin.start();
  const stop = () => {
    if (worker.stopping) return;
    void worker.shutdown().then(({ status, pending, unresolvedReleases, unresolvedCompletions }) => {
      if (status === "drained") process.exit(0);
      try {
        writeSync(2, `[cloud-worker] Shutdown drain unresolved (pending=${pending}; unverified releases=${unresolvedReleases}; unverified completions=${unresolvedCompletions})\n`);
      } finally {
        process.exit(1);
      }
    }, () => process.exit(1));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  if (flags.has("--once")) {
    const result = await worker.pollOnce();
    if (!worker.stopping) process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  // Clearing up after a coder job stops everything else in the service, so that role never runs two at once.
  const slots = worker.role === "coder" ? 1 : Math.max(1, Math.min(8, Number(process.env.PAPERCLIP_CLOUD_WORKER_SLOTS) || 2));
  worker.logFn(`[cloud-worker] starting ${slots} poll slot(s)`);
  const loop = async (slot) => {
    if (slot > 0) await new Promise((r) => setTimeout(r, slot * 700));
    while (!worker.stopping) {
      let pause = 2000;
      try {
        const r = await worker.pollOnce();
        worker.checkin.record(r); worker.checkin.tick();
        if (r.status === "frozen") pause = 10_000;
        else if (r.status === "not_ready") pause = 60_000;
        else if (r.status === "poll_error") pause = r.statusCode === 401 || r.statusCode === 403 ? 30_000 : 5_000;
        if (r.status === "poll_error") worker.logFn(`[cloud-worker] poll error HTTP ${r.statusCode} (slot ${slot})`);
      } catch (err) {
        pause = 5_000;
        worker.checkin.record(err); worker.checkin.tick();
        worker.logFn(`[cloud-worker] Poll loop error (slot ${slot}): ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, pause));
    }
  };
  await Promise.all(Array.from({ length: slots }, (_, i) => loop(i)));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`[cloud-worker] Fatal: ${redactForStoreSend(err.message)}\n`);
    process.exit(1);
  });
}
