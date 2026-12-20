import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseArgs, parseEnvFile, checkEnv, checkStateCompat, checkLegacy, checkBoard, checkHold, runPreflight, proofLine, loadModules,
} from '../sidecar-upgrade-preflight.mjs';

const SERVICES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../services');
const mods = await loadModules(SERVICES);

// Synthetic values built at runtime so secret scanners do not flag fixtures.
const fakeSecret = (tag) => [tag, 'synthetic', 'value', 'for', 'tests', 'only'].join('-');
const KEY_A = ['PAPERCLIP', 'AUTOMATION', 'KEY'].join('_');
const KEY_W = ['PAPERCLIP', 'WORKER', 'TOKEN'].join('_');

function envText(stateFile, extra = {}) {
  const lines = [`PAPERCLIP_SIDECAR_STATE_FILE=${stateFile}`, `${KEY_A}=${fakeSecret('auto')}`,
    `${KEY_W}="${fakeSecret('worker')}"`, 'PAPERCLIP_COMPANY_ID=company-1', '# comment'];
  for (const [k, v] of Object.entries(extra)) lines.push(`${k}=${v}`);
  return lines.join('\n');
}

const tmp = () => mkdtempSync(path.join(tmpdir(), 'preflight-test-'));

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, auth: init?.headers?.authorization });
    const route = Object.entries(routes).find(([k]) => url.includes(k));
    if (!route) return { status: 404, json: async () => ({ error: 'not_found' }) };
    const [status, body] = typeof route[1] === 'function' ? route[1]() : route[1];
    return { status, json: async () => body };
  };
  impl.calls = calls;
  return impl;
}

test('parseArgs requires an env file, a real recheck gap, a capped page and loopback URLs', () => {
  assert.throws(() => parseArgs([]), /--env-file/);
  assert.throws(() => parseArgs(['--env-file', 'x', '--bogus', '1']), /unknown/);
  assert.throws(() => parseArgs(['--env-file', 'x', '--recheck-sec', '0']), /recheck/);
  assert.throws(() => parseArgs(['--env-file', 'x', '--run-limit', '500']), /run-limit/);
  assert.throws(() => parseArgs(['--env-file', 'x', '--board-url', 'https://paperclip.example.com']), /loopback/);
  assert.throws(() => parseArgs(['--env-file', 'x', '--legacy-status-url', 'http://10.0.0.5:3102/s']), /loopback/);
  const f = parseArgs(['--env-file', '/e', '--recheck-sec', '30', '--company-id', 'c']);
  assert.equal(f.recheckSec, 30);
  assert.equal(f.runLimit, 200);
  assert.equal(f.companyId, 'c');
});

test('parseEnvFile handles quotes, export and comments', () => {
  const env = parseEnvFile('export A=1\nB="two"\n# C=3\nD=\'four\'\nbad line');
  assert.deepEqual(env, { A: '1', B: 'two', D: 'four' });
});

test('checkEnv mirrors the new sidecar start-up refusals and reports names only', () => {
  const ok = checkEnv(parseEnvFile(envText('/var/lib/s.json')), mods.common);
  assert.equal(ok.ok, true);
  const bad = checkEnv({ [KEY_A]: 'short', [KEY_W]: 'changeme' }, mods.common);
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.includes('PAPERCLIP_SIDECAR_STATE_FILE missing'));
  assert.ok(bad.problems.some((p) => p.startsWith(KEY_A)));
  assert.ok(bad.problems.some((p) => p.startsWith(KEY_W)));
  assert.ok(!JSON.stringify(bad).includes('short'));
  const dir = tmp();
  try {
    const keys = path.join(dir, 'keys.json');
    writeFileSync(keys, '[]');
    const empty = checkEnv({ ...parseEnvFile(envText('/s')), PAPERCLIP_WORKER_TOKEN_DISABLED: '1', PAPERCLIP_WORKER_KEYS_FILE: keys }, mods.common);
    assert.equal(empty.ok, false, 'an empty keys file stops the new sidecar');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('state compat: an empty 14 Dec style state loads in the new LeaseStore, on a copy only', async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'state.json');
    const old = { activeLeases: {}, revokedLeases: { l1: { reason: 'force_released', revokedAt: 1, issueId: null } },
      consumedWakeups: { w1: 2 } };
    writeFileSync(file, JSON.stringify(old));
    const r = await checkStateCompat(file, mods.LeaseStore);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(readdirSync(dir), ['state.json']); // no ledger or temp file beside the live state
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), old);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('state compat fails closed on refused state, unpaired ledgers, held leases and a missing module', async () => {
  const dir = tmp();
  try {
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ activeLeases: {}, revokedLeases: {}, consumedWakeups: {}, extra: 1 }));
    const r = await checkStateCompat(bad, mods.LeaseStore);
    assert.equal(r.ok, false);
    assert.match(r.reason, /refuses/);
    const fresh = await checkStateCompat(path.join(dir, 'none.json'), mods.LeaseStore);
    assert.equal(fresh.ok, true, 'no saved state: the new store still has to build');
    assert.equal(fresh.savedState, false);
    writeFileSync(path.join(dir, 'orphan.json.runs.sqlite'), 'x');
    const orphan = await checkStateCompat(path.join(dir, 'orphan.json'), mods.LeaseStore);
    assert.equal(orphan.ok, false, 'a ledger without its state file is refused by the new sidecar');
    writeFileSync(path.join(dir, 'h.json'), '{}');
    const held = await checkStateCompat(path.join(dir, 'h.json'), class {
      constructor() { this.state = { activeLeases: { a: {} }, legacyClaimHolds: {} }; }
    });
    assert.equal(held.ok, false);
    assert.equal(held.activeLeases, 1);
    assert.equal((await checkStateCompat(path.join(dir, 'h.json'), undefined)).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy status: passes only on HTTP 200 ok with no active leases', async () => {
  const tok = fakeSecret('worker');
  assert.equal((await checkLegacy('http://s/worker-leases/status', tok,
    fakeFetch({ status: [200, { ok: true, activeLeases: [] }] }))).ok, true);
  assert.equal((await checkLegacy('http://s/worker-leases/status', tok,
    fakeFetch({ status: [200, { ok: true, activeLeases: [{}] }] }))).ok, false);
  assert.equal((await checkLegacy('http://s/worker-leases/status', tok,
    fakeFetch({ status: [401, { error: 'unauthorized_worker_token' }] }))).ok, false);
  assert.equal((await checkLegacy('http://s/worker-leases/status', '', fakeFetch({}))).ok, false);
});

function boardFetch({ live = [], drain = { draining: true, activeRuns: 0, pendingWakes: 0 }, liveStatus = 200 } = {}) {
  const impl = async (url, init) => {
    impl.calls.push({ url, auth: init?.headers?.authorization });
    if (url.includes('worker-leases/status')) return { status: 200, json: async () => ({ ok: true, activeLeases: [] }) };
    if (url.endsWith('/api/instance/task-drain')) return { status: 200, json: async () => (typeof drain === 'function' ? drain() : drain) };
    if (url.includes('/live-runs')) return { status: liveStatus, json: async () => (typeof live === 'function' ? live() : live) };
    return { status: 404, json: async () => ({}) };
  };
  impl.calls = [];
  return impl;
}

test('board: live runs only; queued and scheduled_retry are held work, running fails', async () => {
  const key = fakeSecret('board');
  const B = 'http://127.0.0.1:3101';
  const held = await checkBoard(B, 'c', key, 200, boardFetch({ live: [{ status: 'queued' }, { status: 'scheduled_retry' }] }));
  assert.equal(held.ok, true, held.reason);
  assert.equal(held.held, 2);
  const busy = await checkBoard(B, 'c', key, 200, boardFetch({ live: { runs: [{ status: 'running' }, { status: 'lost' }, { status: 'queued' }] } }));
  assert.equal(busy.ok, false);
  assert.equal(busy.active, 2, 'unknown live statuses count as running');
  // An agent with long history no longer matters: only live runs are read.
  assert.equal((await checkBoard(B, 'c', key, 200, boardFetch({ live: [] }))).ok, true);
});

test('board: a full page passes only when it has reached held work', async () => {
  const key = fakeSecret('board');
  const B = 'http://127.0.0.1:3101';
  const fifty = (last) => [...Array.from({ length: 49 }, () => ({ status: 'queued' })), { status: last }];
  const endsHeld = await checkBoard(B, 'c', key, 200, boardFetch({ live: [{ status: 'queued' }, ...fifty('queued').slice(1)] }));
  assert.equal(endsHeld.ok, true, endsHeld.reason);
  const allRunning = Array.from({ length: 50 }, () => ({ status: 'running' }));
  const cut = await checkBoard(B, 'c', key, 200, boardFetch({ live: allRunning }));
  assert.equal(cut.ok, false);
  assert.match(cut.reason, /cut off/);
  assert.equal((await checkBoard(B, 'c', key, 200, boardFetch({ live: { nope: 1 } }))).ok, false);
});

test('hold: drain must be on with zero active runs', async () => {
  const key = fakeSecret('board');
  const B = 'http://127.0.0.1:3101';
  assert.equal((await checkHold(B, key, boardFetch())).ok, true);
  assert.equal((await checkHold(B, key, boardFetch({ drain: { draining: false, activeRuns: 0 } }))).ok, false);
  assert.equal((await checkHold(B, key, boardFetch({ drain: { draining: true, activeRuns: 3 } }))).ok, false);
  assert.equal((await checkHold(B, key, boardFetch({ drain: { draining: true } }))).ok, false, 'missing count fails closed');
  assert.equal((await checkHold(B, '', boardFetch())).ok, false);
  assert.equal((await checkHold(B, key, boardFetch({ drain: { draining: true, activeRuns: '0' } }))).ok, false, 'string count fails');
});

test('runPreflight fails when the board is clean but the drain still has active runs', async () => {
  const dir = tmp();
  try {
    const state = path.join(dir, 'state.json');
    const f = parseArgs(['--env-file', '/unused', '--services-dir', SERVICES]);
    const r = await runPreflight(f, { envText: envText(state), processEnv: {}, sleep: async () => {},
      fetchImpl: boardFetch({ live: [], drain: { draining: true, activeRuns: 2 } }) });
    assert.equal(r.ok, false);
    assert.equal(r.observations.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('runPreflight passes only when both observations pass, uses env-file keys, never prints them', async () => {
  const dir = tmp();
  try {
    const state = path.join(dir, 'state.json');
    writeFileSync(state, JSON.stringify({ activeLeases: {}, revokedLeases: {}, consumedWakeups: {} }));
    let round = 0;
    const fetchImpl = boardFetch({ live: () => (round++ === 0 ? [{ status: 'queued' }] : [{ status: 'running' }]) });
    const slept = [];
    const deps = { envText: envText(state), fetchImpl, processEnv: {}, sleep: async (ms) => slept.push(ms) };
    const f = parseArgs(['--env-file', '/unused', '--recheck-sec', '60', '--services-dir', SERVICES]);
    const r1 = await runPreflight(f, deps);
    assert.equal(r1.ok, false, 'second observation saw a running job');
    assert.equal(r1.observations.length, 2);
    assert.deepEqual(slept, [60000]);
    assert.ok(fetchImpl.calls.every((c) => c.auth.startsWith('Bearer ')));
    const text = JSON.stringify(r1) + proofLine(r1);
    assert.ok(!text.includes(fakeSecret('worker')) && !text.includes(fakeSecret('auto')));

    const r2 = await runPreflight(f, { ...deps, fetchImpl: boardFetch({ live: [{ status: 'queued' }] }) });
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.match(proofLine(r2), /^\[PROOF\] sidecar-upgrade-preflight PASS/);
    assert.match(proofLine(r2), /heldRuns=1 drain=on drainActiveRuns=0/);

    const noHold = await runPreflight(f, { ...deps, fetchImpl: boardFetch({ drain: { draining: false, activeRuns: 0 } }) });
    assert.equal(noHold.ok, false, 'no drain, no pass');

    const r3 = await runPreflight(parseArgs(['--env-file', '/unused', '--services-dir', path.join(dir, 'nowhere')]),
      { ...deps, fetchImpl: boardFetch() });
    assert.equal(r3.ok, false, 'a sidecar module that will not import fails the preflight');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
