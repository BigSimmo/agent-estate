import { stripVTControlCharacters } from "node:util";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BRIDGE_TELEMETRY_LOG = "C:\\Users\\joshs\\.paperclip\\logs\\bridge-telemetry.jsonl";
const DEFAULT_HERMES_FREEZE_DIR = "C:\\Users\\joshs\\AppData\\Local\\hermes";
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

export function checkFreezeMarker({ freezeDir = null, env = process.env } = {}) {
  const envMap = env && typeof env === "object" ? env : {};
  const overrideDir = String(envMap.HERMES_FREEZE_DIR ?? "").trim();
  const baseDir = freezeDir ? String(freezeDir) : overrideDir || DEFAULT_HERMES_FREEZE_DIR;

  // Delegate to the shared ESTOP checker (ai-rules/scripts/estop.mjs check), which applies the same expiry,
  // release, hard-max and stop-all-agents logic as the agent hooks. Exit 0 = clear, 10 = stopped,
  // anything else (3 corrupt, crash, timeout, missing script) = stopped (fail closed).
  const estopPath = path.join(baseDir, "ESTOP");
  const reasonCode = existsSync(estopPath) ? "estop_freeze_active" : "stop_all_agents_freeze_active";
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
    appendFileSync(BRIDGE_TELEMETRY_LOG, `${JSON.stringify(entry)}\n`, "utf8");
  } catch {
    // Telemetry is best-effort and must never break adapter execution.
  }
}

const PCP_PREFIX = "pcp" + "_";
const BEARER_PREFIX = "Bear" + "er ";
const HARD_SENSITIVE_PATTERNS = [
  { name: "paperclip_token", regex: new RegExp(PCP_PREFIX, "i") },
  { name: "bearer_literal", regex: new RegExp(`${BEARER_PREFIX}[A-Za-z0-9._~+/=-]{6,}`, "i") },
  { name: "notion_token", regex: /\bntn_[A-Za-z0-9_-]{12,}\b/ },
  { name: "sk_token", regex: /\bsk-(?:proj-|ant-|live-|svcacct-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: "xai_token", regex: /\bxai-[A-Za-z0-9_-]{16,}\b/ },
  { name: "github_pat", regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: "pem_private_key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "patient_identifier_umrn", regex: /\b(?:umrn|mrn)\s*(?:number|no\.?|id|#|:)?\s*(?:#|:)?\s*[a-z]?\d{5,}\b/i },
  { name: "patient_identifier_medicare", regex: /\bmedicare\s*(?:card|number|no\.?|id|#|:)?\s*(?:#|:)?\s*(?:\d[\s-]?){6,11}\b/i },
  { name: "patient_identifier_ihi", regex: /\bihi\s*(?:number|id|#|:)/i },
];

// Josh, 16 Dec 2026: WA Health work-mail text (including health.wa.gov.au) is allowed in Paperclip tasks/outputs;
// only HARD_SENSITIVE_PATTERNS (secrets/tokens + UMRN/MRN/Medicare/IHI patient-ID checks) remain blocked.
export function hasSensitiveContent(text, { labelCheck = null } = {}) {
  void labelCheck;
  const input = String(text ?? "");
  for (const pat of HARD_SENSITIVE_PATTERNS) {
    if (pat.regex.test(input)) {
      return { blocked: true, reason: pat.name };
    }
  }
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

function resolveTimeoutMs(defaultTimeoutMs, allowEnvTimeoutOverride = true, env = process.env) {
  if (!allowEnvTimeoutOverride) return defaultTimeoutMs;
  const raw = env?.PAPERCLIP_WRAPPER_TIMEOUT_MS?.trim();
  if (!raw) return defaultTimeoutMs;
  const parsed = Number(raw);
  // Env overrides from pc-worker (lease.timeoutMs - 60s) may tighten a wrapper's timeout
  // under a shorter lease, but must never stretch an adapter's own tighter ceiling.
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(defaultTimeoutMs, parsed) : defaultTimeoutMs;
}

export function computeRemainingRunTimeoutMs({
  defaultTimeoutMs,
  runStartedAtMs = null,
  env = process.env,
  nowMs = Date.now(),
  serverMarginMs = 120_000,
  minTimeoutMs = 15_000,
  defaultServerMarginMs = 60_000,
} = {}) {
  const baseTimeoutMs = resolveTimeoutMs(defaultTimeoutMs, true, env);
  const rawEnvTimeout = env?.PAPERCLIP_WRAPPER_TIMEOUT_MS?.trim();
  const parsedEnvTimeout = rawEnvTimeout ? Number(rawEnvTimeout) : NaN;
  const envTimeoutMs = Number.isFinite(parsedEnvTimeout) && parsedEnvTimeout > 0 ? parsedEnvTimeout : null;
  const serverCeilingMs = (envTimeoutMs !== null ? envTimeoutMs : defaultTimeoutMs) + defaultServerMarginMs;

  const parsedEnvStart = Date.parse(String(env?.PAPERCLIP_RUN_STARTED_AT ?? "").trim());
  const effectiveStartMs = Number.isFinite(runStartedAtMs)
    ? runStartedAtMs
    : Number.isFinite(parsedEnvStart)
      ? parsedEnvStart
      : null;

  if (effectiveStartMs !== null && effectiveStartMs <= nowMs) {
    const elapsedQueueMs = nowMs - effectiveStartMs;
    const remainingServerMs = serverCeilingMs - elapsedQueueMs;
    const remainingSafeMs = remainingServerMs - serverMarginMs;
    if (remainingSafeMs < minTimeoutMs) {
      return {
        timeoutMs: 0,
        preExpired: true,
        elapsedQueueMs,
        remainingServerMs: Math.max(0, remainingServerMs),
        serverCeilingMs,
      };
    }
    return {
      timeoutMs: Math.min(baseTimeoutMs, remainingSafeMs),
      preExpired: false,
      elapsedQueueMs,
      remainingServerMs,
      serverCeilingMs,
    };
  }

  return {
    timeoutMs: baseTimeoutMs,
    preExpired: false,
    elapsedQueueMs: 0,
    remainingServerMs: serverCeilingMs,
    serverCeilingMs,
  };
}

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
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceKillTimer = null;
    let hardSettleTimer = null;
    let postExitTimer = null;

    child.stdout?.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stdout += s;
      if (streamOutput) process.stdout.write(s);
    });
    child.stderr?.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      stderr += s;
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
        return { exitCode: 124, stdout, stderr, timedOut: true };
      }
      if (typeof code === "number") {
        return { exitCode: code, stdout, stderr, timedOut: false };
      }
      const msg = `[paperclip-wrapper] ${executable} terminated by signal ${signal ?? "unknown"}\n`;
      if (streamOutput) process.stderr.write(msg);
      return { exitCode: 1, stdout, stderr: stderr + msg, timedOut: false };
    };

    child.on("error", (err) => {
      const msg = `[paperclip-wrapper] Failed to spawn ${executable}: ${err.message}\n`;
      if (streamOutput) process.stderr.write(msg);
      finish({ exitCode: 1, stdout, stderr: stderr + msg, timedOut: false });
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

function httpRequestOnce(urlStr, { method, headers, bodyText, timeoutMs = 12_000 }) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const lib = parsedUrl.protocol === "https:" ? https : http;
    const req = lib.request(
      parsedUrl,
      {
        method,
        headers,
        agent: false,
        timeout: timeoutMs,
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

export async function paperclipFetch(routePath, { method = "GET", body = undefined, includeRunId = false } = {}) {
  const base = normalizedApiBase();
  const apiKey = process.env.PAPERCLIP_API_KEY?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  if (!base || !apiKey) return { ok: false, status: 0, body: null };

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
        timeoutMs: 12_000,
      });
      let parsed = null;
      try {
        parsed = res.text ? JSON.parse(res.text) : null;
      } catch {
        parsed = res.text;
      }
      if (attempt < maxAttempts && (res.status === 502 || res.status === 503)) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        continue;
      }
      return { ok: res.ok, status: res.status, body: parsed };
    } catch (err) {
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, 400));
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
  return comments.find((comment) => {
    if (!comment?.id || comment.deletedAt) return false;
    const author = comment.derivedAuthorAgentId || comment.authorAgentId;
    const run = comment.derivedCreatedByRunId || comment.createdByRunId;
    const isFromCheckout = Date.parse(comment.createdAt) >= Date.parse(checkoutAt) &&
      (!sourceRunId || run === sourceRunId);
    if (author !== agentId || !isFromCheckout) return false;

    const body = cleanComment(comment.body).replace(/^\[HERMES_ROUTE [^\n]*\]\n/, "");
    return /^(?:\[[a-z0-9-]+\] Completed run\b|\[openclaw-(?:local|cloud)\] Completed\b)/i.test(body) ||
      isLegacyResult?.(body);
  });
}

const DISPOSITION_REPAIR_WAKE = "issue_disposition_repair";
const REPAIR_COMMENT_PAGE = 100;

export async function resolvePaperclipTaskBrief({ parsedArgs, isLegacyResult }) {
  const envWorkspaceCwd = process.env.PAPERCLIP_WORKSPACE_CWD?.trim();
  const fallbackProjectCwd = envWorkspaceCwd && existsSync(envWorkspaceCwd) ? envWorkspaceCwd : undefined;
  const envWakeReason = (process.env.PAPERCLIP_WAKE_REASON || "").trim();
  const direct = (parsedArgs.promptArg || process.env.PAPERCLIP_PROMPT || "").trim();
  if (direct && envWakeReason !== DISPOSITION_REPAIR_WAKE) {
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
      ...(envWakeReason === DISPOSITION_REPAIR_WAKE && { dispositionRecorded: false }),
    };
  }

  let targetIssueId = (process.env.PAPERCLIP_TASK_ID || process.env.PAPERCLIP_ISSUE_ID || "").trim();
  let wakeReason = envWakeReason;
  let wakeCommentId = "";
  let retryOfRunId = "";
  const envRunStartedAt = Date.parse(String(process.env.PAPERCLIP_RUN_STARTED_AT ?? "").trim());
  let runStartedAtMs = Number.isFinite(envRunStartedAt) ? envRunStartedAt : null;

  if (runId) {
    const runRes = await paperclipFetch(`/heartbeat-runs/${encodeURIComponent(runId)}`);
    if (runRes.ok && runRes.body && typeof runRes.body === "object") {
      const parsedRunStart = Date.parse(String(runRes.body.startedAt || runRes.body.createdAt || "").trim());
      if (Number.isFinite(parsedRunStart)) {
        runStartedAtMs = parsedRunStart;
      }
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

  const repairWake = wakeReason === DISPOSITION_REPAIR_WAKE;
  let active = null;
  if (!targetIssueId && !repairWake) {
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
      ...(repairWake && { dispositionRecorded: false }),
    };
  }

  const fullRes = await paperclipFetch(`/issues/${encodeURIComponent(targetIssueId)}`);
  const full = fullRes.ok && fullRes.body ? fullRes.body : active || { id: targetIssueId };
  if (!fullRes.ok || ["done", "cancelled"].includes(full.status)) {
    return {
      issue: full,
      prompt: null,
      sessionSlug: parsedArgs.session || "paperclip",
      projectCwd: fallbackProjectCwd,
      wakeReason,
      ...(repairWake && { dispositionRecorded: fullRes.ok }),
    };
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

  const canRecordDisposition = ownsActiveIssue(full) &&
    !(full.conversationAgentId && full.conversationUserId);
  const result = canRecordDisposition && (repairWake || (!isMentionWakeReason(wakeReason) && !wakeCommentId))
    ? findCompletedResult(cmts, agentId, repairWake ? full.startedAt : full.executionLockedAt || full.startedAt, retryOfRunId, isLegacyResult)
    : undefined;

  if (result || (repairWake && !canRecordDisposition)) {
    const dispositionRecorded = result ? await reportRunResult(full, result.body, "done") : true;
    return { issue: full, prompt: null, dispositionRecorded, wakeReason };
  }
  if (repairWake) {
    // Close-only request with no receipt from this agent since checkout. Never re-run or
    // enqueue the original job here: Paperclip's own recovery leaves the task for review,
    // and ordinary retry wakes (other wake reasons) still dispatch normally.
    // 13 Dec 2026: exit 0 here. A non-zero exit made Paperclip mark the run failed and lock the
    // issue (legacy_execution_requires_reconciliation), so /retry never started a new run
    // (JOSA-432, JOSA-317). Nothing was recorded or re-run; the next ordinary wake dispatches.
    process.stderr.write("[paperclip-wrapper] Repair wake found no result receipt; not re-running the job.\n");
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


// 14 Dec 2026 (Josh: agents, not Josh, clear routine review gates). A review wake sends
// the stage's agent participant to an in_review task it does not execute. Run it only when
// Paperclip made this run the current participant and this agent is not the executor.
export function isOwnReviewWake(issue, wakeReason) {
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  const state = issue?.executionState;
  const participant = state?.currentParticipant;
  return Boolean(agentId && runId &&
    String(wakeReason || "").trim() === "execution_review_requested" &&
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
    "Send the decision comment in the same PATCH. An approval here closes the Paperclip task only; merges, deploys and other hard lines still need Josh's own words.",
  ].join("\n");
}

export function ownsActiveIssue(issue) {
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  return Boolean(agentId && runId && issue?.assigneeAgentId === agentId &&
    issue.companyId === process.env.PAPERCLIP_COMPANY_ID?.trim() &&
    issue.status === "in_progress" &&
    (issue.executionRunId === runId || issue.checkoutRunId === runId));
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

async function hasPendingHumanReview(issueId) {
  const encoded = encodeURIComponent(issueId);
  const [interactionsRes, approvalsRes] = await Promise.all([
    paperclipFetch(`/issues/${encoded}/interactions`),
    paperclipFetch(`/issues/${encoded}/approvals`),
  ]);
  if ((!interactionsRes.ok && interactionsRes.status !== 404) || (!approvalsRes.ok && approvalsRes.status !== 404)) {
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

// Earlier adapters appended these lines themselves. They are not agent evidence.
const LEGACY_ADAPTER_PROOF = /^\s*\[PROOF\]\s+command=(?:verify-adapter-completion|read-prior-adapter-result)(?=\s|$)/;
const AGENT_PROOF_LINE = /^[ \t]*\[PROOF\].+/;
// A preflight or dry-run proof says the work was checked, not done; it never closes a task.
const NON_COMPLETION_PROOF = /\bscope=(?:preflight|dry[-_]?run)\b/i;
const isCompletionProof = (line) => AGENT_PROOF_LINE.test(line) && !NON_COMPLETION_PROOF.test(line);
const isRefusal = (result) => result.status === 403 || result.status === 409;

function agentResultText(body) {
  const cleaned = cleanComment(body);
  if (hasSensitiveContent(body).blocked || hasSensitiveContent(cleaned).blocked) return null;
  return cleaned.split("\n").filter((line) => !LEGACY_ADAPTER_PROOF.test(line)).join("\n").trimEnd();
}

async function findCurrentRunProof(route) {
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const runId = process.env.PAPERCLIP_RUN_ID?.trim();
  const result = await paperclipFetch(`${route}/comments?order=desc&limit=5`);
  if (!result.ok || !Array.isArray(result.body)) return undefined;
  for (const comment of result.body) {
    if (!comment?.id || comment.deletedAt ||
      (comment.derivedAuthorAgentId || comment.authorAgentId) !== agentId ||
      (comment.derivedCreatedByRunId || comment.createdByRunId) !== runId) continue;
    const proof = agentResultText(comment.body)?.split("\n").find(isCompletionProof);
    if (proof) return proof;
  }
}

export async function reportRunResult(issue, summary, disposition, options = {}) {
  if (!issue?.id || !process.env.PAPERCLIP_RUN_ID?.trim()) return true;
  const route = `/issues/${encodeURIComponent(issue.id)}`;
  const current = await paperclipFetch(route);
  if (!current.ok) {
    process.stderr.write(`[paperclip-wrapper] Could not read issue before reporting (HTTP ${current.status}).\n`);
    return false;
  }

  const cleaned = agentResultText(summary);
  const comment = (cleaned ?? "[paperclip-wrapper] Run output redacted by the secret/PHI guard.").slice(0, 4000);

  // Mentions and direct invocations do not own task status. Never publish a late
  // receipt to a task the operator cancelled, completed, paused, or reassigned,
  // EXCEPT active @mention replies which post a concise comment without changing
  // issue status or ownership.
  if (!ownsActiveIssue(current.body)) {
    let wakeReason = String(
      options?.wakeReason || issue?.wakeReason || process.env.PAPERCLIP_WAKE_REASON || "",
    ).trim();
    if (!wakeReason) {
      const runId = process.env.PAPERCLIP_RUN_ID?.trim();
      if (runId) {
        const runRes = await paperclipFetch(`/heartbeat-runs/${encodeURIComponent(runId)}`);
        if (runRes.ok && runRes.body && typeof runRes.body === "object") {
          const snap =
            runRes.body.contextSnapshot && typeof runRes.body.contextSnapshot === "object"
              ? runRes.body.contextSnapshot
              : {};
          wakeReason = String(snap.wakeReason || "").trim();
        }
      }
    }
    const issueStatus = String(current.body?.status || "").toLowerCase();
    if (isMentionWakeReason(wakeReason) && !["done", "cancelled"].includes(issueStatus)) {
      const res = await postRunComment(issue.id, comment);
      return res?.ok === true;
    }
    return true;
  }

  const isConv = Boolean(current.body?.conversationAgentId && current.body?.conversationUserId);
  if (isConv) {
    const res = await postRunComment(issue.id, comment);
    return res?.ok === true;
  }
  if (!disposition) {
    const res = await postRunComment(issue.id, comment);
    return res?.ok === true;
  }

  const recordBlocked = async (owner, unblockAction) => {
    const result = await paperclipFetch(route, {
      method: "PATCH",
      includeRunId: true,
      body: {
        status: "blocked",
        comment,
        unblockDescriptor: {
          owner,
          action: unblockAction,
        },
      },
    });
    if (!result.ok && isRefusal(result)) {
      process.stderr.write(`[paperclip-wrapper] Paperclip refused the status change (HTTP ${result.status}); not posting a duplicate comment.\n`);
    } else if (!result.ok) {
      process.stderr.write(`[paperclip-wrapper] Run result could not be recorded (HTTP ${result.status}); posting comment.\n`);
      await postRunComment(issue.id, comment);
    }
    return result.ok === true;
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
    const moveToReview = (reviewComment) => paperclipFetch(route, {
      method: "PATCH",
      includeRunId: true,
      body: { status: "in_review", comment: reviewComment },
    });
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

    const proof = cleaned?.split("\n").find(isCompletionProof) ??
      await findCurrentRunProof(route);
    if (proof && proof.length <= 4000) {
      const prefix = comment.slice(0, Math.max(0, 4000 - proof.length - 2)).trimEnd();
      const doneComment = comment.split("\n").includes(proof) ? comment : [prefix, proof].filter(Boolean).join("\n\n");
      const doneRes = await paperclipFetch(route, {
        method: "PATCH",
        includeRunId: true,
        body: { status: "done", comment: doneComment },
      });
      if (doneRes.ok) return true;
      if (isInvalidDisposition(doneRes)) return blockForReviewer();
      if (isRefusal(doneRes)) {
        process.stderr.write(`[paperclip-wrapper] Paperclip refused done (HTTP ${doneRes.status}); not posting a duplicate comment.\n`);
        return false;
      }
      if (doneRes.status !== 422) {
        process.stderr.write(`[paperclip-wrapper] Could not mark done (HTTP ${doneRes.status}); posting comment.\n`);
        await postRunComment(issue.id, comment);
        return false;
      }
    }

    const reviewNote = "[paperclip-wrapper] Run finished. Paperclip needs structured proof to mark it done, so it is waiting for review.";
    const reviewRes = await moveToReview(`${comment.slice(0, 4000 - reviewNote.length - 2)}\n\n${reviewNote}`);
    if (reviewRes.ok) return true;
    if (isInvalidDisposition(reviewRes)) return blockForReviewer();
    if (isRefusal(reviewRes)) return false;
    process.stderr.write(`[paperclip-wrapper] Could not move to review (HTTP ${reviewRes.status}); posting comment.\n`);
    await postRunComment(issue.id, comment);
    return false;
  }

  const result = await paperclipFetch(route, {
    method: "PATCH",
    includeRunId: true,
    body: { status: disposition, comment },
  });
  if (!result.ok) {
    process.stderr.write(`[paperclip-wrapper] Run result could not be recorded (HTTP ${result.status}).\n`);
  }
  return result.ok === true;
}

export const DEFAULT_LONG_RUN_MONITOR_NOTES =
  "Long run still working; re-attach on this wake (no resend).";

/**
 * Park a long-running task with a Paperclip issue monitor instead of a manual block.
 * Paperclip keeps the issue in_progress and wakes the assignee once at nextCheckAt.
 */
export async function setLongRunMonitor(
  issueId,
  summary,
  delaySec = 600,
  {
    notes = DEFAULT_LONG_RUN_MONITOR_NOTES,
    fetchImpl = paperclipFetch,
    now = Date.now(),
    agentId = process.env.PAPERCLIP_AGENT_ID?.trim(),
  } = {},
) {
  if (!issueId) return { ok: false, reason: "no_issue" };
  const route = `/issues/${encodeURIComponent(issueId)}`;
  const current = await fetchImpl(route);
  if (!current?.ok) return { ok: false, reason: `read_http_${current?.status ?? 0}` };
  if (!agentId || current.body?.assigneeAgentId !== agentId || current.body?.status !== "in_progress") {
    return { ok: false, reason: "not_owner" };
  }
  const policy = current.body?.executionPolicy && typeof current.body.executionPolicy === "object"
    ? current.body.executionPolicy
    : {};
  const boundedDelaySec = Number.isFinite(Number(delaySec))
    ? Math.max(30, Math.min(Math.round(Number(delaySec)), 3600))
    : 600;
  const nextCheckAt = new Date(now + boundedDelaySec * 1000).toISOString();
  const body = {
    executionPolicy: {
      ...policy,
      monitor: { nextCheckAt, notes, scheduledBy: "assignee" },
    },
  };
  if (summary) body.comment = String(summary).slice(0, 4000);
  const res = await fetchImpl(route, { method: "PATCH", includeRunId: true, body });
  return res?.ok ? { ok: true, nextCheckAt } : { ok: false, reason: `patch_http_${res?.status ?? 0}` };
}

export function appendLongRunInstructions(prompt, { reviewWake = false } = {}) {
  const base = String(prompt ?? "").trim();
  if (!base || reviewWake) return base;
  return [
    base,
    "",
    "[Run & Proof Instructions]",
    "- Work incrementally and checkpoint verified progress (commits, tests, or saved artifacts) early so long-run work survives timeout.",
    "- Never fabricate output, test results, or completion claims. Report blockers plainly if stopped.",
    "- On completion, end your final output with a standalone [PROOF] line citing the actual verified check, commit, or PR (e.g. [PROOF] command=<verified check or commit/PR> exit_code=0).",
  ].join("\n");
}

function stripBenignCliNegations(text) {
  return String(text ?? "")
    .replace(/\b(?:0|zero|no|none|without)\s+(?:errors?|failures?|failed(?:\s+tests?)?|blockers?|missing)\b/gi, " ")
    .replace(/\b(?:not\s+blocked|unblocked|error[- ]free|no\s+longer\s+(?:blocked|failing))\b/gi, " ")
    .replace(/\b(?:fixed|resolved)\s+(?:the\s+)?(?:error|failure|failed\s+test|blocker)\b/gi, " ");
}

const CLI_EXPLICIT_BLOCKED_RE =
  /(?:^|\n)\s*(?:\*\*|[-*]\s*)?(?:status|state)\s*[:=]\s*(?:blocked|error|failed|refused|denied)\b|\b(?:is\s+blocked|currently\s+blocked|blocked\s+(?:by|on|due\s+to|waiting\s+for))\b/i;
const CLI_REFUSAL_RE =
  /\b(?:i\s+(?:cannot|can't|couldn't|am\s+unable\s+to|will\s+not|won't|must\s+decline|refuse\s+to)|unable\s+to\s+(?:complete|finish|proceed|verify|access|connect|run|execute)|permission\s+denied|access\s+denied|unauthorized)\b/i;
const CLI_INCOMPLETE_RE =
  /^(?:queued|pending|working|in[_ ]progress|timed[_ ]?out|started)\b|\b(?:work\s+in\s+progress|haven't\s+finished|have\s+not\s+finished|not\s+(?:done|completed?|finished|verified)\s+yet|remaining\s+(?:steps?|tasks?|work|items?)|please\s+(?:clarify|confirm|specify|provide)|waiting\s+(?:for|on)\s+(?:your|user|input|confirmation|approval|clarification))\b/i;

export function extractCliProofLine(stdout) {
  const lines = String(stdout ?? "").replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    const m = trimmed.match(/^(?:[-*]\s*)?(?:\*\*|`)?\[PROOF\](?:\*\*)?\s+(.+?)(?:`)?$/i);
    if (!m) continue;
    const body = m[1].trim();
    if (!body || /<verified\b/i.test(body)) continue;
    return `[PROOF] ${body}`;
  }
  return null;
}

/**
 * Evaluate verified CLI run output and preserve or attach structured [PROOF] metadata
 * on non-empty exitCode===0 completions without ever fabricating proof for empty,
 * timed-out, blocked, incomplete, or preflight-only runs.
 */
export function evaluateCliRunResult({
  adapter,
  worker,
  stdout,
  stderr,
  exitCode,
  timedOut = false,
  now = new Date(),
} = {}) {
  const trimmedStdout = String(stdout ?? "").trim();
  const trimmedStderr = String(stderr ?? "").trim();
  if (timedOut || exitCode !== 0) {
    return {
      summary: `[${worker}] Run exited ${exitCode}:\n${(trimmedStderr || trimmedStdout || "(no output)").slice(0, 1500)}`,
      disposition: undefined,
      hasProof: false,
    };
  }
  if (!trimmedStdout) {
    return {
      summary: `[${worker}] Completed run (no stdout output; cannot verify completion).`,
      disposition: undefined,
      hasProof: false,
    };
  }

  const scrubbed = stripBenignCliNegations(trimmedStdout);
  if (CLI_EXPLICIT_BLOCKED_RE.test(scrubbed) || CLI_REFUSAL_RE.test(scrubbed)) {
    return {
      summary: `[${worker}] Completed run:\n${trimmedStdout}`,
      disposition: "blocked",
      hasProof: false,
    };
  }
  if (CLI_INCOMPLETE_RE.test(scrubbed)) {
    return {
      summary: `[${worker}] Completed run:\n${trimmedStdout}`,
      disposition: undefined,
      hasProof: false,
    };
  }

  const existingProof = extractCliProofLine(trimmedStdout);
  if (existingProof) {
    if (NON_COMPLETION_PROOF.test(existingProof)) {
      return {
        summary: `[${worker}] Completed run:\n${trimmedStdout}`,
        disposition: "done",
        hasProof: false,
      };
    }
    const alreadyExact = trimmedStdout.split(/\r?\n/).some((line) => isCompletionProof(line));
    return {
      summary: alreadyExact
        ? `[${worker}] Completed run:\n${trimmedStdout}`
        : `[${worker}] Completed run:\n${trimmedStdout}\n\n${existingProof}`,
      disposition: "done",
      hasProof: true,
    };
  }

  const prMatch =
    trimmedStdout.match(/https:\/\/github\.com\/[^\s)]+\/pull\/(\d+)/i) ||
    trimmedStdout.match(/\bPR\s*#(\d+)\b/i);
  const commitMatch = trimmedStdout.match(/\bcommit\s+([0-9a-f]{7,40})\b/i);
  const testMatch = trimmedStdout.match(/\b(\d+\/\d+\s+pass(?:ed|ing)?|\d+\s+passed)\b/i);
  const substantive = trimmedStdout.length >= 20 || Boolean(prMatch || commitMatch || testMatch);
  if (!substantive) {
    return {
      summary: `[${worker}] Completed run:\n${trimmedStdout}`,
      disposition: "done",
      hasProof: false,
    };
  }

  const prField = prMatch ? ` pr=#${prMatch[1]}` : "";
  const commitField = commitMatch ? ` commit=${commitMatch[1].slice(0, 12)}` : "";
  const sha16 = createHash("sha256").update(trimmedStdout).digest("hex").slice(0, 16);
  const proofLine = `[PROOF] command=${adapter} exit_code=0${prField}${commitField} reply_sha256=${sha16} verified_at=${now.toISOString()}`;
  return {
    summary: `[${worker}] Completed run:\n${trimmedStdout}\n\n${proofLine}`,
    disposition: "done",
    hasProof: true,
  };
}
