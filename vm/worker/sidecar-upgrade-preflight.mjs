#!/usr/bin/env node
// First-time sidecar upgrade preflight (B6 J2, JOSA-925). Read-only.
//
// The 14 Dec lease sidecar has no /worker-leases/drain-readiness, so the runbook drain check cannot run
// before the first upgrade to a sidecar that has it. This script is the bootstrap substitute. It never
// writes to the board or to any file outside a private temporary directory, and never prints a key. One
// caveat: on the old sidecar, GET /worker-leases/status runs its boot reconciliation, which may rebuild
// in-memory leases from the board (normally already done at its first poll). It is only a check, not a hold:
// the runbook requires a proved hold to be in place first.
//
// Checks (all must pass, at two observations at least --recheck-sec apart):
//   env     the sidecar env file has what the NEW sidecar needs to start (state file path, strong automation
//           key, strong worker token or loadable per-agent keys). Names only are reported.
//   state   the NEW sidecar module imports (from --services-dir, default the checkout) and its LeaseStore loads
//           a private COPY of the saved lease state and any run ledger (or an empty temp path if none).
//   legacy  the running (old) sidecar's authenticated /worker-leases/status reports no active leases.
//   board   the board lists no non-terminal heartbeat run for any agent, queried per agent (the old sidecar keeps
//           remote runs only in memory, so the board is the only durable view of them).
//
// Usage (on the VM, as root, from the reviewed checkout):
//   node vm/worker/sidecar-upgrade-preflight.mjs --env-file <sidecar env file> \
//     [--state-file <path>] [--legacy-status-url http://127.0.0.1:3102/worker-leases/status] \
//     [--board-url http://127.0.0.1:3101] [--company-id <uuid>] [--services-dir /opt/paperclip/services]
//     [--recheck-sec 60] [--run-limit 200] [--out report.json]
// URLs must be loopback (keys are sent as bearer tokens).
// Keys: PAPERCLIP_WORKER_TOKEN and PAPERCLIP_API_KEY from the environment, else PAPERCLIP_WORKER_TOKEN and
// PAPERCLIP_AUTOMATION_KEY from the env file. Exit 0 = PASS, 1 = FAIL, 2 = bad input.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

class InputError extends Error {}

// Exactly Paperclip's terminal list (server/src/services/issues.ts, mirrored in paperclip-sweeper.mjs).
// Any other status counts as not finished.
const TERMINAL = new Set(['succeeded', 'completed', 'interrupted', 'failed', 'cancelled', 'canceled', 'timed_out']);
const LEDGER_SUFFIXES = ['.runs.sqlite', '.runs.sqlite-journal', '.runs.sqlite-wal', '.runs.sqlite-shm'];
const MIN_RECHECK_SEC = 30;
const DEFAULT_SERVICES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../services');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function loopbackUrl(value, flag) {
  let u;
  try { u = new URL(value); } catch { throw new InputError(`${flag} is not a URL`); }
  if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.has(u.hostname) || u.username || u.password) {
    throw new InputError(`${flag} must be a loopback http(s) URL`);
  }
  return u.href.replace(/\/$/, '');
}

export function parseArgs(argv) {
  const f = { recheckSec: 60, runLimit: 200, legacyStatusUrl: 'http://127.0.0.1:3102/worker-leases/status',
    boardUrl: 'http://127.0.0.1:3101', servicesDir: DEFAULT_SERVICES_DIR };
  const valued = { 'env-file': 'envFile', 'state-file': 'stateFile', 'legacy-status-url': 'legacyStatusUrl',
    'board-url': 'boardUrl', 'company-id': 'companyId', 'recheck-sec': 'recheckSec', 'run-limit': 'runLimit',
    'services-dir': 'servicesDir', out: 'out' };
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
  if (!Number.isFinite(f.recheckSec) || f.recheckSec < MIN_RECHECK_SEC) {
    throw new InputError(`--recheck-sec must be >= ${MIN_RECHECK_SEC}`);
  }
  if (!Number.isInteger(f.runLimit) || f.runLimit < 1 || f.runLimit > 200) {
    throw new InputError('--run-limit must be an integer from 1 to 200 (the board may cap pages at 200)');
  }
  f.legacyStatusUrl = loopbackUrl(f.legacyStatusUrl, '--legacy-status-url');
  f.boardUrl = loopbackUrl(f.boardUrl, '--board-url');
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

// Mirrors the new sidecar's start-up refusals (paperclip-lease-sidecar.mjs main block). Names only.
export function checkEnv(env, common) {
  const problems = [];
  if (!String(env.PAPERCLIP_SIDECAR_STATE_FILE ?? '').trim()) problems.push('PAPERCLIP_SIDECAR_STATE_FILE missing');
  if (common.isWeakSecret(env.PAPERCLIP_AUTOMATION_KEY)) problems.push('PAPERCLIP_AUTOMATION_KEY missing or weak');
  if (env.PAPERCLIP_WORKER_TOKEN_DISABLED === '1') {
    let ok = false;
    try { ok = new common.WorkerKeyStore(env.PAPERCLIP_WORKER_KEYS_FILE || undefined).hasKeys(); } catch { ok = false; }
    if (!ok) problems.push('PAPERCLIP_WORKER_TOKEN_DISABLED=1 but no loadable per-agent worker keys');
  } else if (common.isWeakSecret(env.PAPERCLIP_WORKER_TOKEN)) {
    problems.push('PAPERCLIP_WORKER_TOKEN missing or weak');
  }
  return { ok: problems.length === 0, problems };
}

export async function loadModules(servicesDir) {
  const url = (f) => pathToFileURL(path.join(servicesDir, f)).href;
  const [sidecar, common] = await Promise.all([import(url('paperclip-lease-sidecar.mjs')), import(url('paperclip-ops-common.mjs'))]);
  return { LeaseStore: sidecar.LeaseStore, common };
}

// Always builds the new LeaseStore, on a private copy (or an empty temp path when there is no saved state),
// so the live state directory is never touched. Ledger files are copied even without a state file, because
// the new sidecar refuses an unpaired ledger.
export async function checkStateCompat(stateFile, LeaseStore) {
  if (!stateFile) return { ok: false, reason: 'no state file path' };
  if (typeof LeaseStore !== 'function') return { ok: false, reason: 'new sidecar module did not load' };
  const dir = mkdtempSync(path.join(tmpdir(), 'sidecar-preflight-'));
  try {
    const copy = path.join(dir, path.basename(stateFile));
    const hadState = existsSync(stateFile);
    if (hadState) copyFileSync(stateFile, copy);
    let ledgerFiles = 0;
    for (const s of LEDGER_SUFFIXES) {
      if (existsSync(stateFile + s)) { copyFileSync(stateFile + s, copy + s); ledgerFiles++; }
    }
    const store = new LeaseStore(copy);
    const active = Object.keys(store.state.activeLeases || {}).length;
    const holds = Object.keys(store.state.legacyClaimHolds || {}).length;
    try { store.runLedger?.db?.close?.(); } catch { /* closing a copy */ }
    return { ok: active === 0 && holds === 0, savedState: hadState, ledgerFiles, activeLeases: active, legacyClaimHolds: holds,
      reason: active || holds ? 'saved state still holds leases or claim holds'
        : hadState ? 'loads in the new sidecar' : 'no saved state; new sidecar starts fresh' };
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

const listOf = (json, ...keys) => Array.isArray(json) ? json : keys.map((k) => json?.[k]).find(Array.isArray);

// Queries each agent separately so one busy agent cannot push another's open run off a capped page.
export async function checkBoard(boardUrl, companyId, apiKey, runLimit, fetchImpl = fetch) {
  if (!apiKey) return { ok: false, reason: 'no board key' };
  if (!companyId) return { ok: false, reason: 'no company id' };
  const base = `${boardUrl}/api/companies/${encodeURIComponent(companyId)}`;
  try {
    const a = await getJson(`${base}/agents`, apiKey, fetchImpl);
    const agents = listOf(a.json, 'agents', 'items', 'data');
    if (a.status !== 200 || !Array.isArray(agents) || agents.length === 0) return { ok: false, reason: `board agents HTTP ${a.status}` };
    const byStatus = {};
    const activeByAgent = {};
    let active = 0;
    let scanned = 0;
    for (const agent of agents) {
      const id = agent?.id;
      if (typeof id !== 'string' || !id) return { ok: false, reason: 'agent without id' };
      const r = await getJson(`${base}/heartbeat-runs?agentId=${encodeURIComponent(id)}&limit=${runLimit}`, apiKey, fetchImpl);
      const runs = listOf(r.json, 'runs', 'items', 'data');
      if (r.status !== 200 || !Array.isArray(runs)) return { ok: false, reason: `board runs HTTP ${r.status}` };
      // A full page may hide older non-terminal runs, so it cannot prove an empty queue.
      if (runs.length >= runLimit) return { ok: false, reason: `run feed for an agent reached ${runLimit}; cannot prove it empty` };
      for (const run of runs) {
        if (run?.agentId && run.agentId !== id) return { ok: false, reason: 'board ignored the agentId filter' };
        const s = String(run?.status ?? 'unknown').toLowerCase();
        byStatus[s] = (byStatus[s] || 0) + 1;
        if (!TERMINAL.has(s)) { active++; const name = String(agent.name ?? agent.urlKey ?? id); activeByAgent[name] = (activeByAgent[name] || 0) + 1; }
      }
      scanned += runs.length;
    }
    return { ok: active === 0, active, byStatus, activeByAgent, agents: agents.length, scanned,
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
  let mods = null;
  let loadError = null;
  try { mods = await (deps.loadModules ?? loadModules)(f.servicesDir); } catch (err) { loadError = err?.code || err?.name || 'error'; }
  const envCheck = mods ? checkEnv(env, mods.common) : { ok: false, problems: [`new sidecar modules failed to import (${loadError})`] };
  const stateFile = f.stateFile || env.PAPERCLIP_SIDECAR_STATE_FILE;
  const state = await checkStateCompat(stateFile, mods?.LeaseStore);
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
