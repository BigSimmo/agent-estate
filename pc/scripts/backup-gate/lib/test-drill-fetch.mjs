import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DRILL_KINDS, cleanUp, fetchLocal, findNewest, newestByName, newestFromListing, parseSha, stampOf } from './drill-fetch.mjs';

const mk = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'df-test-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('newest is picked by the timestamp in the name, for every kind', () => {
  const cases = {
    paperclip: ['paperclip-cloud-20260102-030000.tar.gz.age', 'paperclip-cloud-20260101-235959.tar.gz.age', 'paperclip-20270101-000000.sql.gz'],
    hermes: ['hermes-daily-20260102T192500Z.enc', 'hermes-daily-20260102T185701Z.enc', 'hermes-daily-20270101T000000Z.enc.sha256'],
    'hermes-full': [
      'hermes-monthly-20260109T192500Z.enc',
      'hermes-full-20260108T192500Z.enc',
      'hermes-weekly-20260101T192500Z.enc',
      'hermes-monthly-20270101T000000Z.enc.sha256',
      'hermes-full-20270101T000000Z.enc.sha256',
      'hermes-daily-20270101T000000Z.enc',
    ],
    openclaw: ['openclaw-cloud-20260102T202500Z.enc', 'openclaw-cloud-20251231T202500Z.enc', 'hermes-daily-20270101T000000Z.enc'],
    browsernode: ['OpenClaw-BrowserNode-20260102-041940.ocbackup', 'OpenClaw-BrowserNode-20260101-041940.ocbackup'],
    wardflow: ['ward-flow-dedicated-2026-01-02T180001Z-Ab3dEf_-.bundle', 'ward-flow-dedicated-2026-01-02.bundle', 'ward-flow-2027-01-01T180001Z-Ab3dEfGh.bundle', 'ward-flow-dedicated-2027-01-01T180001Z-Ab3dEfGh.bundle.metadata'],
  };
  for (const [kind, names] of Object.entries(cases)) {
    assert.equal(newestByName(kind, names).name, names[0], kind);
    assert.equal(newestByName(kind, [...names].reverse()).name, names[0], kind);
  }
  assert.equal(DRILL_KINDS.includes('hermes-full'), false);
  assert.deepEqual(DRILL_KINDS, ['paperclip', 'hermes', 'openclaw', 'browsernode', 'wardflow']);
  assert.equal(stampOf('hermes-full', 'hermes-monthly-20260109T192500Z.enc'), '20260109192500');
  assert.equal(stampOf('hermes-full', 'hermes-full-20260108T192500Z.enc'), '20260108192500');
  assert.equal(stampOf('hermes-full', 'hermes-weekly-20260101T192500Z.enc'), '20260101192500');
  assert.equal(stampOf('hermes-full', 'hermes-monthly-20270101T000000Z.enc.sha256'), undefined);
  assert.equal(stampOf('hermes-full', 'hermes-daily-20270101T000000Z.enc'), undefined);
  assert.equal(newestByName('hermes', ['notes.txt']), undefined);
  assert.equal(stampOf('nope', 'x'), undefined);
});

test('modified time is ignored', (t) => {
  const d = mk(t);
  fs.writeFileSync(path.join(d, 'hermes-daily-20260102T000000Z.enc'), 'new');
  fs.utimesSync(path.join(d, 'hermes-daily-20260102T000000Z.enc'), 1, 1);
  fs.writeFileSync(path.join(d, 'hermes-daily-20260101T000000Z.enc'), 'old');
  assert.equal(findNewest('hermes', { type: 'folder', dir: d }).name, 'hermes-daily-20260102T000000Z.enc');
});

test('dated folders: lists only dir and recent dated folders, and a newer folder holding an old archive does not win', () => {
  const old = 'openclaw-cloud-20260101T000000Z.enc', recent = 'openclaw-cloud-20260108T000000Z.enc';
  const tree = { R: ['2026-01-03', '2026-01-09', '2026-01-10', 'Legacy', ...Array.from({ length: 9 }, (_, i) => `2025-01-0${i + 1}`)], '2026-01-03': [old], '2026-01-09': [recent, `${recent}.sha256`, old], '2026-01-10': [old] };
  const listed = [];
  const best = findNewest('openclaw', { type: 'dated-folders', dir: 'R' }, (d) => { const k = path.basename(d); listed.push(k); return tree[k] ?? []; });
  assert.deepEqual([best.name, best.hasSha, path.basename(best.dir)], [recent, true, '2026-01-09']);
  assert.equal(listed.length, 7);
  assert.ok(!listed.includes('Legacy'));
});

test('aws listing: newest object, its size, and whether a checksum is published', () => {
  const text = '2026-01-01 03:00:00   10 hermes-daily-20260101T000000Z.enc\r\n2026-01-02 03:00:00   20 hermes-daily-20260102T000000Z.enc\r\n2026-01-02 03:00:00  100 hermes-daily-20260102T000000Z.enc.sha256\r\n                           PRE old/\r\n';
  const b = newestFromListing('hermes', text);
  assert.deepEqual([b.name, b.bytes, b.hasSha], ['hermes-daily-20260102T000000Z.enc', 20, true]);
  assert.equal(newestFromListing('hermes', ''), undefined);
});

test('fetchLocal copies one backup with its checksum, leaves the source alone, and rejects a bad checksum', async (t) => {
  const src = mk(t), dst = mk(t), name = 'hermes-daily-20260102T000000Z.enc', created = [];
  fs.writeFileSync(path.join(src, name), 'data');
  fs.writeFileSync(path.join(src, 'hermes-daily-20260101T000000Z.enc'), 'older');
  fs.writeFileSync(path.join(src, `${name}.sha256`), `${sha('data').toUpperCase()} *${name}\n`);
  const before = fs.readdirSync(src);
  assert.deepEqual(await fetchLocal('hermes', { type: 'folder', dir: src }, dst, created, 10000), { name, sha256: 'match' });
  assert.deepEqual(fs.readdirSync(dst).sort(), [name, `${name}.sha256`]);
  assert.deepEqual(fs.readdirSync(src), before);
  await assert.rejects(fetchLocal('hermes', { type: 'folder', dir: src }, dst, created, 10000), { code: 'EEXIST' }); // never overwrites
  fs.writeFileSync(path.join(src, `${name}.sha256`), `${sha('other')}  ${name}\n`);
  const dst2 = mk(t);
  await assert.rejects(fetchLocal('hermes', { type: 'folder', dir: src }, dst2, created, 10000), /checksum mismatch/);
  await assert.rejects(fetchLocal('openclaw', { type: 'folder', dir: src }, dst2, created, 10000), /no backup found/);
  assert.equal(parseSha('not a checksum'), undefined);
});

test('cleanUp removes only listed files and empty folders, and reports anything left', (t) => {
  const d = mk(t), sub = path.join(d, 'a'), mine = path.join(sub, 'mine'), repo = path.join(d, 'b');
  fs.mkdirSync(sub); fs.writeFileSync(mine, '1');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  assert.equal(cleanUp([mine], [sub]), true);
  assert.equal(cleanUp([], [repo]), false);
  assert.ok(fs.existsSync(path.join(repo, '.git')));
});
