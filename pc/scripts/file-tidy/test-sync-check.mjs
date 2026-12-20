import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultConfigPath, loadPairs, runSyncCheck } from './sync-check.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'sync-check.mjs');
const tmp = () => mkdtempSync(join(tmpdir(), 'sync-check-'));
const put = (dir, rel, text) => { const f = join(dir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };
const snapshot = dir => readdirSync(dir, { recursive: true }).sort().map(n => n + ':' + (() => { try { return createHash('md5').update(readFileSync(join(dir, n))).digest('hex'); } catch { return 'dir'; } })()).join('|');
const SECRET_NAME = 'made-up-private-name-0042.txt';

test('identical folders are in sync and the report is counts only', async () => {
  const pc = tmp(), cloud = tmp(), rep = tmp();
  for (const d of [pc, cloud]) { put(d, SECRET_NAME, 'hello'); put(d, 'sub/b.txt', 'bee'); }
  const { report, reportFile, exitCode } = await runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: rep });
  assert.equal(exitCode, 0);
  assert.equal(report.status, 'IN-SYNC');
  assert.equal(report.pairs[0].counts.verified, 2);
  assert.ok(!readFileSync(reportFile, 'utf8').includes(SECRET_NAME));
  assert.equal(readdirSync(rep).length, 1);
});

test('missing, changed and cloud-only files are all reported, both directions, without touching files', async () => {
  const pc = tmp(), cloud = tmp(), rep = tmp();
  put(pc, 'same.txt', 'same'); put(cloud, 'same.txt', 'same');
  put(pc, 'only-pc.txt', 'x');
  put(pc, 'changed.txt', 'aaaa'); put(cloud, 'changed.txt', 'bbbb');
  put(cloud, SECRET_NAME, 'cloud only');
  const before = [snapshot(pc), snapshot(cloud)];
  const { report, reportFile, exitCode } = await runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: rep });
  assert.equal(exitCode, 1);
  const p = report.pairs[0];
  assert.equal(p.status, 'differences');
  assert.equal(p.counts.missing, 1);
  assert.equal(p.counts['mismatch-md5'], 1);
  assert.equal(p.remoteOnly, 1);
  assert.equal(p.gaps, 2);
  assert.ok(!readFileSync(reportFile, 'utf8').includes(SECRET_NAME));
  assert.deepEqual([snapshot(pc), snapshot(cloud)], before);
});

test('cloud side may be a JSON listing file', async () => {
  const pc = tmp(), other = tmp();
  put(pc, 'a.txt', 'abc');
  const md5 = createHash('md5').update('abc').digest('hex');
  const listing = join(other, 'cloud.json');
  writeFileSync(listing, JSON.stringify([{ name: 'a.txt', size: '3', md5Checksum: md5 }]));
  const { report, exitCode } = await runSyncCheck([{ name: 'p1', pc, cloud: listing }]);
  assert.equal(exitCode, 0);
  assert.equal(report.pairs[0].status, 'in-sync');
});

test('empty side and missing folder are errors, not a pass', async () => {
  const pc = tmp(), cloud = tmp();
  put(pc, 'a.txt', 'a');
  const r1 = await runSyncCheck([{ name: 'empty', pc, cloud }]);
  assert.equal(r1.exitCode, 3);
  assert.equal(r1.report.pairs[0].status, 'empty-input');
  const r2 = await runSyncCheck([{ name: 'gone', pc: join(pc, 'nope'), cloud }]);
  assert.equal(r2.exitCode, 3);
  assert.equal(r2.report.pairs[0].status, 'error');
  assert.ok(!JSON.stringify(r2.report).includes(pc));
});

test('config validation and default path', () => {
  const d = tmp(); const f = join(d, 'c.json');
  writeFileSync(f, JSON.stringify({ pairs: [] })); assert.throws(() => loadPairs(f));
  writeFileSync(f, JSON.stringify({ pairs: [{ name: 'a', pc: 'x' }] })); assert.throws(() => loadPairs(f));
  writeFileSync(f, JSON.stringify({ pairs: [{ name: 'a', pc: 'x', cloud: 'y' }, { name: 'a', pc: 'x', cloud: 'y' }] })); assert.throws(() => loadPairs(f));
  writeFileSync(f, JSON.stringify({ pairs: [{ name: 'a', pc: 'x', cloud: 'y' }] })); assert.equal(loadPairs(f).length, 1);
  assert.equal(defaultConfigPath({ LOCALAPPDATA: 'L' }, 'win32', 'H'), join('L', 'file-tidy', 'sync-check.json'));
  assert.equal(defaultConfigPath({}, 'linux', 'H'), join('H', '.config', 'file-tidy', 'sync-check.json'));
});

test('CLI: exit 2 without config, 0 when in sync, report written beside config, no paths printed', () => {
  const d = tmp();
  const r0 = spawnSync(process.execPath, [script, '--config', join(d, 'missing.json')], { encoding: 'utf8' });
  assert.equal(r0.status, 2);
  const pc = tmp(), cloud = tmp();
  put(pc, SECRET_NAME, 'z'); put(cloud, SECRET_NAME, 'z');
  const cfg = join(d, 'cfg.json');
  writeFileSync(cfg, JSON.stringify({ pairs: [{ name: 'p1', pc, cloud }] }));
  const r = spawnSync(process.execPath, [script, '--config', cfg], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).status, 'IN-SYNC');
  assert.ok(!r.stdout.includes(SECRET_NAME) && !r.stdout.includes(pc));
  assert.equal(readdirSync(join(d, 'reports')).length, 1);
  rmSync(d, { recursive: true, force: true });
});

test('reports never go inside a compared folder and never overwrite an existing file', async () => {
  const pc = tmp(), cloud = tmp(), rep = tmp();
  for (const d of [pc, cloud]) put(d, 'a.txt', 'same');
  const before = snapshot(pc);
  await assert.rejects(runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: join(pc, 'reports') }), /reports-dir-inside-compared-folder/);
  await assert.rejects(runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: cloud }), /reports-dir-inside-compared-folder/);
  assert.equal(snapshot(pc), before);
  const now = new Date('2026-12-20T00:00:00Z');
  const first = await runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: rep, now });
  writeFileSync(first.reportFile, 'KEEP');
  await assert.rejects(runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: rep, now }), /EEXIST/);
  assert.equal(readFileSync(first.reportFile, 'utf8'), 'KEEP');
});

test('reports guard: a child folder named "..x" is inside; a missing compared root is guarded too', async () => {
  const pc = tmp(), cloud = tmp();
  for (const d of [pc, cloud]) put(d, 'a.txt', 'same');
  await assert.rejects(runSyncCheck([{ name: 'p1', pc, cloud }], { reportsDir: join(pc, '..reports') }), /reports-dir-inside-compared-folder/);
  const missing = join(tmp(), 'not-yet');
  await assert.rejects(runSyncCheck([{ name: 'p1', pc: missing, cloud }], { reportsDir: join(missing, 'r') }), /reports-dir-inside-compared-folder/);
  assert.equal(readdirSync(pc).includes('..reports'), false);
});

test('an error in one pair is not masked by differences in another (ERROR, exit 3, per-pair results kept)', async () => {
  const pc = tmp(), cloud = tmp(), rep = tmp();
  put(pc, 'a.txt', 'one'); put(cloud, 'a.txt', 'two');
  const { report, exitCode } = await runSyncCheck([{ name: 'diff', pc, cloud }, { name: 'broken', pc, cloud: join(tmp(), 'missing') }], { reportsDir: rep });
  assert.equal(report.status, 'ERROR'); assert.equal(exitCode, 3);
  assert.deepEqual(report.pairs.map(p => p.status), ['differences', 'error']);
});
