#!/usr/bin/env node
// First-time sidecar upgrade preflight (B6 J2, JOSA-925). Read-only.
//
// The 14 Dec lease sidecar has no /worker-leases/drain-readiness, so the runbook drain check cannot run
// before the first upgrade to a sidecar that has it. This script is the bootstrap substitute. It never
// changes the board, the sidecar or any file outside a private temporary directory, and never prints a key.
//
// Checks (all must pass, at two observations at least --recheck-sec apart):
//   env     the sidecar env file has what the NEW sidecar needs to start (state file path, strong automation
//           key, strong worker token or per-agent keys). Names only are reported.
//   state   a private COPY of the saved lease state (and its run ledger, if any) loads in the NEW LeaseStore.
//   legacy  the running (old) sidecar's authenticated /worker-leases/status reports no active leases.
//   board   the board lists no non-terminal heartbeat run on any seat (the old sidecar keeps remote runs only
//           in memory, so the board is the only durable view of them).
//
// Usage (on the VM, as root, from the reviewed checkout):
//   node vm/worker/sidecar-upgrade-preflight.mjs --env-file <sidecar env file> \
//     [--state-file <path>] [--legacy-status-url http://127.0.0.1:3102/worker-leases/status] \
//     [--board-url http://127.0.0.1:3101] [--company-id <uuid>] [--recheck-sec 60] [--run-limit 500] [--out report.json]
// Keys: PAPERCLIP_WORKER_TOKEN and PAPERCLIP_API_KEY from the environment, else PAPERCLIP_WORKER_TOKEN and
// PAPERCLIP_AUTOMATION_KEY from the env file. Exit 0 = PASS, 1 = FAIL, 2 = bad input.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

class InputError extends Error {}

const TERMINAL = new Set(['succeeded', 'success', 'completed', 'complete', 'done', 'failed', 'cancelled',
  'canceled', 'timed_out', 'timeout', 'error', 'errored', 'skipped', 'lost']);
const LEDGER_SUFFIXES = ['.runs.sqlite', '.runs.sqlite-journal', '.runs.sqlite-wal', '.runs.sqlite-shm'];
const MIN_SECRET = 24;
const PLACEHOLDERS = new Set(['changeme', 'change-me', 'replace-me', 'replace_me', 'placeholder', 'todo', 'xxx', 'secret']);

export function parseArgs(argv) {
  const f = { recheckSec: 60, runLimit: 500, legacyStatusUrl: 'http://127.0.0.1:3102/worker-leases/status',
    boardUrl: 'http://127.0.0.1:3101' };
  const valued = { 'env-file': 'envFile', 'state-file': 'stateFile', 'legacy-status-url': 'legacyStatusUrl',
    'board-url': 'boardUrl', 'company-id': 'companyId', 'recheck-sec': 'recheckSec', 'run-limit': 'runLimit', out: 'out' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const k = a.startsWith('--') ? valued[a.slice(2)] : undefined;
    if (!k) throw new InputError(`unknown argument: ${a}`);
    const v = argv[++i];
    if (v === undefined || v === '') throw new InputError(`${a} needs a value`);
    f[k] = v;
  }
  if (!f.envFile) throw new InputError('--env-file is required');
  f.recheckSec = Number(f.recheckSec);
  f.runLimit = Number(f.runLimit);
  if (!Number.isFinite(f.recheckSec) || f.recheckSec < 0) throw new InputError('--recheck-sec must be >= 0');
  if (!Number.isInteger(f.runLimit) || f.runLimit < 1) throw new InputError('--run-limit must be a positive integer');
  return f;
}

export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

const weak = (v) => { const s = String(v ?? '').trim(); return !s || s.length < MIN_SECRET || PLACEHOLDERS.has(s.toLowerCase()); };

// Mirrors the new sidecar's start-up refusals (paperclip-lease-sidecar.mjs main block). Names only.
export function checkEnv(env) {
  const problems = [];
  if (!String(env.PAPERCLIP_SIDECAR_STATE_FILE ?? '').trim()) problems.push('PAPERCLIP_SIDECAR_STATE_FILE missing');
  if (weak(env.PAPERCLIP_AUTOMATION_KEY)) problems.push('PAPERCLIP_AUTOMATION_KEY missing or weak');
  if (env.PAPERCLIP_WORKER_TOKEN_DISABLED === '1') {
    const keysFile = env.PAPERCLIP_WORKER_KEYS_FILE || '/etc/paperclip/worker-keys.json';
    if (!existsSync(keysFile)) problems.push('PAPERCLIP_WORKER_TOKEN_DISABLED=1 but worker keys file absent');
  } else if (weak(env.PAPERCLIP_WORKER_TOKEN)) {
    problems.push('PAPERCLIP_WORKER_TOKEN missing or weak');
  }
  return { ok: problems.length === 0, problems };
}

// Loads a private copy, so the new LeaseStore cannot touch the live state or create a ledger beside it.
export async function checkStateCompat(stateFile, loadStore) {
  if (!stateFile) return { ok: false, reason: 'no state file path' };
  if (!existsSync(stateFile)) return { ok: true, reason: 'no saved state (fresh start)', activeLeases: 0 };
  const dir = mkdtempSync(path.join(tmpdir(), 'sidecar-preflight-'));
  try {
    const copy = path.join(dir, path.basename(stateFile));
    copyFileSync(stateFile, copy);
    for (const s of LEDGER_SUFFIXES) {
      const src = stateFile.replace(/\.runs\.sqlite$/, '') + s;
      if (existsSync(src)) copyFileSync(src, copy + s);
    }
    const Store = loadStore ? await loadStore() : (await import('../services/paperclip-lease-sidecar.mjs')).LeaseStore;
    const store = new Store(copy);
    const active = Object.keys(store.state.activeLeases || {}).length;
    const holds = Object.keys(store.state.legacyClaimHolds || {}).length;
    try { store.runLedger?.db?.close?.(); } catch { /* closing a copy */ }
    return { ok: active === 0 && holds === 0, activeLeases: active, legacyClaimHolds: holds,
      reason: active || holds ? 'saved state still holds leases or claim holds' : 'loads in the new sidecar' };
  } catch (err) {
    return { ok: false, reason: `new sidecar refuses the saved state: ${String(err?.message || err).slice(0, 160)}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function getJson(url, token, fetchImpl) {
  const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(10000) });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

export async function checkLegacy(url, token, fetchImpl = fetch) {
  if (!token) return { ok: false, reason: 'no worker token' };
  try {
    const { status, json } = await getJson(url, token, fetchImpl);
    if (status !== 200 || json?.ok !== true || !Array.isArray(json.activeLeases)) {
      return { ok: false, reason: `legacy status HTTP ${status}` };
    }
    return { ok: json.activeLeases.length === 0, activeLeases: json.activeLeases.length,
      reason: json.activeLeases.length ? 'old sidecar holds active leases' : 'no active leases' };
  } catch (err) {
    return { ok: false, reason: `legacy status unreachable: ${err?.name || 'error'}` };
  }
}

export async function checkBoard(boardUrl, companyId, apiKey, runLimit, fetchImpl = fetch) {
  if (!apiKey) return { ok: false, reason: 'no board key' };
  if (!companyId) return { ok: false, reason: 'no company id' };
  const url = `${boardUrl.replace(/\/$/, '')}/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?limit=${runLimit}`;
  try {
    const { status, json } = await getJson(url, apiKey, fetchImpl);
    const runs = Array.isArray(json) ? json : (json?.runs ?? json?.items ?? json?.data);
    if (status !== 200 || !Array.isArray(runs)) return { ok: false, reason: `board runs HTTP ${status}` };
    // A full page may hide older non-terminal runs, so it cannot prove an empty queue.
    if (runs.length >= runLimit) return { ok: false, reason: `run feed truncated at ${runLimit}; raise --run-limit` };
    const byStatus = {};
    const activeByAgent = {};
    let active = 0;
    for (const r of runs) {
      const s = String(r?.status ?? 'unknown').toLowerCase();
      byStatus[s] = (byStatus[s] || 0) + 1;
      if (!TERMINAL.has(s)) { active++; const a = String(r?.agentId ?? 'unknown'); activeByAgent[a] = (activeByAgent[a] || 0) + 1; }
    }
    return { ok: active === 0, active, byStatus, activeByAgent, scanned: runs.length,
      reason: active ? 'board has non-terminal runs' : 'no non-terminal runs' };
  } catch (err) {
    return { ok: false, reason: `board unreachable: ${err?.name || 'error'}` };
  }
}

export async function observe(f, env, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const workerToken = deps.processEnv?.PAPERCLIP_WORKER_TOKEN || env.PAPERCLIP_WORKER_TOKEN;
  const boardKey = deps.processEnv?.PAPERCLIP_API_KEY || env.PAPERCLIP_AUTOMATION_KEY;
  const companyId = f.companyId || env.PAPERCLIP_COMPANY_ID;
  const [legacy, board] = await Promise.all([
    checkLegacy(f.legacyStatusUrl, workerToken, fetchImpl),
    checkBoard(f.boardUrl, companyId, boardKey, f.runLimit, fetchImpl),
  ]);
  return { at: new Date((deps.now ?? Date.now)()).toISOString(), legacy, board, ok: legacy.ok && board.ok };
}

export async function runPreflight(f, deps = {}) {
  const env = parseEnvFile(deps.envText ?? readFileSync(f.envFile, 'utf8'));
  const envCheck = checkEnv(env);
  const stateFile = f.stateFile || env.PAPERCLIP_SIDECAR_STATE_FILE;
  const state = await checkStateCompat(stateFile, deps.loadStore);
  const first = await observe(f, env, deps);
  let second = null;
  if (first.ok) {
    await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(f.recheckSec * 1000);
    second = await observe(f, env, deps);
  }
  const ok = envCheck.ok && state.ok && first.ok && Boolean(second?.ok);
  return { ok, env: envCheck, state, observations: second ? [first, second] : [first] };
}

export function proofLine(report) {
  const last = report.observations.at(-1);
  return `[PROOF] sidecar-upgrade-preflight ${report.ok ? 'PASS' : 'FAIL'}: env=${report.env.ok ? 'ok' : 'fail'} ` +
    `state=${report.state.ok ? 'ok' : 'fail'} legacyActiveLeases=${last.legacy.activeLeases ?? 'n/a'} ` +
    `boardActiveRuns=${last.board.active ?? 'n/a'} observations=${report.observations.length}`;
}

async function main() {
  let f;
  try { f = parseArgs(process.argv.slice(2)); } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const report = await runPreflight(f, { processEnv: process.env });
  const text = JSON.stringify(report, null, 2);
  if (f.out) writeFileSync(f.out, text + '\n', { mode: 0o600 });
  console.log(text);
  console.log(proofLine(report));
  process.exit(report.ok ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
