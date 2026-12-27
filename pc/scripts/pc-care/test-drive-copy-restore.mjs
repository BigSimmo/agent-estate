import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { newestDatedFolder, run } from './drive-copy-restore.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'dc-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, 'src');
  const backups = path.join(root, 'Estate Backups');
  for (const d of [src, path.join(backups, '2026-12-13'), path.join(backups, '2026-12-20')]) mkdirSync(d, { recursive: true });
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: src });
    assert.equal(r.status, 0, String(r.stderr));
  };
  git('init', '-q');
  writeFileSync(path.join(src, 'a.txt'), 'made up\n'); git('add', 'a.txt'); git('commit', '-qm', 'one');
  const full = path.join(backups, '2026-12-20', 'made-up.bundle');
  git('bundle', 'create', full, '--all');
  writeFileSync(path.join(src, 'a.txt'), 'two\n'); git('commit', '-qam', 'two');
  return { backups, src, full, git };
}
const sum = f => createHash('sha256').update(readFileSync(f)).digest('hex');

test('picks the newest dated folder and restores a full bundle', async t => {
  const f = fixture(t);
  assert.equal(path.basename(await newestDatedFolder(f.backups)), '2026-12-20');
  writeFileSync(f.full + '.sha256', sum(f.full) + '  made-up.bundle\n');
  const now = new Date('2026-12-27T12:00:00Z');
  const expected = ['made-up.bundle'];
  assert.equal((await run(f.backups, { now })).ok, false);
  assert.equal((await run(f.backups, { now, expected: [...expected, 'omitted.bundle'] })).ok, false);
  assert.equal((await run(f.backups, { now: new Date('2026-12-29'), expected })).ok, false);
  assert.equal((await run(f.backups, { now: new Date('2026-12-19'), expected })).ok, false);
  const r = await run(f.backups, { now, expected });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.bundles[0].checksum, 'match');
  assert.ok(r.bundles[0].refs >= 1);
});

test('fails on a wrong checksum, a damaged file, and a part-only bundle', async t => {
  const f = fixture(t);
  writeFileSync(f.full + '.sha256', '0'.repeat(64));
  assert.equal((await run(f.backups)).bundles[0].reason, 'checksum does not match');
  rmSync(f.full + '.sha256');
  const bytes = readFileSync(f.full);
  writeFileSync(f.full, bytes.subarray(0, bytes.length - 20));
  assert.equal((await run(f.backups)).ok, false);
  f.git('bundle', 'create', f.full, 'HEAD~1..HEAD');
  assert.equal((await run(f.backups)).bundles[0].reason, 'needs an earlier copy (not a full bundle)');
});

test('an empty folder or no dated folder is a failure, never a pass', async t => {
  const f = fixture(t);
  rmSync(f.full);
  assert.equal((await run(f.backups)).ok, false);
  assert.equal((await run(f.src)).ok, false);
});
