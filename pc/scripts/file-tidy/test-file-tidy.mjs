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
import { candidates, cutoffMs } from './retention-list.mjs';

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

test('copy-verify: duplicate keys are ambiguous gaps, never verified', () => {
  const h = md5('q');
  const r = compare([{ path: 'W/a.pdf', size: 1, md5: h }, { path: 'W/b.pdf', size: 1, md5: h }],
    [{ path: 'w/A.pdf', size: 1, md5: h }, { path: 'W/a.pdf', size: 1, md5: h }, { path: 'W/b.pdf', size: 1, md5: h }]);
  assert.deepEqual(r.rows.map(x => x.status), ['ambiguous-path', 'verified']);
  const r2 = compare([{ path: 'x.pdf', size: 1, md5: h }, { path: 'X.pdf', size: 1, md5: h }], [{ path: 'x.pdf', size: 1, md5: h }]);
  assert.equal(r2.counts['ambiguous-path'], 2);
});

test('copy-verify: null or empty remote size never matches a 0-byte file', () => {
  const e = md5('');
  for (const size of [null, '', undefined, -1, '1.5']) {
    assert.equal(compare([{ path: 'z', size: 0, md5: e }], [{ path: 'z', size, md5: e }]).rows[0].status, 'mismatch-size');
  }
});

test('copy-verify CLI: empty local folder is not success', () => {
  const empty = mkdtempSync(join(tmpdir(), 'filetidy-empty-'));
  const remoteFile = join(empty, '..', `remote-empty-${Date.now()}.json`);
  writeFileSync(remoteFile, JSON.stringify([{ path: 'a', size: 1, md5: md5('a') }]));
  const p = spawnSync(process.execPath, [join(here, 'copy-verify.mjs'), '--local-dir', empty, '--remote-json', remoteFile], { encoding: 'utf8' });
  assert.equal(p.status, 2);
});

test('copy-verify CLI: an unreadable file never leaks its name to stdout or stderr', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = tree();
  writeFileSync(join(root, 'Work', 'Secret-Name-Fake.pdf'), 'x');
  chmodSync(join(root, 'Work', 'Secret-Name-Fake.pdf'), 0o000);
  const remoteFile = join(root, '..', `remote-leak-${Date.now()}.json`);
  writeFileSync(remoteFile, JSON.stringify([{ path: 'a', size: 1, md5: md5('a') }]));
  const p = spawnSync(process.execPath, [join(here, 'copy-verify.mjs'), '--local-dir', root, '--remote-json', remoteFile], { encoding: 'utf8' });
  assert.equal(p.status, 3);
  assert.doesNotMatch(p.stdout + p.stderr, /Secret-Name-Fake|Work/);
});

test('retention cutoff clamps month ends and rejects bad months', () => {
  assert.equal(new Date(cutoffMs(Date.UTC(2026, 2, 31), 1)).toISOString().slice(0, 10), '2026-02-28');
  assert.equal(new Date(cutoffMs(Date.UTC(2028, 1, 29), 12)).toISOString().slice(0, 10), '2027-02-28');
  for (const months of [-1, NaN, 1.5]) assert.throws(() => candidates([], { months }), /bad months/);
});

test('retention drops files that changed or vanished since verification', () => {
  const now = Date.UTC(2026, 11, 20); const old = Date.UTC(2025, 0, 1);
  const rows = ['same', 'edited', 'gone'].map(p => ({ path: p, size: 5, mtimeMs: old, status: 'verified' }));
  const stats = { same: { size: 5, mtimeMs: old }, edited: { size: 5, mtimeMs: old + 1 } };
  assert.deepEqual(candidates(rows, { now, statOf: p => stats[p] ?? null }).map(r => r.path), ['same']);
});

test('retention CLI rejects --months that is not a plain whole number', () => {
  for (const m of ['', ' ', '1e1', '-1']) {
    const p = spawnSync(process.execPath, [join(here, 'retention-list.mjs'), '--verify-json', 'x', '--local-dir', '.', '--out', 'y', '--months', m], { encoding: 'utf8' });
    assert.equal(p.status, 2, JSON.stringify(m));
  }
});

test('cloud-only file is a gap exclusively in two-way verification', () => {
  const shared = { path: 'a', size: 1, md5: md5('a') };
  const remote = [shared, { ...shared, path: 'b' }];
  assert.equal(compare([shared], remote).gaps, 0);
  assert.equal(compare([shared], remote, { bidirectional: true }).gaps, 1);
});
