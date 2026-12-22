// Made-up files and throwaway keys only. Needs `age` and `age-keygen` on PATH (fails without them).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { count, encrypt, verify, restore, scan, readManifest, parseIdentity } from './attachment-encrypt.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'attachment-encrypt.mjs');

function keypair() {
  const r = spawnSync('age-keygen', [], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'age-keygen is needed for these tests');
  return { identity: r.stdout.match(/AGE-SECRET-KEY-\S+/)[0], recipient: r.stdout.match(/public key: (age1\S+)/)?.[1] ?? r.stderr.match(/age1[0-9a-z]+/)[0] };
}
const KEY = keypair(), ESCROW = keypair(), WRONG = keypair();

const longName = 'Zebra-' + 'x'.repeat(180) + '.pdf';
const FILES = {
  'work/Fakename, Nobody - letter.pdf': 'made-up letter 1234',
  'work/Zoë Ünreal 测试 файл 🦘.docx': 'made-up non-English',
  [`work/${'deep-folder-name-that-is-long/'.repeat(8)}${longName}`]: 'made-up long path',
  'other/empty.txt': '',
  'big.bin': Buffer.alloc(300_000, 7),
};

function setup(t, files = FILES) {
  const base = fs.mkdtempSync(join(tmpdir(), 'att-enc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'src'), out = join(base, 'enc');
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, ...rel.split('/'));
    fs.mkdirSync(dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const opts = { out, recipients: [KEY.recipient, ESCROW.recipient], identity: KEY.identity, apply: true, minFreeMb: 0 };
  return { base, root, out, opts };
}
// Everything that must never change about the originals.
function snapshot(root) {
  return scan(root).files.map(f => [f.rel, f.size, f.mtimeMs, createHash('sha256').update(fs.readFileSync(f.full)).digest('hex')]);
}
const allOutputBytes = out => Buffer.concat(scan(out).files.map(f => Buffer.concat([Buffer.from(f.rel), fs.readFileSync(f.full)])));

test('count is read-only metadata and names nothing', t => {
  const { root, out } = setup(t);
  const before = snapshot(root);
  const r = count(root, { out });
  assert.equal(r.files, 5);
  assert.equal(r.bytes, Object.values(FILES).reduce((n, b) => n + Buffer.byteLength(b), 0));
  assert.ok(r.longPaths >= 1 && r.nonAsciiNames >= 1 && r.bytesFree > 0);
  assert.doesNotMatch(JSON.stringify(r), /Fakename|Zebra|work|letter/);
  assert.equal(fs.existsSync(out), false);
  assert.deepEqual(snapshot(root), before);
});

test('dry run writes nothing', async t => {
  const { root, out, opts } = setup(t);
  const r = await encrypt(root, { ...opts, apply: false });
  assert.equal(r.dryRun, true);
  assert.equal(r.enoughSpace, true);
  assert.equal(fs.existsSync(out), false);
});

test('copies every file, proves it, hides names, leaves originals alone, restores', async t => {
  const { base, root, out, opts } = setup(t);
  const before = snapshot(root);
  const r = await encrypt(root, opts);
  assert.deepEqual([r.copied, r.failed, r.changedDuringRun, r.verifiedCopies], [5, 0, 0, 5]);
  assert.deepEqual(snapshot(root), before);
  const bytes = allOutputBytes(out).toString('utf8');
  for (const secret of ['Fakename', 'Zebra', 'letter', '测试', 'made-up', 'AGE-SECRET-KEY']) assert.equal(bytes.includes(secret), false, secret);
  // Plaintext hashes are not in the clear either.
  assert.equal(bytes.includes(createHash('sha256').update('made-up letter 1234').digest('hex')), false);

  const v = await verify(root, opts);
  assert.deepEqual([v.copiesGood, v.copiesBad, v.sourceCovered, v.sourceNotCovered], [5, 0, 5, 0]);

  const to = join(base, 'restored');
  const back = await restore({ ...opts, to, identity: ESCROW.identity }).catch(e => e);
  assert.match(back.message, /different private key/); // folder is tied to the key that checked it
  const ok = await restore({ ...opts, to });
  assert.deepEqual([ok.restored, ok.failed], [5, 0]);
  assert.deepEqual(snapshot(to).map(x => [x[0], x[3]]), before.map(x => [x[0], x[3]]));
  await assert.rejects(restore({ ...opts, to }), /must be empty/);
});

test('second key can open a copy without this tool', async t => {
  const { root, out, opts } = setup(t, { 'a.txt': 'made-up' });
  await encrypt(root, opts);
  const [id] = readManifest(out).keys();
  const r = spawnSync('age', ['-d', '-i', '-', join(out, 'data', `${id}.age`)], { input: ESCROW.identity + '\n', encoding: 'utf8' });
  assert.equal(r.stdout, 'made-up');
});

test('resume does nothing twice, and finishes an interrupted run', async t => {
  const { root, out, opts } = setup(t);
  let n = 0;
  await assert.rejects(encrypt(root, opts, { afterFile: () => { if (++n === 2) throw Object.assign(new Error('power cut'), { interrupt: true }); } }), /power cut/);
  // A half-written copy and a half-written manifest line, as a hard stop would leave them.
  fs.writeFileSync(join(out, 'data', 'f'.repeat(40) + '.age.tmp'), 'partial');
  fs.appendFileSync(join(out, 'manifest.jsonl'), '{"id":"abc');
  fs.writeFileSync(join(out, '.lock'), '999999999');
  const r = await encrypt(root, opts);
  assert.deepEqual([r.alreadyDone, r.copied, r.failed], [2, 3, 0]);
  const again = await encrypt(root, opts);
  assert.deepEqual([again.alreadyDone, again.copied], [5, 0]);
  assert.equal(scan(out).files.filter(f => f.rel.endsWith('.tmp')).length, 0);
  assert.equal(readManifest(out).size, 5);
});

test('a copy finished but not yet listed is adopted, not remade', async t => {
  const { root, out, opts } = setup(t, { 'a.txt': 'made-up' });
  await encrypt(root, opts);
  const [id] = readManifest(out).keys();
  const copy = fs.readFileSync(join(out, 'data', `${id}.age`));
  fs.writeFileSync(join(out, 'manifest.jsonl'), '');
  const r = await encrypt(root, opts);
  assert.equal(r.copied, 1);
  assert.equal(r.damagedSetAside, 0);
  assert.deepEqual(fs.readFileSync(join(out, 'data', `${id}.age`)), copy);
});

for (const [what, damage] of [
  ['flipped byte', b => { b[b.length - 5] ^= 1; return b; }],
  ['cut short', b => b.subarray(0, b.length - 40)],
]) {
  test(`damaged copy (${what}) is found by verify, set aside and remade`, async t => {
    const { base, root, out, opts } = setup(t);
    await encrypt(root, opts);
    const file = join(out, 'data', `${[...readManifest(out).keys()][0]}.age`);
    const bad = damage(Buffer.from(fs.readFileSync(file)));
    fs.writeFileSync(file, bad);
    const v = await verify(root, { ...opts, namesOut: join(base, 'names.json') });
    assert.deepEqual([v.copiesGood, v.copiesBad, v.sourceNotCovered], [4, 1, 1]);
    assert.equal(JSON.parse(fs.readFileSync(join(base, 'names.json'))).length, 1);
    const r = await encrypt(root, opts);
    assert.deepEqual([r.copied, r.alreadyDone, r.damagedSetAside, r.failed], [1, 4, 1, 0]);
    const aside = fs.readdirSync(join(out, 'data')).filter(n => n.includes('.damaged-'));
    assert.deepEqual(fs.readFileSync(join(out, 'data', aside[0])), bad); // kept, not deleted
    assert.equal((await verify(root, opts)).copiesBad, 0);
  });
}

test('a copy damaged while being written is never accepted', async t => {
  const { root, out, opts } = setup(t, { 'a.txt': 'made-up' });
  const r = await encrypt(root, opts, { afterEncrypt: (_f, tmp) => { const b = fs.readFileSync(tmp); b[b.length - 1] ^= 1; fs.writeFileSync(tmp, b); } });
  assert.deepEqual([r.copied, r.failed], [0, 1]);
  assert.equal(readManifest(out).size, 0);
  assert.equal(scan(out).files.filter(f => f.rel.startsWith('data/')).length, 0);
});

test('a file changed mid-run is reported, not recorded, and picked up next time', async t => {
  const { root, out, opts } = setup(t, { 'a.txt': 'first version', 'b.txt': 'steady' });
  const r = await encrypt(root, opts, { afterEncrypt: f => { if (f.rel === 'a.txt') fs.appendFileSync(f.full, ' edited'); } });
  assert.deepEqual([r.copied, r.changedDuringRun], [1, 1]);
  assert.equal(readManifest(out).size, 1);
  const again = await encrypt(root, opts);
  assert.deepEqual([again.copied, again.alreadyDone], [1, 1]);
  // A later edit makes a second version; the first copy stays.
  fs.writeFileSync(join(root, 'a.txt'), 'third');
  await encrypt(root, opts);
  assert.equal(readManifest(out).size, 3);
});

test('removed and added files mid-run are counted', async t => {
  const { root, opts } = setup(t, { 'a.txt': '1', 'b.txt': '2' });
  const r = await encrypt(root, opts, { afterFile: f => { if (f.rel === 'a.txt') { fs.rmSync(join(root, 'b.txt')); fs.writeFileSync(join(root, 'c.txt'), '3'); } } });
  assert.deepEqual([r.changedDuringRun, r.newSinceStart], [1, 1]);
});

test('too little space: refused before anything is written', async t => {
  const { root, out, opts } = setup(t);
  await assert.rejects(encrypt(root, opts, { freeBytes: () => 1000 }), e => e.exitCode === 4);
  assert.equal(fs.existsSync(out), false);
});

test('disk fills mid-run: stops, leaves no partial copy, resumes', async t => {
  const { root, out, opts } = setup(t);
  let n = 0;
  const openWrite = p => {
    if (++n !== 4) return fs.openSync(p, 'wx');
    fs.writeFileSync(p, '');
    // /dev/full gives a real ENOSPC on Linux; elsewhere a read-only handle stands in for it.
    if (fs.existsSync('/dev/full')) return fs.openSync('/dev/full', 'w');
    throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  };
  await assert.rejects(encrypt(root, opts, { openWrite }), e => e.exitCode === 4);
  assert.equal(scan(out).files.filter(f => f.rel.endsWith('.tmp')).length, 0);
  assert.equal(fs.existsSync(join(out, '.lock')), false);
  const r = await encrypt(root, opts);
  assert.equal(r.failed, 0);
  assert.equal(r.copied + r.alreadyDone, 5);
});

test('refuses unsafe folders and wrong keys', async t => {
  const { base, root, out, opts } = setup(t);
  await assert.rejects(encrypt(root, { ...opts, out: join(root, 'enc') }), /must not contain each other/);
  await assert.rejects(encrypt(root, { ...opts, out: base }), /must not contain each other/);
  await assert.rejects(encrypt(root, { ...opts, identity: WRONG.identity }), /does not open/);
  assert.equal(scan(out).files.filter(f => f.rel.startsWith('data/')).length, 0);
  await assert.rejects(encrypt(root, { ...opts, recipients: [] }), /recipient/);
  await assert.rejects(encrypt(root, { ...opts, identity: '' }), /exactly one/);
  fs.mkdirSync(join(base, 'busy')); fs.writeFileSync(join(base, 'busy', 'x'), 'x');
  await assert.rejects(encrypt(root, { ...opts, out: join(base, 'busy') }), /not empty/);
});

test('beside puts the copies next to the source folder; links are not followed', async t => {
  const { base, root, opts } = setup(t, { 'a.txt': 'made-up' });
  fs.writeFileSync(join(base, 'outside.txt'), 'outside');
  let linked = true;
  try { fs.symlinkSync(join(base, 'outside.txt'), join(root, 'link.txt')); } catch { linked = false; } // Windows may not allow it
  const r = await encrypt(root, { ...opts, out: undefined, beside: true });
  assert.deepEqual([r.copied, r.linksSkipped], [1, linked ? 1 : 0]);
  assert.ok(fs.existsSync(join(base, 'src-encrypted', 'manifest.jsonl')));
});

test('command line: key on stdin, counts only on stdout, key never echoed', t => {
  const { root, out } = setup(t);
  const cli = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: 'utf8' });
  const pub = ['--recipient', KEY.recipient];
  const done = cli(['encrypt', root, '--out', out, ...pub, '--identity-stdin', '--apply', '--min-free-mb', '0'], `# created: today\r\n${KEY.identity}\r\n`);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(JSON.parse(done.stdout).copied, 5);
  const check = cli(['verify', root, '--out', out, '--identity-stdin'], KEY.identity);
  assert.equal(check.status, 0, check.stderr);
  const bad = cli(['encrypt', root, '--out', out, ...pub], '');
  assert.equal(bad.status, 2);
  const del = cli(['delete', root], '');
  assert.equal(del.status, 2);
  for (const r of [done, check, bad, del]) assert.doesNotMatch(r.stdout + r.stderr, /Fakename|Zebra|AGE-SECRET-KEY/);
});

test('stopped during first set-up: the next run carries on', async t => {
  const { root, out, opts } = setup(t, { 'a.txt': 'made-up' });
  fs.mkdirSync(join(out, 'data'), { recursive: true });
  fs.mkdirSync(join(out, 'records'));
  fs.writeFileSync(join(out, 'probe-1.tmp'), 'x');
  assert.equal((await encrypt(root, opts)).copied, 1);
  assert.equal(fs.existsSync(join(out, 'probe-1.tmp')), false);
});

test('older versions restore beside the newest, keeping their names', async t => {
  const { base, root, opts } = setup(t, { 'a.txt': 'old' });
  await encrypt(root, opts);
  fs.writeFileSync(join(root, 'a.txt'), 'new');
  fs.utimesSync(join(root, 'a.txt'), new Date(), new Date(Date.now() + 60_000));
  await encrypt(root, opts);
  const to = join(base, 'back');
  const r = await restore({ ...opts, to });
  assert.deepEqual([r.restored, r.olderVersions], [2, 1]);
  assert.equal(fs.readFileSync(join(to, 'a.txt'), 'utf8'), 'new');
  const dir = fs.readdirSync(to).find(n => n.startsWith('older-version-'));
  assert.equal(fs.readFileSync(join(to, dir, 'a.txt'), 'utf8'), 'old');
});

test('missing age is reported plainly', async t => {
  const { root, opts } = setup(t, { 'a.txt': 'made-up' });
  await assert.rejects(encrypt(root, { ...opts, age: 'no-such-age-binary' }), /age was not found/);
});

test('identity parsing', () => {
  assert.equal(parseIdentity(`\uFEFF${KEY.identity}\n`), KEY.identity);
  assert.throws(() => parseIdentity(`${KEY.identity}\n${WRONG.identity}`));
});

test('the problems report never replaces an original or any other existing file', async t => {
  const { base, root, opts } = setup(t);
  await encrypt(root, opts);
  const added = join(root, 'added-later.txt');
  fs.writeFileSync(added, 'original text');
  const other = join(base, 'other.txt');
  fs.writeFileSync(other, 'keep me');
  for (const namesOut of [added, join(root, 'new-report.json'), other]) {
    await assert.rejects(verify(root, { ...opts, namesOut }), /--names-out/);
    await assert.rejects(encrypt(root, { ...opts, namesOut }), /--names-out/);
  }
  assert.equal(fs.readFileSync(added, 'utf8'), 'original text');
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep me');
  assert.equal(fs.existsSync(join(root, 'new-report.json')), false);
  if (process.platform !== 'win32') {
    const link = join(base, 'link.json');
    fs.symlinkSync(added, link);
    await assert.rejects(verify(root, { ...opts, namesOut: link }), /--names-out/);
  }
  await verify(root, { ...opts, namesOut: join(base, 'report.json') });
  assert.equal(JSON.parse(fs.readFileSync(join(base, 'report.json'))).length, 1);
});
