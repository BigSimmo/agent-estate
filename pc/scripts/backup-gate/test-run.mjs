import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runGate } from './run.mjs';

const RUN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.mjs');
const body = (k, extra) => `export async function check({ tmpDir }) {
  (globalThis.__seen ??= []).push(tmpDir);
  ${extra || ''}
  return { kind: '${k}', ok: true, files: 1, msElapsed: 0 };
}\n`;
function makeKinds(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-kinds-'));
  const files = {
    pass: body('pass'),
    fail: `export async function check() { return { kind: 'fail', ok: false, files: 0, msElapsed: 0, reason: 'bad' }; }\n`,
    throw: `export async function check({ tmpDir }) { (globalThis.__seen ??= []).push(tmpDir); throw new Error('boom'); }\n`,
    skip: `export async function check() { return { kind: 'skip', ok: true, files: 0, msElapsed: 0, skipped: true, reason: 'no tool' }; }\n`,
    slow: `export async function check() { await new Promise(r => setTimeout(r, 3000)); return { kind: 'slow', ok: true, files: 0, msElapsed: 0 }; }\n`,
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

test('timeout fails a slow kind', async () => {
  const r = await runGate({ kindsDir: makeKinds(['slow']), timeoutMs: 100 });
  assert.equal(r.ok, false);
  assert.match(by(r, 'slow').reason, /timeout/i);
});

test('temp dirs are removed, even on throw', async () => {
  globalThis.__seen = [];
  await runGate({ kindsDir: makeKinds(['pass', 'throw']) });
  assert.equal(globalThis.__seen.length, 2);
  assert.notEqual(globalThis.__seen[0], globalThis.__seen[1]);
  for (const d of globalThis.__seen) assert.equal(fs.existsSync(d), false);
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
