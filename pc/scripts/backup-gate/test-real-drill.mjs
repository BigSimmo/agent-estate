import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runDrill } from './real-drill.mjs';
import { encryptL308 } from './kinds/browsernode.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const has = (bin, args = ['--version']) => spawnSync(bin, args, { stdio: 'ignore', timeout: 10000 }).error?.code !== 'ENOENT';
const HAS_AGE = has('age') && has('age-keygen', ['-h']) && has('tar');
const HAS_GIT = has('git');
const SECRET_NAMES = ['secret-name-one.txt', 'secret-name-two.txt'];
const PASS = 'throwaway-passphrase-' + crypto.randomBytes(6).toString('hex');
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });

const mk = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-test-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const snapshot = (d) => JSON.stringify(fs.readdirSync(d, { recursive: true }).sort().map((f) => [f, fs.statSync(path.join(d, f)).mtimeMs]));

function frame(h, data) { const j = Buffer.from(JSON.stringify(h)); const l = Buffer.alloc(4); l.writeUInt32BE(j.length); return Buffer.concat([l, j, data || Buffer.alloc(0)]); }
function makeOcenc(files) {
  const parts = [Buffer.from('OCBK1\n')];
  for (const [p, d] of Object.entries(files)) parts.push(frame({ p, t: 'f', s: d.length }, d));
  parts.push(Buffer.alloc(4));
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const wrapped = crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(zlib.gzipSync(Buffer.concat(parts))), c.final()]);
  const wl = Buffer.alloc(2); wl.writeUInt16BE(wrapped.length);
  return Buffer.concat([Buffer.from('OCENC1'), wl, wrapped, iv, ct, c.getAuthTag()]);
}
const crcT = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t.push(c >>> 0); } return t; })();
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function makeZip(files) { // deflate zip writer
  const locals = [], cds = []; let off = 0;
  for (const [name, data] of Object.entries(files)) {
    const nb = Buffer.from(name), cd = zlib.deflateRawSync(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc(data), 14); lh.writeUInt32LE(cd.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc(data), 16); ch.writeUInt32LE(cd.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    locals.push(lh, nb, cd); cds.push(ch, nb); off += 30 + nb.length + cd.length;
  }
  const cdBuf = Buffer.concat(cds), eo = Buffer.alloc(22);
  eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(Object.keys(files).length, 8); eo.writeUInt16LE(Object.keys(files).length, 10); eo.writeUInt32LE(cdBuf.length, 12); eo.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cdBuf, eo]);
}

// Builds a location dir per kind holding one fake backup. Returns { locations, ageIdentity? }.
function fixtures(t, { age = HAS_AGE, git = HAS_GIT } = {}) {
  const root = mk(t), loc = {}; const keys = {};
  fs.mkdirSync(path.join(root, 'oc')); loc.ocenc = path.join(root, 'oc');
  fs.writeFileSync(path.join(loc.ocenc, 'old.enc'), makeOcenc({ 'x': Buffer.from('old') }));
  fs.utimesSync(path.join(loc.ocenc, 'old.enc'), new Date(Date.now() - 864e5 * 3), new Date(Date.now() - 864e5 * 3));
  fs.writeFileSync(path.join(loc.ocenc, 'new.enc'), makeOcenc({ [SECRET_NAMES[0]]: Buffer.from('hello'), ['d/' + SECRET_NAMES[1]]: crypto.randomBytes(100), e: Buffer.alloc(0) }));
  fs.mkdirSync(path.join(root, 'bn')); loc.browsernode = path.join(root, 'bn');
  fs.writeFileSync(path.join(loc.browsernode, 'a.ocbackup'), encryptL308(makeZip({ 'manifest.json': Buffer.from('{}'), [SECRET_NAMES[0]]: Buffer.from('abc'), 'z/q.bin': crypto.randomBytes(50) }), PASS));
  if (age) {
    fs.mkdirSync(path.join(root, 'pc')); loc.paperclip = path.join(root, 'pc');
    const kf = path.join(root, 'k.key');
    spawnSync('age-keygen', ['-o', kf], { stdio: 'ignore' });
    keys.age = fs.readFileSync(kf, 'utf8').split('\n').find((l) => l.startsWith('AGE-SECRET-KEY-'));
    const pub = spawnSync('age-keygen', ['-y', kf]).stdout.toString().trim();
    const src = path.join(root, 'src'); fs.mkdirSync(src);
    for (const n of SECRET_NAMES) fs.writeFileSync(path.join(src, n), 'data ' + n);
    const tgz = path.join(root, 'p.tar.gz');
    spawnSync('tar', ['-czf', 'p.tar.gz', '-C', src, ...SECRET_NAMES], { cwd: root });
    spawnSync('age', ['-e', '-r', pub, '-o', path.join(loc.paperclip, 'p.tar.gz.age'), tgz]);
    fs.rmSync(kf);
  }
  if (git) {
    fs.mkdirSync(path.join(root, 'wf')); loc.wardflow = path.join(root, 'wf');
    const s = path.join(root, 'gsrc'); fs.mkdirSync(s);
    const g = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: s });
    g('init', '-q'); fs.writeFileSync(path.join(s, SECRET_NAMES[0]), 'x'); fs.writeFileSync(path.join(s, 'b'), 'y');
    g('add', '.'); g('commit', '-q', '-m', 'm'); g('bundle', 'create', path.join(loc.wardflow, 'w.bundle'), '--all');
  }
  return { loc, keys, root };
}
const provider = (keys) => async (kind) => ({ paperclip: keys.age, ocenc: PEM, browsernode: PASS }[kind]);
const tmpClean = (d) => assert.deepEqual(fs.readdirSync(d), [], 'temp folder must be wiped');
const noNames = (r) => { const s = JSON.stringify(r); for (const n of SECRET_NAMES) assert.ok(!s.includes(n.replace('.txt', ''))); assert.ok(!s.includes(PASS)); assert.ok(!s.includes('PRIVATE KEY')); };

test('dry run lists newest per kind and writes nothing', async (t) => {
  const { loc, root } = fixtures(t); const tmpRoot = mk(t);
  const before = snapshot(root);
  const calls = [];
  const r = await runDrill({ locations: loc, tmpRoot, keyProvider: async (k) => { calls.push(k); return 'x'; } });
  assert.equal(r.ok, true);
  assert.equal(snapshot(root), before);
  tmpClean(tmpRoot);
  assert.deepEqual(calls, [], 'dry run never asks for keys');
  const oc = r.kinds.find((k) => k.kind === 'ocenc');
  assert.equal(oc.newest.name, 'new.enc');
  assert.equal(typeof oc.newest.ageHours, 'number'); assert.ok(oc.newest.bytes > 0);
  assert.equal(oc.files, 0);
});

test('--apply restores and counts, temp wiped, no names in output', async (t) => {
  const { loc, keys } = fixtures(t); const tmpRoot = mk(t);
  const r = await runDrill({ locations: loc, apply: true, tmpRoot, keyProvider: provider(keys) });
  tmpClean(tmpRoot); noNames(r);
  const by = Object.fromEntries(r.kinds.map((k) => [k.kind, k]));
  assert.equal(by.ocenc.ok, true); assert.equal(by.ocenc.files, 3);
  assert.equal(by.browsernode.ok, true); assert.equal(by.browsernode.files, 2);
  if (HAS_AGE) { assert.equal(by.paperclip.ok, true); assert.equal(by.paperclip.files, 2); } else assert.equal(by.paperclip.skipped, true);
  if (HAS_GIT) { assert.equal(by['wardflow-bundle'].ok, true); assert.equal(by['wardflow-bundle'].files, 2); } else assert.equal(by['wardflow-bundle'].skipped, true);
  assert.equal(r.ok, true); assert.equal(r.failed, 0);
  for (const k of r.kinds) assert.ok(!('newest' in k));
});

test('failures (wrong key, corrupt backup) are generic and wipe temp', async (t) => {
  const { loc, keys } = fixtures(t); const tmpRoot = mk(t);
  const wrong = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const r = await runDrill({ locations: loc, apply: true, tmpRoot, keyProvider: async (k) => (k === 'ocenc' ? wrong : k === 'browsernode' ? 'wrong' : keys.age) });
  tmpClean(tmpRoot); noNames(r);
  assert.equal(r.ok, false);
  assert.equal(r.kinds.find((k) => k.kind === 'ocenc').reason, 'decrypt failed');
  assert.equal(r.kinds.find((k) => k.kind === 'browsernode').reason, 'decrypt failed');
  if (HAS_GIT) {
    fs.writeFileSync(path.join(loc.wardflow, 'w.bundle'), 'corrupt');
    const r2 = await runDrill({ locations: { wardflow: loc.wardflow }, apply: true, tmpRoot });
    tmpClean(tmpRoot);
    assert.equal(r2.kinds.find((k) => k.kind === 'wardflow-bundle').reason, 'integrity check failed');
  }
});

test('a thrown key provider fails that kind only and wipes temp', async (t) => {
  const { loc, keys } = fixtures(t); const tmpRoot = mk(t);
  const r = await runDrill({ locations: loc, apply: true, tmpRoot, keyProvider: async (k) => { if (k === 'ocenc') throw new Error('boom ' + PASS); return provider(keys)(k); } });
  tmpClean(tmpRoot); noNames(r);
  const oc = r.kinds.find((k) => k.kind === 'ocenc');
  assert.equal(oc.ok, false); assert.equal(oc.reason, 'restore failed');
  assert.equal(r.kinds.find((k) => k.kind === 'browsernode').ok, true);
});

test('a hung provider times out and wipes temp', async (t) => {
  const { loc } = fixtures(t, { age: false, git: false }); const tmpRoot = mk(t);
  const r = await runDrill({ locations: { ocenc: loc.ocenc }, apply: true, tmpRoot, timeoutMs: 100, keyProvider: () => new Promise(() => {}) });
  tmpClean(tmpRoot);
  assert.equal(r.kinds.find((k) => k.kind === 'ocenc').reason, 'timeout');
  assert.equal(r.ok, false);
});

test('unconfigured kinds are skipped; empty dir fails; all-skipped is not ok', async (t) => {
  const empty = mk(t);
  const r = await runDrill({ locations: { ocenc: empty } });
  assert.equal(r.kinds.find((k) => k.kind === 'ocenc').reason, 'no backup found');
  assert.equal(r.skipped, 3); assert.equal(r.ok, false);
  const none = await runDrill({});
  assert.equal(none.ok, false);
});

test('CLI: dry run default, JSON shape, exit codes', async (t) => {
  const { loc } = fixtures(t);
  const cfg = path.join(mk(t), 'c.json'); fs.writeFileSync(cfg, JSON.stringify({ ocenc: loc.ocenc, browsernode: loc.browsernode }));
  const r = spawnSync(process.execPath, [path.join(HERE, 'real-drill.mjs'), '--config', cfg], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(j), ['checkedAt', 'ok', 'passed', 'failed', 'skipped', 'kinds']);
  assert.ok(j.kinds.find((k) => k.kind === 'ocenc').newest);
  assert.equal(spawnSync(process.execPath, [path.join(HERE, 'real-drill.mjs'), '--bogus']).status, 2);
  // --apply without keys: fails (exit 1), nothing leaked
  const a = spawnSync(process.execPath, [path.join(HERE, 'real-drill.mjs'), '--config', cfg, '--apply'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(a.status, 1); assert.equal(JSON.parse(a.stdout).kinds.find((k) => k.kind === 'ocenc').reason, 'key unavailable');
});

test('a failing temp wipe fails that kind only, later kinds still run', async (t) => {
  const { loc, keys } = fixtures(t, { age: false, git: false }); const tmpRoot = mk(t);
  const real = (d) => fs.rmSync(d, { recursive: true, force: true });
  const r = await runDrill({ locations: loc, apply: true, tmpRoot, keyProvider: provider(keys), rm: (d) => { real(d); if (path.basename(d).startsWith('real-drill-ocenc-')) throw new Error('EBUSY ' + PASS); } });
  const by = Object.fromEntries(r.kinds.map((k) => [k.kind, k]));
  assert.equal(by.ocenc.ok, false); assert.equal(by.ocenc.reason, 'temp wipe failed');
  assert.equal(by.browsernode.ok, true);
  assert.equal(r.ok, false); noNames(r);
});

test('missing tool under --apply fails (not skipped)', async (t) => {
  const { loc } = fixtures(t, { age: false, git: true }); const tmpRoot = mk(t);
  const oldPath = process.env.PATH; process.env.PATH = mk(t);
  let r; try { r = await runDrill({ locations: { wardflow: loc.wardflow }, apply: true, tmpRoot }); } finally { process.env.PATH = oldPath; }
  const k = r.kinds.find((x) => x.kind === 'wardflow-bundle');
  assert.equal(k.ok, false); assert.equal(k.reason, 'tool missing'); assert.ok(!k.skipped);
});

test('zip entry inflating past its declared size is rejected', async (t) => {
  const { verifyZip } = await import('./real-drill.mjs');
  const z = makeZip({ 'manifest.json': Buffer.from('{}'), a: Buffer.alloc(5000, 1) });
  assert.equal(verifyZip(z), 1);
  const i = z.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); // central header of first entry
  const bad = Buffer.from(z); bad.writeUInt32LE(2, i + 24); // usize too small
  assert.throws(() => verifyZip(bad));
});

test('CLI: null / non-object config is a clean usage error', async (t) => {
  const d = mk(t);
  for (const body of ['null', '[]', '5']) {
    const cfg = path.join(d, 'c.json'); fs.writeFileSync(cfg, body);
    const r = spawnSync(process.execPath, [path.join(HERE, 'real-drill.mjs'), '--config', cfg], { encoding: 'utf8' });
    assert.equal(r.status, 2); assert.ok(!r.stderr.includes('TypeError'));
  }
});

// Windows (MSYS tar) stores the link as a plain copy, so there is no symlink to detect there.
test('symlink in restored paperclip archive is an integrity failure', { skip: !HAS_AGE || process.platform === 'win32' }, async (t) => {
  const root = mk(t), tmpRoot = mk(t); const loc = path.join(root, 'pc'); fs.mkdirSync(loc);
  const kf = path.join(root, 'k.key'); spawnSync('age-keygen', ['-o', kf], { stdio: 'ignore' });
  const key = fs.readFileSync(kf, 'utf8').split('\n').find((l) => l.startsWith('AGE-SECRET-KEY-'));
  const pub = spawnSync('age-keygen', ['-y', kf]).stdout.toString().trim();
  const src = path.join(root, 'src'); fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'a'), 'x'); fs.symlinkSync('a', path.join(src, 'ln'));
  const tgz = path.join(root, 'p.tar.gz'); spawnSync('tar', ['-czf', 'p.tar.gz', '-C', src, 'a', 'ln'], { cwd: root });
  spawnSync('age', ['-e', '-r', pub, '-o', path.join(loc, 'p.tar.gz.age'), tgz]);
  const r = await runDrill({ locations: { paperclip: loc }, apply: true, tmpRoot, keyProvider: async () => key });
  assert.equal(r.kinds[0].ok, false); assert.equal(r.kinds[0].reason, 'integrity check failed'); tmpClean(tmpRoot);
});

// ---- --post to the hub (local http server stands in for edge.joshsimpson.me) ----
import http from 'node:http';
import { spawn } from 'node:child_process';
import { realHubBody } from './real-drill.mjs';

// Same rules as edge-platform src/backupGate.ts validateBackupGate (shape only).
function hubAccepts(b) {
  const int = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;
  assert.match(b.checkedAt, /^\d{4}-\d\d-\d\dT/); assert.equal(typeof b.ok, 'boolean');
  for (const f of ['passed', 'failed', 'skipped']) assert.ok(int(b[f]), f);
  assert.ok(Array.isArray(b.kinds) && b.kinds.length <= 20);
  for (const k of b.kinds) {
    assert.match(k.kind, /^[a-z0-9][a-z0-9-]{0,39}$/); assert.equal(typeof k.ok, 'boolean');
    assert.ok(int(k.files) && int(k.msElapsed)); assert.equal(typeof k.skipped, 'boolean');
    if (k.reason !== undefined) assert.ok(typeof k.reason === 'string' && k.reason.length <= 160);
  }
}
async function hub(status = 200) {
  const got = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => { b += d; });
    req.on('end', () => { got.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: b }); res.statusCode = status; res.end('{}'); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${srv.address().port}/api/backup-gate`, close: () => new Promise((r) => srv.close(r)) };
}
const cli = (args, env) => new Promise((resolve) => {
  const c = spawn(process.execPath, [path.join(HERE, 'real-drill.mjs'), ...args], { env: { PATH: process.env.PATH, ...env } });
  let out = '', err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (status) => resolve({ status, out, err }));
});
const KEYENV = { DRILL_OCENC_PRIVATE_KEY: PEM, DRILL_BROWSERNODE_PASSPHRASE: PASS };
const cfgFor = (t, loc) => { const p = path.join(mk(t), 'c.json'); fs.writeFileSync(p, JSON.stringify({ ocenc: loc.ocenc, browsernode: loc.browsernode })); return p; };

test('--post sends a hub-valid, counts-only body with the bearer token; --out written first', async (t) => {
  const { loc } = fixtures(t, { age: false, git: false }); const h = await hub(); t.after(h.close);
  const outFile = path.join(mk(t), 'r.json');
  const r = await cli(['--config', cfgFor(t, loc), '--apply', '--out', outFile, '--post', h.url], { ...KEYENV, EDGE_HUB_TOKEN: 'tok-123' });
  assert.equal(r.status, 0, r.err);
  assert.equal(h.got.length, 1); assert.equal(h.got[0].method, 'POST'); assert.equal(h.got[0].auth, 'Bearer tok-123');
  const b = JSON.parse(h.got[0].body); hubAccepts(b);
  assert.deepEqual(b.kinds.map((k) => k.kind).sort(), ['real-browsernode', 'real-ocenc', 'real-paperclip', 'real-wardflow-bundle']);
  assert.equal(b.kinds.find((k) => k.kind === 'real-ocenc').files, 3);
  const raw = h.got[0].body; for (const n of ['new.enc', 'old.enc', 'a.ocbackup', 'newest', 'ageHours', 'tok-123', 'PRIVATE KEY', PASS, ...SECRET_NAMES.map((x) => x.replace('.txt', ''))]) assert.ok(!raw.includes(n), n);
  assert.ok(!r.out.includes('tok-123') && !r.err.includes('tok-123'));
  assert.equal(JSON.parse(fs.readFileSync(outFile, 'utf8')).kinds.length, 4);
});

test('--post failure (hub 500, no token, unreachable) exits 3 after writing --out and printing JSON', async (t) => {
  const { loc } = fixtures(t, { age: false, git: false });
  const cfg = cfgFor(t, loc);
  const bad = await hub(500); t.after(bad.close);
  for (const [url, env] of [[bad.url, { EDGE_HUB_TOKEN: 'x' }], [bad.url, {}], ['http://127.0.0.1:1/x', { EDGE_HUB_TOKEN: 'x' }]]) {
    const outFile = path.join(mk(t), 'r.json');
    const r = await cli(['--config', cfg, '--apply', '--out', outFile, '--post', url], { ...KEYENV, ...env });
    assert.equal(r.status, 3, r.err); assert.match(r.err, /post FAILED/);
    assert.equal(JSON.parse(r.out).kinds.length, 4); assert.ok(fs.existsSync(outFile));
  }
});

test('--post is refused without --apply or with a non-https remote URL; dry run never posts', async (t) => {
  const { loc } = fixtures(t, { age: false, git: false }); const h = await hub(); t.after(h.close);
  const cfg = cfgFor(t, loc);
  assert.equal((await cli(['--config', cfg, '--post', h.url], { EDGE_HUB_TOKEN: 'x' })).status, 2);
  assert.equal((await cli(['--config', cfg, '--apply', '--post', 'http://example.com/x'], { EDGE_HUB_TOKEN: 'x' })).status, 2);
  assert.equal(h.got.length, 0);
});

test('a failed drill is still posted (red tile), with generic reasons only', async (t) => {
  const { loc } = fixtures(t, { age: false, git: false }); const h = await hub(); t.after(h.close);
  const r = await cli(['--config', cfgFor(t, loc), '--apply', '--post', h.url], { EDGE_HUB_TOKEN: 'x' }); // no keys
  assert.equal(r.status, 1);
  const b = JSON.parse(h.got[0].body); hubAccepts(b); assert.equal(b.ok, false);
  assert.equal(b.kinds.find((k) => k.kind === 'real-ocenc').reason, 'key unavailable');
});

test('realHubBody drops newest/extra fields and cuts reasons', () => {
  const b = realHubBody({ checkedAt: new Date().toISOString(), ok: true, passed: 1, failed: 0, skipped: 0, kinds: [{ kind: 'ocenc', ok: true, files: 1, msElapsed: 2, newest: { name: 'secret.enc' }, reason: 'r'.repeat(300) }] });
  hubAccepts(b); assert.ok(!JSON.stringify(b).includes('secret.enc'));
});

// ---- JOSA drill defects (20 Dec): one-line key on the W5 path, timeouts, several ocenc folders ----
import { expandTargets, parseArgs, hubKind, DEFAULT_TIMEOUT_MS, RESTORE } from './real-drill.mjs';

test('a one-line PEM key restores a W5 (Hermes-style) envelope through the drill', async (t) => {
  const { restoreW5Envelope } = await import('./lib/w5-envelope-decrypt.mjs');
  // Same shape as lib/test-w5 lanef fixture, kept tiny: 1 chunk.
  const key = crypto.randomBytes(32), prefix = crypto.randomBytes(8);
  const payload = Buffer.from('synthetic w5 payload');
  const sha = (d) => crypto.createHash('sha256').update(d).digest();
  const u32 = (n) => Buffer.from(n.toString(16).padStart(8, '0'), 'hex');
  const fp = sha(publicKey.export({ type: 'spki', format: 'der' }));
  const header = Buffer.from(JSON.stringify({ format: 'lanef-backup-v1', cipher: 'AES-256-GCM chunked', chunk: 1024, nonce_prefix: prefix.toString('hex'),
    wrapped_key: crypto.publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, key).toString('base64'), pub_sha256_der: fp.toString('hex'),
    plaintext_sha256: sha(payload).toString('hex'), plaintext_bytes: payload.length }));
  const counter = u32(0), c = crypto.createCipheriv('aes-256-gcm', key, Buffer.concat([prefix, counter]));
  c.setAAD(Buffer.concat([Buffer.from('lanef-v1|'), counter, Buffer.from([1])]));
  const enc = Buffer.concat([c.update(payload), c.final(), c.getAuthTag()]);
  const dir = mk(t), file = path.join(dir, 'x.enc');
  fs.writeFileSync(file, Buffer.concat([u32(header.length), header, u32(enc.length), enc]));
  const flat = PEM.trim().replace(/\n/g, ' ');
  assert.ok(!flat.includes('\n'));
  const out = path.join(dir, 'f0');
  assert.equal(restoreW5Envelope(file, out, flat), 1);
  assert.deepEqual(fs.readFileSync(out), payload);
});

test('the configured timeout reaches the restorer without a 60 s cap', async (t) => {
  assert.equal(DEFAULT_TIMEOUT_MS, 600000);
  const root = mk(t); fs.mkdirSync(path.join(root, 'w')); fs.writeFileSync(path.join(root, 'w', 'a.bundle'), 'x');
  const seen = [];
  const restorers = { ...RESTORE, 'wardflow-bundle': async ({ timeoutMs }) => { seen.push(timeoutMs); return 1; } };
  await runDrill({ locations: { wardflow: path.join(root, 'w') }, apply: true, tmpRoot: mk(t), timeoutMs: 900000, restorers });
  await runDrill({ locations: { wardflow: path.join(root, 'w') }, apply: true, tmpRoot: mk(t), restorers });
  assert.deepEqual(seen, [900000, 600000]);
});

test('the configured timeout reaches the git child (a stub git that hangs is killed at that limit)', { skip: process.platform === 'win32' }, async (t) => {
  const bin = mk(t); fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nsleep 20\n', { mode: 0o755 });
  const dir = mk(t), tmp = mk(t); fs.writeFileSync(path.join(dir, 'a.bundle'), 'x');
  const oldPath = process.env.PATH; process.env.PATH = bin + path.delimiter + oldPath;
  const t0 = Date.now();
  try { await assert.rejects(RESTORE['wardflow-bundle']({ file: path.join(dir, 'a.bundle'), tmp, timeoutMs: 400 }), { reason: 'timeout' }); }
  finally { process.env.PATH = oldPath; }
  assert.ok(Date.now() - t0 < 10000);
});

test('the children of one restore share the time limit, and a restore that runs out is wiped', { skip: process.platform === 'win32' }, async (t) => {
  const bin = mk(t); // each step is well inside the limit on its own; together they are not
  fs.writeFileSync(path.join(bin, 'age'), '#!/bin/sh\nsleep 0.6\necho made-up > "$5"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'tar'), '#!/bin/sh\nsleep 0.6\ncase "$1" in\n-tzf) echo a.txt ;;\n*) echo x > x/a.txt ;;\nesac\n', { mode: 0o755 });
  const dir = mk(t), tmpRoot = mk(t); fs.writeFileSync(path.join(dir, 'a.age'), 'x');
  const oldPath = process.env.PATH; process.env.PATH = bin + path.delimiter + oldPath;
  let r;
  try { r = await runDrill({ locations: { paperclip: dir }, apply: true, timeoutMs: 1500, tmpRoot, keyProvider: async () => 'made-up-key' }); }
  finally { process.env.PATH = oldPath; }
  const k = r.kinds.find((x) => x.kind === 'paperclip');
  assert.deepEqual([k.ok, k.reason], [false, 'timeout']);
  assert.deepEqual(fs.readdirSync(tmpRoot), []);
});

test('expandTargets: single string keeps the name ocenc; list gives ocenc:<folder>; hermes/openclaw are explicit', () => {
  const names = (l) => expandTargets(l).map((x) => x.name);
  assert.deepEqual(names({ ocenc: '/b/one' }), ['paperclip', 'ocenc', 'browsernode', 'wardflow-bundle']);
  assert.deepEqual(names({}), ['paperclip', 'ocenc', 'browsernode', 'wardflow-bundle']);
  assert.deepEqual(names({ ocenc: ['/b/hermes-cloud', 'C:\\Backups\\openclaw-cloud\\'] }), ['paperclip', 'ocenc:hermes-cloud', 'ocenc:openclaw-cloud', 'browsernode', 'wardflow-bundle']);
  assert.deepEqual(names({ ocenc: ['/a/x', '/b/x'] }).filter((n) => n.startsWith('ocenc')), ['ocenc:x', 'ocenc:x-2']);
  assert.deepEqual(names({ hermes: '/h', openclaw: '/o' }), ['paperclip', 'hermes', 'openclaw', 'browsernode', 'wardflow-bundle']);
  assert.equal(hubKind('ocenc:Hermes_Cloud'), 'real-ocenc-hermes-cloud');
  assert.match(hubKind('ocenc:' + 'x'.repeat(80)), /^[a-z0-9][a-z0-9-]{0,39}$/);
});

test('hermes and openclaw folders are both restored and reported as separate entries, with the shared key', async (t) => {
  const root = mk(t), tmpRoot = mk(t);
  for (const d of ['hermes', 'openclaw']) fs.mkdirSync(path.join(root, d));
  fs.writeFileSync(path.join(root, 'hermes', 'h.enc'), makeOcenc({ a: Buffer.from('1'), b: Buffer.from('2') }));
  fs.writeFileSync(path.join(root, 'openclaw', 'o.enc'), makeOcenc({ a: Buffer.from('1') }));
  const asked = [];
  const r = await runDrill({ locations: { hermes: path.join(root, 'hermes'), openclaw: path.join(root, 'openclaw') }, apply: true, tmpRoot, keyProvider: async (k) => { asked.push(k); return PEM; } });
  tmpClean(tmpRoot);
  const by = Object.fromEntries(r.kinds.map((k) => [k.kind, k]));
  assert.equal(by.hermes.ok, true); assert.equal(by.hermes.files, 2);
  assert.equal(by.openclaw.ok, true); assert.equal(by.openclaw.files, 1);
  assert.ok(!('ocenc' in by));
  assert.deepEqual([...new Set(asked)], ['ocenc']);
  // list form
  const r2 = await runDrill({ locations: { ocenc: [path.join(root, 'hermes'), path.join(root, 'openclaw')] }, apply: true, tmpRoot, keyProvider: async () => PEM });
  const by2 = Object.fromEntries(r2.kinds.map((k) => [k.kind, k]));
  assert.equal(by2['ocenc:hermes'].files, 2); assert.equal(by2['ocenc:openclaw'].files, 1);
  hubAccepts(realHubBody(r2));
});

test('CLI/config: repeated --ocenc, JSON array, hermes/openclaw keys, single string stays a string', (t) => {
  const d = mk(t); const cfg = path.join(d, 'c.json');
  const q = (x) => path.resolve(x);
  assert.equal(parseArgs(['--ocenc', '/a/one']).locations.ocenc, q('/a/one'));
  assert.deepEqual(parseArgs(['--ocenc', '/a/one', '--ocenc', '/a/two']).locations.ocenc, [q('/a/one'), q('/a/two')]);
  assert.deepEqual(parseArgs(['--hermes', '/h', '--openclaw', '/o']).locations, { hermes: q('/h'), openclaw: q('/o') });
  fs.writeFileSync(cfg, JSON.stringify({ ocenc: ['/a/one', '/a/two'], hermes: '/h', openclaw: '/o', paperclip: '/p' }));
  assert.deepEqual(parseArgs(['--config', cfg]).locations, { ocenc: [q('/a/one'), q('/a/two')], hermes: q('/h'), openclaw: q('/o'), paperclip: q('/p') });
  assert.equal(parseArgs(['--config', cfg, '--ocenc', '/z']).locations.ocenc, q('/z'), 'flag overrides config');
  fs.writeFileSync(cfg, JSON.stringify({ ocenc: '/legacy' }));
  assert.equal(parseArgs(['--config', cfg]).locations.ocenc, q('/legacy'));
});

test('hermes-full target expands, parses via CLI/--config, restores with shared ocenc key, and wipes temp', async (t) => {
  const names = (l) => expandTargets(l).map((x) => x.name);
  assert.deepEqual(
    names({ hermes: '/h', 'hermes-full': '/hf', openclaw: '/o' }),
    ['paperclip', 'hermes', 'hermes-full', 'openclaw', 'browsernode', 'wardflow-bundle'],
  );
  assert.equal(hubKind('hermes-full'), 'real-hermes-full');

  const d = mk(t);
  const cfg = path.join(d, 'c-full.json');
  const q = (x) => path.resolve(x);
  assert.deepEqual(parseArgs(['--hermes-full', '/hf']).locations, { 'hermes-full': q('/hf') });
  fs.writeFileSync(cfg, JSON.stringify({ 'hermes-full': '/hf' }));
  assert.deepEqual(parseArgs(['--config', cfg]).locations, { 'hermes-full': q('/hf') });
  assert.equal(parseArgs(['--config', cfg, '--hermes-full', '/hf-override']).locations['hermes-full'], q('/hf-override'));

  const dir = mk(t);
  const tmpRoot = mk(t);
  fs.writeFileSync(path.join(dir, 'hermes-full-20261228T000000Z.enc'), makeOcenc({ a: Buffer.from('1'), b: Buffer.from('2'), c: Buffer.from('3') }));
  const asked = [];
  const r = await runDrill({
    locations: { 'hermes-full': dir },
    apply: true,
    tmpRoot,
    keyProvider: async (k) => { asked.push(k); return PEM; },
  });
  tmpClean(tmpRoot);
  const entry = r.kinds.find((k) => k.kind === 'hermes-full');
  assert.equal(entry.ok, true);
  assert.equal(entry.files, 3);
  assert.deepEqual(asked, ['ocenc']);
  hubAccepts(realHubBody(r));
});
