import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { vaultRun, viaHub } from './vault-run.mjs';

const VAULT = { hubUrl: 'http://127.0.0.1:1/x', hubHealthUrl: 'http://127.0.0.1:1/h', launcher: 'x', launcherEnv: {} };
const ok = (o) => ({ result: { content: [{ type: 'text', text: JSON.stringify(o) }] } });
function routes({ alive, hub, stdio }) {
  const calls = [];
  return { calls, hubAlive: async () => alive, viaHub: async (v, a) => { calls.push(['hub', a]); return hub(); }, viaStdio: async (v, a) => { calls.push(['stdio', a]); return stdio(); } };
}
const req = { command: 'c', env: { A: { item: 'i' } } };

test('healthy hub: one call on the hub, exit code returned, 600 s cap kept', async () => {
  const r = routes({ alive: true, hub: () => ok({ exit_code: 1, timed_out: false }) });
  assert.equal(await vaultRun(VAULT, { ...req, timeoutSec: 9999 }, r), 1);
  assert.deepEqual(r.calls.map((c) => c[0]), ['hub']);
  assert.equal(r.calls[0][1].timeout_sec, 600);
});

test('no double run: a hub timeout or error is a failure and never falls back to stdio', async () => {
  for (const hub of [() => { throw new Error('vault timeout'); }, () => { throw new Error('vault hub error'); }, () => ({ error: { message: 'item secret-item-name' } }), () => ok({ exit_code: null, timed_out: true })]) {
    const r = routes({ alive: true, hub, stdio: () => ok({ exit_code: 0 }) });
    await assert.rejects(vaultRun(VAULT, req, r), (e) => !/secret-item-name/.test(e.message));
    assert.equal(r.calls.length, 1);
  }
});

test('hub down or not configured: stdio is used once, and its failure is final', async () => {
  const r = routes({ alive: false, stdio: () => ok({ exit_code: 0 }) });
  assert.equal(await vaultRun(VAULT, req, r), 0);
  const r2 = routes({ alive: true, stdio: () => { throw new Error('vault timeout'); } });
  await assert.rejects(vaultRun({ launcher: 'x', launcherEnv: {} }, req, r2), /vault timeout/);
  assert.deepEqual([...r.calls, ...r2.calls].map((c) => c[0]), ['stdio', 'stdio']);
});

test('viaHub: a slow hub reply becomes a timeout after one tools/call', async (t) => {
  const methods = [];
  const srv = http.createServer((q, s) => {
    let b = ''; q.on('data', (d) => { b += d; }).on('end', () => { const m = JSON.parse(b).method; methods.push(m); if (m === 'initialize') s.end('{"result":{}}'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  await assert.rejects(viaHub({ hubUrl: `http://127.0.0.1:${srv.address().port}/` }, {}, 200), /vault timeout/);
  assert.deepEqual(methods, ['initialize', 'tools/call']);
});
