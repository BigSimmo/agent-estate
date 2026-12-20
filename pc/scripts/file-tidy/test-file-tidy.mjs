// Tests for the B13/B16 file-tidy tools. Made-up files and names only.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inventory } from './attachment-inventory.mjs';
import { compare, localListing } from './copy-verify.mjs';
import { candidates } from './retention-list.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const md5 = s => createHash('md5').update(s).digest('hex');
function tree() {
  const root = mkdtempSync(join(tmpdir(), 'filetidy-'));
  mkdirSync(join(root, 'Work'), { recursive: true }); mkdirSync(join(root, 'Personal', 'sub'), { recursive: true });
  writeFileSync(join(root, 'Work', 'fake-a.pdf'), 'aaaa');
  writeFileSync(join(root, 'Work', 'fake-b.pdf'), 'bb');
  writeFileSync(join(root, 'Personal', 'sub', 'fake-c.txt'), 'c');
  writeFileSync(join(root, 'loose.txt'), 'xyz');
  return root;
}

test('inventory counts files and bytes per lane', () => {
  const r = inventory(tree());
  assert.deepEqual(r.lanes, [{ lane: '(root)', files: 1, bytes: 3 }, { lane: 'Personal', files: 1, bytes: 1 }, { lane: 'Work', files: 2, bytes: 6 }]);
  assert.equal(r.totalFiles, 4); assert.equal(r.totalBytes, 10);
});

test('inventory never opens files (unreadable file still counted; no read APIs in source)', () => {
  const root = tree();
  chmodSync(join(root, 'Work', 'fake-a.pdf'), 0o000);
  assert.equal(inventory(root).totalFiles, 4);
  for (const f of ['attachment-inventory.mjs']) assert.doesNotMatch(readFileSync(join(here, f), 'utf8'), /readFile|createReadStream|openSync|md5File/);
  const walkSrc = readFileSync(join(here, 'listing.mjs'), 'utf8').split('export function md5File')[0];
  assert.doesNotMatch(walkSrc.split('export function walk')[1], /readFile|createReadStream|openSync/);
});

test('copy-verify: verified needs size AND md5; name match alone never counts', () => {
  const local = [
    { path: 'Work/a.pdf', size: 4, md5: md5('aaaa') },
    { path: 'Work/b.pdf', size: 2, md5: md5('bb') },
    { path: 'Work/c.pdf', size: 1, md5: md5('c') },
    { path: 'Work/d.pdf', size: 3, md5: md5('ddd') },
    { path: 'Work/e.pdf', size: 5, md5: md5('eeeee') },
  ];
  const remote = [
    { name: 'work\\A.pdf', size: '4', md5Checksum: md5('aaaa').toUpperCase() },
    { path: 'Work/b.pdf', size: 3, md5: md5('bb') },
    { path: 'Work/c.pdf', size: 1, md5: md5('X') },
    { path: 'Work/d.pdf', size: 3 },
    { path: 'Work/only-remote.pdf', size: 9, md5: md5('z') },
  ];
  const r = compare(local, remote);
  assert.deepEqual(r.rows.map(x => x.status), ['verified', 'mismatch-size', 'mismatch-md5', 'unverified-no-md5', 'missing']);
  assert.equal(r.gaps, 4);
  assert.equal(compare(local, remote, { bidirectional: true }).counts['remote-only'], 1);
});

test('copy-verify: identical copies give zero gaps', () => {
  const l = [{ path: 'x', size: 1, md5: md5('1') }];
  assert.equal(compare(l, l).gaps, 0);
});

test('copy-verify CLI: stdout has counts only, names go to a private file, exit 1 on gaps', async () => {
  const root = tree();
  const local = await localListing(root);
  assert.equal(local.find(f => f.path === 'Work/fake-a.pdf').md5, md5('aaaa'));
  const remoteFile = join(root, '..', `remote-${Date.now()}.json`);
  writeFileSync(remoteFile, JSON.stringify(local.filter(f => f.path !== 'loose.txt')));
  const namesOut = join(root, '..', `names-${Date.now()}.json`);
  const p = spawnSync(process.execPath, [join(here, 'copy-verify.mjs'), '--local-dir', root, '--remote-json', remoteFile, '--names-out', namesOut], { encoding: 'utf8' });
  assert.equal(p.status, 1);
  assert.doesNotMatch(p.stdout, /fake-|loose/);
  assert.equal(JSON.parse(p.stdout).counts.missing, 1);
  if (process.platform !== 'win32') assert.equal(statSync(namesOut).mode & 0o777, 0o600);
  assert.match(readFileSync(namesOut, 'utf8'), /loose\.txt/);
});

test('retention lists only verified files older than the cutoff', () => {
  const now = Date.UTC(2026, 11, 20);
  const old = Date.UTC(2025, 5, 1); const recent = Date.UTC(2026, 10, 1);
  const rows = [
    { path: 'old-verified', size: 1, mtimeMs: old, status: 'verified' },
    { path: 'old-missing', size: 1, mtimeMs: old, status: 'missing' },
    { path: 'new-verified', size: 1, mtimeMs: recent, status: 'verified' },
    { path: 'old-nomd5', size: 1, mtimeMs: old, status: 'unverified-no-md5' },
  ];
  assert.deepEqual(candidates(rows, { now }).map(r => r.path), ['old-verified']);
});

test('file-tidy tools contain no delete path', () => {
  for (const f of ['listing.mjs', 'attachment-inventory.mjs', 'copy-verify.mjs', 'retention-list.mjs']) {
    assert.doesNotMatch(readFileSync(join(here, f), 'utf8'), /unlink|rmSync|rmdir|\brm\(|\.rm\b|Remove-Item|trash/i, f);
  }
});
