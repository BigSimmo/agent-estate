import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseArgs, parseEnvFile, checkEnv, checkStateCompat, checkLegacy, checkBoard, runPreflight, proofLine,
} from '../sidecar-upgrade-preflight.mjs';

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

test('parseArgs requires an env file and rejects unknown flags', () => {
  assert.throws(() => parseArgs([]), /--env-file/);
  assert.throws(() => parseArgs(['--env-file', 'x', '--bogus', '1']), /unknown/);
  const f = parseArgs(['--env-file', '/e', '--recheck-sec', '0', '--company-id', 'c']);
  assert.equal(f.recheckSec, 0);
  assert.equal(f.companyId, 'c');
});

test('parseEnvFile handles quotes, export and comments', () => {
  const env = parseEnvFile('export A=1\nB="two"\n# C=3\nD=\'four\'\nbad line');
  assert.deepEqual(env, { A: '1', B: 'two', D: 'four' });
});

test('checkEnv mirrors the new sidecar start-up refusals and reports names only', () => {
  const ok = checkEnv(parseEnvFile(envText('/var/lib/s.json')));
  assert.equal(ok.ok, true);
  const bad = checkEnv({ [KEY_A]: 'short', [KEY_W]: 'changeme' });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.includes('PAPERCLIP_SIDECAR_STATE_FILE missing'));
  assert.ok(bad.problems.some((p) => p.startsWith(KEY_A)));
  assert.ok(bad.problems.some((p) => p.startsWith(KEY_W)));
  assert.ok(!JSON.stringify(bad).includes('short'));
});

test('state compat: an empty 14 Dec style state loads in the new LeaseStore, on a copy only', async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'state.json');
    const old = { activeLeases: {}, revokedLeases: { l1: { reason: 'force_released', revokedAt: 1, issueId: null } },
      consumedWakeups: { w1: 2 } };
    writeFileSync(file, JSON.stringify(old));
    const r = await checkStateCompat(file);
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(readdirSync(dir), ['state.json']); // no ledger or temp file beside the live state
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), old);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('state compat fails closed on state the new sidecar refuses, and on held leases', async () => {
  const dir = tmp();
  try {
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ activeLeases: {}, revokedLeases: {}, consumedWakeups: {}, extra: 1 }));
    const r = await checkStateCompat(bad);
    assert.equal(r.ok, false);
    assert.match(r.reason, /refuses/);
    const held = await checkStateCompat(path.join(dir, 'x.json'), async () => class {
      constructor() { this.state = { activeLeases: { a: {} }, legacyClaimHolds: {} }; }
    });
    assert.equal(held.ok, true, 'missing file = fresh start'); // file absent
    writeFileSync(path.join(dir, 'h.json'), '{}');
    const held2 = await checkStateCompat(path.join(dir, 'h.json'), async () => class {
      constructor() { this.state = { activeLeases: { a: {} }, legacyClaimHolds: {} }; }
    });
    assert.equal(held2.ok, false);
    assert.equal(held2.activeLeases, 1);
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

test('board: counts non-terminal runs, fails closed on a truncated feed or bad shape', async () => {
  const key = fakeSecret('board');
  const runs = [{ status: 'succeeded', agentId: 'a' }, { status: 'failed', agentId: 'b' }];
  const idle = await checkBoard('http://b', 'c', key, 500, fakeFetch({ 'heartbeat-runs': [200, runs] }));
  assert.equal(idle.ok, true);
  const busy = await checkBoard('http://b', 'c', key, 500,
    fakeFetch({ 'heartbeat-runs': [200, { runs: [...runs, { status: 'queued', agentId: 'hc' }, { status: 'running', agentId: 'hc' }] }] }));
  assert.equal(busy.ok, false);
  assert.equal(busy.active, 2);
  assert.deepEqual(busy.activeByAgent, { hc: 2 });
  const trunc = await checkBoard('http://b', 'c', key, 2, fakeFetch({ 'heartbeat-runs': [200, runs] }));
  assert.equal(trunc.ok, false);
  assert.match(trunc.reason, /truncated/);
  assert.equal((await checkBoard('http://b', 'c', key, 500, fakeFetch({ 'heartbeat-runs': [200, { nope: 1 }] }))).ok, false);
});

test('runPreflight passes only when both observations pass, uses env-file keys, never prints them', async () => {
  const dir = tmp();
  try {
    const state = path.join(dir, 'state.json');
    writeFileSync(state, JSON.stringify({ activeLeases: {}, revokedLeases: {}, consumedWakeups: {} }));
    let n = 0;
    const fetchImpl = fakeFetch({
      'worker-leases/status': [200, { ok: true, activeLeases: [] }],
      'heartbeat-runs': () => [200, n++ === 0 ? [] : [{ status: 'running', agentId: 'hc' }]],
    });
    const slept = [];
    const deps = { envText: envText(state), fetchImpl, processEnv: {}, sleep: async (ms) => slept.push(ms) };
    const f = parseArgs(['--env-file', '/unused', '--recheck-sec', '60']);
    const r1 = await runPreflight(f, deps);
    assert.equal(r1.ok, false, 'second observation saw a running job');
    assert.equal(r1.observations.length, 2);
    assert.deepEqual(slept, [60000]);
    assert.equal(fetchImpl.calls[0].auth.startsWith('Bearer '), true);
    const text = JSON.stringify(r1) + proofLine(r1);
    assert.ok(!text.includes(fakeSecret('worker')) && !text.includes(fakeSecret('auto')));

    n = 0;
    const idleFetch = fakeFetch({ 'worker-leases/status': [200, { ok: true, activeLeases: [] }], 'heartbeat-runs': [200, []] });
    const r2 = await runPreflight(f, { ...deps, fetchImpl: idleFetch });
    assert.equal(r2.ok, true);
    assert.match(proofLine(r2), /^\[PROOF\] sidecar-upgrade-preflight PASS/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
