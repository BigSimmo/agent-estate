import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { newestDatedFolder, run } from './drive-copy-restore.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'drive-copy-restore.mjs');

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
  return { root, backups, src, full, git };
}
const sum = f => createHash('sha256').update(readFileSync(f)).digest('hex');

test('picks the newest dated folder and restores a full bundle', async t => {
  const f = fixture(t);
  assert.equal(path.basename(await newestDatedFolder(f.backups)), '2026-12-20');
  writeFileSync(f.full + '.sha256', '\uFEFF' + sum(f.full) + '  D:\\Backups\\made-up.bundle\r\n');
  const now = new Date('2026-12-27T12:00:00Z');
  const expected = ['made-up.bundle'];
  assert.equal((await run(f.backups, { now })).ok, false);
  assert.equal((await run(f.backups, { now, expected: [...expected, 'omitted.bundle'] })).ok, false);
  assert.equal((await run(f.backups, { now: new Date(2026, 11, 29), expected })).ok, false);
  assert.equal((await run(f.backups, { now: new Date(2026, 11, 19), expected })).ok, false);
  const r = await run(f.backups, { now, expected });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.bundles[0].checksum, 'match');
  assert.equal(r.untestedFiles, 0);
  assert.ok(r.bundles[0].refs >= 1);
});

test('counts the age in local calendar days, so today in Perth is not the future before 8 am', async t => {
  const f = fixture(t);
  const prevTz = process.env.TZ;
  process.env.TZ = 'Australia/Perth';
  t.after(() => { if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz; });
  const at = iso => run(f.backups, { now: new Date(iso), expected: ['made-up.bundle'] });
  const early = await at('2026-12-20T00:30:00+08:00');
  assert.deepEqual([early.ok, early.ageDays], [true, 0], JSON.stringify(early));
  const future = await at('2026-12-19T23:30:00+08:00');
  assert.deepEqual([future.ok, future.ageDays], [false, -1]);
  assert.match(future.reason, /future/);
  assert.equal((await at('2026-12-28T23:30:00+08:00')).ok, true);
  assert.equal((await at('2026-12-29T00:30:00+08:00')).ok, false);
});

test('fails on a wrong checksum, mismatched checksum filename, damaged file, and part-only bundle', async t => {
  const f = fixture(t);
  writeFileSync(f.full + '.sha256', '0'.repeat(64));
  assert.equal((await run(f.backups)).bundles[0].reason, 'checksum does not match');
  writeFileSync(f.full + '.sha256', sum(f.full) + '  other.bundle\n');
  assert.equal((await run(f.backups)).bundles[0].reason, 'checksum does not match');
  rmSync(f.full + '.sha256');
  const bytes = readFileSync(f.full);
  writeFileSync(f.full, bytes.subarray(0, bytes.length - 20));
  assert.equal((await run(f.backups)).ok, false);
  f.git('bundle', 'create', f.full, 'HEAD~1..HEAD');
  assert.equal((await run(f.backups)).bundles[0].reason, 'needs an earlier copy (not a full bundle)');
});

test('an empty folder, missing root, or no dated folder is a failure, never a pass', async t => {
  const f = fixture(t);
  rmSync(f.full);
  assert.equal((await run(f.backups)).ok, false);
  assert.equal((await run(f.src)).ok, false);
  assert.equal((await run(path.join(f.root, 'does-not-exist'))).ok, false);
});

test('rejects path traversal inventory, symlink checksums/folders, and ignores invalid date folders', async t => {
  const f = fixture(t);
  const now = new Date('2026-12-27T12:00:00Z');
  // Invalid date folders must not shadow 2026-12-20.
  mkdirSync(path.join(f.backups, '9999-99-99'), { recursive: true });
  mkdirSync(path.join(f.backups, '2026-02-30'), { recursive: true });
  assert.equal(path.basename(await newestDatedFolder(f.backups)), '2026-12-20');

  // Path traversal or bare .bundle in expected inventory is rejected.
  for (const bad of [['../made-up.bundle'], ['sub/made-up.bundle'], ['sub\\made-up.bundle'], ['.bundle']]) {
    const r = await run(f.backups, { now, expected: bad });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'expected bundle inventory missing or invalid');
  }

  // Dash-prefixed bundle name clones safely (no git option injection), and untested dirs/orphans are counted.
  const dash = path.join(f.backups, '2026-12-20', '-dash.bundle');
  f.git('bundle', 'create', dash, '--all');
  mkdirSync(path.join(f.backups, '2026-12-20', 'extra-dir'));
  writeFileSync(path.join(f.backups, '2026-12-20', 'orphan.bundle.sha256'), '0'.repeat(64));
  const okDash = await run(f.backups, { now, expected: ['made-up.bundle', '-dash.bundle'] });
  assert.equal(okDash.ok, true, JSON.stringify(okDash));
  assert.equal(okDash.untestedFiles, 2);

  // Symlink .sha256 and symlink --folder are rejected (skip symlink creation only if OS forbids symlinks).
  let madeSymlinks = false;
  const realSum = path.join(f.root, 'outside.sha256');
  writeFileSync(realSum, sum(f.full) + '  made-up.bundle\n');
  const linkDir = path.join(f.backups, '2026-12-26');
  try {
    symlinkSync(realSum, f.full + '.sha256');
    symlinkSync(path.join(f.backups, '2026-12-20'), linkDir);
    madeSymlinks = true;
  } catch { /* Windows without symlink privilege */ }
  if (madeSymlinks) {
    const symSum = await run(f.backups, { now, expected: ['made-up.bundle', '-dash.bundle'] });
    assert.equal(symSum.ok, false);
    assert.equal(symSum.bundles.find(b => b.name === 'made-up.bundle').reason, 'checksum file invalid');
    const symFolder = await run(f.backups, { now, folder: linkDir, expected: ['made-up.bundle'] });
    assert.equal(symFolder.ok, false);
    assert.match(symFolder.reason, /not a regular directory/);
  }
});

test('isolates git from inherited GIT_DIR and handles CLI flags cleanly', async t => {
  const f = fixture(t);
  const now = new Date('2026-12-27T12:00:00Z');
  // Corrupt the bundle, then pollute GIT_DIR pointing to the healthy src repo: must STILL fail!
  writeFileSync(f.full, 'not a bundle');
  const prevGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(f.src, '.git');
  try {
    const r = await run(f.backups, { now, expected: ['made-up.bundle'] });
    assert.equal(r.ok, false);
    assert.equal(r.bundles[0].ok, false);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = prevGitDir;
  }

  // CLI rejects bad JSON inventory with exit code 2, and accepts --folder before --expected.
  const badInv = path.join(f.root, 'bad.json');
  writeFileSync(badInv, '{bad');
  const badCli = spawnSync(process.execPath, [cli, f.backups, '--expected', badInv], { encoding: 'utf8' });
  assert.equal(badCli.status, 2);

  const okInv = path.join(f.root, 'ok.json');
  writeFileSync(okInv, JSON.stringify(['made-up.bundle']));
  const revFlags = spawnSync(process.execPath, [cli, f.backups, '--folder', '2026-12-20', '--expected', okInv], { encoding: 'utf8' });
  assert.equal(revFlags.status, 1, 'corrupt bundle should exit 1, not usage error 2');
  assert.equal(JSON.parse(revFlags.stdout).folder, '2026-12-20');
});
