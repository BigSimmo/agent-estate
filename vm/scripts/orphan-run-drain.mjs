#!/usr/bin/env node
// Pre-restart orphan/unknown run drain tool (F13).
// Dry-run by default; pass --apply to settle eligible non-active orphan runs via /admin/settle-orphan-run.
// Enforces loopback-only sidecar URLs so worker tokens never leave localhost.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:3102';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const REQUEST_TIMEOUT_MS = 10_000;

class InputError extends Error {}

const sha256Hex = (value) => createHash('sha256').update(String(value)).digest('hex');

export function assertLoopbackUrl(value, flag = '--sidecar-url') {
  let u;
  try { u = new URL(value); } catch { throw new InputError(`${flag} is not a valid URL`); }
  if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK_HOSTS.has(u.hostname) || u.username || u.password) {
    throw new InputError(`${flag} must be a loopback http(s) URL`);
  }
  return u.href.replace(/\/$/, '');
}

function readToken({ tokenFile = null, env = process.env } = {}) {
  if (tokenFile) return readFileSync(tokenFile, 'utf8').trim();
  return String(env.PAPERCLIP_WORKER_TOKEN || '').trim();
}

export function inspectLedgerReadOnly(ledgerPath, activeRunIds) {
  const activeHashes = new Set([...activeRunIds].map(sha256Hex));
  const db = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const nullRows = db.prepare('SELECT id FROM runs WHERE status IS NULL').all();
    let adoptableIds = new Set();
    try {
      const hasAdopt = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='adoptable_runs'").get();
      if (hasAdopt) {
        adoptableIds = new Set(db.prepare('SELECT id FROM adoptable_runs').all().map((r) => String(r.id)));
      }
    } catch { /* ignore optional table check */ }

    const rawOrphanIds = [];
    const hashedLedgerIds = [];
    const skippedActive = [];
    const skippedAdoptable = [];
    for (const row of nullRows) {
      const id = String(row.id ?? '');
      if (!id) continue;
      if (activeRunIds.has(id) || activeHashes.has(id)) {
        skippedActive.push({ id, reason: 'active_lease' });
        continue;
      }
      if (adoptableIds.has(id) || adoptableIds.has(sha256Hex(id))) {
        skippedAdoptable.push({ id, reason: 'adoptable_record' });
        continue;
      }
      if (HEX_SHA256.test(id)) {
        hashedLedgerIds.push(id);
      } else {
        rawOrphanIds.push(id);
      }
    }
    return {
      inspected: true,
      nullStatusCount: nullRows.length,
      rawOrphanIds,
      hashedLedgerIds,
      skippedActive,
      skippedAdoptable,
    };
  } finally {
    db.close();
  }
}

async function sidecarJson(baseUrl, pathname, token, { method = 'GET', body = null, fetchFn = globalThis.fetch } = {}) {
  const res = await fetchFn(`${baseUrl}${pathname}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(body !== null ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

const DRAIN_COUNTS = ['unknownRuns', 'activeLeases', 'queued', 'running', 'inFlightAdmissions',
  'terminalUncollected', 'unadoptableRuns'];

function drainSummary(drain) {
  if (!drain) return null;
  const fields = ['ok', 'sidecarIdle', 'bootReconciliationPending', ...DRAIN_COUNTS];
  return Object.fromEntries(fields.map(key => [key, drain[key] ?? null]));
}

function validDrain(drain) {
  return drain?.ok === true && typeof drain.sidecarIdle === 'boolean' &&
    typeof drain.bootReconciliationPending === 'boolean' &&
    DRAIN_COUNTS.every(key => Number.isSafeInteger(drain[key]) && drain[key] >= 0) &&
    drain.sidecarIdle === (!drain.bootReconciliationPending && DRAIN_COUNTS.every(key => drain[key] === 0));
}

export async function runOrphanDrain({
  sidecarUrl = DEFAULT_SIDECAR_URL,
  token = '',
  ledgerPath = null,
  runIds = [],
  apply = false,
  fetchFn = globalThis.fetch,
} = {}) {
  const baseUrl = assertLoopbackUrl(sidecarUrl);
  if (!token) throw new InputError('PAPERCLIP_WORKER_TOKEN or --token-file is required');

  const beforeRes = await sidecarJson(baseUrl, '/worker-leases/drain-readiness', token, { fetchFn });
  if (beforeRes.status !== 200 || !beforeRes.json) {
    return {
      ok: false,
      mode: apply ? 'apply' : 'dry-run',
      error: `drain_readiness_http_${beforeRes.status}`,
      before: beforeRes.json,
      after: beforeRes.json,
      settlements: [],
    };
  }
  const before = drainSummary(beforeRes.json);
  if (!validDrain(before)) {
    return { ok: false, mode: apply ? 'apply' : 'dry-run', error: 'inconsistent_drain_readiness',
      before, after: null, settlements: [] };
  }

  const statusRes = await sidecarJson(baseUrl, '/worker-leases/status', token, { fetchFn });
  if (statusRes.status !== 200 || !Array.isArray(statusRes.json?.activeLeases)) {
    return {
      ok: false,
      mode: apply ? 'apply' : 'dry-run',
      error: statusRes.json?.error || `status_http_${statusRes.status}`,
      before,
      after: before,
      settlements: [],
    };
  }

  const activeRunIds = new Set(statusRes.json.activeLeases.map((l) => l?.runId).filter((v) => typeof v === 'string' && v));
  const activeHashes = new Set([...activeRunIds].map(sha256Hex));
  const skippedActive = [];
  const skippedAdoptable = [];
  const candidateSet = new Set();
  let ledger = { inspected: false, nullStatusCount: null, rawOrphanIds: [], hashedLedgerIds: [] };

  if (ledgerPath) {
    ledger = inspectLedgerReadOnly(ledgerPath, activeRunIds);
    for (const s of ledger.skippedActive) skippedActive.push(s);
    for (const s of ledger.skippedAdoptable) skippedAdoptable.push(s);
    for (const id of ledger.rawOrphanIds) candidateSet.add(id);
  }

  for (const raw of runIds) {
    const id = String(raw || '').trim();
    if (!id) continue;
    if (activeRunIds.has(id) || activeHashes.has(id)) {
      skippedActive.push({ id, reason: 'active_lease' });
      continue;
    }
    candidateSet.add(id);
  }

  const candidates = [...candidateSet];
  const settlements = [];

  if (apply) {
    for (const runId of candidates) {
      const res = await sidecarJson(baseUrl, '/admin/settle-orphan-run', token, {
        method: 'POST',
        body: { runId, apply: true },
        fetchFn,
      });
      settlements.push({
        runId,
        httpStatus: res.status,
        ok: res.status === 200 && res.json?.ok === true,
        settled: res.json?.settled === true,
        reason: res.json?.reason || res.json?.error || null,
      });
    }
  }

  const afterRes = apply
    ? await sidecarJson(baseUrl, '/worker-leases/drain-readiness', token, { fetchFn })
    : beforeRes;
  const after = afterRes.status === 200 && afterRes.json ? afterRes.json : null;
  const clean = validDrain(after) && after.sidecarIdle;
  const hasSettlementFailure = settlements.some((s) => !s.ok);

  return {
    ok: clean && !hasSettlementFailure,
    mode: apply ? 'apply' : 'dry-run',
    sidecarUrl: baseUrl,
    before,
    activeLeaseRunIds: [...activeRunIds].sort(),
    ledger: {
      inspected: ledger.inspected,
      nullStatusCount: ledger.nullStatusCount,
      hashedLedgerCount: ledger.hashedLedgerIds.length,
      hashedLedgerIds: ledger.hashedLedgerIds,
    },
    candidates,
    skippedActive,
    skippedAdoptable,
    settlements,
    after: drainSummary(after),
    ...(after?.terminalUncollected > 0 ? {
      nextStep: 'Collect outstanding results before restart. For confirmed synthetic lease loss, preview the exact run using the cloud worker runbook. Orphan settlement cannot collect results.',
    } : {}),
  };
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    sidecarUrl: env.PAPERCLIP_SIDECAR_URL || DEFAULT_SIDECAR_URL,
    tokenFile: null,
    ledgerPath: null,
    runIds: [],
    apply: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--sidecar-url') {
      const val = argv[++i];
      if (!val) throw new InputError('--sidecar-url needs a value');
      opts.sidecarUrl = val;
    } else if (a === '--token-file') {
      const val = argv[++i];
      if (!val) throw new InputError('--token-file needs a value');
      opts.tokenFile = val;
    } else if (a === '--ledger') {
      const val = argv[++i];
      if (!val) throw new InputError('--ledger needs a value');
      opts.ledgerPath = val;
    } else if (a === '--run-ids') {
      const val = argv[++i];
      if (!val) throw new InputError('--run-ids needs a value');
      opts.runIds = val.split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      throw new InputError(`unknown argument: ${a}`);
    }
  }
  opts.sidecarUrl = assertLoopbackUrl(opts.sidecarUrl);
  return opts;
}

async function main() {
  let opts;
  let token;
  try {
    opts = parseArgs(process.argv.slice(2));
    token = readToken({ tokenFile: opts.tokenFile });
    if (!token) throw new InputError('PAPERCLIP_WORKER_TOKEN or --token-file is required');
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const report = await runOrphanDrain({
    sidecarUrl: opts.sidecarUrl,
    token,
    ledgerPath: opts.ledgerPath,
    runIds: opts.runIds,
    apply: opts.apply,
  });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
