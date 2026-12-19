import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runGate, postReport, hubBody } from './run.mjs';

const RUN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.mjs');
const UTIL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'kind-util.mjs')).href;
const kind = (code) => `import { runDirect } from '${UTIL}';
import fs from 'node:fs';
export async function check({ tmpDir }) {
  if (process.env.SEEN_FILE) fs.appendFileSync(process.env.SEEN_FILE, tmpDir + '\\n');
  ${code}
}
await runDirect(import.meta.url, check);\n`;
const res = (k, extra = '') => `return { kind: '${k}', ok: true, files: 1, msElapsed: 0${extra} };`;
function makeKinds(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-kinds-'));
  const files = {
    pass: kind(res('pass')),
    'paperclip-age': kind(res('paperclip')),
    fail: kind(`return { kind: 'fail', ok: false, files: 0, msElapsed: 0, reason: 'bad' };`),
    throw: kind(`throw new Error('boom');`),
    skip: kind(`return { kind: 'skip', ok: true, files: 0, msElapsed: 0, skipped: true, reason: 'no tool' };`),
    slow: kind(`await new Promise(r => setTimeout(r, 3000)); ${res('slow')}`),
    spin: kind(`const e = Date.now() + 60000; while (Date.now() < e) {} ${res('spin')}`),
    'test-ignored': `throw new Error('must not be imported');\n`,
  };
  for (const k of spec) fs.writeFileSync(path.join(dir, k + '.mjs'), files[k]);
  return dir;
}
const by = (r, k) => r.kinds.find((x) => x.kind === k);

test('all-pass is ok; test-* files are ignored', async () => {
  const r = await runGate({ kindsDir: makeKinds(['pass', 'test-ignored']) });
  assert.equal(r.ok, true);
  assert.deepEqual([r.passed, r.failed, r.skipped], [1, 0, 0]);
  assert.match(r.checkedAt, /^\d{4}-\d\d-\d\dT/);
});

test('fail and throw count as failures with reasons', async () => {
  const r = await runGate({ kindsDir: makeKinds(['pass', 'fail', 'throw']) });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 2);
  assert.equal(by(r, 'throw').reason, 'boom');
  assert.equal(by(r, 'throw').kind, 'throw');
  assert.equal(by(r, 'throw').ok, false);
});

test('skipped is fine unless --strict', async () => {
  const d = makeKinds(['pass', 'skip']);
  const lax = await runGate({ kindsDir: d });
  assert.equal(lax.ok, true);
  assert.equal(lax.skipped, 1);
  assert.equal((await runGate({ kindsDir: d, strict: true })).ok, false);
});

test('--only filters kinds', async () => {
  const r = await runGate({ kindsDir: makeKinds(['pass', 'fail']), only: ['pass'] });
  assert.equal(r.kinds.length, 1);
  assert.equal(r.ok, true);
});

test('CLI: --only accepts the kind name, file name, or both', () => {
  const d = makeKinds(['paperclip-age', 'fail']);
  for (const name of ['paperclip', 'paperclip-age', 'paperclip,paperclip-age']) {
    const result = spawnSync(process.execPath, [RUN, '--kinds-dir', d, '--only', name], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(JSON.parse(result.stdout).kinds.map(({ kind }) => kind), ['paperclip']);
  }
});

test('timeout fails a slow kind', async () => {
  const r = await runGate({ kindsDir: makeKinds(['slow']), timeoutMs: 100 });
  assert.equal(r.ok, false);
  assert.match(by(r, 'slow').reason, /timeout/i);
});

test('temp dirs are removed, even on throw', async () => {
  const seen = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-seen-')), 'seen.txt');
  process.env.SEEN_FILE = seen;
  try { await runGate({ kindsDir: makeKinds(['pass', 'throw']) }); } finally { delete process.env.SEEN_FILE; }
  const dirs = fs.readFileSync(seen, 'utf8').trim().split('\n');
  assert.equal(dirs.length, 2);
  assert.notEqual(dirs[0], dirs[1]);
  for (const d of dirs) assert.equal(fs.existsSync(d), false);
});

test('timeout kills a kind that blocks the event loop; tmpDir is gone; returns promptly', async () => {
  const seen = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-seen-')), 'seen.txt');
  process.env.SEEN_FILE = seen;
  const t0 = Date.now();
  let r;
  try { r = await runGate({ kindsDir: makeKinds(['spin']), timeoutMs: 1500 }); } finally { delete process.env.SEEN_FILE; }
  assert.ok(Date.now() - t0 < 15000, 'took ' + (Date.now() - t0));
  assert.equal(r.ok, false);
  assert.equal(by(r, 'spin').reason, 'timeout after 1500 ms');
  for (const d of fs.readFileSync(seen, 'utf8').trim().split('\n')) assert.equal(fs.existsSync(d), false);
});

test('unknown --only and zero kinds are not green', async () => {
  const d = makeKinds(['pass']);
  const r = await runGate({ kindsDir: d, only: ['nope'] });
  assert.equal(r.ok, false);
  assert.match(r.reason, /nope/);
  assert.equal((await runGate({ kindsDir: d, only: ['pass', 'nope'] })).ok, false);
  const z = await runGate({ kindsDir: makeKinds([]) });
  assert.equal(z.ok, false);
  assert.match(z.reason, /no kinds/);
});

test('CLI: unknown --only exit 1, zero kinds exit 1, bad args exit 2', () => {
  const d = makeKinds(['pass']);
  const run = (...a) => spawnSync(process.execPath, [RUN, '--kinds-dir', d, ...a], { encoding: 'utf8' }).status;
  assert.equal(run('--only', 'nope'), 1);
  assert.equal(spawnSync(process.execPath, [RUN, '--kinds-dir', makeKinds([])]).status, 1);
  assert.equal(run('--only'), 2);
  for (const v of ['abc', '0', '-5', '1.5']) assert.equal(run('--timeout-ms', v), 2, v);
  assert.equal(run('--timeout-ms'), 2);
  assert.equal(run('--onyl', 'x'), 2, 'unknown flag');
  assert.equal(run('--only', ','), 2, 'empty --only');
  assert.equal(run('stray'), 2, 'stray arg');
  assert.equal(run('--timeout-ms', '60000'), 0);
});

test('CLI: one JSON line, exit codes, --out, --only, --strict', () => {
  const d = makeKinds(['pass', 'skip']);
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bg-out-')), 'tile.json');
  const run = (...a) => spawnSync(process.execPath, [RUN, '--kinds-dir', d, ...a], { encoding: 'utf8' });
  let p = run('--out', out);
  assert.equal(p.status, 0);
  const lines = p.stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const j = JSON.parse(lines[0]);
  assert.equal(j.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), j);
  assert.equal(run('--strict').status, 1);
  p = run('--only', 'pass', '--strict');
  assert.equal(p.status, 0);
  assert.equal(JSON.parse(p.stdout).kinds.length, 1);
  assert.equal(spawnSync(process.execPath, [RUN, '--kinds-dir', makeKinds(['fail'])]).status, 1);
});

test('post: bearer token, trimmed reasons, no token = no call, failure reported', async () => {
  const report = { checkedAt: 'x', ok: false, passed: 0, failed: 1, skipped: 0, reason: 'r'.repeat(300),
    kinds: Array.from({ length: 25 }, (_, i) => ({ kind: `k-${i}`, ok: false, files: 0, msElapsed: 1, reason: 'y'.repeat(200) })) };
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200 }; };
  assert.deepEqual(await postReport('https://h/api/backup-gate', report, { token: 'T', fetchImpl }), { ok: true, status: 200 });
  const body = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].init.headers.authorization, 'Bearer T');
  assert.equal(body.reason.length, 160);
  assert.equal(body.kinds.length, 20);
  assert.ok(body.kinds.every((k) => k.reason.length === 160));
  assert.equal((await postReport('https://h', report, { token: '', fetchImpl })).ok, false);
  assert.equal(calls.length, 1);
  const bad = await postReport('https://h', report, { token: 'T', fetchImpl: async () => ({ ok: false, status: 422 }) });
  assert.deepEqual(bad, { ok: false, status: 422 });
  const boom = await postReport('https://h', report, { token: 'T', fetchImpl: async () => { throw new TypeError('net'); } });
  assert.equal(boom.ok, false);
  assert.equal(hubBody({ ...report, reason: undefined }).reason, undefined);
});

test('CLI: --post needs https, missing token exits 3 and still prints JSON', () => {
  const d = makeKinds(['pass']);
  const env = { ...process.env }; delete env.EDGE_HUB_TOKEN;
  assert.equal(spawnSync(process.execPath, [RUN, '--kinds-dir', d, '--post', 'http://x']).status, 2);
  const r = spawnSync(process.execPath, [RUN, '--kinds-dir', d, '--post', 'https://127.0.0.1:9/api'], { encoding: 'utf8', env });
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout.trim()).ok, true);
  assert.match(r.stderr, /EDGE_HUB_TOKEN not set/);
});
