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
//   board   the board's live runs include no running run (queued and scheduled-retry runs are held work)
//   hold    the instance task drain is on and reports no active runs (the old sidecar keeps remote runs only in
//           memory, so the board and the drain are the only durable view of them).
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
const LIVE_RUNS_DEFAULT_PAGE = 50;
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
    throw new InputError('--run-limit must be an integer from 1 to 200');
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

// Live runs only (Paperclip returns running runs first, then queued). Running runs must be zero. Queued runs
// are held work while the task drain is on: reported, not failed, because the drain keeps them queued on
// purpose. live-runs does not list scheduled retries; one that starts shows as running or in drain activeRuns.
// The ordering assumption is why checkHold (drain activeRuns === 0) is mandatory alongside this check.
export async function checkBoard(boardUrl, companyId, apiKey, runLimit, fetchImpl = fetch) {
  if (!apiKey) return { ok: false, reason: 'no board key' };
  if (!companyId) return { ok: false, reason: 'no company id' };
  const url = `${boardUrl}/api/companies/${encodeURIComponent(companyId)}/live-runs?limit=${runLimit}`;
  try {
    const r = await getJson(url, apiKey, fetchImpl);
    const runs = listOf(r.json, 'runs', 'items', 'data');
    if (r.status !== 200 || !Array.isArray(runs)) return { ok: false, reason: `board live runs HTTP ${r.status}` };
    const byStatus = {};
    let running = 0;
    let held = 0;
    let other = 0;
    for (const run of runs) {
      const s = String(run?.status ?? 'unknown').toLowerCase();
      byStatus[s] = (byStatus[s] || 0) + 1;
      if (s === 'queued' || s === 'scheduled_retry') held++;
      else if (TERMINAL.has(s)) continue;
      else if (s === 'running') running++;
      else other++; // unknown live status: treat as running
    }
    // A full page proves nothing about running runs unless it ends in held work (running runs come first).
    // The server's default page is 50 and it may ignore a larger limit, so 50 also counts as possibly full.
    if (runs.length >= Math.min(runLimit, LIVE_RUNS_DEFAULT_PAGE)) {
      const last = String(runs.at(-1)?.status ?? '').toLowerCase();
      if (last !== 'queued' && last !== 'scheduled_retry') {
        return { ok: false, reason: `live-runs page of ${runs.length} may be cut off before its running runs end`, byStatus };
      }
    }
    const active = running + other;
    return { ok: active === 0, active, running, held, byStatus, scanned: runs.length,
      reason: active ? 'board has running runs' : 'no running runs' };
  } catch (err) {
    return { ok: false, reason: `board unreachable: ${err?.name || 'error'}` };
  }
}

// The instance task drain must be on (so held work stays held) and report no active runs.
export async function checkHold(boardUrl, apiKey, fetchImpl = fetch) {
  if (!apiKey) return { ok: false, reason: 'no board key' };
  try {
    const r = await getJson(`${boardUrl}/api/instance/task-drain`, apiKey, fetchImpl);
    const j = r.json ?? {};
    if (r.status !== 200 || typeof j.draining !== 'boolean') return { ok: false, reason: `task drain HTTP ${r.status}` };
    const activeRuns = Number.isFinite(j.activeRuns) ? j.activeRuns : null;
    const pendingWakes = Number.isFinite(j.pendingWakes) ? j.pendingWakes : null;
    const ok = j.draining === true && activeRuns === 0;
    return { ok, draining: j.draining, activeRuns, pendingWakes,
      reason: !j.draining ? 'task drain is not on' : activeRuns !== 0 ? 'task drain still has active runs' : 'held, no active runs' };
  } catch (err) {
    return { ok: false, reason: `task drain unreachable: ${err?.name || 'error'}` };
  }
}

export async function observe(f, env, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const workerToken = deps.processEnv?.PAPERCLIP_WORKER_TOKEN || env.PAPERCLIP_WORKER_TOKEN;
  const boardKey = deps.processEnv?.PAPERCLIP_API_KEY || env.PAPERCLIP_AUTOMATION_KEY;
  const companyId = f.companyId || env.PAPERCLIP_COMPANY_ID;
  const [legacy, board, hold] = await Promise.all([
    checkLegacy(f.legacyStatusUrl, workerToken, fetchImpl),
    checkBoard(f.boardUrl, companyId, boardKey, f.runLimit, fetchImpl),
    checkHold(f.boardUrl, boardKey, fetchImpl),
  ]);
  return { at: new Date((deps.now ?? Date.now)()).toISOString(), legacy, board, hold, ok: legacy.ok && board.ok && hold.ok };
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
    `boardRunningRuns=${last.board.active ?? 'n/a'} heldRuns=${last.board.held ?? 'n/a'} ` +
    `drain=${last.hold.draining === true ? 'on' : 'off'} drainActiveRuns=${last.hold.activeRuns ?? 'n/a'} ` +
    `observations=${report.observations.length}`;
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
