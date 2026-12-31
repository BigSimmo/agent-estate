#!/usr/bin/env node
// PC Estate Check-ins Aggregator for Central Hub System Map.
// Node only, zero external dependencies, Windows first.
//
// Collects bounded, zero-spend, honest live health probes from existing PC monitors,
// local /health endpoints, Paperclip_Cloud_Watch state (read-only), and safe non-billable
// cloud reachability checks. Forwards check-ins to POST https://edge.joshsimpson.me/api/checkin.
//
// Hard lines:
// - NEVER prints, logs, or embeds secrets or tokens.
// - joshmail: process/gateway metadata ONLY (zero mail text, zero WA Health labels, zero Supermemory).
// - paperclip-cloud: forwarded read-only from Paperclip_Cloud_Watch state (no VM writes, no task titles/errors).
// - google-drive: local doctor --no-api status counts ONLY (zero file names or paths).
// - browser-use: local wrapper/hub worker status ONLY (never starts a billed session).
// - agentvault: bounded 5s check (warns cleanly if op.exe hangs; never touches Personal vault).
// - NEVER fakes "ok" on failures, idle on-demand stdio workers, or Category D items.
// - Total distinct IDs kept well under 100 (D1 cap: 200).
//
// Default is --dry-run: prints sanitized JSON payloads and sends nothing.
// Token: env EDGE_HUB_TOKEN, else EDGE_HUB_TOKEN_FILE, else fast Windows CredMan read via Python ctypes (zero Add-Type).
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSendUrl, sendBody } from './pc-health-metrics.mjs';

export const SCRIPT_VERSION = '1.0.0';
export const DEFAULT_URL = 'https://edge.joshsimpson.me/api/checkin';
export const CRED_TARGET = 'HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN';
export const MAX_CHECKIN_IDS = 100;
export const NOTE_MAX = 200;

export const AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const SHORT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:+@/-]{0,63}$/;
export const VALID_KINDS = new Set(['agent', 'service', 'timer', 'host', 'connection', 'source']);
export const VALID_STATUSES = new Set(['ok', 'warn', 'fail']);
export const VALID_LANES = new Set(['system', 'personal', 'work', 'projects']);

/** Category D items that MUST NEVER receive synthetic "ok" check-ins from this aggregator. */
export const FORBIDDEN_IDS = new Set([
  'onepassword', 'composio', 'parallel-search', 'cloud-browser', 'google-cloud-run',
  'command-code-cli', 'cursor', 'vscode', 'opencode', 'openchamber', 'traecode',
  'claude-desktop', 'gh-cli', 'node_repl', 'playwright', 'semgrep', 'wispr-flow',
  'claude-ai', 'chatgpt-work', 'codex-cloud', 'claude-code-cloud', 'claude-duet',
  'notion-agent', 'grokbot', 'hugging_face', 'vercel',
]);

const JOSHMAIL_FORBIDDEN_RE = /\b(wa[\s_-]*health|healthwa|outlook|subject|patient|umrn|mrn|inbox|supermemory|email\s*body|mail\s*text)\b/i;
const SECRET_SCRUB_RE = /(Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|cfut_[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/gi;

const PROBE_TIMEOUT_MS = 4000;
const WATCHDOG_TIMEOUT_MS = 5000;
const AGENTVAULT_TIMEOUT_MS = 5000;
const DRIVE_DOCTOR_TIMEOUT_MS = 12000;
const OPENCLAW_GATEWAY_TIMEOUT_MS = 16000;
const SEND_TIMEOUT_MS = 20000;
const SEND_CONCURRENCY = 8;
const SEND_OVERALL_BUDGET_MS = 75000;
export const PAPERCLIP_WATCHDOG_URL = 'https://paperclip-cloud.tail24aece.ts.net/_watchdog';

const DEFAULT_PYTHON_PATHS = [
  'C:\\Users\\joshs\\AppData\\Local\\Programs\\Python\\Python312\\python.exe',
  'python',
];

const CRED_PY = [
  'import ctypes, sys',
  'from ctypes import wintypes as w',
  'target = sys.argv[1]',
  "adv = ctypes.WinDLL('advapi32', use_last_error=True)",
  'class CRED(ctypes.Structure):',
  "    _fields_ = [('Flags',w.DWORD),('Type',w.DWORD),('TargetName',w.LPWSTR),('Comment',w.LPWSTR),('LastWritten',w.FILETIME),('CredentialBlobSize',w.DWORD),('CredentialBlob',ctypes.POINTER(ctypes.c_byte)),('Persist',w.DWORD),('AttributeCount',w.DWORD),('Attributes',ctypes.c_void_p),('TargetAlias',w.LPWSTR),('UserName',w.LPWSTR)]",
  'adv.CredReadW.argtypes = [w.LPWSTR,w.DWORD,w.DWORD,ctypes.POINTER(ctypes.POINTER(CRED))]',
  'adv.CredReadW.restype = w.BOOL',
  'adv.CredFree.argtypes = [ctypes.c_void_p]',
  'ptr = ctypes.POINTER(CRED)()',
  'if not adv.CredReadW(target,1,0,ctypes.byref(ptr)): sys.exit(2)',
  'try:',
  '    s = ptr.contents.CredentialBlobSize',
  '    if s <= 0 or not ptr.contents.CredentialBlob: sys.exit(3)',
  '    raw = ctypes.string_at(ptr.contents.CredentialBlob, s)',
  '    is16 = len(raw) >= 2 and len(raw) % 2 == 0 and raw[1] == 0',
  "    val = raw.decode('utf-16-le' if is16 else 'utf-8').strip()",
  '    if not val: sys.exit(4)',
  '    sys.stdout.write(val)',
  'finally: adv.CredFree(ptr)',
].join('\n');

export function sanitizeNote(raw, agent = '') {
  let s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(SECRET_SCRUB_RE, '[redacted]');
  if (agent === 'joshmail' && JOSHMAIL_FORBIDDEN_RE.test(s)) {
    return 'process metadata only';
  }
  return s.slice(0, NOTE_MAX);
}

export const DEFAULT_INTERVAL_MIN = 720; // 12h (stale only after 24h PC downtime — prevents 2 AM sleep alert storms while task runs every 15m)

export function buildCheckin({
  agent, kind, host, status, interval_min = DEFAULT_INTERVAL_MIN, lane = 'system', note = '', version = SCRIPT_VERSION,
}) {
  const cleanAgent = String(agent ?? '').trim().toLowerCase();
  if (!AGENT_RE.test(cleanAgent)) throw new Error(`invalid agent id: ${cleanAgent}`);
  if (FORBIDDEN_IDS.has(cleanAgent)) throw new Error(`forbidden Category D id: ${cleanAgent}`);
  if (!VALID_KINDS.has(kind)) throw new Error(`invalid kind for ${cleanAgent}: ${kind}`);
  if (!VALID_STATUSES.has(status)) throw new Error(`invalid status for ${cleanAgent}: ${status}`);
  if (!VALID_LANES.has(lane)) throw new Error(`invalid lane for ${cleanAgent}: ${lane}`);
  if (!Number.isInteger(interval_min) || interval_min < 1 || interval_min > 1440) {
    throw new Error(`invalid interval_min for ${cleanAgent}: ${interval_min}`);
  }
  const cleanHost = String(host ?? '').trim();
  if (!SHORT_RE.test(cleanHost)) throw new Error(`invalid host for ${cleanAgent}: ${cleanHost}`);
  const cleanVersion = String(version ?? SCRIPT_VERSION).trim();
  if (!SHORT_RE.test(cleanVersion)) throw new Error(`invalid version for ${cleanAgent}`);
  const body = {
    agent: cleanAgent,
    kind,
    host: cleanHost,
    status,
    interval_min,
    lane,
    version: cleanVersion,
  };
  const cleanNote = sanitizeNote(note, cleanAgent);
  if (cleanNote) body.note = cleanNote;
  return body;
}

export function execBounded(file, args, timeoutMs, { env } = {}) {
  return new Promise((resolvePromise) => {
    const child = execFile(file, args, {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      shell: false,
      maxBuffer: 512 * 1024,
    }, (err, stdout, stderr) => {
      if (err) {
        const timedOut = Boolean(err.killed) || err.signal === 'SIGTERM' || err.code === 'ETIMEDOUT';
        resolvePromise({
          ok: false,
          code: typeof err.code === 'number' ? err.code : 1,
          timedOut,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      } else {
        resolvePromise({ ok: true, code: 0, timedOut: false, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    });
    child.stdin?.end?.();
  });
}

const OPENCLAW_HEALTH_SCRIPT = `
  import { readFileSync } from 'node:fs';
  let client;
  let verdict = 'unknown';
  try {
    const moduleUrl = process.argv[1];
    const config = JSON.parse(readFileSync(new URL('../../CloudConnection/config.json', moduleUrl), 'utf8').replace(/^\uFEFF/, ''));
    if (config.upstream_host?.toLowerCase() === 'joshsimpson.me') {
      const { connectOpenClawGateway, loadGatewayIdentityOptions } = await import(moduleUrl);
      const options = { sharedStateMode: 'read-only', connectTimeoutMs: 8000, requestTimeoutMs: 5000, attempts: 1 };
      if (new URL(loadGatewayIdentityOptions(options).url).href === 'ws://127.0.0.1:18889/') {
        client = await connectOpenClawGateway(options);
        const health = await client.request('health', {});
        if (health?.ok === true) verdict = 'ok';
        if (health?.ok === false) verdict = 'fail';
      }
    }
  } catch {
    // A local or transport error cannot establish the hosted Gateway's verdict.
  } finally {
    client?.stop();
    console.log(verdict);
  }
`;

async function probeOpenClawGateway(gatewayIdentity, exec, env) {
  // The child needs the Windows identity, never the Hub writer credential.
  const windowsEnv = Object.fromEntries(
    ['APPDATA', 'LOCALAPPDATA', 'PATH', 'PATHEXT', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'TMP', 'USERPROFILE', 'WINDIR']
      .filter((key) => env[key] !== undefined)
      .map((key) => [key, env[key]]),
  );
  const result = await exec(
    process.execPath,
    ['--input-type=module', '--eval', OPENCLAW_HEALTH_SCRIPT, pathToFileURL(gatewayIdentity).href],
    OPENCLAW_GATEWAY_TIMEOUT_MS,
    { env: windowsEnv },
  );
  return result.ok ? result.stdout.trim() : 'unknown';
}

function defaultPython(exists = existsSync, platform = process.platform) {
  if (platform !== 'win32') return 'python3';
  for (const cand of DEFAULT_PYTHON_PATHS) {
    if (cand === 'python' || exists(cand)) return cand;
  }
  return 'python';
}

/** Token lookup (never printed): EDGE_HUB_TOKEN -> EDGE_HUB_TOKEN_FILE -> fast Windows CredMan via Python ctypes. */
export async function readToken(env = process.env, {
  read = readFileSync, exists = existsSync, exec = execBounded, platform = process.platform, target = CRED_TARGET,
} = {}) {
  const direct = String(env.EDGE_HUB_TOKEN ?? '').trim();
  if (direct) return direct;
  if (env.EDGE_HUB_TOKEN_FILE) {
    try {
      const fromFile = String(read(env.EDGE_HUB_TOKEN_FILE, 'utf8')).split(/\r?\n/)[0].trim();
      if (fromFile) return fromFile;
    } catch { /* fall through */ }
  }
  if (platform !== 'win32') return '';
  const py = defaultPython(exists, platform);
  const res = await exec(py, ['-B', '-c', CRED_PY, target], 15000);
  return res.ok ? res.stdout.trim() : '';
}

export async function fetchJson(url, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const r = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) {
      await r.body?.cancel?.();
      return { ok: false, status: r.status, data: null, error: `http_${r.status}` };
    }
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = null; }
    return { ok: true, status: r.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err?.name ?? 'error' };
  }
}

export async function fetchStatus(url, fetchImpl = fetch, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const r = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    await r.body?.cancel?.();
    return { ok: true, status: r.status };
  } catch (err) {
    return { ok: false, status: 0, error: err?.name ?? 'error' };
  }
}

function readTextSafe(path, read = readFileSync) {
  try { return String(read(path, 'utf8')); } catch { return null; }
}

function mtimeMsSafe(path, stat = statSync) {
  try { return stat(path).mtimeMs; } catch { return null; }
}

/** Parses last completed run in estate-heal-periodic.log into { tsMs, rc, connectors: {name: 'OK'|'DOWN'|...} }. */
export function parseEstateHealLog(text) {
  if (!text) return null;
  const starts = text.split(/--- estate-heal start /);
  const block = starts.length > 1 ? starts[starts.length - 1] : text;
  const tsMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}|[^\s]+)/.exec(block.trim());
  const tsMs = tsMatch ? Date.parse(tsMatch[1]) : NaN;
  const rcMatch = /--- estate-heal end rc=(\d+)/.exec(block);
  const connectors = {};
  for (const line of block.split(/\r?\n/)) {
    const m = /^\s{2}([a-z0-9-]+)\s+(OK|DOWN|WARN|FAIL|SKIP)\b/i.exec(line);
    if (m) connectors[m[1].toLowerCase()] = m[2].toUpperCase();
  }
  if (!Object.keys(connectors).length) return null;
  return {
    tsMs: Number.isFinite(tsMs) ? tsMs : null,
    rc: rcMatch ? Number(rcMatch[1]) : null,
    connectors,
  };
}

/** Parses pc-health-metrics last-run.txt first line: "<ISO> exit <code> ...". */
export function parsePcHealthLastRun(text) {
  if (!text) return null;
  const m = /^\s*(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\s+exit\s+(\d+)/.exec(text);
  if (!m) return null;
  const tsMs = Date.parse(m[1]);
  return { tsMs: Number.isFinite(tsMs) ? tsMs : null, exitCode: Number(m[2]) };
}

/** Parses Antigravity status from either legacy `- antigravity (...): OAUTH (...)` or current section/drift/OAuth format. */
export function parseAntigravityAuthWatch(text) {
  if (!text) return null;
  const hasAgySection = /^===\s*Antigravity\b[^=]*===/im.test(text);
  const driftMatch = /^\s*STATIC DRIFT CHECK:\s*(PASS|FAIL)\b/im.exec(text);
  const driftStatus = driftMatch ? driftMatch[1].toUpperCase() : null;

  const oauthHeader = /^===\s*OAUTH HEALTH\s*&\s*EXPIRY\s*===/im.exec(text);
  const oauthScope = oauthHeader
    ? text.slice(oauthHeader.index + oauthHeader[0].length).split(/^===\s*[^=\r\n]+===/m)[0]
    : text;

  const reds = [];
  const ambers = [];
  const issueRe = /^\s*-\s*\[(RED|AMBER)\]\s*([^:\r\n]+):\s*([^\r\n]+)/gim;
  let m;
  while ((m = issueRe.exec(oauthScope)) !== null) {
    const level = m[1].toUpperCase();
    const target = m[2].trim();
    if (!/\bantigravity\b/i.test(target)) continue;
    const cleanTarget = target.split('/')[0].trim();
    const cleanDetail = m[3].split('|')[0].trim();
    const formatted = /missing refresh_token/i.test(cleanDetail)
      ? `${cleanTarget} missing refresh_token`
      : `${cleanTarget}: ${cleanDetail}`;
    if (level === 'RED') reds.push(formatted);
    else ambers.push(formatted);
  }

  if (hasAgySection || driftStatus || reds.length > 0 || ambers.length > 0) {
    if (driftStatus === 'FAIL' && reds.length > 0) {
      return { status: 'fail', summary: `static drift fail; oauth red: ${reds.join('; ')}`, legacy: false };
    }
    if (driftStatus === 'FAIL') {
      return { status: 'fail', summary: 'static drift check fail', legacy: false };
    }
    if (reds.length > 0) {
      return { status: 'fail', summary: `oauth red: ${reds.join('; ')}`, legacy: false };
    }
    if (ambers.length > 0) {
      return { status: 'warn', summary: `oauth amber: ${ambers.join('; ')}`, legacy: false };
    }
    if (hasAgySection && driftStatus === 'PASS') {
      return { status: 'ok', summary: 'static drift pass', legacy: false };
    }
    return { status: 'warn', summary: 'static drift check missing', legacy: false };
  }

  const agy = /^\s*-\s*antigravity\s*\([^)]*\):\s*OAUTH\s*\(([^)]*)\)/im.exec(text);
  if (!agy) return null;
  const raw = agy[1].trim();
  if (/^valid\b/i.test(raw)) return { status: 'ok', summary: raw, legacy: true };
  if (/refresh\s*=\s*true/i.test(raw)) return { status: 'warn', summary: raw, legacy: true };
  return { status: 'fail', summary: raw, legacy: true };
}

/** Parses mcp-auth-watch-latest.txt for antigravity OAuth freshness & sentry HTTP status only. */
export function parseMcpAuthWatch(text) {
  if (!text) return { antigravity: null, sentry: null };
  const agyLegacy = /^\s*-\s*antigravity\s*\([^)]*\):\s*OAUTH\s*\(([^)]*)\)/im.exec(text);
  const agy = agyLegacy ? agyLegacy[1].trim() : (parseAntigravityAuthWatch(text)?.summary ?? null);
  const sentry = /^\s*-\s*sentry:\s*OAUTH\s*\(([^)]*)\)/im.exec(text);
  return {
    antigravity: agy,
    sentry: sentry ? sentry[1].trim() : null,
  };
}

/**
 * Parses direct Paperclip Cloud `/_watchdog` JSON strictly to status + counts (zero raw warning/problem text).
 * Unlike paperclip-cloud-watch-state.json (which escalates task/run failures to RED), `/_watchdog` reflects actual VM health.
 */
export function parsePaperclipWatchdog(res, nowMs) {
  if (!res || !res.ok || !res.data || typeof res.data !== 'object') return null;
  const d = res.data;
  const problems = Array.isArray(d.problems) ? d.problems.length : 0;
  const warnings = Array.isArray(d.warnings) ? d.warnings.length : 0;
  const genMs = d.generatedAt ? Date.parse(d.generatedAt) : NaN;
  const ageMin = Number.isFinite(genMs) ? Math.max(0, Math.round((nowMs - genMs) / 60000)) : null;
  const st = String(d.status ?? '').toLowerCase();
  if (problems > 0) return { status: 'fail', note: `watchdog fail (${problems} problem(s))` };
  if (ageMin !== null && ageMin > 30) return { status: 'warn', note: `watchdog stale (${ageMin}m old)` };
  if (st === 'fail') return { status: 'fail', note: 'watchdog status fail' };
  if (st === 'warn' || warnings > 0) return { status: 'warn', note: `watchdog warn (${warnings} warning(s))` };
  if (st === 'ok') return { status: 'ok', note: ageMin !== null ? `watchdog ok (${ageMin}m ago)` : 'watchdog ok' };
  return { status: 'warn', note: 'watchdog status unknown' };
}

/**
 * Fallback parser for Paperclip_Cloud_Watch state JSON when `/_watchdog` is unreachable.
 * Strictly NEVER maps task/run-level RED alerts (failed agent runs, blocked tasks) to server down.
 */
export function parsePaperclipWatchState(text, nowMs) {
  if (!text) return { status: 'warn', note: 'watchdog unreachable; watch state missing' };
  let obj;
  try { obj = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { status: 'warn', note: 'watchdog unreachable; watch state unreadable' }; }
  if (obj?.stop === true) return { status: 'fail', note: 'watchdog reports ESTOP active' };
  const checkedMs = obj?.checkedAt ? Date.parse(obj.checkedAt) : NaN;
  const ageMin = Number.isFinite(checkedMs) ? Math.max(0, Math.round((nowMs - checkedMs) / 60000)) : null;
  const level = String(obj?.level ?? '').toUpperCase();
  if (ageMin === null || ageMin > 30) {
    return { status: 'warn', note: `watchdog unreachable; watch state stale (${ageMin ?? '?'}m old)` };
  }
  return { status: 'warn', note: `watchdog unreachable; watch state ${level || 'UNKNOWN'} (${ageMin}m ago)` };
}

/** Evaluates a :8746 stdioWorker entry honestly. Returns null when idle (`running:false`, no timeouts). */
export function evaluateStdioWorker(worker, label) {
  if (!worker || typeof worker !== 'object') return null;
  const timeouts = Number(worker.consecutiveTimeouts ?? 0);
  if (timeouts >= 3) return { status: 'fail', note: `${label} timeouts=${timeouts}` };
  if (timeouts > 0) return { status: 'warn', note: `${label} timeouts=${timeouts}` };
  if (worker.running === true) return { status: 'ok', note: `${label} running req=${Number(worker.requests ?? 0)}` };
  return null; // idle on-demand worker: do NOT fake "ok" and do NOT alarm as failed
}

/** Parses drive-store doctor --no-api JSON strictly to safe counts/booleans (zero file/folder names or paths). */
export function parseDriveDoctor(res) {
  if (!res) return { status: 'warn', note: 'drive doctor skipped' };
  if (res.timedOut) return { status: 'warn', note: 'drive doctor timed out' };
  if (!res.stdout?.trim()) return { status: 'warn', note: `drive doctor empty (rc=${res.code})` };
  let obj;
  try { obj = JSON.parse(res.stdout); } catch { return { status: 'warn', note: `drive doctor invalid json (rc=${res.code})` }; }
  const errCount = Array.isArray(obj.errors) ? obj.errors.length : 0;
  const warnCount = Array.isArray(obj.warnings) ? obj.warnings.length : 0;
  const drivefs = obj.checks?.drivefs;
  const running = Boolean(drivefs?.process_running);
  const reachable = Boolean(drivefs?.root_reachable);
  if (obj.ok === true && errCount === 0 && running && reachable) {
    return { status: warnCount > 0 ? 'warn' : 'ok', note: `drivefs ok warns=${warnCount}` };
  }
  if (!running || !reachable || errCount > 0) {
    return { status: errCount > 0 || !reachable ? 'fail' : 'warn', note: `drivefs running=${running} reachable=${reachable} errs=${errCount}` };
  }
  return { status: 'warn', note: `drive doctor degraded warns=${warnCount}` };
}

/** Safely checks whether a PID is alive via signal 0 (never reads process env/cmdline/logs). */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function defaultPaths(env = process.env, home = os.homedir()) {
  const localAppData = String(env.LOCALAPPDATA || join(home, 'AppData', 'Local'));
  return {
    pcHealthLastRun: 'C:\\Users\\joshs\\Tools\\pc-health-metrics\\last-run.txt',
    estateHealLog: join(localAppData, 'hermes', 'logs', 'estate-heal-periodic.log'),
    paperclipWatchState: join(localAppData, 'hermes', 'pc-control', 'alerts', 'paperclip-cloud-watch-state.json'),
    mcpAuthWatch: join(home, '.gemini', 'config', 'supermemory', 'mcp-auth-watch-latest.txt'),
    traySupervisorPid: join(localAppData, 'hermes', 'healthwa', 'tray_supervisor.pid'),
    traySupervisorDisabled: join(localAppData, 'hermes', 'healthwa', 'tray_supervisor.disabled'),
    browserUseWrapper: 'C:\\Users\\joshs\\Tools\\browser-use-shared\\bu_mcp_wrapper.py',
    driveStorePy: 'C:\\Users\\joshs\\Tools\\drive-store\\drive_store.py',
    openClawGatewayIdentity: join(home, 'Tools', 'OpenClaw', 'Integrations', 'gateway', 'gateway_identity.mjs'),
  };
}

/** Gathers all bounded estate check-in bodies. All side effects are injectable via `deps` for tests. */
export async function gatherEstateCheckins(deps = {}) {
  const {
    nowMs = Date.now(),
    fetchImpl = fetch,
    read = readFileSync,
    exists = existsSync,
    stat = statSync,
    exec = execBounded,
    pidAlive = isPidAlive,
    env = process.env,
    platform = process.platform,
    paths = defaultPaths(env),
  } = deps;

  const checkins = [];
  const skipped = [];
  const add = (entry) => checkins.push(buildCheckin(entry));
  const skip = (id, reason) => skipped.push({ id, reason });

  // Run independent local + cloud HTTP probes concurrently with strict per-probe timeouts.
  const [
    hubRes,
    outlookRes,
    rag8748Res,
    rag8743Res,
    zoteroRes,
    colabRes,
    pcMonRes,
    trayRes,
    searchHubRes,
    edgeHealthRes,
    deepwikiRes,
    context7Res,
    paperclipWatchdogRes,
    driveDoctorRes,
    agentvaultExecRes,
    openClawGatewayVerdict,
  ] = await Promise.all([
    fetchJson('http://127.0.0.1:8746/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson('http://127.0.0.1:8742/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson('http://127.0.0.1:8748/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson('http://127.0.0.1:8743/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson('http://127.0.0.1:8744/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson('http://127.0.0.1:8749/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson('http://127.0.0.1:8752/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchStatus('http://127.0.0.1:8765/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchStatus('http://127.0.0.1:8746/search', fetchImpl, PROBE_TIMEOUT_MS),
    fetchStatus('https://edge.joshsimpson.me/health', fetchImpl, PROBE_TIMEOUT_MS),
    fetchStatus('https://mcp.deepwiki.com/mcp', fetchImpl, PROBE_TIMEOUT_MS),
    fetchStatus('https://mcp.context7.com/mcp', fetchImpl, PROBE_TIMEOUT_MS),
    fetchJson(PAPERCLIP_WATCHDOG_URL, fetchImpl, WATCHDOG_TIMEOUT_MS),
    exists(paths.driveStorePy)
      ? exec(defaultPython(exists, platform), ['-B', paths.driveStorePy, 'doctor', '--no-api'], DRIVE_DOCTOR_TIMEOUT_MS)
      : Promise.resolve(null),
    exec('op', ['--version'], AGENTVAULT_TIMEOUT_MS),
    platform === 'win32' && paths.openClawGatewayIdentity && exists(paths.openClawGatewayIdentity)
      ? probeOpenClawGateway(paths.openClawGatewayIdentity, exec, env)
      : 'unknown',
  ]);

  const hubOk = hubRes.ok && hubRes.data?.ok === true;
  const httpRoutes = Array.isArray(hubRes.data?.httpRoutes) ? hubRes.data.httpRoutes : [];
  const stdio = hubRes.data?.stdioWorkers && typeof hubRes.data.stdioWorkers === 'object' ? hubRes.data.stdioWorkers : {};

  // --- host: windows-pc ---
  // 1. windows-pc (from pc-health-metrics last-run.txt freshness & exit code)
  const lastRun = parsePcHealthLastRun(readTextSafe(paths.pcHealthLastRun, read));
  if (!lastRun) {
    add({ agent: 'windows-pc', kind: 'host', host: 'windows-pc', status: 'warn', note: 'pc-health-metrics last-run missing' });
  } else {
    const ageMin = lastRun.tsMs ? Math.max(0, Math.round((nowMs - lastRun.tsMs) / 60000)) : null;
    if (lastRun.exitCode === 0 && ageMin !== null && ageMin <= 60) {
      add({ agent: 'windows-pc', kind: 'host', host: 'windows-pc', status: 'ok', note: `pc-health-metrics ok (${ageMin}m ago)` });
    } else if (lastRun.exitCode !== 0) {
      add({ agent: 'windows-pc', kind: 'host', host: 'windows-pc', status: 'warn', note: `pc-health-metrics exit ${lastRun.exitCode} (${ageMin ?? '?'}m ago)` });
    } else {
      add({ agent: 'windows-pc', kind: 'host', host: 'windows-pc', status: 'warn', note: `pc-health-metrics stale (${ageMin ?? '?'}m ago)` });
    }
  }

  // 2. codex-local-mcp-hub (:8746/health)
  add({
    agent: 'codex-local-mcp-hub', kind: 'service', host: 'windows-pc',
    status: hubOk ? 'ok' : 'fail',
    note: hubOk ? `up routes=${httpRoutes.length} workers=${Object.keys(stdio).length}` : `8746 down (${hubRes.error ?? hubRes.status})`,
  });

  // 3. clinical-rag-local (:8748 + :8743 — distinct from cloud clinical-rag)
  const r8748 = rag8748Res.ok && rag8748Res.data?.ok === true;
  const r8743 = rag8743Res.ok && rag8743Res.data?.ok === true;
  add({
    agent: 'clinical-rag-local', kind: 'service', host: 'windows-pc',
    status: r8748 && r8743 ? 'ok' : (r8748 || r8743 ? 'warn' : 'fail'),
    note: `8748=${r8748 ? 'ok' : 'down'} 8743=${r8743 ? 'ok' : 'down'}`,
  });

  // 4. outlook-local-mcp (:8742/health)
  const outOk = outlookRes.ok && outlookRes.data?.ok === true;
  add({
    agent: 'outlook-local-mcp', kind: 'service', host: 'windows-pc',
    status: outOk ? 'ok' : 'fail',
    note: outOk ? '8742 healthy' : `8742 down (${outlookRes.error ?? outlookRes.status})`,
  });

  // 5. zotero (:8744/health — surface real flakiness honestly)
  const zotOk = zoteroRes.ok && zoteroRes.data?.ok === true;
  add({
    agent: 'zotero', kind: 'connection', host: 'windows-pc',
    status: zotOk ? 'ok' : 'fail',
    note: zotOk ? '8744 healthy' : `8744 down (${zoteroRes.error ?? zoteroRes.status})`,
  });

  // 6 & 7. colab-headless & colab-headless-mcp (:8749/health — single probe)
  const colabOk = colabRes.ok && colabRes.data?.ok === true;
  let colabStatus = 'fail';
  let colabNote = `8749 down (${colabRes.error ?? colabRes.status})`;
  if (colabOk) {
    const oauthReady = Boolean(colabRes.data.windows_oauth_ready);
    const wslAlive = Boolean(colabRes.data.wsl2_sidecar_alive);
    const estop = Boolean(colabRes.data.estop_active);
    const leases = Number(colabRes.data.active_leases ?? 0);
    if (estop || !oauthReady) {
      colabStatus = 'warn';
      colabNote = `oauth=${oauthReady} wsl=${wslAlive} leases=${leases} estop=${estop}`;
    } else {
      colabStatus = 'ok';
      colabNote = `oauth=true wsl=${wslAlive} leases=${leases}`;
    }
  }
  add({ agent: 'colab-headless', kind: 'connection', host: 'windows-pc', status: colabStatus, note: colabNote });
  add({ agent: 'colab-headless-mcp', kind: 'service', host: 'windows-pc', status: colabStatus, note: colabNote });

  // 8. estate-heal (:8746 estateHeal + estate-heal-periodic.log)
  const healLoaded = hubOk && hubRes.data?.estateHeal?.loaded === true;
  const healLog = parseEstateHealLog(readTextSafe(paths.estateHealLog, read));
  const healAgeMin = healLog?.tsMs ? Math.max(0, Math.round((nowMs - healLog.tsMs) / 60000)) : null;
  if (!healLoaded) {
    add({ agent: 'estate-heal', kind: 'connection', host: 'windows-pc', status: 'fail', note: 'hub estateHeal not loaded' });
  } else if (!healLog || healAgeMin === null || healAgeMin > 60) {
    add({ agent: 'estate-heal', kind: 'connection', host: 'windows-pc', status: 'warn', note: `loaded; log stale (${healAgeMin ?? '?'}m)` });
  } else {
    const vals = Object.values(healLog.connectors);
    const okCount = vals.filter((v) => v === 'OK').length;
    const downCount = vals.filter((v) => v === 'DOWN' || v === 'FAIL').length;
    add({
      agent: 'estate-heal', kind: 'connection', host: 'windows-pc',
      status: downCount === 0 && healLog.rc === 0 ? 'ok' : 'warn',
      note: `ok=${okCount}/${vals.length} down=${downCount} (${healAgeMin}m ago)`,
    });
  }

  // 9. openclaw-tray (:8765 listener + /openclaw-tray hub route)
  const trayListening = trayRes.ok && [200, 401, 403].includes(trayRes.status);
  const trayRoute = httpRoutes.includes('/openclaw-tray');
  if (trayListening && trayRoute) {
    add({
      agent: 'openclaw-tray', kind: 'connection', host: 'windows-pc', status: 'ok',
      note: `8765 listening (${trayRes.status}); hub route present`,
    });
  } else if (trayListening || trayRoute) {
    add({
      agent: 'openclaw-tray', kind: 'connection', host: 'windows-pc', status: 'warn',
      note: `8765=${trayListening ? trayRes.status : 'down'} route=${trayRoute}`,
    });
  } else {
    add({
      agent: 'openclaw-tray', kind: 'connection', host: 'windows-pc', status: 'fail',
      note: `8765 down (${trayRes.error ?? trayRes.status}); route missing`,
    });
  }

  const openClawGatewayStatus = openClawGatewayVerdict === 'ok' || openClawGatewayVerdict === 'fail'
    ? openClawGatewayVerdict
    : 'warn';
  const openClawGatewayNotes = {
    ok: 'Signed hosted OpenClaw Gateway health RPC passed.',
    fail: 'Signed hosted OpenClaw Gateway health RPC reported failure.',
    warn: 'Signed hosted OpenClaw Gateway health could not be verified.',
  };
  add({
    agent: 'openclaw-gateway', kind: 'connection', host: 'windows-pc', interval_min: 15,
    status: openClawGatewayStatus, note: openClawGatewayNotes[openClawGatewayStatus],
  });

  // 10. pc-monitor (:8752/health)
  const pcMonOk = pcMonRes.ok && pcMonRes.data?.ok === true;
  add({
    agent: 'pc-monitor', kind: 'connection', host: 'windows-pc',
    status: pcMonOk ? 'ok' : 'fail',
    note: pcMonOk ? '8752 healthy' : `8752 down (${pcMonRes.error ?? pcMonRes.status})`,
  });

  // 11. hermes (:8746 stdioWorkers["/hermes"])
  const hermesEval = evaluateStdioWorker(stdio['/hermes'], 'hub /hermes');
  if (hermesEval) {
    add({ agent: 'hermes', kind: 'connection', host: 'windows-pc', ...hermesEval });
  } else if (!hubOk) {
    add({ agent: 'hermes', kind: 'connection', host: 'windows-pc', status: 'fail', note: '8746 hub unreachable' });
  } else {
    skip('hermes', 'stdio worker idle (running:false)');
  }

  // 12. search-everywhere (:8746 /search route)
  const searchMounted = searchHubRes.ok && [200, 400, 401, 403, 405].includes(searchHubRes.status);
  add({
    agent: 'search-everywhere', kind: 'connection', host: 'windows-pc',
    status: searchMounted && hubOk ? 'ok' : (hubOk ? 'warn' : 'fail'),
    note: searchMounted ? `8746 /search responding (${searchHubRes.status})` : `8746 /search unavailable (${searchHubRes.error ?? searchHubRes.status})`,
  });

  // 13. pc-agent-browser (Estate_Auto_Heal agent-browser-state)
  const browserState = healLog?.connectors?.['agent-browser-state'];
  if (!healLog || healAgeMin === null || healAgeMin > 60 || !browserState) {
    add({ agent: 'pc-agent-browser', kind: 'connection', host: 'windows-pc', status: 'warn', note: 'agent-browser-state missing or stale' });
  } else {
    add({
      agent: 'pc-agent-browser', kind: 'connection', host: 'windows-pc',
      status: browserState === 'OK' ? 'ok' : 'fail',
      note: `estate-heal ${browserState} (${healAgeMin}m ago)`,
    });
  }

  // 14. local-chats (:8746 stdioWorkers["/local-chats"] — strictly honest on idle!)
  const localChatsEval = evaluateStdioWorker(stdio['/local-chats'], 'hub /local-chats');
  if (localChatsEval) {
    add({ agent: 'local-chats', kind: 'connection', host: 'windows-pc', ...localChatsEval });
  } else if (!hubOk) {
    add({ agent: 'local-chats', kind: 'connection', host: 'windows-pc', status: 'fail', note: '8746 hub unreachable' });
  } else {
    skip('local-chats', 'stdio worker idle (running:false)');
  }

  // 15. antigravity (Estate_MCP_Auth_Watch OAuth/refresh/static-drift freshness metadata)
  const authText = readTextSafe(paths.mcpAuthWatch, read);
  const authMtime = mtimeMsSafe(paths.mcpAuthWatch, stat);
  const authAgeH = authMtime !== null ? Math.max(0, Math.round((nowMs - authMtime) / 3600000)) : null;
  const authParsed = parseMcpAuthWatch(authText);
  const agyWatch = parseAntigravityAuthWatch(authText);
  if (!agyWatch) {
    skip('antigravity', 'no oauth metadata in mcp-auth-watch');
  } else if (agyWatch.legacy) {
    if (authAgeH !== null && authAgeH > 36) {
      add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'warn', interval_min: 720, note: `auth-watch stale (${authAgeH}h old)` });
    } else if (/^valid\b/i.test(agyWatch.summary)) {
      add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'ok', interval_min: 720, note: `oauth valid (watch ${authAgeH ?? '?'}h ago)` });
    } else if (/refresh\s*=\s*true/i.test(agyWatch.summary)) {
      add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'warn', interval_min: 720, note: `oauth expired with refresh (watch ${authAgeH ?? '?'}h ago)` });
    } else {
      add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'fail', interval_min: 720, note: `oauth expired no refresh (watch ${authAgeH ?? '?'}h ago)` });
    }
  } else if (agyWatch.status === 'fail') {
    add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'fail', interval_min: 720, note: `${agyWatch.summary} (watch ${authAgeH ?? '?'}h ago)` });
  } else if (authAgeH !== null && authAgeH > 36) {
    add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'warn', interval_min: 720, note: `auth-watch stale (${authAgeH}h old)` });
  } else if (agyWatch.status === 'warn') {
    add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'warn', interval_min: 720, note: `${agyWatch.summary} (watch ${authAgeH ?? '?'}h ago)` });
  } else {
    add({ agent: 'antigravity', kind: 'agent', host: 'windows-pc', status: 'ok', interval_min: 720, note: `oauth & static drift ok (watch ${authAgeH ?? '?'}h ago)` });
  }

  // 16. joshmail (STRICT HARD LINE: process/gateway metadata ONLY — zero mail text, zero WA Health labels!)
  if (exists(paths.traySupervisorDisabled)) {
    skip('joshmail', 'supervisor disabled flag set');
  } else {
    const pidRaw = readTextSafe(paths.traySupervisorPid, read);
    let pid = 0;
    if (pidRaw) {
      const trimmed = pidRaw.trim();
      if (trimmed.startsWith('{')) {
        try { pid = Number(JSON.parse(trimmed).pid ?? 0); } catch { pid = 0; }
      } else {
        pid = Number(trimmed.split(/\r?\n/)[0].trim());
      }
    }
    const alive = Number.isInteger(pid) && pid > 0 && pidAlive(pid);
    add({
      agent: 'joshmail', kind: 'agent', host: 'windows-pc',
      status: alive ? 'ok' : (pid > 0 ? 'fail' : 'warn'),
      note: alive ? 'gateway supervisor alive (metadata only)' : (pid > 0 ? 'gateway supervisor not running' : 'supervisor pid unavailable'),
    });
  }

  // --- host: paperclip-vm (direct read-only `/_watchdog`, fallback watch state without task-alert false fail) ---
  // 17. paperclip-cloud
  const pcWatch = parsePaperclipWatchdog(paperclipWatchdogRes, nowMs)
    ?? parsePaperclipWatchState(readTextSafe(paths.paperclipWatchState, read), nowMs);
  add({ agent: 'paperclip-cloud', kind: 'service', host: 'paperclip-vm', ...pcWatch });

  // --- host: cloud (strictly zero-spend read-only probes) ---
  // 18. sentry (from Estate_MCP_Auth_Watch)
  if (!authParsed.sentry) {
    skip('sentry', 'no sentry metadata in mcp-auth-watch');
  } else if (authAgeH !== null && authAgeH > 36) {
    add({ agent: 'sentry', kind: 'connection', host: 'cloud', status: 'warn', interval_min: 720, note: `auth-watch stale (${authAgeH}h old)` });
  } else if (/valid/i.test(authParsed.sentry) && /HTTP\s+200/i.test(authParsed.sentry)) {
    add({ agent: 'sentry', kind: 'connection', host: 'cloud', status: 'ok', interval_min: 720, note: `oauth valid http 200 (watch ${authAgeH ?? '?'}h ago)` });
  } else {
    add({ agent: 'sentry', kind: 'connection', host: 'cloud', status: 'warn', interval_min: 720, note: `oauth needs check (watch ${authAgeH ?? '?'}h ago)` });
  }

  // 19. google-drive (drive-store doctor --no-api metadata only, zero file names)
  const driveParsed = parseDriveDoctor(driveDoctorRes);
  add({ agent: 'google-drive', kind: 'connection', host: 'cloud', ...driveParsed });

  // 20. deepwiki (public unauth MCP endpoint)
  if (deepwikiRes.ok && [200, 405].includes(deepwikiRes.status)) {
    add({ agent: 'deepwiki', kind: 'connection', host: 'cloud', status: 'ok', note: `public mcp reachable (${deepwikiRes.status})` });
  } else if (deepwikiRes.ok && deepwikiRes.status >= 500) {
    add({ agent: 'deepwiki', kind: 'connection', host: 'cloud', status: 'fail', note: `http ${deepwikiRes.status}` });
  } else {
    add({ agent: 'deepwiki', kind: 'connection', host: 'cloud', status: 'warn', note: `unreachable (${deepwikiRes.error ?? deepwikiRes.status})` });
  }

  // 21. context7 (hub /context7 route + public mcp reachability)
  const c7Route = httpRoutes.includes('/context7');
  const c7Reach = context7Res.ok && [200, 405].includes(context7Res.status);
  if (c7Route && c7Reach) {
    add({ agent: 'context7', kind: 'connection', host: 'cloud', status: 'ok', note: `hub route + mcp reachable (${context7Res.status})` });
  } else if (c7Route || c7Reach) {
    add({ agent: 'context7', kind: 'connection', host: 'cloud', status: 'warn', note: `route=${c7Route} http=${context7Res.status || context7Res.error}` });
  } else {
    add({ agent: 'context7', kind: 'connection', host: 'cloud', status: 'fail', note: `route missing + http ${context7Res.error ?? context7Res.status}` });
  }

  // 22. tool-door (browser-route order 1 — edge health 200)
  // NOTE: Authenticated SaaS APIs (supermemory, railway, figma, todoist, cloudflare) are intentionally
  // NOT probed via unauthenticated HTTP 400/401/403 checks to avoid false greens ("Working" when auth is broken).
  if (edgeHealthRes.ok && edgeHealthRes.status === 200) {
    add({ agent: 'tool-door', kind: 'connection', host: 'cloud', status: 'ok', note: 'edge health 200; rung 1 route ready' });
  } else {
    add({ agent: 'tool-door', kind: 'connection', host: 'cloud', status: 'warn', note: `edge health ${edgeHealthRes.error ?? edgeHealthRes.status}` });
  }

  // 23. browser-use (wrapper status + hub worker ONLY — NEVER starts a billed session!)
  const buWrapperPresent = exists(paths.browserUseWrapper);
  const buEval = evaluateStdioWorker(stdio['/browser-use'], 'wrapper');
  if (!buWrapperPresent) {
    add({ agent: 'browser-use', kind: 'connection', host: 'cloud', status: 'warn', note: 'bu wrapper missing' });
  } else if (buEval) {
    add({ agent: 'browser-use', kind: 'connection', host: 'cloud', ...buEval });
  } else {
    skip('browser-use', 'wrapper present; stdio worker idle (no billed start)');
  }

  // 24. agentvault (runs on Josh's PC; bounded 5s check — warns cleanly if op.exe hangs; never touches Personal vault)
  const avEval = evaluateStdioWorker(stdio['/agentvault'], 'hub /agentvault');
  if (agentvaultExecRes?.timedOut) {
    add({ agent: 'agentvault', kind: 'connection', host: 'windows-pc', status: 'warn', note: 'op.exe timed out (>5s); vault hung' });
  } else if (avEval && avEval.status !== 'ok') {
    add({ agent: 'agentvault', kind: 'connection', host: 'windows-pc', ...avEval });
  } else if (agentvaultExecRes?.ok && avEval?.status === 'ok') {
    add({ agent: 'agentvault', kind: 'connection', host: 'windows-pc', status: 'ok', note: 'op cli version ok + hub worker running' });
  } else if (avEval?.status === 'ok') {
    add({ agent: 'agentvault', kind: 'connection', host: 'windows-pc', status: 'warn', note: 'hub worker running; op cli check failed' });
  } else {
    skip('agentvault', 'op cli not ready and worker idle');
  }

  // Safety cap check: guarantee well under D1 200-ID limit.
  const distinctIds = new Set(checkins.map((c) => c.agent));
  if (distinctIds.size >= MAX_CHECKIN_IDS) {
    throw new Error(`too many distinct check-in ids: ${distinctIds.size}`);
  }

  return { checkins, skipped };
}

/** Sends check-in bodies with bounded concurrency and an overall time budget. Returns per-id status without leaking tokens or bodies. */
export async function sendCheckins(url, checkins, token, fetchImpl = fetch, opts = {}) {
  if (!token) return { sent: 0, failed: checkins.length, error: 'token not set', results: [] };
  if (!isSendUrl(url)) return { sent: 0, failed: checkins.length, error: 'url must be https', results: [] };

  const concurrency = opts.concurrency ?? SEND_CONCURRENCY;
  const timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;
  const retries = opts.retries ?? 1;
  const backoffMs = opts.backoffMs ?? 1000;
  const overallBudgetMs = Number.isFinite(opts.overallBudgetMs) && opts.overallBudgetMs > 0
    ? opts.overallBudgetMs
    : SEND_OVERALL_BUDGET_MS;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const deadline = now() + overallBudgetMs;
  const results = new Array(checkins.length);
  let cursor = 0;

  async function worker() {
    while (cursor < checkins.length) {
      const idx = cursor++;
      const body = checkins[idx];
      const remaining = deadline - now();
      if (remaining <= 0) {
        results[idx] = { agent: body.agent, ok: false, status: 0, error: 'budget_exceeded' };
        continue;
      }
      const reqTimeoutMs = Math.max(1, Math.min(timeoutMs, remaining));
      const reqRetries = remaining > reqTimeoutMs + backoffMs ? retries : 0;
      const res = await sendBody(url, body, token, fetchImpl, {
        timeoutMs: reqTimeoutMs, retries: reqRetries, backoffMs, wait: opts.wait,
      });
      results[idx] = { agent: body.agent, ok: res.ok, status: res.status, ...(res.error ? { error: res.error } : {}) };
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, checkins.length) }, () => worker()));
  const sent = results.filter((r) => r.ok).length;
  const failed = results.length - sent;
  return { sent, failed, results };
}

export function parseArgs(argv) {
  const o = { send: false, url: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.send = false;
    else if (a === '--send') o.send = true;
    else if (a === '--url') {
      o.url = argv[++i];
      if (!o.url) throw new Error('--url needs a value');
    } else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

export async function main(argv, {
  env = process.env, deps = {}, fetchImpl = fetch, out = (s) => console.log(s), err = (s) => console.error(s),
  tokenReader = readToken,
} = {}) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    err(`pc-estate-checkins: ${e.message}\nUsage: node pc-estate-checkins.mjs [--dry-run | --send] [--url https://...]`);
    return 2;
  }

  const { checkins, skipped } = await gatherEstateCheckins({ ...deps, fetchImpl, env });
  if (!o.send) {
    out(JSON.stringify({ count: checkins.length, skipped: skipped.length, checkins, skippedItems: skipped }, null, 2));
    err(`pc-estate-checkins: dry run, ${checkins.length} check-ins prepared, ${skipped.length} skipped (use --send to post)`);
    return 0;
  }

  const token = await tokenReader(env, deps);
  const url = o.url ?? env.EDGE_HUB_CHECKIN_URL ?? DEFAULT_URL;
  const res = await sendCheckins(url, checkins, token, fetchImpl);
  if (res.error) {
    err(`pc-estate-checkins: send FAILED (${res.error})`);
    return 3;
  }
  const failIds = res.results.filter((r) => !r.ok).map((r) => `${r.agent}:${r.status || r.error}`);
  err(`pc-estate-checkins: sent=${res.sent}/${checkins.length} failed=${res.failed} skipped=${skipped.length}${failIds.length ? ` fails=[${failIds.join(',')}]` : ''}`);
  return res.failed === 0 ? 0 : 3;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
