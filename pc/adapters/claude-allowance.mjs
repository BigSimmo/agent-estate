// Item 7: at 90% of Claude's subscription allowance, Paperclip's background Claude
// jobs save their place and new ones wait for the reset. Switch:
// PAPERCLIP_CLAUDE_ALLOWANCE=on (default off). No reading, a failed one or a
// stale one always means "carry on". run-claude.mjs is the only caller; this file
// is also the PostToolUse hook that hands a running job the note once.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PAUSE_MARKER = "PAUSED-FOR-ALLOWANCE";
export const SAVE_NOTE = "Paperclip allowance notice: Claude's subscription allowance is now mostly used. " +
  "This background job pauses until the allowance resets, then Paperclip runs it again. " +
  "Finish the current small step, commit or note progress on the task, then end the final message " +
  `with ${PAUSE_MARKER} on its own line. A task that is already finished ends as usual, without that line.`;

const DEFAULT_LIMIT = 0.9;
const CACHE_MS = 10 * 60_000;
const CHECK_MS = 10 * 60_000;
const PROBE_TIMEOUT_MS = 60_000;
const MAX_WAIT_MS = 8 * 86400_000; // the server refuses a later retry time
const WINDOWS = ["five_hour", "seven_day"];

export function allowanceEnabled(env = process.env) {
  return String(env.PAPERCLIP_CLAUDE_ALLOWANCE ?? "").trim().toLowerCase() === "on";
}

export function allowanceLimit(env = process.env) {
  const value = Number(String(env.PAPERCLIP_CLAUDE_ALLOWANCE_LIMIT ?? "").trim() || DEFAULT_LIMIT);
  return value > 0 && value <= 1 ? value : DEFAULT_LIMIT;
}

// Claude reports a 0-1 fraction and epoch seconds. A figure well over 1 is read as a
// percentage, and a very large or text time as milliseconds or a date.
function fraction(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return value > 1.5 ? value / 100 : value;
}

function epochMs(value) {
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return Date.parse(value) || null;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1e11 ? number * 1000 : number;
}

/** Usable windows from a stream-json transcript, or null when it holds none. */
export function parseRateLimit(output) {
  const found = new Map();
  for (const line of String(output ?? "").split("\n")) {
    if (!line.includes("rate_limit_event")) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type !== "rate_limit_event") continue;
    for (const name of WINDOWS) {
      const window = event.rate_limit_info?.unifiedWindows?.[name];
      const utilization = fraction(window?.utilization);
      const resetsAtMs = epochMs(window?.resetsAt);
      if (utilization !== null && resetsAtMs !== null) found.set(name, { name, utilization, resetsAtMs });
    }
  }
  return found.size ? [...found.values()] : null;
}

const nextMinute = (ms) => Math.ceil(ms / 60_000) * 60_000;

/** The retry time (`...:00.000Z`) when a window is at the limit, otherwise null. */
export function blockedUntil(windows, nowMs = Date.now(), limit = DEFAULT_LIMIT) {
  const resets = (windows ?? [])
    .filter((w) => w.utilization >= limit && w.resetsAtMs > nowMs)
    .map((w) => nextMinute(w.resetsAtMs))
    .filter((reset) => reset - nowMs <= MAX_WAIT_MS);
  return resets.length ? new Date(Math.max(...resets)).toISOString() : null;
}

export function cooldownLine(iso) {
  return `[claude-cli cooldown] ${iso}`;
}

/** True only when the final message ENDS with the marker. */
export function endsPaused(text) {
  return new RegExp(`(?<![\\w-])${PAUSE_MARKER}[\\s*_\`.]*$`).test(String(text ?? ""));
}

function cacheFile(env) {
  return env.PAPERCLIP_CLAUDE_ALLOWANCE_CACHE?.trim() || path.join(homedir(), ".paperclip", "claude-allowance.json");
}

function readCache(file, nowMs, maxAgeMs) {
  try {
    const { readAtMs, windows } = JSON.parse(readFileSync(file, "utf8"));
    const age = nowMs - readAtMs;
    if (!(age >= 0 && age < maxAgeMs) || !Array.isArray(windows) || !windows.length) return null;
    const usable = windows.every((w) => WINDOWS.includes(w?.name) && fraction(w.utilization) !== null &&
      Number.isFinite(w.resetsAtMs) && w.resetsAtMs > nowMs);
    return usable ? windows : null;
  } catch {
    return null;
  }
}

function writeCache(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(temporary, JSON.stringify(value));
    renameSync(temporary, file);
  } catch {
    rmSync(temporary, { force: true }); // the reading still counts, it is just not kept
  }
}

/** One tiny Haiku call with no tools, hooks or MCP servers. Resolves null on any failure. */
export async function probeAllowance({ executable, env = process.env, signal, timeoutMs = PROBE_TIMEOUT_MS }) {
  let dir;
  try {
    dir = mkdtempSync(path.join(tmpdir(), "claude-allowance-"));
    const mcp = path.join(dir, "mcp.json");
    const settings = path.join(dir, "settings.json");
    writeFileSync(mcp, JSON.stringify({ mcpServers: {} }));
    writeFileSync(settings, JSON.stringify({ disableAllHooks: true }));
    const args = ["-p", "ok", "--output-format", "stream-json", "--verbose", "--model", "haiku",
      "--tools", "", "--strict-mcp-config", "--mcp-config", mcp, "--settings", settings, "--no-session-persistence"];
    const output = await new Promise((resolve) => {
      let text = "";
      const child = spawn(executable, args,
        { cwd: dir, env, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      const stop = () => {
        child.kill("SIGKILL");
        child.stdout?.destroy();
        done("");
      };
      const timer = setTimeout(stop, timeoutMs);
      const done = (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        resolve(value);
      };
      child.stdout?.on("data", (chunk) => { if (text.length < 1_000_000) text += chunk; });
      child.on("error", () => done(""));
      child.on("close", () => done(text)); // a refused call can still carry the event
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
    });
    return parseRateLimit(output);
  } catch {
    return null;
  } finally {
    if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder, left behind */ }
  }
}

/** A cached reading when it is fresh, otherwise a new probe. Null means unknown. */
export async function readAllowance({ executable, env = process.env, nowMs = Date.now(), maxAgeMs = CACHE_MS,
  signal, probe = probeAllowance }) {
  const file = cacheFile(env);
  const cached = readCache(file, nowMs, maxAgeMs);
  if (cached) return cached;
  let windows = null;
  try { windows = await probe({ executable, env, signal }); } catch { windows = null; }
  if (windows) writeCache(file, { readAtMs: nowMs, windows });
  return windows;
}

/** When a new background job must wait, the retry time; otherwise null. */
export async function allowanceWait({ env = process.env, ...options }) {
  if (!allowanceEnabled(env)) return null;
  const windows = await readAllowance({ ...options, env });
  return blockedUntil(windows, options.nowMs ?? Date.now(), allowanceLimit(env));
}

// Repeated --settings flags are not documented to combine, so fold any the caller
// passed into ours. Returns null when one cannot be read: theirs is then left alone.
function mergeSettings(args, cwd) {
  const rest = [];
  let merged = {};
  for (let i = 0; i < args.length; i += 1) {
    let value = null;
    if (args[i] === "--settings") value = args[i += 1] ?? "";
    else if (args[i].startsWith("--settings=")) value = args[i].slice("--settings=".length);
    else {
      rest.push(args[i]);
      continue;
    }
    try {
      const text = value.trim().startsWith("{") ? value : readFileSync(path.resolve(cwd, value), "utf8");
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      merged = parsed; // the last one wins, as with any repeated flag
    } catch {
      return null;
    }
  }
  return { rest, settings: merged };
}

/**
 * Re-reads the allowance while a job runs. At the limit it leaves a note for the
 * job's next tool call to pick up; nothing is ever stopped. `args` replaces the
 * run's CLI arguments, `pausedUntil(finalMessage)` gives the retry time when the
 * job ended because of the note, and `stop()` must always be called.
 */
export function watchAllowance({ args, executable, env = process.env, cwd = process.cwd(),
  probe = probeAllowance, now = Date.now }) {
  const off = { args, pausedUntil: () => null, stop: () => {} };
  if (!allowanceEnabled(env)) return off;
  let dir;
  let noteFile;
  let runArgs;
  try {
    const merged = mergeSettings(args, cwd);
    if (!merged) return off;
    dir = mkdtempSync(path.join(tmpdir(), "claude-allowance-run-"));
    noteFile = path.join(dir, "save-your-place");
    const settingsFile = path.join(dir, "settings.json");
    const hooks = merged.settings.hooks ?? {};
    const hook = { type: "command", command: process.execPath,
      args: [fileURLToPath(import.meta.url), "--hook", noteFile], timeout: 30 };
    writeFileSync(settingsFile, JSON.stringify({ ...merged.settings,
      hooks: { ...hooks, PostToolUse: [...(hooks.PostToolUse ?? []), { matcher: "*", hooks: [hook] }] } }));
    runArgs = [...merged.rest, "--settings", settingsFile];
  } catch {
    if (dir) try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder */ }
    return off;
  }

  const controller = new AbortController();
  const every = Number(env.PAPERCLIP_CLAUDE_ALLOWANCE_CHECK_MS) || CHECK_MS;
  let until = null;
  let timer;
  const check = async () => {
    // Just under the interval, so the reading taken one tick ago is not reused.
    const windows = await readAllowance({ executable, env, nowMs: now(), maxAgeMs: every * 0.9,
      signal: controller.signal, probe });
    if (controller.signal.aborted) return;
    until = blockedUntil(windows, now(), allowanceLimit(env));
    if (until) {
      try {
        writeFileSync(noteFile, SAVE_NOTE);
        return; // told once; no further readings needed
      } catch {
        until = null;
      }
    }
    timer = setTimeout(check, every);
  };
  timer = setTimeout(check, every);

  return {
    args: runArgs,
    pausedUntil(finalMessage) {
      // The marker counts only if this run was really given the note.
      if (!until || !existsSync(`${noteFile}.given`) || !endsPaused(finalMessage)) return null;
      // A reset that passed during the run means: retry at the next minute.
      return new Date(Math.max(Date.parse(until), nextMinute(now() + 60_000))).toISOString();
    },
    stop() {
      clearTimeout(timer);
      controller.abort();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder, left behind */ }
    },
  };
}

/** PostToolUse hook: the note for the main agent, the first time only. */
export function runHook(noteFile, input) {
  try {
    // A subagent cannot end the job, so the note waits for the main agent's next call.
    if (JSON.parse(input || "{}").agent_id) return null;
    renameSync(noteFile, `${noteFile}.given`); // atomic: only one parallel hook wins
    return JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse",
      additionalContext: readFileSync(`${noteFile}.given`, "utf8") } });
  } catch {
    return null;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url &&
    process.argv[2] === "--hook") {
  let input = "";
  try { input = readFileSync(0, "utf8"); } catch { /* no input */ }
  const output = runHook(process.argv[3], input);
  if (output) process.stdout.write(output);
}
