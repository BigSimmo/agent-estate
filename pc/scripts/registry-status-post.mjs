#!/usr/bin/env node
// F6: post the compact registry status view to the edge hub.
// Node only, no extra dependencies. Windows first; tests run on Windows and Ubuntu.
//
//   node pc/scripts/registry-status-post.mjs           # dry run (default): build the view, print the body, send nothing
//   node pc/scripts/registry-status-post.mjs --apply   # POST to /api/registry-status
//
// Dry run reads `python registry/build.py status` from stdout and leaves the checkout unchanged.
// --apply writes registry/views/status.json, then POSTs generatedAt, counts and items
// (the hub contract in edge-platform src/registryStatus.ts) plus extra keys the hub ignores: repoCommit and an
// ok/warn/fail summary. It also sends `jobs`: each scheduled task's name, last run and result, for the hub's job list.
// Default URL is the edge host, not hub.joshsimpson.me.
//
// Token: env EDGE_HUB_TOKEN, else the first line of EDGE_HUB_TOKEN_FILE (same as pc-health-metrics.mjs), else the
// existing Windows Credential Manager entry HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN. Never printed.
// Stops on an active ESTOP marker (owner-released markers pass; expiry does not clear the stop).
// Hub timeout 10 s, one retry of transient failures only. Unreachable hub: exit 3, no stack dump.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCRIPT_VERSION = '1.1.0';
export const DEFAULT_URL = 'https://edge.joshsimpson.me/api/registry-status';
export const CRED_TARGET = 'HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN';
export const TIMEOUT_MS = 10_000;
export const MAX_BODY_BYTES = 256 * 1024;
export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_HUB = 3;
export const EXIT_ESTOP = 4;
export const EXIT_BUILD = 5;
export const EXIT_TOKEN = 6;

export const MAX_JOBS = 600;

const TRANSIENT_FETCH_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
  'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
]);

const COUNT_KEYS = ['total', 'expiring30', 'expiring14', 'expired', 'retired', 'stale'];
const OPTIONAL_COUNT_KEYS = ['renewOverdue', 'renewDue14', 'renewDue30'];
const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,99}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..');

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

export function defaultPython(platform = process.platform) {
  return platform === 'win32' ? 'python' : 'python3';
}

/** ESTOP path: HERMES_ESTOP_PATH, else <LOCALAPPDATA>/hermes/ESTOP. LOCALAPPDATA can be overridden for tests. */
export function estopPath(env = process.env) {
  const override = String(env.HERMES_ESTOP_PATH ?? '').trim();
  if (override) return override;
  const local = String(env.LOCALAPPDATA ?? '').trim();
  if (local) return join(local, 'hermes', 'ESTOP');
  if (process.platform === 'win32') return join(String(env.USERPROFILE ?? ''), 'AppData', 'Local', 'hermes', 'ESTOP');
  return join(String(env.HOME ?? ''), '.local', 'share', 'hermes', 'ESTOP');
}

function ownerReleased(text) {
  try {
    const obj = JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const v = obj.active;
    if (v === false || v === 0) return true;
    if (typeof v === 'string' && ['false', 'no', 'n', '0', 'off', 'inactive', 'released'].includes(v.trim().toLowerCase())) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Marker lifecycle reconciled with ai-rules estopStatus, except expiry:
 * missing file (ENOENT) is clear; lookup/read failures fail closed; owner `active: false` is released;
 * any other present marker stays stopped, including an expired timestamp. This poster does not clear a stop on expiry.
 */
export function estopActive(env = process.env, {
  lstat = lstatSync, read = readFileSync,
} = {}) {
  const path = estopPath(env);
  try {
    lstat(path);
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
  let text;
  try {
    text = String(read(path, 'utf8'));
  } catch {
    return true;
  }
  return !ownerReleased(text);
}

function readTokenFile(path, read = readFileSync) {
  try { return String(read(path, 'utf8')).split(/\r?\n/)[0].trim(); } catch { return ''; }
}

/** Windows Credential Manager read. Stdout of the helper is the value; this function never logs it. */
export function readCredManToken({
  platform = process.platform, run = defaultCredManRun, target = CRED_TARGET,
} = {}) {
  if (platform !== 'win32') return '';
  try {
    const out = run(target);
    return String(out ?? '').trim();
  } catch {
    return '';
  }
}

function defaultCredManRun(target) {
  // Target name only on the command line. The secret is written to stdout of this child and captured here.
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -Namespace EstateCred -Name Native -MemberDefinition @"',
    '[DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredRead(string target, int type, int flags, out IntPtr cred);',
    '[DllImport("advapi32.dll")] public static extern void CredFree(IntPtr cred);',
    '[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL {',
    '  public int Flags; public int Type; public string TargetName; public string Comment;',
    '  public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;',
    '  public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;',
    '  public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;',
    '}',
    '"@',
    `$target = ${JSON.stringify(target)}`,
    '$ptr = [IntPtr]::Zero',
    'if (-not [EstateCred.Native]::CredRead($target, 1, 0, [ref]$ptr)) { exit 2 }',
    'try {',
    '  $cred = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][EstateCred.Native+CREDENTIAL])',
    '  if ($cred.CredentialBlobSize -le 0 -or $cred.CredentialBlob -eq [IntPtr]::Zero) { exit 3 }',
    '  $bytes = New-Object byte[] $cred.CredentialBlobSize',
    '  [Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $bytes, 0, $bytes.Length)',
    '  $utf16 = ($bytes.Length -ge 2 -and ($bytes.Length % 2) -eq 0 -and $bytes[1] -eq 0)',
    '  $val = $(if ($utf16) { [Text.Encoding]::Unicode.GetString($bytes) } else { [Text.Encoding]::UTF8.GetString($bytes) }).Trim()',
    '  if ([string]::IsNullOrWhiteSpace($val)) { exit 4 }',
    '  [Console]::Out.Write($val)',
    '} finally { [EstateCred.Native]::CredFree($ptr) }',
  ].join('\n');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Token lookup, never logged:
 * 1. EDGE_HUB_TOKEN
 * 2. first line of EDGE_HUB_TOKEN_FILE
 * 3. Windows Credential Manager HermesSecrets/CLOUDFLARE_EDGE_HUB_TOKEN
 * Same env/file pattern as pc-health-metrics.mjs, plus the existing CredMan entry for the scheduled task.
 */
export function readToken(env = process.env, {
  read = readFileSync, platform = process.platform, credMan = readCredManToken,
} = {}) {
  const direct = String(env.EDGE_HUB_TOKEN ?? '').trim();
  if (direct) return direct;
  if (env.EDGE_HUB_TOKEN_FILE) {
    const fromFile = readTokenFile(env.EDGE_HUB_TOKEN_FILE, read);
    if (fromFile) return fromFile;
  }
  return credMan({ platform });
}

/** Live POSTs may attach the bearer only to the approved edge route. Tests inject fetch instead of pointing elsewhere. */
export const isApprovedPostUrl = (u) => u === DEFAULT_URL;

function dateOrNull(v) {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string' || !DATE_RE.test(v) || !Number.isFinite(Date.parse(`${v}T00:00:00Z`))) return undefined;
  return v;
}

function daysBetween(fromYmd, toYmd) {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / 86400000);
}

/** Per listed item: fail if expired, warn if stale or expiring within 14 days, otherwise ok. */
export function summariseItems(items, asOf) {
  const summary = { ok: 0, warn: 0, fail: 0 };
  for (const item of items) {
    const expires = item?.expiresOn ?? null;
    if (typeof expires === 'string' && DATE_RE.test(expires) && expires < asOf) { summary.fail += 1; continue; }
    const remaining = typeof expires === 'string' && DATE_RE.test(expires) ? daysBetween(asOf, expires) : null;
    if (item?.stale === true || (remaining !== null && remaining >= 0 && remaining <= 14)) { summary.warn += 1; continue; }
    summary.ok += 1;
  }
  return summary;
}

function compactItem(raw) {
  if (!isObj(raw)) throw new Error('invalid_item');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) throw new Error('invalid_item_id');
  if (typeof raw.kind !== 'string') throw new Error('invalid_item');
  if (typeof raw.owner !== 'string' && raw.owner !== null && raw.owner !== undefined) throw new Error('invalid_item');
  if (typeof raw.expectedVersion !== 'string' && raw.expectedVersion !== null && raw.expectedVersion !== undefined) {
    throw new Error('invalid_item');
  }
  const expiresOn = dateOrNull(raw.expiresOn);
  const checkedOn = dateOrNull(raw.checkedOn);
  if (expiresOn === undefined || checkedOn === undefined) throw new Error('invalid_item_date');
  if (typeof raw.stale !== 'boolean') throw new Error('invalid_item_stale');
  return {
    id: raw.id,
    kind: raw.kind,
    owner: raw.owner ?? null,
    expectedVersion: raw.expectedVersion ?? null,
    expiresOn,
    checkedOn,
    stale: raw.stale,
  };
}

const CODE_RUNNING = new Set([0x41301, 0x41325, 0x8004131f]); // running, queued, already running
const CODE_NEVER = 0x41303;

/** One scheduler row to the hub's shape. Names, times and results only: never a path, argument or message. */
export function jobRow(raw) {
  if (!isObj(raw) || typeof raw.n !== 'string' || !raw.n.trim() || raw.n.length > 200 || typeof raw.c !== 'number') return null;
  const code = raw.c >>> 0;
  const at = typeof raw.l === 'string' ? Date.parse(raw.l) : NaN;
  const ran = Number.isFinite(at) && at > Date.parse('2001-01-01T00:00:00Z'); // Task Scheduler gives 1899 or 1999 for "never"
  const result = raw.s === 4 || CODE_RUNNING.has(code) ? 'running' : code === CODE_NEVER || !ran ? 'never' : code === 0 ? 'ok' : 'failed';
  return { task: raw.n, last: ran ? new Date(at).toISOString() : null, result, off: raw.e === false };
}

/** Every scheduled task outside Windows' own folder. Reads only. Any fault gives null, and the registry still posts. */
export function readJobs({ platform = process.platform, run = runFile } = {}) {
  if (platform !== 'win32') return null;
  const script = [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$svc = New-Object -ComObject Schedule.Service',
    '$svc.Connect()',
    '$rows = New-Object Collections.ArrayList',
    'function Walk($folder) {',
    '  foreach ($t in $folder.GetTasks(1)) {',
    '    [void]$rows.Add(@{ n = [string]$t.Name; l = $t.LastRunTime.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ"); c = [int64]$t.LastTaskResult; s = [int]$t.State; e = [bool]$t.Enabled })',
    '  }',
    '  foreach ($f in $folder.GetFolders(0)) { if ($f.Path -ne \'\\Microsoft\') { Walk $f } }',
    '}',
    'Walk $svc.GetFolder(\'\\\')',
    'ConvertTo-Json -InputObject @($rows) -Compress',
  ].join('\n');
  const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 60000 });
  if (!r.ok) return null;
  try {
    const rows = JSON.parse(String(r.stdout).replace(/^\uFEFF/, ''));
    if (!Array.isArray(rows)) return null;
    const jobs = rows.map(jobRow).filter(Boolean);
    return jobs.length && jobs.length <= MAX_JOBS ? jobs : null;
  } catch { return null; }
}

/** Adds the job list only when the whole body still fits the hub's limit. */
export function withJobs(body, jobs) {
  if (!Array.isArray(jobs) || !jobs.length) return body;
  const next = { ...body, jobs };
  return Buffer.byteLength(JSON.stringify(next), 'utf8') > MAX_BODY_BYTES ? body : next;
}

/** Hub-shaped body: required status.json fields plus extra keys the hub ignores. */
export function buildPayload(view, { repoCommit = null } = {}) {
  if (!isObj(view)) throw new Error('invalid_status_view');
  const generatedAt = view.generatedAt;
  if (typeof generatedAt !== 'string' || !(DATE_RE.test(generatedAt) || /^\d{4}-\d{2}-\d{2}T/.test(generatedAt))) {
    throw new Error('invalid_generatedAt');
  }
  if (!isObj(view.counts)) throw new Error('invalid_counts');
  const counts = {};
  for (const k of COUNT_KEYS) {
    const n = view.counts[k];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error(`invalid_counts_${k}`);
    counts[k] = n;
  }
  for (const k of OPTIONAL_COUNT_KEYS) {
    if (!Object.hasOwn(view.counts, k) || view.counts[k] === undefined) continue;
    const n = view.counts[k];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error(`invalid_counts_${k}`);
    counts[k] = n;
  }
  if (!Array.isArray(view.items)) throw new Error('invalid_items');
  const items = view.items.map(compactItem);
  const asOf = DATE_RE.test(generatedAt) ? generatedAt : generatedAt.slice(0, 10);
  const summary = summariseItems(items, asOf);
  const body = {
    generatedAt,
    counts,
    items,
    repoCommit: repoCommit && /^[0-9a-f]{7,40}$/i.test(repoCommit) ? repoCommit : null,
    summary,
    source: 'agent-estate',
    scriptVersion: SCRIPT_VERSION,
  };
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_BODY_BYTES) throw new Error('body_too_large');
  return body;
}

/** Local stand-in for edge-platform validateRegistryStatus required fields (extra top-level keys allowed). */
export function assertHubContract(body) {
  if (!isObj(body)) throw new Error('invalid_body');
  let rawAt = body.generatedAt;
  if (typeof rawAt === 'string' && DATE_RE.test(rawAt)) rawAt = `${rawAt}T00:00:00Z`;
  if (typeof rawAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(rawAt) || !Number.isFinite(Date.parse(rawAt))) {
    throw new Error('invalid_generatedAt');
  }
  if (!isObj(body.counts)) throw new Error('invalid_counts');
  for (const k of COUNT_KEYS) {
    const n = body.counts[k];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error(`invalid_counts_${k}`);
  }
  for (const k of OPTIONAL_COUNT_KEYS) {
    if (!Object.hasOwn(body.counts, k) || body.counts[k] === undefined) continue;
    const n = body.counts[k];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) throw new Error(`invalid_counts_${k}`);
  }
  if (!Array.isArray(body.items) || body.items.length > 5000) throw new Error('invalid_items');
  for (const raw of body.items) compactItem(raw);
  return true;
}

export function parseArgs(argv) {
  const o = { apply: false, url: null, repo: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.apply = false;
    else if (a === '--apply') o.apply = true;
    else if (a === '--url' || a === '--repo') {
      o[a.slice(2)] = argv[++i];
      if (!o[a.slice(2)]) throw new Error(`${a} needs a value`);
    } else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

export function redact(text, secrets) {
  return secrets.filter(Boolean).reduce((t, s) => t.split(s).join('<redacted>'), String(text ?? ''));
}

function runFile(cmd, args, { cwd, timeoutMs = 60000 } = {}) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout), stderr: '' };
  } catch (err) {
    return { ok: false, stdout: typeof err?.stdout === 'string' ? err.stdout : '', stderr: 'command failed' };
  }
}

export function defaultBuildStatus({ repoRoot, python, run = runFile, writeView = true } = {}) {
  const script = join(repoRoot, 'registry', 'build.py');
  const output = join(repoRoot, 'registry', 'views', 'status.json');
  const py = python ?? defaultPython();
  const args = writeView ? ['-B', script, 'status', '--output', output] : ['-B', script, 'status'];
  let r = run(py, args, { cwd: repoRoot, timeoutMs: 60000 });
  if (!r.ok) {
    const alt = py === 'python' ? 'python3' : 'python';
    r = run(alt, args, { cwd: repoRoot, timeoutMs: 60000 });
    if (!r.ok) throw new Error('registry status build failed');
  }
  if (writeView) return JSON.parse(readFileSync(output, 'utf8'));
  return JSON.parse(r.stdout);
}

export function isTransientFailure(res) {
  if (!res || res.ok) return false;
  if (res.status === 0) return res.transient === true;
  return res.status === 408 || res.status === 429 || (res.status >= 500 && res.status < 600);
}

export function defaultRepoCommit({ repoRoot, run = runFile } = {}) {
  const r = run('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { timeoutMs: 10000 });
  const sha = String(r.stdout ?? '').trim();
  return r.ok && /^[0-9a-f]{40}$/i.test(sha) ? sha.toLowerCase() : null;
}

async function postOnce(url, body, token, fetchImpl, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: ac.signal,
      headers: { 'content-type': 'application/json', authorization: ['Bearer', token].join(' ') },
      body: JSON.stringify(body),
    });
    // A response already has an authoritative HTTP status even if its body cannot be discarded.
    try { await r.body?.cancel?.(); } catch { /* preserve HTTP status */ }
    return { ok: r.ok, status: r.status };
  } catch (err) {
    if (ac.signal.aborted) return { ok: false, status: 0, error: 'timeout', transient: true };
    const transient = TRANSIENT_FETCH_CODES.has(err?.cause?.code ?? err?.code);
    return { ok: false, status: 0, error: transient ? 'connection failed' : 'request failed', transient };
  } finally {
    clearTimeout(timer);
  }
}

/** POST with a 10 s timeout and one retry. Token and response body are never returned. */
export async function sendBody(url, body, token, {
  fetchImpl = fetch, timeoutMs = TIMEOUT_MS, beforeAttempt = () => false,
} = {}) {
  if (!token) return { ok: false, status: 0, error: 'token not set', attempts: 0 };
  if (!isApprovedPostUrl(url)) return { ok: false, status: 0, error: 'url is not the approved registry-status route', attempts: 0 };
  let last = { ok: false, status: 0, error: 'not_attempted' };
  for (let attempts = 1; attempts <= 2; attempts += 1) {
    if (beforeAttempt()) return { ok: false, status: 0, error: 'estop', attempts: attempts - 1, estop: true };
    last = await postOnce(url, body, token, fetchImpl, timeoutMs);
    if (last.ok) return { ...last, attempts };
    if (!isTransientFailure(last)) return { ...last, attempts };
  }
  return { ...last, attempts: 2 };
}

export async function main(argv, io = {}) {
  const {
    env = process.env,
    fetchImpl = fetch,
    out = (s) => console.log(s),
    err = (s) => console.error(s),
    read = readFileSync,
    lstat = lstatSync,
    credMan = readCredManToken,
    buildStatus = defaultBuildStatus,
    repoCommit = defaultRepoCommit,
    jobs = readJobs,
    timeoutMs = TIMEOUT_MS,
    python,
  } = io;

  const secrets = [];
  const say = (fn, msg) => fn(redact(msg, secrets));

  let o;
  try { o = parseArgs(argv); } catch (e) {
    say(err, `registry-status-post: ${e.message}`);
    say(err, 'Usage: node registry-status-post.mjs [--dry-run | --apply] [--url https://...] [--repo path]');
    return EXIT_USAGE;
  }

  const stop = () => estopActive(env, { lstat, read });
  if (stop()) {
    say(err, 'registry-status-post: ESTOP is active, nothing built or sent');
    return EXIT_ESTOP;
  }

  const repoRoot = resolve(o.repo ?? env.REGISTRY_STATUS_REPO ?? DEFAULT_REPO_ROOT);
  let view;
  try {
    view = await buildStatus({
      repoRoot, python: python ?? env.REGISTRY_STATUS_PYTHON ?? defaultPython(), writeView: o.apply,
    });
  } catch {
    say(err, 'registry-status-post: registry status build failed');
    return EXIT_BUILD;
  }

  let body;
  try {
    const commit = await repoCommit({ repoRoot });
    body = buildPayload(view, { repoCommit: commit });
    assertHubContract(body);
  } catch {
    say(err, 'registry-status-post: status view is not valid for the hub');
    return EXIT_BUILD;
  }

  let jobList = null;
  try { jobList = await jobs(); } catch { /* optional */ }
  body = withJobs(body, jobList);
  if (!body.jobs) say(err, 'registry-status-post: scheduled jobs not read, sending the registry view only');

  if (!o.apply) {
    out(JSON.stringify(body, null, 2));
    say(err, 'registry-status-post: dry run, nothing sent (use --apply to post)');
    return EXIT_OK;
  }

  if (stop()) {
    say(err, 'registry-status-post: ESTOP is active, nothing sent');
    return EXIT_ESTOP;
  }

  const url = o.url ?? env.EDGE_HUB_REGISTRY_STATUS_URL ?? DEFAULT_URL;
  if (!isApprovedPostUrl(url)) {
    say(err, 'registry-status-post: refusing to attach the bearer to a non-approved URL');
    return EXIT_USAGE;
  }

  const token = readToken(env, { read, credMan });
  if (token) secrets.push(token);
  const res = await sendBody(url, body, token, {
    fetchImpl, timeoutMs, beforeAttempt: stop,
  });
  if (!token) {
    say(err, 'registry-status-post: token not set');
    return EXIT_TOKEN;
  }
  if (res.estop) {
    const reached = res.attempts > 0 ? 'first POST may already have reached the hub' : 'nothing sent';
    say(err, `registry-status-post: ESTOP is active, retry skipped (${reached})`);
    return EXIT_ESTOP;
  }
  if (!res.ok) {
    say(err, `registry-status-post: hub unreachable or refused (status ${res.status}${res.error ? `, ${res.error}` : ''}, attempts ${res.attempts})`);
    return EXIT_HUB;
  }
  say(err, `registry-status-post: posted (status ${res.status})`);
  return EXIT_OK;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    console.error('registry-status-post: failed');
    process.exitCode = 1;
  });
}
