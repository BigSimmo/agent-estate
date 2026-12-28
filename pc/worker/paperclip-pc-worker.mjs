#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { applyItem8RoutePolicy, redactForStoreSend } from "./phi-filter.mjs";

// Per-worker key file (written once from the cloud key store; user-only ACL). Never logged.
export const DEFAULT_WORKER_TOKEN_FILE = path.join(os.homedir(), ".paperclip", "secrets", "pc-worker.key");

export function readTokenFile(file) {
  if (!file) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

export const DEFAULT_SIDECAR_URL = "https://paperclip-cloud.tail24aece.ts.net:443";
export const DEFAULT_WORKTREE_BASE = "D:\\Worktrees\\_paperclip";
export const DEFAULT_ACTIVE_RUNS_DIR = "C:\\Users\\joshs\\.paperclip\\adapters\\.active-runs";
export const DEFAULT_ADAPTERS_DIR = "C:\\Users\\joshs\\.paperclip\\adapters";
export const DEFAULT_FREEZE_DIR = "C:\\Users\\joshs\\AppData\\Local\\hermes";
export const DEFAULT_POLL_WAIT_SEC = 15;
export const DEFAULT_HEARTBEAT_MS = 60_000;
export const DEFAULT_POST_EXIT_MS = 3_000;
export const DEFAULT_BOOT_THRESHOLD_SEC = 1800;
const MAX_COMPLETION_BYTES = 256 * 1024; // Limit for the whole serialized UTF-8 body.
const COMPLETION_TIMEOUT_MS = 15_000;
const COMPLETION_RETRY_MS = 2_000;
const COMPLETION_RETRY_FOR_MS = 150_000; // Well inside the lease, which outlives the last heartbeat by its TTL.
const HEARTBEAT_TIMEOUT_MS = 15_000;
const RELAY_TIMEOUT_MS = 15_000;
const HEARTBEAT_RETRY_BASE_MS = 1_000;
const HEARTBEAT_RETRY_MAX_MS = 8_000;
const HEARTBEAT_EXPIRY_MARGIN_MS = 5_000;
const STANDBY_CACHE_TTL_MS = 60_000;
const POLL_BACKOFF_BASE_MS = 2_000;
const POLL_BACKOFF_MAX_MS = 60_000;
const OUTPUT_HEAD_BYTES = 16 * 1024;
const OUTPUT_TAIL_BYTES = 512 * 1024;
const jitter250 = () => Math.floor(Math.random() * 250);
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const PC_AGENT_SLUGS = new Set([
  "claude-cli",
  "codex",
  "antigravity",
  "grokbot",
  "hermes-local",
  "openclaw-local",
  "claude-desktop",
  "hermes-cloud",
  "openclaw-cloud",
  "summarizer",
]);

// Live Dec 9 adapter filenames in C:\Users\joshs\.paperclip\adapters\ (verified read-only).
// Slugs and filenames differ for 4 of the 6 seats.
export const AGENT_ADAPTER_FILES = Object.freeze({
  "claude-cli": "run-claude.mjs",
  codex: "run-codex.mjs",
  antigravity: "run-agy.mjs",
  grokbot: "run-grok.mjs",
  "hermes-local": "run-hermes-local.mjs",
  "openclaw-local": "run-openclaw.mjs",
  // Remote-run only (the cloud server creates the run; the sidecar never self-claims these).
  "claude-desktop": "run-claude-desktop.mjs",
  "hermes-cloud": "run-hermes-cloud.mjs",
  "openclaw-cloud": "run-openclaw.mjs",
  // Live-only addition made 24 Dec 2026 01:02 Perth on the PC: the Summarizer seat runs through the Codex adapter.
  summarizer: "run-codex.mjs",
});

/** Extra fixed adapter args, as in each agent's original Paperclip process config. */
export const AGENT_ADAPTER_ARGS = Object.freeze({
  "openclaw-cloud": ["--target", "cloud"],
});

export function resolveAgentAdapterScript(agentSlug, adaptersDir = DEFAULT_ADAPTERS_DIR) {
  const slug = String(agentSlug ?? "").trim().toLowerCase();
  if (!PC_AGENT_SLUGS.has(slug) || !AGENT_ADAPTER_FILES[slug]) {
    throw new Error(`Unsupported PC agent slug: ${slug || "(empty)"}`);
  }
  return path.join(adaptersDir, AGENT_ADAPTER_FILES[slug]);
}

/**
 * The live adapters (paperclip-run-helper.mjs resolvePaperclipTaskBrief) only act when they get a
 * prompt: via PAPERCLIP_PROMPT, or by fetching the issue with PAPERCLIP_API_KEY + PAPERCLIP_RUN_ID.
 * The worker deliberately strips those two, so it hands the brief over via PAPERCLIP_PROMPT
 * plus the non-secret context vars the adapters read.
 */
export function buildAdapterTaskEnv({ lease, issue, worktreePath, apiUrl, companyId }) {
  const identifier = lease?.identifier || issue?.identifier || "";
  const title = lease?.issueTitle || issue?.title || "";
  const description = String(issue?.description || "");
  const prompt = [
    `Paperclip task ${identifier}: ${title}`.trim(),
    description ? `\n${description}` : "",
    `\nWork ONLY inside ${worktreePath}. Do not push or close the issue; the PC worker reports the result.`,
  ].join("\n");
  const env = {
    PAPERCLIP_PROMPT: prompt,
    PAPERCLIP_WORKSPACE_CWD: worktreePath,
    PAPERCLIP_WAKE_REASON: lease?.wakeReason || "issue_assigned",
  };
  if (lease?.issueId || issue?.id) env.PAPERCLIP_ISSUE_ID = String(lease?.issueId || issue?.id);
  if (lease?.agentId) env.PAPERCLIP_AGENT_ID = String(lease.agentId);
  if (companyId || issue?.companyId) env.PAPERCLIP_COMPANY_ID = String(companyId || issue?.companyId);
  if (apiUrl) env.PAPERCLIP_API_URL = String(apiUrl);
  return env;
}

// 13 Dec 2026 (Lane 2, docs/hermes-cloud-pc-shell-approval-spec.md "Other routes in", route paperclip): every task an
// agent made (Hermes Cloud or any other) starts its PC agent marked PC_TASK_ORIGIN=hermes-cloud, so the agent's
// cloud-origin shell guard sends risky commands to Josh's approval card. Only an issue Josh made himself
// (createdByUserId, no createdByAgentId: the board's only user is Josh) runs unmarked. A "pc-task-origin:" line in an
// issue description can only add a mark, never clear one (kept as a fail-closed extra; Crosswalk, its former writer,
// was retired 15-18 Dec 2026 and the route is gone). Anything unreadable fails closed. OpenClaw seats get Cloud work marked; run-openclaw.mjs refuses only
// vital-set requests. The rules live in ai-rules/cloud-intake.mjs.
export const ORIGIN_ENV_KEYS = Object.freeze(["PC_TASK_ORIGIN", "PC_TASK_VIA", "PC_TASK_APPROVED_ID", "HERMES_TASK_ORIGIN"]);
export const DEFAULT_CLOUD_INTAKE = path.join(process.env.AI_RULES_DIR || path.join(os.homedir(), "ai-rules"), "cloud-intake.mjs");
const FAIL_CLOSED_ORIGIN = Object.freeze({ PC_TASK_ORIGIN: "hermes-cloud", PC_TASK_VIA: "paperclip" });

export function paperclipOriginTask(issue) {
  if (!issue || typeof issue !== "object") return null;
  const creators = [];
  if (issue.createdByAgentId) creators.push(`agent ${issue.createdByAgentId}`);
  else if (issue.createdByUserId) creators.push("josh");
  const markers = [...String(issue.description || "").matchAll(/^\s*pc-task-origin:\s*(.+?)\s*$/gim)].map((m) => m[1]);
  return { createdBy: [...creators, ...markers] };
}

export async function originForLease({ lease, issue, intakePath = DEFAULT_CLOUD_INTAKE, importFn = (u) => import(u) } = {}) {
  const task = paperclipOriginTask(issue);
  const via = "paperclip";
  let env;
  try {
    const intake = await importFn(pathToFileURL(intakePath).href);
    env = intake.originEnv(task ?? undefined, { board: "paperclip", via });
    if (!env || typeof env !== "object") throw new Error("no answer");
  } catch {
    env = { ...FAIL_CLOSED_ORIGIN, PC_TASK_VIA: via };
  }
  const cloud = Boolean(env.PC_TASK_ORIGIN);
  // 13 Dec 2026 (Josh's decision card 03:49Z "Yes, all four": agent-sent PC tasks allowed): agent-made work is no
  // longer refused for OpenClaw seats here. It starts marked, and run-openclaw.mjs refuses only vital-set requests
  // (delete, secrets, WA Health mail send, money, ESTOP).
  return { env, cloud, refuse: null };
}

export const STRIPPED_ENV_KEYS = [
  "PAPERCLIP_RUN_ID",
  "PAPERCLIP_API_KEY",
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
];

// ESTOP: use the canonical estopStatus (ai-rules/protect-ward-flow.mjs, the function `estop.mjs check` calls), so an ESTOP
// that is released (active:false), lapsed, or past the 7-day hold cap no longer freezes the worker. Corrupt, tampered,
// unreadable or empty-and-recent files still freeze (fail closed). If the library cannot be loaded, any ESTOP file freezes.
export const ESTOP_LIB = process.env.PC_WORKER_ESTOP_LIB
  || path.join(process.env.AI_RULES_DIR || "C:\\Users\\joshs\\ai-rules", "protect-ward-flow.mjs");
let estopStatusFn = null;
try {
  if (existsSync(ESTOP_LIB)) {
    const mod = await import(pathToFileURL(ESTOP_LIB).href);
    if (typeof mod.estopStatus === "function") estopStatusFn = mod.estopStatus;
  }
} catch {
  estopStatusFn = null;
}

/** Expiry (ISO string) of a temporary local stop, or null when absent/invalid (caller then keeps a permanent stop). */
function readEstopExpiry(file) {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    const ms = Date.parse(String(j?.expires_at ?? ""));
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

/**
 * Check ESTOP and stop-all-agents.json freeze markers.
 * ESTOP path: HERMES_ESTOP_PATH if set, else <freeze dir>/ESTOP.
 */
export function checkFreezeMarker({ freezeDir = null, env = process.env, nowMs = Date.now() } = {}) {
  const envMap = env && typeof env === "object" ? env : {};
  const overrideDir = String(envMap.HERMES_FREEZE_DIR ?? "").trim();
  const baseDir = freezeDir ? String(freezeDir) : overrideDir || DEFAULT_FREEZE_DIR;

  const estopPath = String(envMap.HERMES_ESTOP_PATH ?? "").trim() || path.join(baseDir, "ESTOP");
  if (existsSync(estopPath)) {
    let estopBlocked = true;
    if (estopStatusFn) {
      try {
        estopBlocked = estopStatusFn({ estopPath, now: nowMs })?.blocked !== false;
      } catch {
        estopBlocked = true;
      }
    }
    if (estopBlocked) return { frozen: true, reason: "estop_freeze_active", path: estopPath, expiresAt: readEstopExpiry(estopPath) };
  }

  const statePath = path.join(baseDir, "scripts", "state", "stop-all-agents.json");
  if (existsSync(statePath)) {
    try {
      const data = JSON.parse(readFileSync(statePath, "utf8"));
      if (data && typeof data === "object" && data.active === true) {
        if (data.expires_at) {
          const expMs = Date.parse(String(data.expires_at));
          if (Number.isFinite(expMs) && nowMs >= expMs) {
            return { frozen: false, reason: "" };
          }
        }
        const expMs = Date.parse(String(data.expires_at ?? ""));
        return {
          frozen: true,
          reason: "stop_all_agents_freeze_active",
          path: statePath,
          expiresAt: Number.isFinite(expMs) ? new Date(expMs).toISOString() : null,
        };
      }
    } catch {
      return { frozen: true, reason: "stop_all_agents_freeze_active", path: statePath };
    }
  }
  return { frozen: false, reason: "" };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function defaultWorkerLockPath() {
  return process.env.PAPERCLIP_PC_WORKER_LOCK ||
    path.win32.join(path.win32.dirname(DEFAULT_ACTIVE_RUNS_DIR), ".pc-worker.lock");
}

const LOCK_YOUNG_UNPARSABLE_MS = 30_000;
const LOCK_STALE_MTIME_MS = 5 * 60_000;
const LOCK_TOUCH_INTERVAL_MS = 60_000;

function readLockFile(lockPath) {
  let raw;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch {
    return { raw: null, holder: null };
  }
  try {
    return { raw, holder: JSON.parse(raw) };
  } catch {
    return { raw, holder: null };
  }
}

/**
 * Single-instance lock. The file is created atomically (content written to a temp file, then
 * hard-linked to the lock path, which fails if it exists), holding {pid, startedAt}. A live holder
 * whose lock file is being refreshed means another worker is running. A dead holder, or a live pid
 * whose lock mtime is older than 5 minutes (pid reuse), is stale.
 * (mtime staleness is best-effort across long sleep/Modern Standby, >5 min.) An unparsable lock younger than
 * 30 s is treated as held (its creator may still be writing). A stale lock is moved aside only if
 * its content is unchanged since it was read, then creation is retried.
 */
export function acquireSingleInstanceLock({
  lockPath = defaultWorkerLockPath(),
  pid = process.pid,
  isPidAliveFn = isPidAlive,
  now = () => Date.now(),
} = {}) {
  mkdirSync(path.dirname(lockPath), { recursive: true });
  return withLockGate(lockPath, () => acquireUnderGate(lockPath, pid, isPidAliveFn, now))
    ?? { acquired: false, holder: null, lockPath };
}

function withLockGate(lockPath, action) {
  // Hold a process-scoped file lock through revalidation, rename and publication.
  // Never unlink this gate. A crash releases its OS lock without an expiry race.
  const gate = new DatabaseSync(lockPath + ".gate.sqlite");
  try {
    try {
      gate.exec("BEGIN IMMEDIATE");
    } catch (err) {
      if (err.errcode === 5) return null; // SQLITE_BUSY
      throw err;
    }
    return action();
  } finally {
    gate.close();
  }
}

function acquireUnderGate(lockPath, pid, isPidAliveFn, now) {
  const content = JSON.stringify({ pid, owner: randomUUID(), startedAt: new Date(now()).toISOString(), startedAtMs: now() });
  let touchTimer;
  const release = () => {
    clearInterval(touchTimer);
    try {
      withLockGate(lockPath, () => {
        if (readLockFile(lockPath).raw === content) unlinkSync(lockPath);
      });
    } catch {
      // Already gone or taken over.
    }
  };
  const tryCreate = () => {
    const tmp = `${lockPath}.${pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, content, { flag: "wx" });
    try {
      linkSync(tmp, lockPath);
      return true;
    } catch (err) {
      if (err?.code === "EEXIST") return false;
      throw err;
    } finally {
      try { unlinkSync(tmp); } catch { /* temp already gone */ }
    }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryCreate()) {
      // Heartbeat the lock so a reused pid cannot keep a dead worker's lock alive.
      touchTimer = setInterval(() => {
        try {
          withLockGate(lockPath, () => {
            if (readLockFile(lockPath).raw !== content) return clearInterval(touchTimer);
            const t = new Date();
            utimesSync(lockPath, t, t);
          });
        } catch { /* lock gone */ }
      }, LOCK_TOUCH_INTERVAL_MS);
      touchTimer.unref?.();
      return { acquired: true, release, lockPath };
    }
    const { raw, holder } = readLockFile(lockPath);
    let ageMs = 0;
    try {
      ageMs = now() - statSync(lockPath).mtimeMs;
    } catch {
      continue; // vanished between create and stat: retry the create
    }
    const holderPid = Number(holder?.pid);
    if (raw === null) continue;
    if (!Number.isInteger(holderPid)) {
      if (ageMs < LOCK_YOUNG_UNPARSABLE_MS) return { acquired: false, holder: null, lockPath };
    } else if (holderPid !== pid && isPidAliveFn(holderPid) && ageMs < LOCK_STALE_MTIME_MS) {
      return { acquired: false, holder, lockPath };
    }
    // Stale. Move it aside only if it is still exactly what was judged stale.
    const reread = readLockFile(lockPath);
    if (reread.raw !== raw) continue;
    const aside = `${lockPath}.stale.${pid}.${Math.random().toString(36).slice(2)}`;
    try {
      renameSync(lockPath, aside);
    } catch {
      continue;
    }
    // Verify what was moved is what we judged stale; if a fresh lock slipped in, put it back.
    const moved = readLockFile(aside);
    if (moved.raw !== raw) {
      try { linkSync(aside, lockPath); } catch { /* someone created a new one; theirs wins */ }
    }
    try { unlinkSync(aside); } catch { /* ignore */ }
  }
  return { acquired: false, holder: null, lockPath };
}

/**
 * Reap stale `.active-runs/<agent>/*.json` lockfiles on boot.
 */
export function reapStaleActiveRuns({
  activeRunsDir = DEFAULT_ACTIVE_RUNS_DIR,
  isPidAliveFn = isPidAlive,
  maxAgeMs = 12 * 60 * 60 * 1000,
  nowMs = Date.now(),
} = {}) {
  const reaped = [];
  const kept = [];
  if (!existsSync(activeRunsDir)) {
    return { reaped, kept };
  }

  for (const agentEntry of readdirSync(activeRunsDir, { withFileTypes: true })) {
    if (!agentEntry.isDirectory()) continue;
    const agentDir = path.join(activeRunsDir, agentEntry.name);
    for (const fileEntry of readdirSync(agentDir, { withFileTypes: true })) {
      if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json")) continue;
      const fullPath = path.join(agentDir, fileEntry.name);
      let shouldReap = false;
      let reason = "unknown";
      try {
        const raw = JSON.parse(readFileSync(fullPath, "utf8"));
        const pid = Number.parseInt(String(raw?.pid ?? ""), 10);
        const startedAtMs = raw?.startedAt ? Date.parse(String(raw.startedAt)) : NaN;
        if (!Number.isInteger(pid) || pid <= 0) {
          shouldReap = true;
          reason = "missing_pid";
        } else if (!isPidAliveFn(pid)) {
          shouldReap = true;
          reason = "dead_pid";
        } else if (Number.isFinite(startedAtMs) && nowMs - startedAtMs > maxAgeMs) {
          shouldReap = true;
          reason = "expired_age";
        }
      } catch {
        shouldReap = true;
        reason = "corrupt_json";
      }

      if (shouldReap) {
        try {
          unlinkSync(fullPath);
          reaped.push({ path: fullPath, reason });
        } catch {
          // Best-effort reap
        }
      } else {
        kept.push({ path: fullPath });
      }
    }
  }
  return { reaped, kept };
}

/**
 * Parse Windows `query user` output to check whether an Active interactive session exists.
 */
export function parseQueryUserActiveSession(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length <= 1) return false;
  for (let i = 1; i < lines.length; i += 1) {
    // Typical columns: USERNAME  SESSIONNAME  ID  STATE  IDLE TIME  LOGON TIME
    if (/\bActive\b/i.test(lines[i])) {
      return true;
    }
  }
  return false;
}

/**
 * Parse `tasklist.exe /FO CSV /NH` output for Windows 11 Home (where `query.exe` is absent).
 * Returns true only when an interactive `explorer.exe` session exists and `LogonUI.exe` is not active.
 */
export function parseTasklistInteractiveSession(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  let hasExplorer = false;
  for (const line of lines) {
    if (!line.startsWith("\"") || !line.endsWith("\"")) continue;
    const cols = line.slice(1, -1).split("\",\"");
    if (cols.length < 4) continue;
    const image = cols[0].trim().toLowerCase();
    const sessionName = cols[2].trim().toLowerCase();
    const sessionId = Number.parseInt(cols[3].trim(), 10);
    if (image === "logonui.exe") {
      return false;
    }
    if (image === "explorer.exe" && sessionName !== "services" && (!Number.isFinite(sessionId) || sessionId > 0)) {
      hasExplorer = true;
    }
  }
  return hasExplorer;
}

/**
 * Parse PowerShell CIM/process fallback output when both `query.exe` and `tasklist.exe` cannot be used.
 */
export function parseWin11HomePowershellProbe(stdout) {
  const text = String(stdout ?? "");
  const userMatch = /^USER=(.*)$/im.exec(text);
  const explorerMatch = /^EXPLORER=(true|false)$/im.exec(text);
  const logonUiMatch = /^LOGONUI=(true|false)$/im.exec(text);
  const user = userMatch ? userMatch[1].trim() : "";
  const explorerUp = explorerMatch ? explorerMatch[1].toLowerCase() === "true" : false;
  const logonUiUp = logonUiMatch ? logonUiMatch[1].toLowerCase() === "true" : true;
  return Boolean(user) && explorerUp && !logonUiUp;
}

function isMissingBinaryError(err) {
  if (!err) return false;
  if (String(err.code ?? "").toUpperCase() === "ENOENT") return true;
  return /\bENOENT\b/i.test(String(err.message ?? ""));
}

function isMissingBinaryResult(res) {
  if (!res || res.ok) return false;
  const code = String(res.errorCode ?? res.exitCode ?? "").toUpperCase();
  if (code === "ENOENT") return true;
  return /\bENOENT\b/i.test(String(res.stderr ?? ""));
}

const WIN11_HOME_PS_PROBE =
  "$u=(Get-CimInstance Win32_ComputerSystem).UserName;" +
  "$e=[bool](Get-Process -Name explorer -ErrorAction SilentlyContinue);" +
  "$l=[bool](Get-Process -Name LogonUI -ErrorAction SilentlyContinue);" +
  "\"USER=$u`nEXPLORER=$e`nLOGONUI=$l\"";

export function defaultWin11HomeSessionRunner({ execFileFn = execFile } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({
        ok: true,
        fallback: "non_win32",
        hasActiveSession: true,
        stdout: "USERNAME SESSIONNAME ID STATE\nuser console 1 Active\n",
        stderr: "",
        exitCode: 0,
      });
      return;
    }
    execFileFn("tasklist.exe", ["/FO", "CSV", "/NH"], { windowsHide: true, timeout: 12_000 }, (err, stdout, stderr) => {
      if (!err) {
        const hasActiveSession = parseTasklistInteractiveSession(stdout);
        resolve({
          ok: true,
          fallback: "win11_home_tasklist",
          hasActiveSession,
          stdout: hasActiveSession ? "USERNAME SESSIONNAME ID STATE\ninteractive console 1 Active\n" : "",
          stderr: String(stderr ?? ""),
          exitCode: 0,
        });
        return;
      }
      execFileFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WIN11_HOME_PS_PROBE],
        { windowsHide: true, timeout: 15_000 },
        (psErr, psStdout, psStderr) => {
          if (psErr) {
            resolve({
              ok: false,
              fallback: "win11_home_failed",
              hasActiveSession: false,
              stdout: "",
              stderr: String(psStderr || stderr || psErr.message || ""),
              exitCode: psErr.code ?? err.code ?? 1,
            });
            return;
          }
          const hasActiveSession = parseWin11HomePowershellProbe(psStdout);
          resolve({
            ok: true,
            fallback: "win11_home_powershell",
            hasActiveSession,
            stdout: hasActiveSession ? "USERNAME SESSIONNAME ID STATE\ninteractive console 1 Active\n" : "",
            stderr: String(psStderr ?? ""),
            exitCode: 0,
          });
        },
      );
    });
  });
}

export function defaultQueryUserRunner({ execFileFn = execFile, fallbackRunner = null } = {}) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve({ ok: true, stdout: "USERNAME SESSIONNAME ID STATE\nuser console 1 Active\n", exitCode: 0 });
      return;
    }
    execFileFn("query.exe", ["user"], { windowsHide: true, timeout: 5000 }, async (err, stdout, stderr) => {
      if (err) {
        // Windows 11 Home has no `query.exe`; fall back to a session probe rather than
        // treating a missing binary as "no interactive session".
        if (isMissingBinaryError(err)) {
          const fallback = fallbackRunner
            ? await fallbackRunner()
            : await defaultWin11HomeSessionRunner({ execFileFn });
          resolve(fallback);
          return;
        }
        // `query user` exits non-zero when no sessions exist on some builds
        resolve({ ok: false, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: err.code ?? 1 });
        return;
      }
      resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 });
    });
  });
}

/**
 * Detect Modern Standby S0 login screen using `query user` (no active interactive session)
 * combined with recent boot (NOT tailnet ping).
 */
export async function detectModernStandbyLoginScreen({
  queryUserRunner = defaultQueryUserRunner,
  fallbackSessionRunner = defaultWin11HomeSessionRunner,
  uptimeSecondsFn = () => os.uptime(),
  bootThresholdSeconds = DEFAULT_BOOT_THRESHOLD_SEC,
  skipProbeAfterBoot = false,
} = {}) {
  if (skipProbeAfterBoot) {
    const up = Number(uptimeSecondsFn()) || 0;
    if (up > bootThresholdSeconds) {
      // Past the boot window the answer is "not a login screen" whatever the probe says.
      return { isLoginScreen: false, hasActiveSession: true, uptimeSeconds: up, reason: "probe_skipped_after_boot_window" };
    }
  }
  let res = await queryUserRunner();
  if (isMissingBinaryResult(res) && typeof fallbackSessionRunner === "function") {
    res = await fallbackSessionRunner();
  }
  const hasActiveSession = typeof res?.hasActiveSession === "boolean"
    ? res.hasActiveSession
    : parseQueryUserActiveSession(res?.stdout);
  const uptimeSeconds = Number(uptimeSecondsFn()) || 0;
  const recentBoot = uptimeSeconds <= bootThresholdSeconds;

  if (!hasActiveSession && recentBoot) {
    return {
      isLoginScreen: true,
      hasActiveSession: false,
      uptimeSeconds,
      reason: "no_active_session_recent_boot",
    };
  }
  return {
    isLoginScreen: false,
    hasActiveSession,
    uptimeSeconds,
    reason: hasActiveSession ? "active_session_present" : "no_active_session_non_recent_boot",
  };
}

/**
 * Build sanitized child environment: strips PAPERCLIP_RUN_ID, PAPERCLIP_API_KEY,
 * and raw LLM API keys; injects PAPERCLIP_WORKER_LEASE_ID=<leaseId>.
 */
export function buildSanitizedChildEnv({ baseEnv = process.env, leaseId, extraEnv = {} } = {}) {
  if (!leaseId || typeof leaseId !== "string") {
    throw new Error("leaseId is required for child env");
  }
  const childEnv = { ...baseEnv, ...extraEnv };
  for (const key of STRIPPED_ENV_KEYS) {
    delete childEnv[key];
  }
  childEnv.PAPERCLIP_WORKER_LEASE_ID = leaseId;
  return childEnv;
}

export function forceKillWindowsTree(pid, execFileFn = execFile) {
  if (process.platform !== "win32" || !pid || pid <= 0) return;
  try {
    execFileFn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  } catch {
    // Best-effort tree termination
  }
}

// JOSA-996: the adapter's run budget starts at the lease grant (see pc/adapters/run-budget.mjs).
export function leaseStartEnv(lease) {
  const claimedAt = Number(lease?.claimedAt);
  return Number.isFinite(claimedAt) && claimedAt > 0
    ? { PAPERCLIP_LEASE_STARTED_AT: new Date(claimedAt).toISOString() }
    : {};
}

export function sanitizeWorktreeSegment(raw, fallback = "task") {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

export function resolveWorktreePath({ worktreeBase = DEFAULT_WORKTREE_BASE, issueKey, runId }) {
  const safeIssue = sanitizeWorktreeSegment(issueKey, "JOSA-0");
  const safeRun = sanitizeWorktreeSegment(runId, "run");
  return path.join(worktreeBase, `${safeIssue}-${safeRun}`);
}

/**
 * The caller proof for a lease, carried to the expiry its last confirmed heartbeat returned. Every renewal is checked
 * (same lease, expiry ahead) before it reaches here; without one the proof keeps the expiry it was granted with. A
 * receipt that names a different or unverified caller drops the proof, so the output is withheld.
 */
export function renewedCallerAuth(callerAuth, renewal) {
  if (!callerAuth || typeof callerAuth !== "object" || Array.isArray(callerAuth) || callerAuth.verified !== true) return null;
  if (!renewal || !Number.isFinite(renewal.expiresAt)) return callerAuth;
  const now = renewal.callerAuth;
  if (now !== undefined && (now?.verified !== true || now.agentId !== callerAuth.agentId ||
      now.verificationMethod !== callerAuth.verificationMethod)) return null;
  if (callerAuth.expiresAt === undefined || callerAuth.expiresAt === null) return callerAuth;
  return { ...callerAuth, expiresAt: renewal.expiresAt };
}

/**
 * Validate outbound Paperclip payload with the Item 8 route policy (verified allowlisted own-agent masks name+UMRN;
 * secrets/cards/TFN/Medicare/passport stay blocked everywhere; unverified/unlisted callers are blocked).
 */
export function validatePaperclipWritePayload(payload, { callerAuth = null, context, allowlist, allowedBoardUserIds } = {}) {
  const policy = applyItem8RoutePolicy(payload, callerAuth, {
    context,
    ...(allowlist ? { allowlist } : {}),
    ...(allowedBoardUserIds ? { allowedBoardUserIds } : {}),
  });
  if (!policy.allowed) {
    const err = new Error(`Item 8 patient/secret policy blocked write: ${policy.outcome}`);
    err.statusCode = 422;
    err.phiCheck = policy;
    throw err;
  }
  return policy;
}

/**
 * Redact any string bound for external logs or non-Paperclip surfaces.
 */
export function formatExternalLog(message) {
  return redactForStoreSend(String(message ?? ""));
}

const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Append already-redacted log lines to a file with simple size rotation.
 * PC_WORKER_LOG overrides the path ("off" disables); PC_WORKER_LOG_MAX_BYTES the rotation size.
 * File errors never throw; the first one is reported once via onError (default stderr).
 */
export function createFileLogger({ env = process.env, onError } = {}) {
  const configured = env.PC_WORKER_LOG;
  if (configured && configured.trim().toLowerCase() === "off") return () => {};
  const file = configured && configured.trim() ? configured.trim() : path.join(os.homedir(), ".paperclip", "logs", "pc-worker.log");
  const parsedMax = Number.parseInt(env.PC_WORKER_LOG_MAX_BYTES ?? "", 10);
  const maxBytes = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : DEFAULT_LOG_MAX_BYTES;
  const report = onError || ((err) => process.stderr.write(`[pc-worker] File logging disabled for this error: ${formatExternalLog(err?.message)}\n`));
  let reported = false;
  return (line) => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      try {
        if (statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
      }
      appendFileSync(file, `${line}\n`);
    } catch (err) {
      if (!reported) {
        reported = true;
        try { report(err); } catch { /* never crash on logging */ }
      }
    }
  };
}

/**
 * Execute an isolated child CLI process with:
 * - shell: false, windowsHide: true
 * - stripped env + PAPERCLIP_WORKER_LEASE_ID
 * - 3s postExitTimer for Windows inherited stdio handles
 * - taskkill /T /F on abort/fencing/timeout
 */
/** Keeps the first and last part of a stream; the middle is dropped and counted. */
export function createBoundedOutput({ headBytes = OUTPUT_HEAD_BYTES, tailBytes = OUTPUT_TAIL_BYTES } = {}) {
  let head = "";
  let headFull = false;
  let tail = "";
  let dropped = 0;
  const trim = () => {
    if (tail.length <= tailBytes) return;
    const cut = tail.length - tailBytes;
    dropped += Buffer.byteLength(tail.slice(0, cut));
    tail = tail.slice(cut);
  };
  return {
    append(text) {
      let s = String(text);
      if (!headFull) {
        const room = headBytes - head.length;
        head += s.slice(0, room);
        s = s.slice(room);
        if (head.length >= headBytes) headFull = true;
      }
      if (!s) return;
      tail += s;
      if (tail.length > tailBytes + 64 * 1024) trim();
    },
    toString() {
      trim();
      return dropped ? `${head}\n[truncated ${dropped} bytes]\n${tail}` : head + tail;
    },
  };
}

export function runIsolatedChild({
  executable,
  args = [],
  cwd,
  env,
  timeoutMs = 15 * 60 * 1000,
  postExitMs = DEFAULT_POST_EXIT_MS,
  spawnFn = spawn,
  execFileFn = execFile,
  abortSignal = null,
}) {
  return new Promise((resolve) => {
    const child = spawnFn(executable, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutBuf = createBoundedOutput();
    const stderrBuf = createBoundedOutput();
    let settled = false;
    let timedOut = false;
    let fenced = false;
    let postExitTimer = null;

    child.stdout?.on("data", (chunk) => {
      stdoutBuf.append(chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk) => {
      stderrBuf.append(chunk.toString("utf8"));
    });

    const killTree = () => {
      if (process.platform === "win32") {
        forceKillWindowsTree(child.pid, execFileFn);
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already dead
      }
    };

    const onAbort = () => {
      fenced = true;
      killTree();
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (postExitTimer) clearTimeout(postExitTimer);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    child.on("error", (err) => {
      finish({
        exitCode: 1,
        stdout: stdoutBuf.toString(),
        stderr: `${stderrBuf.toString()}\n[pc-worker] spawn error: ${err.message}`.trim(),
        timedOut: false,
        fenced,
        pid: child.pid ?? null,
      });
    });

    child.on("exit", (code) => {
      if (settled) return;
      postExitTimer = setTimeout(() => {
        if (settled) return;
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish({
          exitCode: fenced ? 143 : timedOut ? 124 : (typeof code === "number" ? code : 1),
          stdout: stdoutBuf.toString(),
          stderr: stderrBuf.toString(),
          timedOut,
          fenced,
          pid: child.pid ?? null,
        });
      }, postExitMs);
      postExitTimer.unref?.();
    });

    child.on("close", (code) => {
      finish({
        exitCode: fenced ? 143 : timedOut ? 124 : (typeof code === "number" ? code : 1),
        stdout: stdoutBuf.toString(),
        stderr: stderrBuf.toString(),
        timedOut,
        fenced,
        pid: child.pid ?? null,
      });
    });
  });
}

function defaultExecGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile("git.exe", args, { cwd, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`git ${args.join(" ")} failed: ${stderr || err.message}`));
        return;
      }
      resolve(String(stdout ?? ""));
    });
  });
}

export class PaperclipPcWorker {
  constructor(options = {}) {
    this.sidecarUrl = String(options.sidecarUrl || process.env.PAPERCLIP_LEASE_SIDECAR_URL || DEFAULT_SIDECAR_URL).replace(/\/+$/, "");
    this.workerToken = String(options.workerToken || process.env.PAPERCLIP_WORKER_TOKEN || readTokenFile(options.workerTokenFile ?? process.env.PAPERCLIP_WORKER_TOKEN_FILE ?? DEFAULT_WORKER_TOKEN_FILE) || "").trim();
    this.workerId = String(options.workerId || os.hostname());
    this.worktreeBase = options.worktreeBase || DEFAULT_WORKTREE_BASE;
    this.activeRunsDir = options.activeRunsDir || DEFAULT_ACTIVE_RUNS_DIR;
    this.adaptersDir = options.adaptersDir || DEFAULT_ADAPTERS_DIR;
    this.freezeDir = options.freezeDir || DEFAULT_FREEZE_DIR;
    this.pollWaitSec = options.pollWaitSec ?? DEFAULT_POLL_WAIT_SEC;
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.postExitMs = options.postExitMs ?? DEFAULT_POST_EXIT_MS;
    this.completionRetryMs = options.completionRetryMs ?? COMPLETION_RETRY_MS;
    this.completionRetryForMs = options.completionRetryForMs ?? COMPLETION_RETRY_FOR_MS;
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.spawnFn = options.spawnFn || spawn;
    this.cloudIntakePath = options.cloudIntakePath || DEFAULT_CLOUD_INTAKE;
    this.importFn = options.importFn;
    this.execFileFn = options.execFileFn || execFile;
    this.execGitFn = options.execGitFn || defaultExecGit;
    this.queryUserRunner = options.queryUserRunner || (() => defaultQueryUserRunner({ execFileFn: this.execFileFn }));
    this.fallbackSessionRunner = options.fallbackSessionRunner || (() => defaultWin11HomeSessionRunner({ execFileFn: this.execFileFn }));
    this.uptimeSecondsFn = options.uptimeSecondsFn || (() => os.uptime());
    this.logFn = options.logFn || defaultLogFn();
    this.preservedWorktrees = [];
    this.standbyTtlMs = options.standbyTtlMs ?? STANDBY_CACHE_TTL_MS;
    this.nowFn = options.nowFn || (() => Date.now());
    this.heartbeatSleepFn = options.heartbeatSleepFn || realSleep;
    this.heartbeatJitterFn = options.heartbeatJitterFn || jitter250;
    this._standbyCache = null;
  }

  // One probe result is shared by every slot for standbyTtlMs, including concurrent callers.
  _cachedStandbyProbe() {
    const now = this.nowFn();
    const c = this._standbyCache;
    if (c && now - c.at < this.standbyTtlMs) return c.promise;
    const promise = (async () => {
      let res = await this.queryUserRunner();
      if (isMissingBinaryResult(res) && typeof this.fallbackSessionRunner === "function") {
        res = await this.fallbackSessionRunner();
      }
      return res;
    })();
    this._standbyCache = { at: now, promise };
    promise.catch(() => {
      if (this._standbyCache?.promise === promise) this._standbyCache = null;
    });
    return promise;
  }

  _headers() {
    const h = { "content-type": "application/json" };
    if (this.workerToken) {
      h.authorization = `Bearer ${this.workerToken}`;
    }
    return h;
  }

  /**
   * Relay a local ESTOP / stop-all freeze to the cloud sidecar once per freeze episode,
   * so cloud-side jobs (sweeper, reconciler, lease claims) stop too. Best effort: the local
   * freeze already stops this worker even if the cloud is unreachable.
   */
  async relayEstopToCloud(reason, expiresAt = null) {
    if (this._estopRelayed) return { relayed: false, reason: "already_relayed" };
    if (!this.workerToken) return { relayed: false, reason: "no_worker_token" };
    try {
      const res = await this.fetchFn(`${this.sidecarUrl}/admin/estop`, {
        method: "POST",
        headers: this._headers(),
        body: JSON.stringify({ reason: `pc_${reason}`.slice(0, 120), ...(expiresAt ? { expires_at: expiresAt } : {}) }),
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
      if (res && res.ok) {
        this._estopRelayed = true;
        this.logFn("[pc-worker] Local ESTOP relayed to cloud sidecar");
        return { relayed: true };
      }
      return { relayed: false, reason: `http_${res ? res.status : "none"}` };
    } catch (err) {
      return { relayed: false, reason: "unreachable" };
    }
  }

  boot() {
    const reapResult = reapStaleActiveRuns({ activeRunsDir: this.activeRunsDir });
    this.logFn(`[pc-worker] Booted workerId=${this.workerId}; reaped=${reapResult.reaped.length}`);
    return reapResult;
  }

  async frozenResult(freeze) {
    this.logFn(`[pc-worker] Poll skipped: ${freeze.reason}`);
    const relay = await this.relayEstopToCloud(freeze.reason, freeze.expiresAt);
    return { status: "frozen", reason: freeze.reason, cloudEstop: relay };
  }

  async pollOnce({ runnerOverride = null, deferClaim = false, canClaim = () => true, running = () => true, lane = null } = {}) {
    const freeze = checkFreezeMarker({ freezeDir: this.freezeDir });
    if (freeze.frozen) return this.frozenResult(freeze);
    this._estopRelayed = false;

    if (deferClaim) return { status: "waiting_for_capacity" };

    const standby = await detectModernStandbyLoginScreen({
      queryUserRunner: () => this._cachedStandbyProbe(),
      fallbackSessionRunner: null,
      uptimeSecondsFn: this.uptimeSecondsFn,
      skipProbeAfterBoot: true,
    });
    if (standby.isLoginScreen) {
      this.logFn(`[pc-worker] Modern Standby login screen detected (${standby.reason}); skipping claim`);
      return { status: "waiting_for_pc", standby };
    }
    if (!running()) return { status: "stopped" };
    // The standby check can await slow OS work. Re-read capacity before sending a claim.
    if (!canClaim()) return { status: "waiting_for_capacity" };

    const laneParam = lane === "cloud" || lane === "pc" ? `&lane=${lane}` : "";
    const pollUrl = `${this.sidecarUrl}/worker-leases/poll?wait=${this.pollWaitSec}s&workerId=${encodeURIComponent(this.workerId)}${laneParam}`;
    // A long-poll must still end: the wait plus headroom bounds the request.
    const pollTimeoutMs = Math.max(15_000, (Number(this.pollWaitSec) || DEFAULT_POLL_WAIT_SEC) * 1000 + 15_000);
    const res = await this.fetchFn(pollUrl, {
      method: "GET",
      headers: this._headers(),
      signal: AbortSignal.timeout(pollTimeoutMs),
    });

    if (res.status === 204) {
      return { status: "idle" };
    }
    if (!res.ok) {
      const pollLane = laneParam ? lane : "default";
      this.logFn(`[pc-worker] Poll returned HTTP ${res.status} (lane ${pollLane})`);
      return { status: "poll_error", statusCode: res.status };
    }

    const payload = await res.json();
    const lease = payload?.lease ?? (payload?.leaseId ? payload : null);
    const issue = payload?.issue ?? null;
    if (!lease || !lease.leaseId) {
      return { status: "idle" };
    }

    return await this.executeLease(lease, { issue, runnerOverride, running });
  }

  async sendHeartbeat(leaseId, { deadline = Date.now() + HEARTBEAT_TIMEOUT_MS, stopSignal } = {}) {
    const url = `${this.sidecarUrl}/worker-leases/${encodeURIComponent(leaseId)}/heartbeat`;
    const timeout = new AbortController();
    const signal = stopSignal ? AbortSignal.any([stopSignal, timeout.signal]) : timeout.signal;
    const unavailable = { status: null, reason: "heartbeat_unavailable" };
    const remaining = deadline - Date.now();
    if (signal.aborted || remaining <= 0) return unavailable;
    const timer = setTimeout(() => timeout.abort(), remaining);
    let onAbort;
    try {
      return await Promise.race([
        new Promise((resolve) => {
          onAbort = () => resolve(unavailable);
          signal.addEventListener("abort", onAbort, { once: true });
        }),
        (async () => {
          const res = await this.fetchFn(url, {
            method: "POST",
            headers: this._headers(),
            body: JSON.stringify({ workerId: this.workerId, ts: new Date().toISOString() }),
            redirect: "error",
            signal,
          });
          if (res.status !== 200) {
            void res.body?.cancel().catch(() => {});
            return { status: res.status, reason: "heartbeat_http_error" };
          }
          const receipt = await res.json();
          const expiresAt = receipt?.lease?.expiresAt;
          const now = Date.now();
          if (signal.aborted || now >= deadline) return unavailable;
          return receipt?.ok === true && receipt.lease?.leaseId === leaseId && Number.isFinite(expiresAt) && expiresAt > now
            ? { status: 200, expiresAt, callerAuth: receipt.lease.verifiedCallerAuth }
            : { status: 200, reason: "unverified_heartbeat" };
        })(),
      ]);
    } catch {
      return unavailable;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async prepareWorktree(lease, issue = null) {
    const issueKey = lease.identifier || lease.issueKey || issue?.identifier || "JOSA-0";
    const worktreePath = resolveWorktreePath({
      worktreeBase: this.worktreeBase,
      issueKey,
      runId: lease.runId || lease.leaseId,
    });
    mkdirSync(path.dirname(worktreePath), { recursive: true });
    if (lease.repoDir && existsSync(lease.repoDir) && !lease.skipGitWorktree) {
      const branchName = `paperclip/${sanitizeWorktreeSegment(issueKey, "task")}-${sanitizeWorktreeSegment(lease.runId || lease.leaseId, "run")}`;
      if (!existsSync(worktreePath)) {
        await this.execGitFn(["worktree", "add", "-b", branchName, worktreePath, lease.baseRef || "HEAD"], lease.repoDir);
      }
    } else {
      mkdirSync(worktreePath, { recursive: true });
    }
    return worktreePath;
  }

  async executeLease(lease, { issue = null, runnerOverride = null, running = () => true } = {}) {
    const leaseId = lease.leaseId;
    if (!running()) return { status: "stopped", leaseId, pushed: false, closed: false };
    const freeze = checkFreezeMarker({ freezeDir: this.freezeDir });
    if (freeze.frozen) return this.frozenResult(freeze);
    const worktreePath = await this.prepareWorktree(lease, issue);
    const childEnv = buildSanitizedChildEnv({
      baseEnv: process.env,
      leaseId,
      extraEnv: {
        ...buildAdapterTaskEnv({
          lease,
          issue,
          worktreePath,
          apiUrl: this.sidecarUrl,
          companyId: lease.companyId,
        }),
        ...Object.fromEntries(Object.entries(lease.extraEnv || {}).filter(([k]) => !ORIGIN_ENV_KEYS.includes(k))),
      },
    });
    const origin = await originForLease({ lease, issue, intakePath: this.cloudIntakePath, importFn: this.importFn });

    // Server-created remote run: hand the adapter that run's own identity (run id + run token) so its
    // comments/updates are attributed exactly as if Paperclip had spawned it locally. The adapter then
    // reads the task itself, so the worker's "do not close the issue" prompt is dropped.
    if (lease.kind === "remote_run" && lease.runEnv && typeof lease.runEnv === "object") {
      for (const [k, v] of Object.entries(lease.runEnv)) {
        if (/^PAPERCLIP_[A-Z_]+$/.test(k) && k !== "PAPERCLIP_API_URL" && typeof v === "string") childEnv[k] = v;
      }
      delete childEnv.PAPERCLIP_PROMPT;
    }
    // 12 Dec 2026: a longer per-agent run limit (adapter env PAPERCLIP_REMOTE_RUN_TIMEOUT_MS -> lease.timeoutMs)
    // must also reach the PC wrapper, whose own default is 10 min. Leave 60 s for it to report before the worker kills it.
    if (Number(lease.timeoutMs) > 15 * 60 * 1000 && !childEnv.PAPERCLIP_WRAPPER_TIMEOUT_MS) {
      childEnv.PAPERCLIP_WRAPPER_TIMEOUT_MS = String(Number(lease.timeoutMs) - 60 * 1000);
    }
    // JOSA-996: the run budget starts when the lease is granted, not when the run was queued. The sidecar's
    // own deadline is claimedAt + timeoutMs, so the adapter measures from the same moment.
    Object.assign(childEnv, leaseStartEnv(lease));

    // Applied last, so nothing from the lease or the server can clear or replace the mark.
    if (origin.cloud) {
      delete childEnv.PC_TASK_APPROVED_ID;
      Object.assign(childEnv, origin.env);
    }

    let executable = lease.executable || process.execPath;
    let args = Array.isArray(lease.args) ? lease.args : [];
    if (!lease.executable && lease.agentSlug) {
      const adapterScript = resolveAgentAdapterScript(lease.agentSlug, this.adaptersDir);
      executable = process.execPath;
      args = [adapterScript, ...(AGENT_ADAPTER_ARGS[String(lease.agentSlug).toLowerCase()] || []), ...(Array.isArray(lease.args) ? lease.args : [])];
    }

    const preserve = (status, reason, statusCode = null) => {
      this.preservedWorktrees.push(worktreePath);
      this.logFn(`[pc-worker] Lease ${leaseId}: ${reason}${statusCode === null ? "" : ` (HTTP ${statusCode})`}; preserving ${worktreePath}`);
      return { status, reason, statusCode, ...(status === "fenced" ? { fencedStatus: statusCode } : {}),
        leaseId, worktreePath, worktreePreserved: true, pushed: false, closed: false };
    };

    // A poll response is not proof that the lease is still owned after local preparation.
    if (!running()) return preserve("stopped", "worker_stopped");
    const confirmation = await this.sendHeartbeat(leaseId);
    if (!running()) return preserve("stopped", "worker_stopped");
    const beforeStart = checkFreezeMarker({ freezeDir: this.freezeDir });
    if (beforeStart.frozen) return { ...preserve("frozen", beforeStart.reason), ...await this.frozenResult(beforeStart) };
    if (!(confirmation.expiresAt > Date.now())) {
      const fenced = confirmation.status === 409 || confirmation.status === 410;
      return preserve(fenced ? "fenced" : "lease_unconfirmed", confirmation.reason || "lease_expired", confirmation.status);
    }

    const abortController = new AbortController();
    const renewController = new AbortController();
    let expiresAt = confirmation.expiresAt;
    let renewal = confirmation;
    let leaseLoss;
    let freezeRelay;
    let hbTimer;
    let expiryTimer;
    const expired = { status: null, reason: "lease_expired" };
    const loseLease = (failure) => {
      if (abortController.signal.aborted) return; // first caller wins: a later expiry must not overwrite a freeze
      leaseLoss = failure;
      abortController.abort();
    };
    // A local stop must not wait for the network: a stalled renewal cannot keep the child alive.
    // Watch the marker directory so the stop lands at once, with a short poll as the backstop for
    // markers written before the watch started or outside the watched directory.
    const freezeWatcher = setInterval(() => {
      if (renewController.signal.aborted) return;
      const localFreeze = checkFreezeMarker({ freezeDir: this.freezeDir });
      if (!localFreeze.frozen) return;
      loseLease({ status: null, reason: localFreeze.reason, frozen: true });
      freezeRelay = this.relayEstopToCloud(localFreeze.reason, localFreeze.expiresAt);
    }, Math.min(100, Math.max(25, Math.floor(this.heartbeatMs / 4))));
    freezeWatcher.unref?.();
    let freezeWatch = null;
    try {
      const watchDir = path.resolve(this.freezeDir || DEFAULT_FREEZE_DIR);
      if (existsSync(watchDir)) {
        freezeWatch = watch(watchDir, () => {
          if (renewController.signal.aborted) return;
          const localFreeze = checkFreezeMarker({ freezeDir: this.freezeDir });
          if (!localFreeze.frozen) return;
          loseLease({ status: null, reason: localFreeze.reason, frozen: true });
          freezeRelay = this.relayEstopToCloud(localFreeze.reason, localFreeze.expiresAt);
        });
        freezeWatch.unref?.();
      }
    } catch {
      freezeWatch = null;
    }

    // Independent fence: whatever the heartbeat loop is doing (a backoff sleep, a stalled request),
    // the child is stopped when the currently confirmed expiry passes.
    const armExpiryTimer = () => {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(() => {
        if (renewController.signal.aborted) return;
        if (Date.now() >= expiresAt) loseLease(expired);
        else armExpiryTimer();
      }, Math.max(0, expiresAt - Date.now()));
      expiryTimer.unref?.();
    };
    armExpiryTimer();

    const scheduleHeartbeat = () => {
      // One renewal at a time; a stalled request cannot outlive the last confirmed expiry.
      hbTimer = setTimeout(async () => {
        const now = Date.now();
        if (now >= expiresAt) return loseLease(expired);
        // Stop the child before contacting the sidecar; the local stop cannot depend on the network.
        const localFreeze = checkFreezeMarker({ freezeDir: this.freezeDir });
        if (localFreeze.frozen) {
          loseLease({ status: null, reason: localFreeze.reason, frozen: true });
          freezeRelay = this.relayEstopToCloud(localFreeze.reason, localFreeze.expiresAt);
          return;
        }
        // A timeout, network error or HTTP 5xx is transient: keep the lease and retry with backoff
        // while the confirmed expiry (minus a margin) still lies ahead. Only 409/410 or expiry fence.
        let hb;
        for (let attempt = 0; ; attempt++) {
          hb = await this.sendHeartbeat(leaseId, {
            deadline: Math.min(Date.now() + HEARTBEAT_TIMEOUT_MS, expiresAt), stopSignal: renewController.signal,
          });
          if (renewController.signal.aborted) return;
          if (hb.expiresAt > Date.now()) break;
          const transient = hb.status === null || (hb.status >= 500 && hb.status <= 599);
          if (!transient || Date.now() >= expiresAt - HEARTBEAT_EXPIRY_MARGIN_MS) break;
          const backoff = Math.min(HEARTBEAT_RETRY_MAX_MS, HEARTBEAT_RETRY_BASE_MS * 2 ** attempt) + this.heartbeatJitterFn();
          // Never sleep past the fence point (expiry minus margin); re-check after waking.
          await this.heartbeatSleepFn(Math.min(backoff, Math.max(0, expiresAt - HEARTBEAT_EXPIRY_MARGIN_MS - Date.now())));
          if (renewController.signal.aborted) return;
          if (Date.now() >= expiresAt - HEARTBEAT_EXPIRY_MARGIN_MS) return loseLease(expired);
          if (checkFreezeMarker({ freezeDir: this.freezeDir }).frozen) return; // the freeze watcher stops the child
        }
        const receivedAt = Date.now();
        if (receivedAt >= expiresAt) return loseLease(expired);
        if (!(hb.expiresAt > receivedAt)) return loseLease(hb);
        expiresAt = hb.expiresAt;
        renewal = hb;
        armExpiryTimer();
        scheduleHeartbeat();
      }, Math.min(this.heartbeatMs, (expiresAt - Date.now()) / 2));
      hbTimer.unref?.();
    };
    scheduleHeartbeat();

    let runResult;
    try {
      if (origin.refuse) {
        this.logFn(`[pc-worker] Lease ${leaseId}: ${origin.refuse}`);
        runResult = { exitCode: 1, stdout: origin.refuse, stderr: "", refused: true };
      } else if (runnerOverride) {
        runResult = await runnerOverride({
          lease,
          issue,
          worktreePath,
          childEnv,
          executable,
          args,
          abortSignal: abortController.signal,
        });
      } else {
        runResult = await runIsolatedChild({
          executable,
          args,
          cwd: worktreePath,
          env: childEnv,
          timeoutMs: lease.timeoutMs || 15 * 60 * 1000,
          postExitMs: this.postExitMs,
          spawnFn: this.spawnFn,
          execFileFn: this.execFileFn,
          abortSignal: abortController.signal,
        });
      }
    } finally {
      clearTimeout(hbTimer);
      clearTimeout(expiryTimer);
      clearInterval(freezeWatcher);
      freezeWatch?.close?.();
      renewController.abort();
    }

    if (leaseLoss) {
      // A freeze is a local stop, not a lost lease: hand the work back for reconciliation and
      // never send a completion for work that a stop marker interrupted.
      if (leaseLoss.frozen) {
        return { ...preserve("frozen", leaseLoss.reason, leaseLoss.status), cloudEstop: (await freezeRelay) ?? null };
      }
      return preserve("fenced", leaseLoss.reason, leaseLoss.status);
    }
    if (Date.now() >= expiresAt) return preserve("fenced", expired.reason);
    if (runResult?.fenced) return preserve("fenced", "child_fenced", 409);

    if (["todo", "in_review", "wakeup", "reconciled"].includes(lease.kind)) {
      // A legacy adapter's exit is not authority to set an issue status. Send only a handback,
      // never the adapter output, and keep the worktree regardless of the receipt.
      const outcome = (status, reason, statusCode = null) => ({
        ...preserve(status, reason, statusCode), exitCode: runResult?.exitCode ?? 1,
      });
      if (!running()) return outcome("stopped", "worker_stopped");
      const stopped = checkFreezeMarker({ freezeDir: this.freezeDir });
      if (stopped.frozen) return { ...outcome("frozen", stopped.reason), ...await this.frozenResult(stopped) };
      let statusCode = null;
      try {
        const res = await this.fetchFn(`${this.sidecarUrl}/worker-leases/${encodeURIComponent(leaseId)}/release`, {
          method: "POST",
          headers: this._headers(),
          body: JSON.stringify({ workerId: this.workerId }),
          redirect: "error",
          signal: AbortSignal.timeout(COMPLETION_TIMEOUT_MS),
        });
        statusCode = res.status;
        if (statusCode === 200) {
          const receipt = await res.json();
          if (receipt?.ok === true && receipt.action === "release" && receipt.lease?.leaseId === leaseId &&
              receipt.lease.issueId === lease.issueId && receipt.disposition?.issueId === lease.issueId &&
              receipt.disposition.unlocked === true &&
              typeof receipt.disposition.status === "string" && receipt.disposition.status.trim()) {
            return outcome("handed_back", "legacy_release_verified", statusCode);
          }
        } else {
          await res.body?.cancel();
        }
      } catch {
        // Receipt loss is ambiguous; never repeat the request or fall back to completion.
      }
      const reason = statusCode === null ? "no_http_response" : statusCode === 200 ? "unverified_receipt" : "completion_http_error";
      return outcome(statusCode === 409 || statusCode === 410 ? "fenced" : "completion_unresolved", reason, statusCode);
    }

    // Validate Paperclip deliverable with Option A `paperclip` PHI tier (preserve WA Health prose!)
    const summaryPayload = {
      title: lease.issueTitle || issue?.title || "",
      body: String(runResult?.stdout || ""),
      exitCode: runResult?.exitCode ?? 1,
    };
    // A validation failure must still end the lease through the normal completion path (as a failure), otherwise
    // the run hangs until lease expiry. The rejected content is never sent or logged.
    let outputWithheld = false;
    try {
      const checked = validatePaperclipWritePayload(summaryPayload, {
        callerAuth: renewedCallerAuth(lease.verifiedCallerAuth, renewal),
        // The task's own text is not sent, but a name here and a number there still identify the patient.
        context: { issueTitle: issue?.title ?? "", description: issue?.description ?? "", leaseDescription: lease.description ?? "" },
      });
      if (checked.masked && checked.value && typeof checked.value.body === "string") {
        summaryPayload.body = checked.value.body;
      }
    } catch {
      outputWithheld = true;
      summaryPayload.body = "output withheld: patient identifier check failed";
      summaryPayload.exitCode = 1;
      this.logFn(`[pc-worker] Lease ${leaseId}: output withheld (patient identifier check failed)`);
    }
    const finalExitCode = outputWithheld ? 1 : runResult?.exitCode ?? 1;

    const completeUrl = `${this.sidecarUrl}/worker-leases/${encodeURIComponent(leaseId)}/complete`;
    const completion = {
      workerId: this.workerId,
      exitCode: finalExitCode,
      worktreePath,
      summary: summaryPayload.body,
    };
    let body = JSON.stringify(completion);
    const withheldForSize = Buffer.byteLength(body, "utf8") > MAX_COMPLETION_BYTES;
    if (withheldForSize && !outputWithheld) {
      // The sidecar maps zero to done. Preserve the adapter result locally, not as delivery proof.
      if (completion.exitCode === 0) completion.exitCode = 1;
      completion.summary = "[pc-worker] Result withheld: the completion exceeded the sidecar size limit.";
      body = JSON.stringify(completion);
    }
    const bodyTooLarge = withheldForSize && Buffer.byteLength(body, "utf8") > MAX_COMPLETION_BYTES;

    let statusCode = null;
    let receipt;
    const retryUntil = Date.now() + this.completionRetryForMs;
    for (let retry = !bodyTooLarge; retry;) {
      retry = false;
      statusCode = null;
      const stopped = checkFreezeMarker({ freezeDir: this.freezeDir });
      if (stopped.frozen) return { ...preserve("frozen", stopped.reason), ...await this.frozenResult(stopped) };
      const askedAt = Date.now();
      try {
        const res = await this.fetchFn(completeUrl, {
          method: "POST",
          headers: this._headers(),
          body,
          redirect: "error",
          signal: AbortSignal.timeout(COMPLETION_TIMEOUT_MS),
        });
        statusCode = res.status;
        if (statusCode === 200) receipt = await res.json();
        // Sent again only on this one answer: the sidecar has settled nothing, Paperclip is just slow to say who owns the task.
        else if (statusCode === 503) retry = (await res.json())?.error === "ownership_unconfirmed";
        else await res.body?.cancel();
      } catch {
        // The sidecar may have committed before the response was lost. Do not replay or release.
      }
      if (retry) {
        // Ask again almost at once after a long wait: the sidecar keeps an answer for only 1 s while nobody is waiting.
        await realSleep(Math.max(Math.min(100, this.completionRetryMs), this.completionRetryMs - (Date.now() - askedAt)));
        retry = Date.now() < retryUntil;
      }
    }
    if (receipt?.ok !== true || receipt.action !== "complete" || receipt.lease?.leaseId !== leaseId) {
      this.preservedWorktrees.push(worktreePath);
      const reason = bodyTooLarge ? "completion_body_too_large" : statusCode === null ? "no_http_response"
        : statusCode === 200 ? "unverified_receipt" : "completion_http_error";
      this.logFn(`[pc-worker] Lease ${leaseId}: completion unresolved (${reason}${statusCode === null ? "" : `; HTTP ${statusCode}`}); preserving ${worktreePath}`);
      const outcome = { statusCode, reason, leaseId, worktreePath, exitCode: finalExitCode,
        worktreePreserved: true, pushed: false, closed: false };
      return statusCode === 409 || statusCode === 410
        ? { ...outcome, status: "fenced", fencedStatus: statusCode }
        : { ...outcome, status: "completion_unresolved" };
    }

    if (withheldForSize) {
      this.preservedWorktrees.push(worktreePath);
      this.logFn(`[pc-worker] Lease ${leaseId}: result withheld (sidecar size limit); preserving ${worktreePath}`);
      return { status: "withheld", leaseId, worktreePath, exitCode: finalExitCode, worktreePreserved: true, pushed: false, closed: true };
    }

    return {
      status: finalExitCode === 0 ? "completed" : "failed",
      leaseId,
      worktreePath,
      exitCode: finalExitCode,
      pushed: false,
      closed: true,
    };
  }
}


// One shared sample across polling loops. Never spawn a process for telemetry.
const PRESSURE_SAMPLE_MS = 5000;
const PRESSURE_STALE_MS = 60000;
const PRESSURE_HOT_CPU = 0.90;
const PRESSURE_COOL_CPU = 0.75;
const PRESSURE_HOT_FREE_GIB = 2;
const PRESSURE_COOL_FREE_GIB = 4;
const PRESSURE_COOL_SAMPLES = 3;
const PRESSURE_REMIND_MS = 600_000;
const PRESSURE_TIMER_PAD_MS = 50;

function sampleWorkerLoad() {
  let total = 0, idle = 0;
  const cpus = os.cpus();
  for (const { times } of cpus) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle, cores: cpus.length, free: os.freemem() };
}

export function createPressureCheck(read = sampleWorkerLoad, clock = () => performance.now(), log = () => {}) {
  // Unknown load is not spare capacity. Recovery requires distinct, fresh CPU deltas.
  let last, at, cool = 0, limited = true, failureLogged = false, heldAt;
  const isLimited = (now) => limited || at === undefined || now < at || now - at > PRESSURE_STALE_MS;
  // One line when a hold starts, then a reminder about every 10 minutes until it ends.
  const logHold = (now, reason, force = false) => {
    if (!force && heldAt !== undefined && now - heldAt < PRESSURE_REMIND_MS) return;
    heldAt = now;
    log(`[pc-worker] ${reason}; deferring all new PC claims until fresh recovery`);
  };
  const check = () => {
    const now = clock();
    const gap = at === undefined ? 0 : now - at;
    if (at !== undefined && gap >= 0 && gap < PRESSURE_SAMPLE_MS) return isLimited(now);
    at = now;
    let next, reason;
    try { next = read(); } catch { reason = "read failed"; }
    const old = last;
    if (!Number.isInteger(next?.cores) || next.cores < 1 ||
        !Number.isFinite(next.total) || !Number.isFinite(next.idle) ||
        !Number.isFinite(next.free) || next.free < 0) {
      reason ??= "invalid metrics";
      next = undefined;
    }
    last = next;
    const elapsed = next?.total - old?.total;
    const idle = next?.idle - old?.idle;
    if (!reason && (gap < 0 || gap > PRESSURE_STALE_MS)) reason = "stale sample";
    if (!reason && old && next.cores !== old.cores) reason = "core count changed";
    if (!reason && old && !(Number.isFinite(elapsed) && elapsed > 0 && idle >= 0 && idle <= elapsed)) {
      reason = "invalid CPU delta";
    }
    if (reason) {
      cool = 0;
      limited = true;
      logHold(now, `Pressure sampling ${reason}`, !failureLogged);
      failureLogged = true;
      return true;
    }
    if (!old) {
      cool = 0;
      limited = true;
      return true; // A baseline alone cannot establish valid load.
    }
    const busy = 1 - idle / elapsed;
    const gib = next.free / 2 ** 30;
    if (busy >= PRESSURE_HOT_CPU || gib < PRESSURE_HOT_FREE_GIB) {
      cool = 0;
      limited = true;
    } else {
      cool = busy < PRESSURE_COOL_CPU && gib >= PRESSURE_COOL_FREE_GIB ? cool + 1 : 0;
      if (cool >= PRESSURE_COOL_SAMPLES) limited = false;
    }
    if (limited && cool === 0) {
      const causes = [];
      if (busy >= PRESSURE_COOL_CPU) causes.push(`CPU ${Math.round(busy * 100)}% busy`);
      if (gib < PRESSURE_COOL_FREE_GIB) causes.push(`memory ${gib.toFixed(1)} GiB free`);
      logHold(now, `PC under pressure (${causes.join(", ")})`);
    } else if (!limited) {
      if (heldAt !== undefined) log("[pc-worker] PC pressure cleared; taking new PC claims again");
      heldAt = undefined;
      failureLogged = false;
    }
    return limited;
  };
  // Claim decisions read the shared state without sampling from individual slots.
  check.limited = () => isLimited(clock());
  return check;
}

// Four slots by default, 1 to 8. Every slot is still held by the pressure check; 1 gives the serial worker.
export function localWorkerSlots(raw = process.env.PAPERCLIP_PC_WORKER_SLOTS) {
  return Math.max(1, Math.min(8, Math.trunc(Number(raw)) || 4));
}

// A manually invoked one-shot worker cannot bypass the same cold-start gate.
export async function pollOnceWithPressure(worker, {
  underPressure,
  sleep = realSleep,
  sampleIntervalMs = PRESSURE_SAMPLE_MS,
} = {}) {
  // Timers can fire a fraction early and the check ignores an early call, so pad each wait and
  // allow one spare attempt. A busy machine still ends after about 20 seconds.
  const attempts = PRESSURE_COOL_SAMPLES + 2; // baseline + cool samples + spare
  for (let attempt = 1; attempt <= attempts; attempt++) {
    // Preserve the existing freeze check and relay before any heavy claim.
    const control = await worker.pollOnce({ deferClaim: true });
    if (control.status !== "waiting_for_capacity") return control;
    if (!underPressure()) {
      return worker.pollOnce({ canClaim: () => !underPressure.limited() });
    }
    if (attempt < attempts) await sleep(sampleIntervalMs + PRESSURE_TIMER_PAD_MS);
  }
  return { status: "waiting_for_capacity" };
}

// Sample on its own cadence. Poll loops wait out the whole lease, so they cannot
// be the only place a sample is taken. Every PC slot re-reads the shared limit before a claim.
export async function runPollSlots(worker, {
  slots,
  // JOSA-996 (interim until the JOSA-925 cloud-worker cutover): extra loops that claim only cloud-to-cloud
  // runs (hermes-cloud, openclaw-cloud). Those runs only relay to the cloud, so they never wait for, or take,
  // one of the PC slots above, and they are not held back by PC memory pressure.
  cloudSlots = 0,
  underPressure,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  sampleIntervalMs = PRESSURE_SAMPLE_MS,
  staggerMs = 700,
  pauseMs = 2000,
  running = () => true,
  jitter = jitter250,
} = {}) {
  const limited = () => (typeof underPressure.limited === "function" ? underPressure.limited() : underPressure());
  const sample = async () => {
    while (running()) {
      underPressure();
      await sleep(sampleIntervalMs);
    }
  };
  // Per-slot exponential backoff after a thrown error or a poll_error result; any other result resets it.
  const backoffLoop = async (label, poll, first = 0) => {
    if (first > 0) await sleep(first);
    let failures = 0;
    while (running()) {
      let failed = false;
      try {
        const result = await poll();
        failed = result?.status === "poll_error";
      } catch (err) {
        failed = true;
        worker.logFn(`[pc-worker] Poll loop error (${label}): ${err.message}`);
      }
      if (!running()) break;
      if (failed) {
        const delay = Math.min(POLL_BACKOFF_MAX_MS, POLL_BACKOFF_BASE_MS * 2 ** failures) + jitter();
        failures = Math.min(failures + 1, 16);
        await sleep(Math.max(pauseMs, delay));
      } else {
        failures = 0;
        await sleep(pauseMs);
      }
    }
  };
  const loop = (slot) => backoffLoop(`slot ${slot}`, () =>
    worker.pollOnce({ deferClaim: limited(), canClaim: () => !limited(), running, lane: cloudSlots > 0 ? "pc" : null }), slot * staggerMs);
  const cloudLoop = (slot) => backoffLoop(`cloud slot ${slot}`, () => worker.pollOnce({ lane: "cloud", running }));
  await Promise.all([
    sample(),
    ...Array.from({ length: slots }, (_, i) => loop(i)),
    ...Array.from({ length: Math.max(0, cloudSlots) }, (_, i) => cloudLoop(i)),
  ]);
}

function defaultLogFn(fileLogger = createFileLogger()) {
  return (msg) => {
    const line = formatExternalLog(msg);
    process.stdout.write(`${line}\n`);
    fileLogger(line);
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (!args.has("--dry-run")) {
    const lock = acquireSingleInstanceLock();
    if (!lock.acquired) {
      defaultLogFn()(`[pc-worker] Another worker instance holds ${lock.lockPath} (pid ${lock.holder?.pid ?? "unknown"}); exiting`);
      process.exit(0);
    }
    process.on("exit", lock.release);
    const releaseSignals = ["SIGINT", "SIGTERM", "SIGHUP", ...(process.platform === "win32" ? ["SIGBREAK"] : [])];
    for (const sig of releaseSignals) process.on(sig, () => process.exit(0));
  }
  const worker = new PaperclipPcWorker();
  worker.boot();

  if (args.has("--dry-run")) {
    const standby = await detectModernStandbyLoginScreen();
    const freeze = checkFreezeMarker();
    process.stdout.write(`${JSON.stringify({ ok: true, mode: "dry-run", standby, freeze })}\n`);
    return;
  }

  const underPressure = createPressureCheck(undefined, undefined, (message) => worker.logFn(message));
  if (args.has("--once")) {
    const result = await pollOnceWithPressure(worker, { underPressure });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  // Continuous poll loops. 12 Dec 2026: several slots, so one long run (up to 30 min) no longer
  // holds every other PC agent's task in the queue. PAPERCLIP_PC_WORKER_SLOTS=1 restores the old serial worker.
  const slots = localWorkerSlots();
  // PAPERCLIP_PC_WORKER_CLOUD_SLOTS=0 is the one-step undo for the cloud lane.
  const rawCloud = Number(process.env.PAPERCLIP_PC_WORKER_CLOUD_SLOTS ?? 1);
  const cloudSlots = Number.isFinite(rawCloud) ? Math.max(0, Math.min(4, Math.trunc(rawCloud))) : 1;
  worker.logFn(`[pc-worker] starting ${slots} poll slot(s) + ${cloudSlots} cloud lane slot(s)`);
  await runPollSlots(worker, { slots, cloudSlots, underPressure });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    process.stderr.write(`[pc-worker] Fatal: ${formatExternalLog(err.message)}\n`);
    process.exit(1);
  });
}
