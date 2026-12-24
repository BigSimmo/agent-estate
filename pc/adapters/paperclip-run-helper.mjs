import { stripVTControlCharacters } from "node:util";
import { computeRemainingRunTimeoutMs, resolveTimeoutMs } from "./run-budget.mjs";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { appendFileSync, renameSync, existsSync, lstatSync, writeFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";

const localEvidence = new URL("./paperclip-completion-evidence.mjs", import.meta.url);
const { assignmentCompletionEvidence, assignmentEvidencePlan, isNonFinalEvidence, isNonFinalResult, PROOF_LINE } = await import(
  existsSync(localEvidence) ? localEvidence.href : new URL("../../vm/services/paperclip-completion-evidence.mjs", import.meta.url).href
);

// JOSA-560: the same file also runs on the Linux cloud VM (paperclip-cloud-worker). The Windows defaults below are
// unchanged; on Linux the telemetry log and the emergency stop come from the VM's own paths / environment.
const IS_WINDOWS = process.platform === "win32";
const BRIDGE_TELEMETRY_LOG = process.env.PAPERCLIP_BRIDGE_TELEMETRY_LOG ||
  (IS_WINDOWS ? "C:\\Users\\joshs\\.paperclip\\logs\\bridge-telemetry.jsonl" : "/var/log/paperclip-worker/bridge-telemetry.jsonl");
const OUTPUT_HEAD_BYTES = 16 * 1024;
const OUTPUT_TAIL_BYTES = 512 * 1024;
export const TELEMETRY_ROTATE_BYTES = 20 * 1024 * 1024;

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

/** Keeps one rotated copy (.1) once the log passes maxBytes. Never throws. */
export function rotateTelemetryIfNeeded(file, maxBytes = TELEMETRY_ROTATE_BYTES) {
  try {
    if (statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
  } catch {
    // Missing file or failed rotation must not break the run.
  }
}

/** Exponential backoff (base 400 ms, doubling) plus 0-200 ms jitter. attempt is 1-based. */
export function retryDelayMs(attempt, random = Math.random) {
  return 400 * 2 ** Math.max(0, attempt - 1) + Math.floor(random() * 200);
}

const DEFAULT_HERMES_FREEZE_DIR = IS_WINDOWS ? "C:\\Users\\joshs\\AppData\\Local\\hermes" : "/var/lib/paperclip-control";
const ESTOP_CLI = "C:\\Users\\joshs\\ai-rules\\scripts\\estop.mjs";
const ESTOP_CHECK_TIMEOUT_MS = 10_000;
const ESTOP_CHECK_RETRY_TIMEOUT_MS = 30_000;
// 13 Dec 2026: spawning a second node.exe for every ESTOP check timed out under heavy PC load and refused every run.
// Load the shared ESTOP logic (protect-ward-flow.mjs estopStatus, the same function `estop.mjs check` calls) once,
// in this process, so the check is a few file reads with nothing to time out. Fall back to the spawned CLI if it fails to load.
const ESTOP_LIB = path.join(path.dirname(ESTOP_CLI), "..", "protect-ward-flow.mjs");
let inProcessEstopStatus = null;
try {
  if (existsSync(ESTOP_LIB)) {
    const mod = await import(pathToFileURL(ESTOP_LIB).href);
    if (typeof mod.estopStatus === "function") inProcessEstopStatus = mod.estopStatus;
  }
} catch {
  inProcessEstopStatus = null;
}

export const CANONICAL_AGENT_IDS = new Set([
  "hermes-cloud",
  "hermes-local",
  "hermes-joshmail",
  "codex",
  "claude-cli",
  "antigravity",
  "grokbot",
  "dot",
  "claude-desktop",
  "openclaw-local",
  "openclaw-cloud",
  "paperclip",
]);

const AGENT_ALIASES = {
  default: "hermes-local",
  hermes: "hermes-local",
  "hermes-default": "hermes-local",
  "local-hermes": "hermes-local",
  joshmail: "hermes-joshmail",
  "hermes-mail": "hermes-joshmail",
  "cloud-hermes": "hermes-cloud",
  "insurgent-hologram": "hermes-cloud",
  claude: "claude-cli",
  "claude-code": "claude-cli",
  agy: "antigravity",
  grok: "grokbot",
  openclaw: "openclaw-local",
  "paperclip (ceo dispatch)": "paperclip",
  "paperclip-ceo": "paperclip",
};

const VALID_ROUTE_MODES = new Set(["dispatch", "result_return"]);
const ENVELOPE_LINE_RE = /^[ \t]*\[HERMES_ROUTE\s+([^\]]+)\][ \t]*$/m;
const ENVELOPE_ANY_RE = /\[HERMES_ROUTE\s+([^\]]+)\]/;
const KV_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)=([^\s\]]*)/g;
const SAFE_CID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function normalizeAgentId(raw) {
  const val = String(raw ?? "").trim().toLowerCase();
  if (!val) return "";
  if (Object.prototype.hasOwnProperty.call(AGENT_ALIASES, val)) {
    return AGENT_ALIASES[val];
  }
  const slug = val.replace(/_/g, "-");
  if (Object.prototype.hasOwnProperty.call(AGENT_ALIASES, slug)) {
    return AGENT_ALIASES[slug];
  }
  return slug;
}

function parseVisitedList(raw) {
  if (!raw) return [];
  const parts = Array.isArray(raw) ? raw : String(raw).split(",");
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const norm = normalizeAgentId(part);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function parseNonNegInt(raw, fallback = 0) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function lookupHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return String(v ?? "").trim();
    }
  }
  return "";
}

function parsePromptEnvelopeFields(prompt) {
  const text = String(prompt ?? "");
  if (!text) return {};
  let match = ENVELOPE_LINE_RE.exec(text);
  if (!match) {
    const firstLine = text.split(/\r?\n/, 1)[0] || "";
    match = ENVELOPE_ANY_RE.exec(firstLine);
  }
  if (!match) return {};
  const fields = {};
  KV_RE.lastIndex = 0;
  let kv;
  while ((kv = KV_RE.exec(match[1])) !== null) {
    fields[kv[1].toLowerCase()] = kv[2].trim();
  }
  return fields;
}

export function parseRouteEnvelope({ prompt = "", env = process.env, headers = null } = {}) {
  const envMap = env && typeof env === "object" ? env : {};
  const promptFields = parsePromptEnvelopeFields(prompt);

  const envCid = String(envMap.HERMES_CORRELATION_ID ?? "").trim();
  const hdrCid = lookupHeader(headers, "X-Hermes-Correlation-Id");
  const prmCid = promptFields.cid || promptFields.correlation_id || "";
  const rawCid = envCid || hdrCid || prmCid;
  const correlationId = rawCid && SAFE_CID_RE.test(rawCid) ? rawCid : "";

  const envHops = String(envMap.HERMES_ROUTE_HOPS ?? "").trim();
  const hdrHops = lookupHeader(headers, "X-Hermes-Route-Hops");
  const prmHops = promptFields.hops || "";
  const rawHops = envHops !== "" ? envHops : hdrHops !== "" ? hdrHops : prmHops;
  const hops = parseNonNegInt(rawHops, 0);

  const envVisited = String(envMap.HERMES_ROUTE_VISITED ?? "").trim();
  const hdrVisited = lookupHeader(headers, "X-Hermes-Route-Visited");
  const prmVisited = promptFields.visited || "";
  const rawVisited = envVisited || hdrVisited || prmVisited;
  const visited = parseVisitedList(rawVisited);

  const envMode = String(envMap.HERMES_ROUTE_MODE ?? "").trim().toLowerCase();
  const hdrMode = lookupHeader(headers, "X-Hermes-Route-Mode").toLowerCase();
  const prmMode = (promptFields.mode || "").toLowerCase();
  const rawMode = envMode || hdrMode || prmMode;
  const mode = VALID_ROUTE_MODES.has(rawMode) ? rawMode : "dispatch";

  const envNoFurther = String(envMap.HERMES_NO_FURTHER_DISPATCH ?? "").trim();
  const noFurtherDispatch = envNoFurther === "1" || mode === "result_return";

  const envMaxRaw = String(envMap.HERMES_MAX_ROUTE_HOPS ?? "").trim();
  const prmMaxRaw = promptFields.max_hops || "";
  const rawMax = envMaxRaw || prmMaxRaw;
  let maxHops = null;
  if (rawMax !== "") {
    const parsedMax = Number.parseInt(rawMax, 10);
    if (Number.isFinite(parsedMax) && parsedMax >= 0) {
      maxHops = parsedMax;
    }
  }

  const present = Boolean(
    envCid ||
      hdrCid ||
      prmCid ||
      envHops !== "" ||
      hdrHops !== "" ||
      prmHops !== "" ||
      envVisited ||
      hdrVisited ||
      prmVisited ||
      envMode ||
      hdrMode ||
      prmMode ||
      envNoFurther === "1",
  );

  return {
    correlationId,
    hops,
    visited,
    mode,
    noFurtherDispatch,
    maxHops,
    present,
  };
}

export function formatRouteEnvelope({ correlationId, hops = 0, visited = [], mode = "dispatch" } = {}) {
  const cid = String(correlationId ?? "").trim() || `corr_${randomBytes(8).toString("hex")}`;
  const visitedCsv = parseVisitedList(visited).join(",");
  const normMode = VALID_ROUTE_MODES.has(String(mode || "dispatch").trim().toLowerCase())
    ? String(mode || "dispatch").trim().toLowerCase()
    : "dispatch";
  return `[HERMES_ROUTE cid=${cid} hops=${Math.max(0, Number.parseInt(String(hops), 10) || 0)} visited=${visitedCsv} mode=${normMode}]`;
}

const STRICT_ISO_8601_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parses a strict ISO-8601 timestamp string (YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM))
 * with exact calendar, time, and offset range validation. Returns NaN for any non-string,
 * non-ISO, timezone-less, or calendar-invalid input so callers fail closed.
 */
export function parseStrictIsoTimestampMs(value) {
  if (typeof value !== "string") return NaN;
  const m = STRICT_ISO_8601_RE.exec(value);
  if (!m) return NaN;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return NaN;
  if (hour > 23 || minute > 59 || second > 59) return NaN;
  const checkUtc = new Date(0);
  checkUtc.setUTCFullYear(year, month - 1, day);
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== month - 1 ||
    checkUtc.getUTCDate() !== day
  ) {
    return NaN;
  }
  if (m[8] !== "Z") {
    const offHour = Number(m[10]);
    const offMin = Number(m[11]);
    if (offHour > 23 || offMin > 59) return NaN;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return NaN;
  const utcYear = new Date(parsed).getUTCFullYear();
  if (utcYear < 0 || utcYear > 9999) return NaN;
  return parsed;
}

/**
 * True only when the hold object carries a strict ISO-8601 expires_at at or before nowMs.
 * Every missing, non-string, non-ISO, timezone-less, or invalid expiry returns false (fail closed).
 */
export function cloudStopHoldExpired(hold, nowMs = Date.now()) {
  if (!hold || typeof hold !== "object" || Array.isArray(hold)) return false;
  const expMs = parseStrictIsoTimestampMs(hold.expires_at);
  return Number.isFinite(expMs) && nowMs >= expMs;
}

/**
 * True only when the cloud ESTOP marker is JSON with a valid strict ISO-8601 expires_at at or before nowMs
 * (same rule as vm/services/paperclip-ops-common.mjs readEstop). Every other case, including read or parse
 * errors, is false, so the caller keeps the stop.
 */
export function cloudEstopExpired(file, nowMs = Date.now()) {
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (!raw.startsWith("{")) return false;
    const j = JSON.parse(raw);
    return cloudStopHoldExpired(j, nowMs);
  } catch {
    return false;
  }
}

export function checkFreezeMarker({ freezeDir = null, env = process.env, nowMs = Date.now() } = {}) {
  const envMap = env && typeof env === "object" ? env : {};
  const overrideDir = String(envMap.HERMES_FREEZE_DIR ?? "").trim();
  const baseDir = freezeDir ? String(freezeDir) : overrideDir || DEFAULT_HERMES_FREEZE_DIR;

  // Delegate to the shared ESTOP checker (ai-rules/scripts/estop.mjs check), which applies the same expiry,
  // release, hard-max and stop-all-agents logic as the agent hooks. Exit 0 = clear, 10 = stopped,
  // anything else (3 corrupt, crash, timeout, missing script) = stopped (fail closed).
  const estopPath = path.join(baseDir, "ESTOP");
  const reasonCode = existsSync(estopPath) ? "estop_freeze_active" : "stop_all_agents_freeze_active";
  if (!IS_WINDOWS) {
    // Cloud VM: no Windows ai-rules checker. The cloud ESTOP marker follows paperclip-ops-common.mjs readEstop:
    // any file there is a stop, except a JSON marker whose valid expires_at has passed (a temporary stop the
    // sidecar and guard already treat as over). Unreadable, unparsable or no/invalid expiry => stop (fail closed).
    // HERMES_FREEZE_DIR / PAPERCLIP_ESTOP_FILE point at it.
    const cloudEstop = String(envMap.PAPERCLIP_ESTOP_FILE ?? "").trim() || estopPath;
    // The hub relay moves the marker to "<file>.releasing" while it refreshes or lifts a stop. readEstop treats that
    // name as a stop, so this reader does too, whatever the marker says about expiry.
    if (existsSync(`${cloudEstop}.releasing`)) {
      return { frozen: true, reason: "estop_freeze_active", detail: "cloud ESTOP marker being released" };
    }
    try {
      if (existsSync(cloudEstop) && !cloudEstopExpired(cloudEstop, nowMs)) {
        return { frozen: true, reason: "estop_freeze_active", detail: "cloud ESTOP marker present" };
      }
    } catch (err) {
      return { frozen: true, reason: "estop_freeze_active", detail: `estop check failed: ${err?.message ?? err}` };
    }
    // The Hermes stop-all-agents hold, same rules as the PC: active holds block until expires_at; unreadable blocks.
    const holdPath = path.join(baseDir, "scripts", "state", "stop-all-agents.json");
    if (existsSync(holdPath)) {
      try {
        const hold = JSON.parse(readFileSync(holdPath, "utf8"));
        if (hold && typeof hold === "object" && !Array.isArray(hold) && hold.active === true) {
          if (!cloudStopHoldExpired(hold, nowMs)) {
            return { frozen: true, reason: "stop_all_agents_freeze_active", detail: "stop-all-agents hold active" };
          }
        }
      } catch {
        return { frozen: true, reason: "stop_all_agents_freeze_active", detail: "stop-all-agents hold unreadable" };
      }
    }
    return { frozen: false, reason: "" };
  }
  // 13 Dec 2026: under heavy PC load (144 node.exe, CPU 100%) the 10 s check timed out and every dispatch was refused
  // as "stop_all_agents_freeze_active" with no stop in place. Still fail closed, but retry a timeout once with a longer
  // limit and label it honestly.
  if (inProcessEstopStatus) {
    try {
      const st = inProcessEstopStatus({ estopPath, now: Date.now() });
      if (!st?.blocked) return { frozen: false, reason: "" };
      return { frozen: true, reason: reasonCode, detail: String(st.reason ?? "estop active").slice(0, 500) };
    } catch (err) {
      return { frozen: true, reason: reasonCode, detail: `estop check failed: ${err?.message ?? err}` };
    }
  }
  let res;
  for (const timeout of [ESTOP_CHECK_TIMEOUT_MS, ESTOP_CHECK_RETRY_TIMEOUT_MS]) {
    try {
      res = spawnSync(process.execPath, [ESTOP_CLI, "check", "--json", "--path", estopPath], {
        encoding: "utf8",
        timeout,
        windowsHide: true,
      });
    } catch (err) {
      return { frozen: true, reason: reasonCode, detail: `estop check failed: ${err?.message ?? err}` };
    }
    const timedOut = res.error?.code === "ETIMEDOUT" || (res.signal && res.status === null);
    if (!timedOut) break;
    if (timeout === ESTOP_CHECK_RETRY_TIMEOUT_MS) {
      return { frozen: true, reason: "estop_check_timeout", detail: `estop check timed out twice (${ESTOP_CHECK_TIMEOUT_MS} ms, ${ESTOP_CHECK_RETRY_TIMEOUT_MS} ms); PC may be overloaded` };
    }
  }
  let parsed = null;
  try { parsed = JSON.parse(String(res.stdout ?? "").trim().split(/\r?\n/).pop() || "null"); } catch { parsed = null; }
  if (res.status === 0 && !res.error && !res.signal) {
    return { frozen: false, reason: "" };
  }
  const detail = parsed?.reason
    ?? (res.error ? `estop check error: ${res.error.message}` : `estop check exit ${res.status ?? res.signal}`);
  return { frozen: true, reason: reasonCode, detail: String(detail).slice(0, 500) };
}

export function checkAndAdvanceRoute({
  caller,
  target,
  mode = "dispatch",
  env = process.env,
  headers = null,
  prompt = "",
  maxHops = 3,
  freezeDir = null,
} = {}) {
  const reqMode = String(mode ?? "dispatch").trim().toLowerCase();
  const state = parseRouteEnvelope({ prompt, env, headers });
  const cid = state.correlationId || `corr_${randomBytes(8).toString("hex")}`;
  const preState = {
    correlationId: cid,
    hops: state.hops,
    visited: [...state.visited],
    mode: state.mode,
    present: state.present,
  };

  if (!VALID_ROUTE_MODES.has(reqMode)) {
    return {
      allowed: false,
      reason: `invalid_route_mode:${reqMode}`,
      routePresent: state.present,
      correlationId: cid,
      hops: state.hops,
      visited: [...state.visited],
      mode: state.mode,
      envelope: "",
      nextEnv: {},
      nextHeaders: {},
      preState,
    };
  }

  const freeze = checkFreezeMarker({ freezeDir, env });
  if (freeze.frozen && reqMode === "dispatch") {
    return {
      allowed: false,
      reason: freeze.reason,
      routePresent: state.present,
      correlationId: cid,
      hops: state.hops,
      visited: [...state.visited],
      mode: state.mode,
      envelope: "",
      nextEnv: {},
      nextHeaders: {},
      preState,
    };
  }

  let effMaxHops = Math.max(0, Number.parseInt(String(maxHops), 10) || 0);
  if (state.maxHops !== null) {
    effMaxHops = Math.min(effMaxHops, state.maxHops);
  }

  const normCaller = normalizeAgentId(caller);
  const normTarget = normalizeAgentId(target);
  const nextVisited = [...state.visited];
  if (normCaller && !nextVisited.includes(normCaller)) {
    nextVisited.push(normCaller);
  }

  const deny = (reason) => ({
    allowed: false,
    reason,
    routePresent: state.present,
    correlationId: cid,
    hops: state.hops,
    visited: nextVisited,
    mode: state.mode,
    envelope: state.present ? formatRouteEnvelope({ correlationId: cid, hops: state.hops, visited: nextVisited, mode: state.mode }) : "",
    nextEnv: {},
    nextHeaders: {},
    preState,
  });

  if (reqMode === "result_return") {
    if (state.noFurtherDispatch || state.mode === "result_return") {
      return deny("nested_dispatch_in_result_return");
    }
    const nextHops = state.hops;
    const visitedCsv = nextVisited.join(",");
    const envelope = formatRouteEnvelope({
      correlationId: cid,
      hops: nextHops,
      visited: nextVisited,
      mode: "result_return",
    });
    const nextEnv = {
      HERMES_CORRELATION_ID: cid,
      HERMES_ROUTE_HOPS: String(nextHops),
      HERMES_ROUTE_VISITED: visitedCsv,
      HERMES_ROUTE_MODE: "result_return",
      HERMES_MAX_ROUTE_HOPS: String(effMaxHops),
      HERMES_NO_FURTHER_DISPATCH: "1",
    };
    const nextHeaders = {
      "X-Hermes-Correlation-Id": cid,
      "X-Hermes-Route-Hops": String(nextHops),
      "X-Hermes-Route-Visited": visitedCsv,
      "X-Hermes-Route-Mode": "result_return",
    };
    return {
      allowed: true,
      reason: "",
      routePresent: state.present,
      correlationId: cid,
      hops: nextHops,
      visited: nextVisited,
      mode: "result_return",
      envelope,
      nextEnv,
      nextHeaders,
      preState,
    };
  }

  if (state.noFurtherDispatch || state.mode === "result_return") {
    return deny("nested_dispatch_in_result_return");
  }
  if (normCaller && normTarget && normTarget === normCaller) {
    return deny("self_route_blocked");
  }
  if (normTarget && nextVisited.includes(normTarget)) {
    return deny("route_loop_blocked");
  }
  if (state.hops + 1 > effMaxHops) {
    return deny("max_hops_exceeded");
  }

  const nextHops = state.hops + 1;
  const visitedCsv = nextVisited.join(",");
  const envelope = formatRouteEnvelope({
    correlationId: cid,
    hops: nextHops,
    visited: nextVisited,
    mode: "dispatch",
  });
  const nextEnv = {
    HERMES_CORRELATION_ID: cid,
    HERMES_ROUTE_HOPS: String(nextHops),
    HERMES_ROUTE_VISITED: visitedCsv,
    HERMES_ROUTE_MODE: "dispatch",
    HERMES_MAX_ROUTE_HOPS: String(effMaxHops),
  };
  const nextHeaders = {
    "X-Hermes-Correlation-Id": cid,
    "X-Hermes-Route-Hops": String(nextHops),
    "X-Hermes-Route-Visited": visitedCsv,
    "X-Hermes-Route-Mode": "dispatch",
  };
  return {
    allowed: true,
    reason: "",
    routePresent: state.present,
    correlationId: cid,
    hops: nextHops,
    visited: nextVisited,
    mode: "dispatch",
    envelope,
    nextEnv,
    nextHeaders,
    preState,
  };
}

export function recordBridgeTelemetry({
  adapter,
  model = null,
  transport = null,
  outcome = "unknown",
  exitCode = null,
  durationMs = null,
  issueIdentifier = null,
  worker = null,
  correlationId = null,
  routeHops = null,
} = {}) {
  try {
    mkdirSync(path.dirname(BRIDGE_TELEMETRY_LOG), { recursive: true });
    const entry = {
      ts: new Date().toISOString(),
      adapter: String(adapter || "unknown"),
      model: model ? String(model) : null,
      transport: transport ? String(transport) : null,
      outcome: String(outcome || "unknown"),
      exit_code: typeof exitCode === "number" ? exitCode : null,
      duration_ms: typeof durationMs === "number" ? Math.max(0, Math.round(durationMs)) : null,
      issue: issueIdentifier ? String(issueIdentifier).slice(0, 40) : null,
      worker: worker ? String(worker).slice(0, 40) : null,
      ...(correlationId ? { correlation_id: String(correlationId).slice(0, 128) } : {}),
      ...(typeof routeHops === "number" ? { route_hops: routeHops } : {}),
    };
    rotateTelemetryIfNeeded(BRIDGE_TELEMETRY_LOG);
    appendFileSync(BRIDGE_TELEMETRY_LOG, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Telemetry is best-effort and must never break adapter execution.
  }
}

const PCP_PREFIX = "pcp" + "_";
const BEARER_PREFIX = "Bear" + "er ";
const HARD_SENSITIVE_PATTERNS = [
  { name: "paperclip_token", regex: new RegExp(PCP_PREFIX, "i") },
  { name: "bearer_literal", regex: new RegExp(`${BEARER_PREFIX}(?=[A-Za-z0-9._~+/=-]*\\d)[A-Za-z0-9._~+/=-]{20,}`, "i") },
  { name: "notion_token", regex: /\bntn_[A-Za-z0-9_-]{12,}\b/ },
  { name: "sk_token", regex: /\bsk-(?:proj-|ant-|live-|svcacct-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: "xai_token", regex: /\bxai-[A-Za-z0-9_-]{16,}\b/ },
  { name: "github_pat", regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "pem_private_key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "patient_identifier_medicare", regex: /\bmedicare\s*(?:card|number|no\.?|id|#|:)?\s*(?:#|:)?\s*(?:\d[\s-]?){6,11}\b/i },
  { name: "patient_identifier_ihi", regex: /\bihi\s*(?:number|id|#|:)/i },
];

// Josh, 19 Dec 2026: a bare UMRN/MRN may go to agents; only a UMRN/MRN next to a likely patient name is
// refused (same idea as vm/services/paperclip-phi.mjs, which is not deployed beside this file on the PC).
// WA Health text and health.wa.gov.au mentions no longer block dispatch; WA Health mail stays draft-only
// in the mail tools themselves.
const LABELLED_UMRN_RE = /\b(?:umrn|mrn|urn)\s*(?:number|no\.?|id|#|:)?\s*(?:#|:)?\s*[a-z]?\d{5,}\b/gi;
const BARE_UMRN_RE = /(?:^|[^a-z0-9])[a-z]\d{7}(?=$|[^a-z0-9])/gi;
const UMRN_NAME_WINDOW = 120;
const NON_NAME_WORDS = new Set([
  "WA", "Health", "Paperclip", "Cloud", "Josh", "Perth", "Western", "Australia", "North", "South", "East", "West",
  "Mental", "Unit", "Ward", "Flow", "Psych", "Sift", "Caring", "Contacts", "Edge", "Hub", "Policy", "Rule", "Rules",
  "Patient", "Needs", "Follow", "Review", "Clinical", "Summary", "Discharge", "Referral", "Triage", "Note", "Form",
  "Act", "Status", "Done", "Todo", "Blocked", "Urgent", "Claude", "Codex", "Hermes", "OpenClaw", "Gemini", "Grok",
  "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday", "Medicare", "Number", "Never",
]);
const LIKELY_NAME_RES = [
  /\b(?:patient(?:\s*name)?|pt|name|client|surname|given\s+name|re|from|dear|attn)\s*[:#-]+\s*[a-z\u00c0-\u024f][a-z\u00c0-\u024f'’-]{1,24}(?:\s+[a-z\u00c0-\u024f][a-z\u00c0-\u024f'’-]{1,24}){1,2}\b/i,
  /\b(?:Mr|Mrs|Ms|Miss|Mx|Dr|Prof)\.?\s+[A-Za-z][A-Za-z'’-]{1,24}(?:\s+[A-Za-z][A-Za-z'’-]{1,24}){0,2}\b/,
  /\b[A-Z]{2,20},\s*[A-Z][a-z'’-]{1,20}\b/,
  /[A-Za-z]{2,24}[_-][A-Za-z]{2,24}[_-][a-z]?\d{6,10}\b/i,
];
const NAME_WORD_RE = /[A-Za-z\u00c0-\u024f][A-Za-z\u00c0-\u024f'’-]{0,24}\.?/g;
const ID_WORDS = new Set(["UMRN", "MRN", "URN", "IHI", "PR", "CI", "API", "JOSA", "MCP", "PC", "VM"]);
const titleCase = (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
const CAP_PART = "[A-Z\\u00c0-\\u00de][a-z\\u00df-\\u024f]{1,24}";
const CAP_WORD_RE = new RegExp(`^${CAP_PART}(?:['’-]${CAP_PART}|['’-][a-z\\u00df-\\u024f]{1,24})*$`);
const isCapWord = (w) => CAP_WORD_RE.test(w) || /^[A-Z]{3,20}(?:-[A-Z]{2,20})?$/.test(w);
const isInitial = (w) => /^[A-Z]\.$/.test(w);
const nameish = (w) => !NON_NAME_WORDS.has(titleCase(w.replace(/\.$/, ""))) && !ID_WORDS.has(w.toUpperCase());

// 19 Dec 2026 review fix: scan every neighbouring word pair (not consuming the previous word), so "Patient John Smith"
// still finds "John Smith"; also "Smith, John", "JOHN SMITH" and "J. Smith". Lower-case names are not detectable here.
function hasLikelyName(text) {
  if (LIKELY_NAME_RES.some((re) => re.test(text))) return true;
  const words = [];
  for (const m of text.matchAll(NAME_WORD_RE)) words.push({ w: m[0], start: m.index, end: m.index + m[0].length });
  for (let i = 0; i + 1 < words.length; i += 1) {
    const a = words[i], b = words[i + 1];
    const gap = text.slice(a.end, b.start);
    if (!/^(?:[ _-]+|,\s*)$/.test(gap)) continue;
    const aw = a.w.replace(/\.$/, ""), bw = b.w.replace(/\.$/, "");
    const pair = (isCapWord(aw) || isInitial(a.w)) && isCapWord(bw);
    if (pair && nameish(a.w) && nameish(b.w) && (isInitial(a.w) || aw.length > 1)) return true;
  }
  return false;
}

const UUID_SHAPED_RE = /(?<![a-z0-9])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![a-z0-9])/gi;
// Same rule as paperclip-phi.mjs: a non-RFC UUID-shaped token whose first group is UMRN-shaped is not exempt.
const RFC_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UMRN_SHAPED_GROUP_RE = /^[a-f]\d{7}-/i;
const stripUuidIds = (text) => text.replace(UUID_SHAPED_RE, (id) => (UMRN_SHAPED_GROUP_RE.test(id) && !RFC_UUID_RE.test(id) ? id : " "));
const JOSA_ID_RE = /\bJOSA-\d{1,6}\b/g;

function umrnMatchNearName(scanText, re) {
  for (const m of scanText.matchAll(re)) {
    const start = Math.max(0, m.index - UMRN_NAME_WINDOW);
    const end = Math.min(scanText.length, m.index + m[0].length + UMRN_NAME_WINDOW);
    const near = scanText.slice(start, m.index) + " " + scanText.slice(m.index + m[0].length, end);
    if (hasLikelyName(near) || LIKELY_NAME_RES[3].test(scanText.slice(start, end))) return true;
  }
  return false;
}

export function umrnNearName(text) {
  const input = String(text ?? "").replace(/[\u200B-\u200D\uFEFF\u00AD]/g, "");
  // Labelled UMRN/MRN stays visible even when the value is UUID-shaped. UUID and JOSA
  // exemptions apply only to the bare letter+7-digit check, matching paperclip-phi.mjs.
  if (umrnMatchNearName(input, LABELLED_UMRN_RE)) return true;
  // Union, never narrower: the 291 behaviour (every UUID-shaped token stripped) OR the stricter text that keeps a
  // UMRN-headed non-RFC token, because keeping the token can change what the name window sees (review of PR 301).
  const allStripped = input.replace(UUID_SHAPED_RE, " ").replace(JOSA_ID_RE, " ");
  if (umrnMatchNearName(allStripped, BARE_UMRN_RE)) return true;
  return umrnMatchNearName(stripUuidIds(input).replace(JOSA_ID_RE, " "), BARE_UMRN_RE);
}

/**
 * labelCheck is accepted for callers that still pass it (ai-rules cloud-dispatch-labels.mjs); no guarded
 * label remains that needs exclusion-aware matching, so it is unused.
 */
export function hasSensitiveContent(text, { labelCheck = null } = {}) {
  const input = String(text ?? "");
  for (const pat of HARD_SENSITIVE_PATTERNS) {
    if (pat.regex.test(input)) {
      return { blocked: true, reason: pat.name };
    }
  }
  if (umrnNearName(input)) return { blocked: true, reason: "patient_identifier_umrn" };
  return { blocked: false, reason: null };
}

export function parseWrapperArgs(argv = process.argv.slice(2)) {
  const out = {
    promptArg: "",
    target: "local",
    session: "",
    dryRun: process.env.PAPERCLIP_WRAPPER_DRY_RUN === "1",
    checkOnly: false,
    versionOnly: false,
    helpOnly: false,
    extraArgs: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--prompt" && i + 1 < argv.length) {
      out.promptArg = argv[++i];
    } else if (a === "--target" && i + 1 < argv.length) {
      out.target = argv[++i].trim().toLowerCase() || "local";
    } else if (a === "--session" && i + 1 < argv.length) {
      out.session = argv[++i].trim();
    } else if (a === "--dry-run") {
      out.dryRun = true;
    } else if (a === "--check") {
      out.checkOnly = true;
    } else if (a === "--version") {
      out.versionOnly = true;
    } else if (a === "--help" || a === "-h") {
      out.helpOnly = true;
    } else {
      out.extraArgs.push(a);
    }
  }
  return out;
}

// JOSA-996: one shared budget clock that starts at the lease grant.
export { computeRemainingRunTimeoutMs };

function resolveExecutablePath(executable, env = process.env) {
  const candidate = String(executable || "").trim();
  if (!candidate) return null;
  if (existsSync(candidate)) return candidate;
  if (path.isAbsolute(candidate) || candidate.includes("\\") || candidate.includes("/")) {
    return null;
  }

  const pathVar = env?.PATH || env?.Path || process.env.PATH || process.env.Path || "";
  const dirs = pathVar.split(path.delimiter).map((d) => d.trim()).filter(Boolean);
  const hasExt = path.extname(candidate) !== "";
  const pathext =
    process.platform === "win32" && !hasExt
      ? (env?.PATHEXT || process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of pathext) {
      const full = path.join(dir, `${candidate}${ext}`);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

function forceKillWindowsTree(pid) {
  if (process.platform !== "win32" || !pid || pid <= 0) return;
  try {
    const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const fullTaskkill = path.join(sysRoot, "System32", "taskkill.exe");
    const cmd = existsSync(fullTaskkill) ? fullTaskkill : "taskkill.exe";
    execFile(cmd, ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  } catch {
    // Best-effort cleanup.
  }
}

export async function execChecked({
  executable,
  args = [],
  env = process.env,
  cwd = undefined,
  defaultTimeoutMs = 180_000,
  allowEnvTimeoutOverride = true,
  graceMs = 5_000,
  dryRun = process.env.PAPERCLIP_WRAPPER_DRY_RUN === "1",
  dryRunMeta = {},
  streamOutput = true,
}) {
  const resolvedExecutable = resolveExecutablePath(executable, env);
  if (!resolvedExecutable) {
    process.stderr.write(`Executable not found: ${executable}\n`);
    return { exitCode: 127, stdout: "", stderr: `Executable not found: ${executable}`, timedOut: false };
  }

  const timeoutMs = resolveTimeoutMs(defaultTimeoutMs, allowEnvTimeoutOverride);
  const spawnOptions = {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env,
    ...(cwd ? { cwd } : {}),
  };

  if (dryRun) {
    const payload = {
      ok: true,
      executable: resolvedExecutable,
      args,
      shell: spawnOptions.shell,
      stdin: spawnOptions.stdio[0],
      windowsHide: spawnOptions.windowsHide,
      timeoutMs,
      ...dryRunMeta,
    };
    const jsonLine = `${JSON.stringify(payload)}\n`;
    if (streamOutput) process.stdout.write(jsonLine);
    return { exitCode: 0, stdout: jsonLine, stderr: "", timedOut: false, dryRun: true };
  }

  return await new Promise((resolve) => {
    const child = spawn(resolvedExecutable, args, spawnOptions);
    const stdoutBuf = createBoundedOutput();
    const stderrBuf = createBoundedOutput();
    let timedOut = false;
    let settled = false;
    let forceKillTimer = null;
    let hardSettleTimer = null;
    let postExitTimer = null;

    child.stdout?.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stdoutBuf.append(s);
      if (streamOutput) process.stdout.write(s);
    });
    child.stderr?.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stderrBuf.append(s);
      if (streamOutput) process.stderr.write(s);
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(`[paperclip-wrapper] Timeout after ${timeoutMs}ms; terminating ${resolvedExecutable}\n`);
      if (process.platform === "win32") {
        // Kill the entire child process tree immediately on Windows so grandchildren
        // are not orphaned when the direct child terminates.
        forceKillWindowsTree(child.pid);
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore if already exiting.
        }
      }
      forceKillTimer = setTimeout(() => {
        if (process.platform === "win32") {
          forceKillWindowsTree(child.pid);
        }
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }
      }, graceMs);
      forceKillTimer.unref?.();
      hardSettleTimer = setTimeout(() => {
        if (settled) return;
        if (process.platform === "win32") {
          forceKillWindowsTree(child.pid);
        }
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(buildResult(child.exitCode, child.signalCode));
      }, graceMs + 3000);
    }, timeoutMs);
    timeoutTimer.unref?.();

    const clearTimers = () => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (hardSettleTimer) clearTimeout(hardSettleTimer);
      if (postExitTimer) clearTimeout(postExitTimer);
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    const buildResult = (code, signal) => {
      if (timedOut) {
        return { exitCode: 124, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), timedOut: true };
      }
      if (typeof code === "number") {
        return { exitCode: code, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString(), timedOut: false };
      }
      const msg = `[paperclip-wrapper] ${executable} terminated by signal ${signal ?? "unknown"}\n`;
      if (streamOutput) process.stderr.write(msg);
      return { exitCode: 1, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString() + msg, timedOut: false };
    };

    child.on("error", (err) => {
      const msg = `[paperclip-wrapper] Failed to spawn ${executable}: ${err.message}\n`;
      if (streamOutput) process.stderr.write(msg);
      finish({ exitCode: 1, stdout: stdoutBuf.toString(), stderr: stderrBuf.toString() + msg, timedOut, spawnFailed: child.pid == null });
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      // On Windows, grandchildren/MCP helpers may keep inherited stdio handles open after the direct child exits.
      postExitTimer = setTimeout(() => {
        if (settled) return;
        try { child.stdout?.destroy(); } catch {}
        try { child.stderr?.destroy(); } catch {}
        finish(buildResult(code, signal));
      }, 3000);
      postExitTimer.unref?.();
    });

    child.on("close", (code, signal) => {
      finish(buildResult(code, signal));
    });
  });
}

function normalizedApiBase() {
  const raw = process.env.PAPERCLIP_API_URL?.trim();
  if (!raw) return null;
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed.endsWith("/api") ? trimmed : `${trimmed}/api`;
}

function httpRequestOnce(urlStr, { method, headers, bodyText, timeoutMs = 12_000, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }));
      return;
    }
    const parsedUrl = new URL(urlStr);
    const lib = parsedUrl.protocol === "https:" ? https : http;
    const req = lib.request(
      parsedUrl,
      {
        method,
        headers,
        agent: false,
        timeout: timeoutMs,
        signal,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          resolve({ ok: status >= 200 && status < 300, status, text });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

// Retain the first refused result offline. Never use it to authorise a
// transition or send a second comment to an issue that may have moved.
function keepRefusedResult(runId, route, body, status) {
  if (!/^\/issues\/[a-z0-9_-]+$/i.test(route) || !["done", "blocked", "in_review"].includes(body?.status) ||
      typeof body.comment !== "string" || !body.comment.trim()) return;
  try {
    const dir = path.join(homedir(), ".paperclip", "refused-results");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || (!IS_WINDOWS && (info.uid !== process.getuid() || info.mode & 0o077))) {
      throw new Error("Unsafe result directory");
    }
    const id = createHash("sha256").update(JSON.stringify([route, runId])).digest("hex");
    const comment = agentResultText(body.comment)?.slice(0, 4000) || "[redacted]";
    const record = { runId, issueId: route.slice(8), disposition: body.status, status, comment };
    writeFileSync(path.join(dir, id + ".json"), JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if (error.code !== "EEXIST") process.stderr.write("[paperclip-wrapper] Could not retain refused result.\n");
  }
}

// A run-linked write runs Paperclip's completion checks before it answers. On 20 Dec 2026 the median took 14 s and the
// slowest 40 s, so the 12 s read limit reported saved results as failed (JOSA-1175). Writes are never retried.
const RUN_WRITE_TIMEOUT_MS = 60_000;
function runWriteTimeoutMs(env = process.env) {
  const ms = Number(env.PAPERCLIP_RUN_WRITE_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 120_000) : RUN_WRITE_TIMEOUT_MS;
}

export async function paperclipFetch(routePath, { method = "GET", body = undefined, includeRunId = false, signal, readTimeoutMs = 12_000 } = {}) {
  const base = normalizedApiBase();
  const apiKey = process.env.PAPERCLIP_API_KEY?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  if (signal?.aborted || !base || !apiKey) return { ok: false, status: 0, body: null };

  const headers = {
    Authorization: `${BEARER_PREFIX}${apiKey}`,
    Accept: "application/json",
    Connection: "close",
  };
  if (includeRunId && runId) {
    headers["X-Paperclip-Run-Id"] = runId;
  }
  let bodyText;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    bodyText = JSON.stringify(body);
    headers["Content-Length"] = String(Buffer.byteLength(bodyText, "utf8"));
  }

  const normalizedMethod = String(method || "GET").toUpperCase();
  const maxAttempts = normalizedMethod === "GET" ? 2 : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const res = await httpRequestOnce(`${base}${routePath}`, {
        method: normalizedMethod,
        headers,
        bodyText,
        timeoutMs: includeRunId && normalizedMethod !== "GET" ? runWriteTimeoutMs() : readTimeoutMs,
        signal,
      });
      let parsed = null;
      try {
        parsed = res.text ? JSON.parse(res.text) : null;
      } catch {
        parsed = res.text;
      }
      if (attempt < maxAttempts && (res.status === 502 || res.status === 503) && !signal?.aborted) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
        continue;
      }
      if (normalizedMethod === "PATCH" && includeRunId && runId && (res.status === 403 || res.status === 409)) {
        keepRefusedResult(runId, routePath, body, res.status);
      }
      return { ok: res.ok, status: res.status, body: parsed };
    } catch (err) {
      if (signal?.aborted || err?.name === "AbortError") return { ok: false, status: 0, body: null };
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs(attempt)));
        continue;
      }
      return { ok: false, status: 0, body: { error: err instanceof Error ? err.message : String(err) } };
    }
  }
  return { ok: false, status: 0, body: { error: "Unexpected fetch fallthrough" } };
}

export function resolvePaperclipMcpBypass({
  env = process.env,
  envKey = "PAPERCLIP_AGENT_KEY_CODEX",
} = {}) {
  const runId = String(env?.PAPERCLIP_RUN_ID || "").trim();
  const safeEnvKey = /^PAPERCLIP_(?:AGENT_)?KEY_[A-Z0-9_]+$/.test(String(envKey || "").trim())
    ? String(envKey).trim()
    : "PAPERCLIP_AGENT_KEY_CODEX";
  const launcherPath = "C:/Users/joshs/.gemini/config/launch-paperclip-mcp.mjs";
  if (!runId) {
    return {
      bypassHub: false,
      runId: "",
      envKey: safeEnvKey,
      launcherPath,
      codexConfigArgs: [],
    };
  }
  return {
    bypassHub: true,
    runId,
    envKey: safeEnvKey,
    launcherPath,
    codexConfigArgs: [
      "-c",
      "mcp_servers.paperclip.enabled=false",
      "-c",
      'mcp_servers.paperclip_run.command="C:/Program Files/nodejs/node.exe"',
      "-c",
      `mcp_servers.paperclip_run.args=["${launcherPath}","--env-key","${safeEnvKey}"]`,
      "-c",
      'mcp_servers.paperclip_run.env_vars=["PAPERCLIP_RUN_ID","PAPERCLIP_API_KEY","PAPERCLIP_API_URL","PAPERCLIP_COMPANY_ID","PAPERCLIP_AGENT_ID"]',
    ],
  };
}

export function isMentionWakeReason(wakeReason) {
  const normalized = String(wakeReason || "").trim();
  return normalized === "issue_comment_mentioned" || normalized === "mention_peer";
}

function findCompletedResult(comments, agentId, checkoutAt, sourceRunId, isLegacyResult) {
  // The API returns newest first; a non-final report must not revive older proof.
  for (const comment of comments) {
    if (!isResultFromRun(comment, agentId, sourceRunId) ||
        !(Date.parse(comment.createdAt) >= Date.parse(checkoutAt))) continue;

    const body = agentResultText(comment.body)?.replace(/^\[HERMES_ROUTE [^\n]*\]\n/, "");
    if (!body || isNonFinalEvidence(body)) return undefined;
    if (completionProof(body) ||
      /^(?:\[[a-z0-9-]+\] Completed run\b|\[openclaw-(?:local|cloud)\] Completed\b)/i.test(body) ||
      isLegacyResult?.(body)) return comment;
  }
}

const REVIEW_WAKE = "execution_review_requested";
const DISPOSITION_REPAIR_WAKE = "issue_disposition_repair";
const REPAIR_COMMENT_PAGE = 100;

// Paperclip already gave up on this task once, and nobody but this agent has written on it since.
function repairAlreadyExhausted(comments, agentId) {
  const gaveUp = (c) => c?.authorType === "system" && c.metadata?.recovery?.kind === "disposition_repair_escalated";
  const newest = comments.find((c) => !c?.deletedAt &&
    (gaveUp(c) || c?.authorUserId || (c?.authorAgentId && c.authorAgentId !== agentId)));
  return Boolean(newest) && gaveUp(newest);
}

function trackingOnly(issue) {
  return String(issue?.kvLabels?.['tracking-only']) === 'true' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}

export async function resolvePaperclipTaskBrief({ parsedArgs, isLegacyResult, supportsReview = false, verifyIssueSnapshot }) {
  const envWorkspaceCwd = process.env.PAPERCLIP_WORKSPACE_CWD?.trim();
  const fallbackProjectCwd = envWorkspaceCwd && existsSync(envWorkspaceCwd) ? envWorkspaceCwd : undefined;
  const envWakeReason = (process.env.PAPERCLIP_WAKE_REASON || "").trim();
  const direct = (parsedArgs.promptArg || process.env.PAPERCLIP_PROMPT || "").trim();
  const bound = process.env.PAPERCLIP_TASK_ID?.trim() || process.env.PAPERCLIP_ISSUE_ID?.trim() || process.env.PAPERCLIP_RUN_ID?.trim();
  const envBoundWake = [DISPOSITION_REPAIR_WAKE, REVIEW_WAKE].includes(envWakeReason);
  if (direct && !bound && !envBoundWake) {
    return {
      issue: null,
      prompt: direct,
      sessionSlug: parsedArgs.session || "cli",
      projectCwd: fallbackProjectCwd,
      wakeReason: envWakeReason,
    };
  }

  const apiKey = process.env.PAPERCLIP_API_KEY?.trim();
  const base = normalizedApiBase();
  const companyId = process.env.PAPERCLIP_COMPANY_ID?.trim();
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  if (!apiKey || !base) {
    return {
      issue: null,
      prompt: null,
      sessionSlug: parsedArgs.session || "paperclip",
      projectCwd: fallbackProjectCwd,
      wakeReason: envWakeReason,
      ...((bound || envBoundWake) && { dispositionRecorded: false }),
    };
  }

  let targetIssueId = (process.env.PAPERCLIP_TASK_ID || process.env.PAPERCLIP_ISSUE_ID || "").trim();
  let wakeReason = envWakeReason;
  let wakeCommentId = "";
  let retryOfRunId = "";
  const envRunStartedAt = Date.parse(String(process.env.PAPERCLIP_RUN_STARTED_AT ?? "").trim());
  let runStartedAtMs = Number.isFinite(envRunStartedAt) ? envRunStartedAt : null;

  const needsRunContext = !targetIssueId || !wakeReason || wakeReason === DISPOSITION_REPAIR_WAKE;
  const needsRunStart = runStartedAtMs === null && !process.env.PAPERCLIP_LEASE_STARTED_AT;
  if (runId && (needsRunContext || needsRunStart)) {
    const runRes = await paperclipFetch(`/heartbeat-runs/${encodeURIComponent(runId)}`);
    if (runRes.ok && runRes.body && typeof runRes.body === "object") {
      const parsedRunStart = Date.parse(String(runRes.body.startedAt || runRes.body.createdAt || "").trim());
      if (Number.isFinite(parsedRunStart)) {
        runStartedAtMs = parsedRunStart;
      }
      if (needsRunContext) {
        const snap =
          runRes.body.contextSnapshot && typeof runRes.body.contextSnapshot === "object"
            ? runRes.body.contextSnapshot
            : {};
        if (!targetIssueId) {
          targetIssueId = String(snap.issueId || snap.taskId || "").trim();
        }
        if (!wakeReason) {
          wakeReason = String(snap.wakeReason || "").trim();
        }
        retryOfRunId = String(snap.retryOfRunId || runRes.body.retryOfRunId || "").trim();
        if (!wakeCommentId) {
          wakeCommentId = String(snap.wakeCommentId || snap.commentId || "").trim();
        }
      }
    }
  }

  const repairWake = wakeReason === DISPOSITION_REPAIR_WAKE;
  let active = null;
  const reviewWake = wakeReason === REVIEW_WAKE;
  if (!targetIssueId && !repairWake && !reviewWake) {
    let candidateIssues = [];
    const inbox = await paperclipFetch("/agents/me/inbox-lite");
    if (inbox.ok && Array.isArray(inbox.body)) {
      candidateIssues = inbox.body;
    } else if (companyId && agentId) {
      const list = await paperclipFetch(`/companies/${encodeURIComponent(companyId)}/issues?assigneeAgentId=${encodeURIComponent(agentId)}`);
      if (list.ok && Array.isArray(list.body)) {
        candidateIssues = list.body;
      }
    }

    active =
      candidateIssues.find((i) => runId && (i.executionRunId === runId || i.checkoutRunId === runId)) ||
      candidateIssues.find((i) => i.status === "in_progress") ||
      candidateIssues.find((i) => i.status === "todo");
    targetIssueId = active?.id ? String(active.id) : "";
  }

  if (!targetIssueId) {
    return {
      issue: null,
      prompt: null,
      sessionSlug: parsedArgs.session || "paperclip",
      projectCwd: fallbackProjectCwd,
      wakeReason,
      ...((bound || repairWake || reviewWake) && { dispositionRecorded: false }),
    };
  }

  const fullRes = await paperclipFetch(`/issues/${encodeURIComponent(targetIssueId)}`);
  const full = fullRes.ok && fullRes.body ? fullRes.body : active || { id: targetIssueId };
  const readable = fullRes.ok && fullRes.body?.id === targetIssueId && !!full.status;
  if (!readable || trackingOnly(full) || ["done", "cancelled"].includes(full.status)) {
    return {
      issue: full,
      prompt: null,
      sessionSlug: parsedArgs.session || "paperclip",
      projectCwd: fallbackProjectCwd,
      wakeReason,
      dispositionRecorded: Boolean(readable),
    };
  }

  // Recovery can write before returning a brief. Recheck the original dispatch first.
  verifyIssueSnapshot?.(full);
  if (reviewWake && !(supportsReview && isOwnReviewWake(full, wakeReason))) {
    return { issue: full, prompt: null, dispositionRecorded: true, wakeReason };
  }

  // A repair wake only records the earlier run's result. It must see every comment since
  // checkout, so it reads a wide page; normal wakes keep the short context page.
  const cmtsRes = await paperclipFetch(
    `/issues/${encodeURIComponent(targetIssueId)}/comments?order=desc&limit=${repairWake ? REPAIR_COMMENT_PAGE : 5}`,
  );
  const cmts = cmtsRes.ok && Array.isArray(cmtsRes.body) ? [...cmtsRes.body] : [];
  if (repairWake && !(cmtsRes.ok && Array.isArray(cmtsRes.body))) {
    // Fail closed: without the receipt list we cannot tell whether the work already ran.
    return { issue: full, prompt: null, dispositionRecorded: false, wakeReason };
  }

  const canRecordDisposition = !reviewWake && ownsActiveIssue(full) &&
    !(full.conversationAgentId && full.conversationUserId);
  const result = canRecordDisposition && (repairWake || (!isMentionWakeReason(wakeReason) && !wakeCommentId))
    ? findCompletedResult(cmts, agentId, repairWake ? full.startedAt : full.executionLockedAt || full.startedAt,
        repairWake ? retryOfRunId : process.env.PAPERCLIP_RUN_ID?.trim(), isLegacyResult)
    : undefined;

  if (result || (repairWake && !canRecordDisposition)) {
    const dispositionRecorded = result ? await reportRunResult(full, result.body, "done", {
      wakeReason,
      inlineProofOnly: true,
      evidenceSourceRunId: repairWake ? retryOfRunId : process.env.PAPERCLIP_RUN_ID?.trim(),
    }) : true;
    return { issue: full, prompt: null, dispositionRecorded, wakeReason };
  }
  if (repairWake) {
    // Close-only request with no receipt from this agent since checkout. Never re-run or
    // enqueue the original job here: Paperclip's own recovery leaves the task for review,
    // and ordinary retry wakes (other wake reasons) still dispatch normally.
    // 13 Dec 2026: exit 0 here. A non-zero exit made Paperclip mark the run failed and lock the
    // issue (legacy_execution_requires_reconciliation), so /retry never started a new run
    // (JOSA-432, JOSA-317). Nothing was recorded or re-run; the next ordinary wake dispatches.
    // Second time round: when Paperclip gives up it sets the block itself, so its own backstop wakes the task again once
    // every blocker is finished (JOSA-1214, 80 runs). It leaves alone a block the assignee set, so set that here.
    if (repairAlreadyExhausted(cmts, agentId) && await reportRunResult(full,
      "[paperclip-wrapper] Stopped here: automatic repair already ran out once, and nothing new has been added since.",
      "blocked", { wakeReason, unblockAction: "Read the last result, then close this task, ask for a review, or say what to do next." })) {
      recordBridgeTelemetry({ adapter: "paperclip-wrapper", outcome: "repair_exhausted_blocked", exitCode: 0 });
      return { issue: full, prompt: null, dispositionRecorded: true, repairSkipped: true, wakeReason };
    }
    process.stderr.write("[paperclip-wrapper] Repair wake found no result receipt; not re-running the job.\n");
    recordBridgeTelemetry({ adapter: "paperclip-wrapper", outcome: "repair_no_receipt", exitCode: 0 });
    return { issue: full, prompt: null, dispositionRecorded: true, repairSkipped: true, wakeReason };
  }

  let projectCwd = fallbackProjectCwd;
  let projectName = String(process.env.PAPERCLIP_PROJECT_NAME || full.project?.name || "").trim();
  if (full.projectId) {
    const projRes = await paperclipFetch(`/projects/${encodeURIComponent(full.projectId)}`);
    if (projRes.ok && projRes.body && typeof projRes.body === "object") {
      const proj = projRes.body;
      if (typeof proj.name === "string" && proj.name.trim()) {
        projectName = proj.name.trim();
      }
      // 12 Dec 2026: on cloud Paperclip the workspace cwd is a VM folder; the PC folder lives in
      // workspace metadata.pcCwd. Paths that don't exist on this PC are skipped below.
      const candidates = [
        proj.primaryWorkspace?.metadata?.pcCwd,
        ...(Array.isArray(proj.workspaces) ? proj.workspaces.map((w) => w?.metadata?.pcCwd) : []),
        proj.primaryWorkspace?.cwd,
        proj.codebase?.effectiveLocalFolder,
        proj.codebase?.localFolder,
        envWorkspaceCwd,
      ];
      const matched = candidates.find((c) => typeof c === "string" && c.trim() && existsSync(c.trim()));
      if (matched) projectCwd = matched.trim();
    }
  }

  if (wakeCommentId && !cmts.some((c) => c && String(c.id || "") === wakeCommentId)) {
    const wakeRes = await paperclipFetch(`/issues/${encodeURIComponent(targetIssueId)}/comments/${encodeURIComponent(wakeCommentId)}`);
    if (wakeRes.ok && wakeRes.body && wakeRes.body.id) {
      cmts.unshift(wakeRes.body);
    }
  }

  const docs = [];
  const docsRes = await paperclipFetch(`/issues/${encodeURIComponent(targetIssueId)}/documents`);
  if (docsRes.ok && Array.isArray(docsRes.body)) {
    for (const item of docsRes.body.slice(0, 3)) {
      if (!item?.key) continue;
      let docObj = item;
      if (typeof docObj.body !== "string") {
        const oneRes = await paperclipFetch(
          `/issues/${encodeURIComponent(targetIssueId)}/documents/${encodeURIComponent(String(item.key))}`
        );
        if (oneRes.ok && oneRes.body) {
          docObj = oneRes.body;
        }
      }
      docs.push(docObj);
    }
  }

  const lines = [
    `Paperclip Task ${full.identifier || full.id}: ${full.title || "(untitled)"}`,
    `Status: ${full.status || "todo"}`,
  ];
  if (wakeReason) {
    lines.push(`Wake reason: ${wakeReason}`);
  }
  if (isMentionWakeReason(wakeReason) || wakeCommentId) {
    lines.push("You were @mentioned on this issue; read the triggering comment and attached documents and reply concisely.");
  }
  lines.push("", String(full.description || "").trim() || "(no description provided)");

  if (cmts.length > 0) {
    lines.push("", "Recent comments:");
    for (const c of [...cmts].reverse()) {
      lines.push(`- ${String(c.body || "").slice(0, 600)}`);
    }
  }
  if (docs.length > 0) {
    lines.push("", "Attached documents:");
    for (const d of docs) {
      const rev = d.latestRevisionNumber ?? 1;
      const bodyText = String(d.body || "").trim().slice(0, 1500) || "(empty)";
      lines.push(`### ${d.key} (${d.title || d.key}, rev ${rev})`, bodyText);
    }
  }

  const boardId = process.env.PAPERCLIP_BOARD_ISSUE_ID?.trim();
  if (boardId && !repairWake && full.companyId === companyId && !(full.conversationAgentId && full.conversationUserId)) {
    try {
      const { boardNotice } = await import("./board-notice.mjs");
      const notice = await boardNotice({ boardId, companyId, agentId, taskId: full.id, get: paperclipFetch });
      if (notice) lines.push("", notice);
    } catch {
      lines.push("", "Shared board unavailable. Refresh coordination before overlapping edits.");
    }
  }

  if (!reviewWake) {
    lines.push("Only for authorized, verified completion of the entire assignment, end your reply with standalone [PROOF] lines. Never use them for a substep, acknowledgement, tracking update or unfinished work.",
      'Every line requires command=; a timestamp alone is diagnostic. Use the actual command or check name, followed by exit_code=0 or verified_at=<ISO-8601 time of this run>. End each line with scope=assignment.');
    const plan = assignmentEvidencePlan(full);
    if (plan.criteria.length > 1) {
      lines.push("For this multi-step assignment, report one distinct verification per criterion in the current run. Do not reuse earlier receipts. Use:",
        `[PROOF] command=... exit_code=0 assignment_sha256=${plan.digest} criterion=N scope=assignment`,
        ...plan.criteria.map((criterion, index) => `${index + 1}. ${criterion}`));
    } else {
      lines.push('[PROOF] command=... exit_code=0 scope=assignment');
    }
  }
  const slug = String(full.identifier || full.id || "paperclip")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

  return {
    issue: full,
    prompt: lines.join("\n"),
    sessionSlug: parsedArgs.session || slug || "paperclip",
    projectCwd,
    projectName,
    wakeReason,
    runStartedAtMs,
  };
}

function cleanComment(body) {
  return stripVTControlCharacters(String(body ?? ""))
    .replace(/\r\n/g, "\n")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "")
    .trim();
}

export async function postRunComment(issueId, body) {
  if (!issueId || !process.env.PAPERCLIP_RUN_ID?.trim()) return null;
  const trimmed = cleanComment(body);
  if (!trimmed) return null;
  return await paperclipFetch(`/issues/${encodeURIComponent(issueId)}/comments`, {
    method: "POST",
    body: { body: trimmed.slice(0, 4000) },
    includeRunId: true,
  });
}


/**
 * Park a long remote run with a Paperclip issue monitor instead of a self-owned block.
 * Paperclip reverses a self-owned "blocked" while a follow-on run is queued
 * (assigned_work_invariant / blocked_with_live_run) and then escalates the repair, but it
 * accepts a future monitor as a durable wait: the task stays in_progress, no continuation
 * wake is queued, and at nextCheckAt it wakes the assignee once (wakeReason
 * "issue_monitor_due"). Existing executionPolicy fields are kept.
 */
export async function setIssueMonitor(
  issueId,
  summary,
  delaySec,
  { fetchImpl = paperclipFetch, now = Date.now(), agentId = process.env.PAPERCLIP_AGENT_ID?.trim(), notes, stillCurrent } = {},
) {
  if (!issueId) return { ok: false, reason: "no_issue" };
  const route = `/issues/${encodeURIComponent(issueId)}`;
  const current = await fetchImpl(route);
  if (!current?.ok) return { ok: false, reason: `read_http_${current?.status ?? 0}` };
  // Only the current assignee of an active task may replace its monitor: a mention run on
  // someone else's task, or a task reassigned mid-run, must not get our re-attach wake.
  if (!agentId || current.body?.assigneeAgentId !== agentId || current.body?.status !== "in_progress") {
    return { ok: false, reason: "not_owner" };
  }
  if (stillCurrent && !stillCurrent(current.body)) return { ok: false, reason: "stale_dispatch" };
  const policy = current.body?.executionPolicy && typeof current.body.executionPolicy === "object"
    ? current.body.executionPolicy
    : {};
  const nextCheckAt = new Date(now + delaySec * 1000).toISOString();
  const body = { executionPolicy: { ...policy, monitor: { nextCheckAt, notes, scheduledBy: "assignee" } } };
  if (summary) body.comment = String(summary).slice(0, 4000);
  const res = await fetchImpl(route, { method: "PATCH", includeRunId: true, body });
  return res?.ok ? { ok: true, nextCheckAt } : { ok: false, reason: `patch_http_${res?.status ?? 0}` };
}

// 14 Dec 2026 (Josh: agents, not Josh, clear routine review gates). A review wake sends
// the stage's agent participant to an in_review task it does not execute. Run it only when
// Paperclip made this run the current participant and this agent is not the executor.
export function isOwnReviewWake(issue, wakeReason) {
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  const state = issue?.executionState;
  const participant = state?.currentParticipant;
  return Boolean(agentId && runId &&
    String(wakeReason || "").trim() === REVIEW_WAKE &&
    issue?.status === "in_review" &&
    issue.companyId === process.env.PAPERCLIP_COMPANY_ID?.trim() &&
    issue.assigneeAgentId === agentId &&
    issue.executionRunId === runId &&
    state?.status === "pending" && state?.currentStageType === "review" &&
    participant?.type === "agent" && participant.agentId === agentId &&
    state?.returnAssignee?.agentId !== agentId);
}

export function reviewerPreamble(issue) {
  const ref = issue?.identifier || issue?.id || "this task";
  return [
    `[Paperclip review] You are the REVIEWER of ${ref}, not its executor. Do not redo or extend the work.`,
    "Check the task's goal and acceptance criteria against the evidence in its comments and linked PRs.",
    `Approve: PATCH /api/issues/${issue?.id} with {"status":"done","comment":"REVIEW: APPROVE - <one-line reason>"}.`,
    `Request changes: PATCH /api/issues/${issue?.id} with {"status":"in_progress","comment":"REVIEW: CHANGES - <what to fix>"}.`,
    "Send the decision comment in the same PATCH. Merges and deploys are allowed; only core hard lines (clinical sign-off, spend, WA Health mail, secrets, irreversible deletes, push to main) need Josh.",
  ].join("\n");
}

export function ownsActiveIssue(issue) {
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  const companyId = process.env.PAPERCLIP_COMPANY_ID?.trim();
  const runIds = [issue?.executionRunId, issue?.checkoutRunId].filter((id) => id != null);
  return Boolean(agentId && runId && companyId && issue?.assigneeAgentId === agentId && !issue.assigneeUserId &&
    issue.companyId === companyId && issue.status === "in_progress" &&
    runIds.length && runIds.every((id) => id === runId));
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

export function cleanupStaleActiveRuns(activeRunsDir, maxAgeMs = 30 * 60 * 1000) {
  if (!activeRunsDir || !existsSync(activeRunsDir)) return;
  const now = Date.now();
  let agentDirs = [];
  try {
    agentDirs = readdirSync(activeRunsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of agentDirs) {
    if (!entry.isDirectory()) continue;
    const subDir = path.join(activeRunsDir, entry.name);
    let files = [];
    try {
      files = readdirSync(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith(".json")) continue;
      const fp = path.join(subDir, f.name);
      try {
        const st = statSync(fp);
        let stale = now - st.mtimeMs > maxAgeMs;
        if (!stale) {
          const parsed = JSON.parse(readFileSync(fp, "utf8"));
          if (parsed?.pid && !isPidAlive(Number(parsed.pid))) {
            stale = true;
          }
        }
        if (stale) unlinkSync(fp);
      } catch {
        try { unlinkSync(fp); } catch {}
      }
    }
    try {
      if (readdirSync(subDir).length === 0) {
        rmSync(subDir, { recursive: true, force: true });
      }
    } catch {}
  }
}

const HUMAN_INTERACTION_KINDS = new Set([
  "request_confirmation",
  "request_checkbox_confirmation",
  "ask_user_questions",
]);

function isPendingHumanInteraction(item) {
  if (item?.status !== "pending") return false;
  const eff = String(item?.effectiveResolverPolicy || "");
  const reqPol = String(item?.resolverPolicy || "");
  const kind = String(item?.kind || "");
  return (
    eff === "human_only" ||
    reqPol === "human_only" ||
    (HUMAN_INTERACTION_KINDS.has(kind) && eff !== "agent_only")
  );
}

// Reads made while reporting a finished run. On 22 Dec 2026 a busy Paperclip took 8 to 24 s to answer a task read, so the
// usual 12 s limit gave up and a finished review was never written (JOSA-1759). Losing a result costs more than waiting.
function reportReadTimeoutMs(env = process.env) {
  const ms = Number(env.PAPERCLIP_REPORT_READ_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 60_000) : 30_000;
}
const reportRead = (route) => paperclipFetch(route, { readTimeoutMs: reportReadTimeoutMs() });

async function hasPendingHumanReview(issueId) {
  const encoded = encodeURIComponent(issueId);
  const [interactionsRes, approvalsRes] = await Promise.all([
    reportRead(`/issues/${encoded}/interactions`),
    reportRead(`/issues/${encoded}/approvals`),
  ]);
  if ([interactionsRes, approvalsRes].some(({ ok, status, body }) =>
    ok ? !Array.isArray(body) : status !== 404)) {
    return true;
  }
  const hasPendingInteraction =
    interactionsRes.ok &&
    Array.isArray(interactionsRes.body) &&
    interactionsRes.body.some(isPendingHumanInteraction);
  const hasPendingApproval =
    approvalsRes.ok &&
    Array.isArray(approvalsRes.body) &&
    approvalsRes.body.some((item) => item?.status === "pending" || item?.status === "revision_requested");
  return hasPendingInteraction || hasPendingApproval;
}

async function triggerPendingApprovalAlert() {
  if (process.env.PAPERCLIP_SKIP_APPROVAL_NOTIFY === "1") return;
  const powershellExe = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const watchdogScript = "C:\\Users\\joshs\\.paperclip\\scripts\\paperclip-watchdog.ps1";
  if (!existsSync(powershellExe) || !existsSync(watchdogScript)) return;
  try {
    await execChecked({
      executable: powershellExe,
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `& { . '${watchdogScript}' -LoadOnly; Update-PaperclipPendingApprovalAlert }`,
      ],
      defaultTimeoutMs: 15_000,
      allowEnvTimeoutOverride: false,
      graceMs: 2_000,
      streamOutput: false,
    });
  } catch {
    // Best-effort notification; never block or fail the adapter run.
  }
}

function isInvalidDisposition(result) {
  return result.status === 422 &&
    (result.body?.error === "invalid_issue_disposition" || result.body?.code === "invalid_issue_disposition");
}

const neutralizeInlineProof = (text) => text.replace(/\[PROOF\]/gi, "(proof)");
// Only a validation rejection guarantees that a follow-up comment or
// disposition will not duplicate a write whose outcome is unknown.
const isValidationRejection = (result) => result.status === 422;

// Local Hermes uses issue-wide proof (JOSA-701). It is not assignment proof and
// closes only when the local adapter has already accepted this exact line.
export function isIssueWideLocalProof(line, issueId) {
  if (!PROOF_LINE.test(line) || !issueId) return false;
  const fields = String(line).trim().split(/\s+/);
  const count = (name) => fields.filter((field) => new RegExp(`^${name}=`, "i").test(field)).length;
  return fields.some((field) => /^command=.+/.test(field)) && fields.includes("exit_code=0") &&
    count("exit_code") === 1 && fields.includes("scope=issue") && count("scope") === 1 &&
    fields.includes(`issue=${issueId}`) && count("issue") === 1;
}

export function isAckOnlyIssue(issue) {
  const text = `${issue?.title ?? ""}\n${issue?.description ?? ""}`;
  return /^[ \t]*(?:#+[ \t]+)?(?:\[ack[- ]only\]|ack[- ]only\b|(?:this is an? |mode:[ \t]*)ack[- ]only\b|(?:reply|respond) (?:with )?(?:an? )?(?:ack|acknowledg(?:e)?ment) only\b)/im.test(text);
}


function agentResultText(body) {
  const cleaned = cleanComment(body);
  if (hasSensitiveContent(body).blocked || hasSensitiveContent(cleaned).blocked) return null;
  return cleaned;
}

export function withoutCompletionProof(body) {
  // The server also scans inline proof markers; a quote or code example in a
  // diagnostic must not become issue-wide proof on a later status change.
  return neutralizeInlineProof(body.split("\n").filter((line) => !PROOF_LINE.test(line)).join("\n")).trimEnd();
}

export function completionProof(body, issue) {
  return assignmentCompletionEvidence(agentResultText(body), issue);
}

function isResultFromRun(comment, agentId, runId) {
  if (!comment?.id || comment.deletedAt || comment.authorUserId || !agentId || !runId) return false;
  const authors = [comment.derivedAuthorAgentId, comment.authorAgentId].filter((id) => id != null);
  const runs = [comment.derivedCreatedByRunId, comment.createdByRunId].filter((id) => id != null);
  return authors.length && authors.every((id) => id === agentId) && runs.length && runs.every((id) => id === runId);
}

async function findCurrentRunProof(route, issue) {
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  const result = await reportRead(`${route}/comments?order=desc&limit=5`);
  if (!result.ok || !Array.isArray(result.body)) return undefined;
  for (const comment of result.body) {
    if (!isResultFromRun(comment, agentId, runId)) continue;
    // A newer same-run report supersedes older evidence, even if inconclusive.
    const checkout = Date.parse(issue.executionLockedAt || issue.startedAt);
    if ((comment.createdAt != null || assignmentEvidencePlan(issue).criteria.length > 1) &&
        !(Date.parse(comment.createdAt) >= checkout)) return undefined;
    return completionProof(comment.body, issue);
  }
}

/** Identifies what an assignment asks for, so a result can be tied to the text its run was sent. */
export function assignmentTextDigest(issue) {
  return createHash("sha256").update(JSON.stringify([
    issue?.title ?? "", issue?.description ?? "", issue?.acceptanceCriteria ?? [],
  ])).digest("hex");
}

const closedDependency = (item) => item?.status === "done" || item?.status === "cancelled";

function blockerIds(issue) {
  const lists = ["blockedBy", "blockedByIssueIds"].filter((key) => Object.hasOwn(issue, key)).map((key) => issue[key]);
  if (!lists.length || !lists.every(Array.isArray)) return null;
  const ids = lists.flat().map((item) => typeof item === "string" ? item : item?.id);
  if (ids.some((id) => typeof id !== "string" || !/^[a-z0-9_-]+$/i.test(id) || id === issue.id)) return null;
  return [...new Set(ids)].sort();
}

async function dependencyHold(route, issue, ids) {
  // Paperclip has no GET /issues/:id/children (404 on 2026.1207.0). List the open children through the company,
  // the same query the guard proxy uses. Only open ones are asked for, so a page limit cannot hide one.
  const result = issue.companyId ? await reportRead(`/companies/${encodeURIComponent(issue.companyId)}/issues` +
    `?view=rows&parentIds=${encodeURIComponent(issue.id)}&status=backlog,todo,in_progress,in_review,blocked`) : { ok: false };
  const children = result.body;
  if (!result.ok || !Array.isArray(children)) return "Could not verify all child issues.";
  // The query asks for open children only, so any row at all (even one shown as closed or malformed) holds the close.
  if (children.length) return "A child issue is outstanding or unverified.";
  if (!ids) return "Could not verify the blocker list.";
  const blockers = await Promise.all(ids.map((id) => reportRead(`/issues/${encodeURIComponent(id)}`)));
  if (blockers.some(({ ok, body: item }, i) => !ok || item?.id !== ids[i] || item.companyId !== issue.companyId ||
      !closedDependency(item))) return "A blocker is outstanding or unverified.";
  return null;
}

function completionReadbackFailure(result, before) {
  const after = result.body;
  if (!result.ok || after?.id !== before.id || after.companyId !== before.companyId) return "unknown";
  const { status, statusVersion, assigneeAgentId, assigneeUserId, executionRunId, checkoutRunId, executionLockedAt } = after;
  const references = [assigneeAgentId, assigneeUserId, executionRunId, checkoutRunId];
  if (!references.every((id) => id === null || (typeof id === "string" && id.trim())) ||
      (executionLockedAt !== null && (typeof executionLockedAt !== "string" || !Number.isFinite(Date.parse(executionLockedAt)))) ||
      typeof status !== "string" || !status.trim() ||
      ![before.statusVersion, statusVersion].every((version) => Number.isSafeInteger(version) && version >= 0)) return "unknown";

  const runId = before.executionRunId ?? before.checkoutRunId;
  // A terminal issue keeps its agent assignment; only the run ownership is released.
  if (assigneeAgentId !== before.assigneeAgentId || assigneeUserId !== null ||
      [executionRunId, checkoutRunId].some((id) => id !== null && id !== runId)) return "reassigned";
  if (status !== "done" || statusVersion !== before.statusVersion + 1) return "stale or not done";
  if (executionRunId !== null || checkoutRunId !== null || executionLockedAt !== null) return "still locked";
  return null;
}

// options.dispatchedAssignment: assignmentTextDigest of the text the run was sent. A "done" is held for review when the
// issue now asks for something else.
// options.suppressFallbackComment: when the status change fails, never post the result as a plain comment instead
// (this branch posts one only after a validation rejection, and only while the run still owns the issue).
// A recovering adapter (one that re-reads a run it already reported) sets it: its earlier comment already holds the
// result, and a second comment would only wake the task again (JOSA-306).
// options.recordIfRefused: the first report of a result nothing on the task names yet. If a blocked or review write
// fails and the issue is unchanged, its text included (so nothing was saved), post it as a comment. The report still returns false.
// options.finishedDiagnostic: a "blocked" for a finished run without proof. On an acknowledgement-only issue, as it
// reads just before the write, post the comment and leave the status alone.
// 19 Dec 2026 (JOSA-804): a board user cancelled an issue with a comment; the comment woke the agent
// (Paperclip core moved it to in_progress) and this report then set it to "blocked", overwriting the
// cancel. A run report never overrides a human: if the human's latest status decision is cancelled or
// done, or a human changed the status after this run started, the result is posted as a comment only.
// Mirrors vm/services/paperclip-ops-common.mjs latestHumanStatusChange (the guard proxy refuses the same writes).
const HUMAN_ACTOR_TYPES = new Set(["user", "board"]);
const TERMINAL_STATUSES = new Set(["cancelled", "done"]);
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);

export function latestHumanStatusChange(activity) {
  let latest = null;
  for (const event of Array.isArray(activity) ? activity : []) {
    if (event?.action !== "issue.updated" || !HUMAN_ACTOR_TYPES.has(String(event.actorType || "").toLowerCase())) continue;
    const d = event.details && typeof event.details === "object" ? event.details : {};
    const raw = typeof d.status === "string" ? d.status : d.changes?.status?.to;
    const at = Date.parse(event.createdAt);
    if (typeof raw !== "string" || !Number.isFinite(at)) continue;
    if (!latest || at > latest.at) latest = { status: raw.toLowerCase(), at };
  }
  return latest;
}

/** Reason this run must not change the issue status (comment only), or null. `activity` null = unreadable. */
export function humanStatusHold(activity, runStartedAt = PROCESS_STARTED_AT) {
  if (activity === null) return "activity_unavailable";
  const human = latestHumanStatusChange(activity);
  if (!human) return null;
  if (TERMINAL_STATUSES.has(human.status)) return `human_set_${human.status}`;
  const started = typeof runStartedAt === "number" ? runStartedAt : Date.parse(runStartedAt);
  if (Number.isFinite(started) && human.at >= started) return "human_changed_status_after_run_start";
  return null;
}

async function readHumanStatusHold(route, runStartedAt) {
  const res = await reportRead(`${route}/activity`);
  // 401/403/404: this key cannot read the activity route; nothing to compare, and the guard proxy (which
  // reads activity with the board key) still refuses the write. Server or network errors fail closed below.
  if ([401, 403, 404].includes(res.status)) return null;
  const events = res.ok ? (Array.isArray(res.body) ? res.body : Array.isArray(res.body?.items) ? res.body.items : null) : null;
  return humanStatusHold(events, runStartedAt);
}

export async function reportRunResult(issue, summary, disposition, options = {}) {
  if (!issue?.id || !process.env.PAPERCLIP_RUN_ID?.trim()) return true;
  // The reviewer sends its own decision PATCH. Process/transport results are not a decision.
  const wakeReason = String(options?.wakeReason || issue?.wakeReason || process.env.PAPERCLIP_WAKE_REASON || "").trim();
  if (wakeReason === REVIEW_WAKE) return true;
  const route = `/issues/${encodeURIComponent(issue.id)}`;
  const current = await reportRead(route);
  if (!current.ok) {
    process.stderr.write(`[paperclip-wrapper] Could not read issue before reporting (HTTP ${current.status}).\n`);
    return false;
  }
  if (current.body?.id !== issue.id || trackingOnly(issue) || trackingOnly(current.body)) return false;

  const cleaned = agentResultText(summary);
  const diagnosticOnly = isAckOnlyIssue(issue) || isAckOnlyIssue(current.body) || isNonFinalResult(cleaned ?? "");
  const comment = (cleaned === null ? "[paperclip-wrapper] Run output redacted by the secret/PHI guard." :
    withoutCompletionProof(cleaned)).slice(0, 4000);
  const post = async () => (await postRunComment(issue.id, comment || "[paperclip-wrapper] No publishable result text."))?.ok === true;

  // Mentions and direct invocations do not own task status. Never publish a late
  // receipt to a task the operator cancelled, completed, paused, or reassigned,
  // EXCEPT active @mention replies which post a concise comment without changing
  // issue status or ownership.
  if (isMentionWakeReason(wakeReason) || !ownsActiveIssue(current.body)) {
    let replyWake = wakeReason;
    if (!replyWake) {
      const runId = process.env.PAPERCLIP_RUN_ID?.trim();
      if (runId) {
        const runRes = await reportRead(`/heartbeat-runs/${encodeURIComponent(runId)}`);
        if (runRes.ok && runRes.body && typeof runRes.body === "object") {
          const snap =
            runRes.body.contextSnapshot && typeof runRes.body.contextSnapshot === "object"
              ? runRes.body.contextSnapshot
              : {};
          replyWake = String(snap.wakeReason || "").trim();
        }
      }
    }
    const issueStatus = String(current.body?.status || "").toLowerCase();
    if (isMentionWakeReason(replyWake) && !["done", "cancelled"].includes(issueStatus)) return post();
    return true;
  }

  if (!ownsActiveIssue(issue) || (issue.statusVersion != null && issue.statusVersion !== current.body.statusVersion)) return true;
  const isConv = Boolean(current.body?.conversationAgentId && current.body?.conversationUserId);
  if (isConv || !disposition || (diagnosticOnly && disposition === "done")) return post();

  // Never override a human's status decision (JOSA-804). Fail closed for "blocked" only when the
  // activity cannot be read: a lost completion is worse than a missing block, and the proxy guards both.
  const humanHold = await readHumanStatusHold(route, options.runStartedAt);
  if (humanHold && (humanHold !== "activity_unavailable" || disposition === "blocked")) {
    process.stderr.write(`[paperclip-wrapper] Not changing status to ${disposition}: ${humanHold}. Posting the result as a comment only.\n`);
    return post();
  }

  // Recheck after the gate reads. The run-linked write is still arbitrated by
  // the server; this read is not a compare-and-swap.
  const stillOwns = async () => {
    const latest = await reportRead(route);
    return latest.ok && latest.body?.id === issue.id && ownsActiveIssue(latest.body) &&
      !(latest.body.conversationAgentId && latest.body.conversationUserId) &&
      ["statusVersion", "executionRunId", "checkoutRunId"].every((key) => latest.body[key] === current.body[key])
      ? latest.body : null;
  };
  const postAfterRejection = async (result) => {
    const wanted = options.recordIfRefused || (!options.suppressFallbackComment && isValidationRejection(result));
    if (!wanted) return;
    // The text and tracking label can change while the write is refused, without moving the status version. The result
    // answers the old text, so don't publish it to a task that now asks for something else.
    const latest = await stillOwns();
    if (latest && !trackingOnly(latest) && assignmentTextDigest(latest) === assignmentTextDigest(current.body)) await post();
  };

  // No answer (status 0) does not mean no save. Count it as saved only when the issue moved one version to the
  // requested status, on the same assignee, and this run's own comment with this exact text is there. Never writes.
  const patchStatus = async (body) => {
    const result = await paperclipFetch(route, { method: "PATCH", includeRunId: true, body });
    if (result.status !== 0) return result;
    const [latest, comments] = await Promise.all([
      reportRead(route), reportRead(`${route}/comments?order=desc&limit=5`)]);
    const runId = process.env.PAPERCLIP_RUN_ID?.trim();
    const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
    const rows = Array.isArray(comments.body) ? comments.body : comments.body?.comments;
    const landed = latest.ok && comments.ok && latest.body?.id === issue.id && latest.body.status === body.status &&
      latest.body.assigneeAgentId === current.body.assigneeAgentId &&
      Number.isSafeInteger(current.body.statusVersion) && latest.body.statusVersion === current.body.statusVersion + 1 &&
      Array.isArray(rows) && rows.some((c) => isResultFromRun(c, agentId, runId) && c.body === body.comment);
    if (landed) process.stderr.write(`[paperclip-wrapper] No answer to the ${body.status} write, but the readback shows it was saved.\n`);
    return landed ? { ok: true, status: 200, body: latest.body } : result;
  };

  // Paperclip lifts a block set during the task's own live run unless its activity log names the assignee as the one
  // who set it. It checks before that entry is saved, so the first block is often lifted at once (JOSA-1883). The entry
  // is there by the time the write answers, and counts for 10 seconds, so the same block set again holds. Once only,
  // and only over that exact lift: block and lift are two versions, and any other change is someone else's decision.
  const holdBlock = async (unblockDescriptor) => {
    const lifted = (await reportRead(route)).body;
    if (lifted?.id !== issue.id || !["in_progress", "todo"].includes(lifted.status) ||
        lifted.assigneeAgentId !== current.body.assigneeAgentId || lifted.assigneeUserId ||
        !Number.isSafeInteger(current.body.statusVersion) || lifted.statusVersion !== current.body.statusVersion + 2 ||
        await readHumanStatusHold(route, options.runStartedAt)) return;
    const again = await paperclipFetch(route, { method: "PATCH", includeRunId: true,
      body: { status: "blocked", unblockDescriptor } });
    process.stderr.write(again.ok ? "[paperclip-wrapper] Paperclip lifted the block during this run; set it once more.\n"
      : `[paperclip-wrapper] Paperclip lifted the block and it could not be set again (HTTP ${again.status}).\n`);
  };

  const recordBlocked = async (owner, unblockAction) => {
    const latest = await stillOwns();
    if (!latest) return false;
    if (options.finishedDiagnostic && isAckOnlyIssue(latest)) return post();
    const unblockDescriptor = { owner, action: unblockAction };
    const result = await patchStatus({
      status: "blocked",
      comment,
      unblockDescriptor,
    });
    if (!result.ok) {
      process.stderr.write(`[paperclip-wrapper] Run result could not be recorded (HTTP ${result.status}).\n`);
      await postAfterRejection(result);
      return false;
    }
    await holdBlock(unblockDescriptor);
    return true;
  };

  // Paperclip refuses (403) an agent naming anyone but itself as unblock owner, so the
  // agent names itself and the action asks for a reviewer; the board sees it in the digest.
  const blockForReviewer = () => recordBlocked(
    { agentId: current.body.assigneeAgentId },
    "Needs a reviewer: assign one or give a review path before resuming.",
  );

  if (disposition === "blocked") {
    const isHermesCloud =
      options?.agentName === "hermes-cloud" ||
      current.body?.assigneeAgentId === "c0ae8356-0fcb-4a9e-b0ee-261aac71383c";
    const defaultUnblockAction = isHermesCloud
      ? "Reconcile the Cloud Hermes run or inbox receipt before resuming."
      : "Inspect the latest run error or receipt before resuming.";
    const unblockAction = String(options?.unblockAction || defaultUnblockAction).trim();
    return recordBlocked(options.unblockOwner || { agentId: current.body.assigneeAgentId }, unblockAction);
  }

  if (disposition === "done" || disposition === "in_review") {
    const pendingReview = await hasPendingHumanReview(issue.id);
    const moveToReview = async (reviewComment) => (await stillOwns())
      ? patchStatus({ status: "in_review", comment: reviewComment }) : { ok: false, status: 409 };
    if (pendingReview || disposition === "in_review") {
      const result = await moveToReview(comment);
      if (isInvalidDisposition(result)) return blockForReviewer();
      if (result.ok && pendingReview) {
        await triggerPendingApprovalAlert();
      } else if (!result.ok) {
        process.stderr.write(`[paperclip-wrapper] Run result could not be recorded (HTTP ${result.status}).\n`);
      }
      return result.ok === true;
    }

    const plan = assignmentEvidencePlan(current.body);
    const fromPriorRun = options.evidenceSourceRunId !== undefined && options.evidenceSourceRunId !== process.env.PAPERCLIP_RUN_ID?.trim();
    const trustedLine = typeof options.trustedIssueProof === "string" ? options.trustedIssueProof.trim() : "";
    const trustedIssueProof = cleaned !== null && !fromPriorRun && trustedLine && !isNonFinalEvidence(cleaned) &&
      cleaned.split("\n").some((line) => line.trim() === trustedLine) &&
      isIssueWideLocalProof(trustedLine, issue.id) ? trustedLine : undefined;
    const proof = cleaned !== null && !fromPriorRun ? completionProof(cleaned, current.body) ??
      (options.inlineProofOnly || isNonFinalEvidence(cleaned) || /\[PROOF\]/i.test(cleaned)
        ? undefined : await findCurrentRunProof(route, current.body)) : undefined;
    // Preserve existing receipts where possible, but never bury evidence in a log fence.
    // Issue-wide local proof is not assignment evidence; publish it only when this
    // adapter already accepted that exact line.
    let doneComment;
    if (!proof && trustedIssueProof && cleaned.length <= 4000) {
      doneComment = cleaned.split("\n").filter((line) => line.trim() === trustedIssueProof || !PROOF_LINE.test(line))
        .map((line) => line.trim() === trustedIssueProof ? trustedIssueProof : neutralizeInlineProof(line)).join("\n");
    }
    if (proof) {
      const display = comment.slice(0, Math.max(0, 4000 - proof.length - 2)).trimEnd();
      const original = !proof.includes("\n") && cleaned.length <= 4000 && cleaned.split("\n").includes(proof)
        ? cleaned.split("\n").filter(line => line === proof || !PROOF_LINE.test(line))
            .map(line => line === proof ? line : neutralizeInlineProof(line)).join("\n") : undefined;
      doneComment = [original, [display, proof].filter(Boolean).join("\n\n"), [proof, display].filter(Boolean).join("\n\n")]
        .find(body => body && body.length <= 4000 && assignmentCompletionEvidence(body, current.body) === proof);
    }
    const hasPublishableProof = Boolean(doneComment);
    let hold;
    // The assignment can be edited while the run works without moving its status version (JOSA-1500).
    if (options.dispatchedAssignment && options.dispatchedAssignment !== assignmentTextDigest(current.body)) {
      hold = "The assignment was edited after this run was sent, so its proof does not close the current version.";
    } else if (hasPublishableProof) {
      const ids = blockerIds(current.body);
      hold = await dependencyHold(route, current.body, ids);
      if (!hold) {
        const latest = await stillOwns();
        if (!latest || trackingOnly(latest) || isAckOnlyIssue(latest) || JSON.stringify(blockerIds(latest)) !== JSON.stringify(ids) ||
            latest.executionLockedAt !== current.body.executionLockedAt || latest.startedAt !== current.body.startedAt ||
            assignmentEvidencePlan(latest).digest !== plan.digest || latest.title !== current.body.title ||
            latest.description !== current.body.description) return false;
      }
    }
    if (hasPublishableProof && !hold) {
      const { companyId, id: issueId, assigneeAgentId: agentId, statusVersion } = current.body;
      if (!Number.isSafeInteger(statusVersion) || statusVersion < 0) return false;
      const runId = current.body.executionRunId ?? current.body.checkoutRunId;
      const expectedAssignment = { companyId, issueId, agentId, runId, statusVersion };
      const doneRes = await patchStatus({ status: "done", comment: doneComment, expectedAssignment });
      if (doneRes.ok) {
        // Acknowledgement is not proof of the terminal transition or run-lock release.
        // Verify the board snapshot with the bounded GET policy; never write again here.
        const failure = completionReadbackFailure(await reportRead(route), current.body);
        if (failure) process.stderr.write(`[paperclip-wrapper] Completion readback unverified: ${failure}.\n`);
        return failure === null;
      }
      if (isInvalidDisposition(doneRes)) return blockForReviewer();
      if (!isValidationRejection(doneRes)) {
        process.stderr.write(`[paperclip-wrapper] Could not mark done (HTTP ${doneRes.status}); not posting a fallback comment.\n`);
        return false;
      }
    }

    const reviewNote = `[paperclip-wrapper] ${hold ?? "Completion not recorded: explicit task proof or approval is missing."} Waiting for review.`;
    const reviewRes = await moveToReview(`${comment.slice(0, 4000 - reviewNote.length - 2)}\n\n${reviewNote}`);
    if (reviewRes.ok) return true;
    if (isInvalidDisposition(reviewRes)) return blockForReviewer();
    process.stderr.write(`[paperclip-wrapper] Could not move to review (HTTP ${reviewRes.status}).\n`);
    await postAfterRejection(reviewRes);
    return false;
  }

  return false;
}
