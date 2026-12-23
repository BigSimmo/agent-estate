// Make encrypted copies of a folder with age, and prove each copy opens. Never deletes, moves or
// changes anything under the source folder, and has no delete mode. It creates no keys: you pass
// existing public keys, and the matching private key on stdin so every copy can be checked.
//
//   node attachment-encrypt.mjs count   <root> [--out <dir> | --beside]
//   node attachment-encrypt.mjs encrypt <root> (--out <dir> | --beside) --recipient age1... --identity-stdin [--apply]
//   node attachment-encrypt.mjs verify  <root> (--out <dir> | --beside) --identity-stdin
//   node attachment-encrypt.mjs restore --out <dir> --to <new empty folder> --identity-stdin
//
// Options: --age <path to age>   --min-free-mb <n, default 1024>   --names-out <private file>
// stdout carries counts only. File names can be private, so they only appear inside encrypted records
// (and in --names-out, if you ask for it). Exit: 0 ok, 1 some files need attention, 2 refused/usage,
// 3 error, 4 not enough disk space.
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { basename, dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { runCli, writePrivate, arg } from './listing.mjs';

const FORMAT = 'attachment-encrypt/1';
const RECIPIENT = /^age1[0-9a-z]+$/;

export class Refused extends Error {
  constructor(message, exitCode = 2) { super(message); this.name = 'Refused'; this.exitCode = exitCode; }
}
const noSpace = () => new Refused('not enough free disk space', 4);

// ---------- files ----------
// Metadata only. Links and junctions are not followed; they are counted so nothing is silently missed.
export function scan(root) {
  const files = []; let links = 0, unreadable = 0, other = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { if (dir === root) throw e; unreadable += 1; continue; }
    for (const name of names) {
      const full = join(dir, name);
      let st;
      try { st = fs.lstatSync(full); } catch { unreadable += 1; continue; }
      if (st.isSymbolicLink()) links += 1;
      else if (st.isDirectory()) stack.push(full);
      else if (st.isFile()) files.push({ rel: relative(root, full).split(sep).join('/'), full, size: st.size, mtimeMs: st.mtimeMs });
      else other += 1;
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, links, unreadable, other };
}

async function hashFile(full) {
  const h = createHash('sha256'); let bytes = 0;
  for await (const chunk of fs.createReadStream(full)) { h.update(chunk); bytes += chunk.length; }
  return { sha256: h.digest('hex'), bytes };
}

// Real path of a folder that may not exist yet.
function realish(p) {
  let cur = resolve(p); const tail = [];
  for (;;) {
    try { return join(fs.realpathSync.native(cur), ...tail); } catch (e) {
      if (e.code !== 'ENOENT' || dirname(cur) === cur) throw e;
      tail.unshift(basename(cur)); cur = dirname(cur);
    }
  }
}
function inside(child, parent) {
  const fold = s => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s);
  const r = relative(fold(parent), fold(child));
  return r === '' || (r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r));
}
export function resolveOut(root, { out, beside }) {
  if (Boolean(out) === Boolean(beside)) throw new Refused('give exactly one of --out <dir> or --beside');
  const realRoot = fs.realpathSync.native(root);
  if (dirname(realRoot) === realRoot) throw new Refused('source folder must not be a whole drive');
  const target = realish(beside ? `${realRoot}-encrypted` : out);
  if (inside(target, realRoot) || inside(realRoot, target)) throw new Refused('output folder and source folder must not contain each other');
  return target;
}

function freeBytes(dir, deps) {
  if (deps.freeBytes) return deps.freeBytes(dir);
  let cur = dir;
  while (!fs.existsSync(cur)) cur = dirname(cur);
  const s = fs.statfsSync(cur);
  return Number(s.bavail) * Number(s.bsize);
}
// age adds a small header plus 16 bytes per 64 KiB; each file also gets a small encrypted record.
const spaceFor = size => size + Math.ceil(size / 65536 + 1) * 16 + 16 * 1024;

// ---------- age ----------
export function parseIdentity(text) {
  const keys = String(text).split(/\r?\n/).map(l => l.replace(/^\uFEFF/, '').trim()).filter(l => /^AGE-SECRET-KEY-(PQ-)?1[0-9A-Z]+$/.test(l));
  if (keys.length !== 1) throw new Refused('expected exactly one age private key on stdin');
  return keys[0];
}
function run(bin, args) {
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const done = new Promise((res, rej) => { child.on('error', rej); child.on('close', code => res(code)); });
  done.catch(() => {});
  child.stdin.on('error', () => {}); // age may exit before reading everything; the exit code tells
  return { child, done };
}
const fail = code => Object.assign(new Error(code), { code });

// Encrypt a stream to a new temporary file. Returns the sha256 and length of the plaintext read.
async function encryptTo(ctx, source, tmp) {
  const h = createHash('sha256'); let bytes = 0;
  const tap = new Transform({ transform(c, _e, cb) { h.update(c); bytes += c.length; cb(null, c); } });
  const fd = ctx.deps.openWrite ? ctx.deps.openWrite(tmp) : fs.openSync(tmp, 'wx', 0o600);
  const sink = new Writable({
    write(chunk, _e, cb) {
      try { let n = 0; while (n < chunk.length) n += fs.writeSync(fd, chunk, n); cb(); } catch (e) { cb(e); }
    },
  });
  const { child, done } = run(ctx.age, ['-e', ...ctx.recipients.flatMap(r => ['-r', r])]);
  try {
    const out = pipeline(child.stdout, sink).catch(e => { child.kill(); throw e; });
    const feed = pipeline(source, tap, child.stdin).then(() => null, e => e);
    await out;
    const code = await done;
    const feedError = await feed;
    if (code !== 0) throw fail('AGE_ENCRYPT_FAILED');
    if (feedError) throw feedError;
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: h.digest('hex'), bytes };
}

// Decrypt a copy, handing each plaintext chunk to `onData`. Throws unless age accepts the whole file.
async function decrypt(ctx, file, onData) {
  const { child, done } = run(ctx.age, ['-d', '-i', '-', file]);
  child.stdin.end(ctx.identity + '\n');
  let writeError = null;
  child.stdout.on('data', c => { if (writeError) return; try { onData(c); } catch (e) { writeError = e; child.kill(); } });
  const code = await done;
  if (writeError) throw writeError;
  if (code !== 0) throw fail('AGE_DECRYPT_FAILED');
}
async function decryptHash(ctx, file) {
  const h = createHash('sha256'); let bytes = 0;
  await decrypt(ctx, file, c => { h.update(c); bytes += c.length; });
  return { sha256: h.digest('hex'), bytes };
}
async function decryptRecord(ctx, file) {
  const chunks = [];
  await decrypt(ctx, file, c => chunks.push(c));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// ---------- the encrypted folder ----------
const dataFile = (out, id) => join(out, 'data', `${id}.age`);
const recFile = (out, id) => join(out, 'records', `${id}.rec.age`);
// Keyed with the private key, so nobody without it can test a guessed file name against an id.
const makeId = (identity, rel, sha) => createHmac('sha256', identity).update(`${rel}\0${sha}`).digest('hex').slice(0, 40);

export function readManifest(out) {
  const entries = new Map();
  let text;
  try { text = fs.readFileSync(join(out, 'manifest.jsonl'), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return entries; throw e; }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (/^[0-9a-f]{40}$/.test(e.id)) entries.set(e.id, e); } catch { /* a line cut short by an interruption */ }
  }
  return entries;
}
function appendManifest(out, entry) {
  const file = join(out, 'manifest.jsonl');
  let lead = '';
  try {
    const size = fs.statSync(file).size;
    if (size) {
      const fd = fs.openSync(file, 'r'); const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1); fs.closeSync(fd);
      if (last[0] !== 10) lead = '\n';
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const fd = fs.openSync(file, 'a', 0o600);
  try { fs.writeSync(fd, lead + JSON.stringify(entry) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function lock(out) {
  const file = join(out, '.lock');
  try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const pid = Number(fs.readFileSync(file, 'utf8'));
    let alive = false;
    if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, 0); alive = true; } catch (k) { alive = k.code === 'EPERM'; } }
    if (alive) throw new Refused('another run is using this output folder');
    fs.writeFileSync(file, String(process.pid));
  }
  return () => fs.rmSync(file, { force: true });
}
function checkRunFile(out, identity) {
  const file = join(out, 'run.json');
  const keyCheck = createHmac('sha256', identity).update(FORMAT).digest('hex').slice(0, 16);
  let head;
  try { head = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; return { exists: false, keyCheck, file }; }
  if (head.format !== FORMAT || head.keyCheck !== keyCheck) throw new Refused('this output folder was made with a different private key or tool version');
  return { exists: true, keyCheck, file, recipients: head.recipients };
}

// A first run stopped before it finished setting up leaves only empty folders and scratch files.
function onlyStartLeftovers(out) {
  return fs.readdirSync(out).every(n => n === '.lock' || /^(probe-\d+|run\.json)\.tmp$/.test(n)
    || ((n === 'data' || n === 'records') && fs.readdirSync(join(out, n)).length === 0));
}

// The private key must open what the public keys lock, before any real file is touched.
async function preflight(ctx, scratch) {
  const probe = randomBytes(64);
  let opened = 0;
  for (const r of ctx.recipients) {
    const tmp = join(scratch, `probe-${process.pid}.tmp`);
    fs.rmSync(tmp, { force: true });
    try {
      await encryptTo({ ...ctx, recipients: [r], deps: {} }, Readable.from([probe]), tmp);
      const back = [];
      try { await decrypt(ctx, tmp, c => back.push(c)); if (Buffer.concat(back).equals(probe)) opened += 1; } catch (e) { if (e.code !== 'AGE_DECRYPT_FAILED') throw e; }
    } catch (e) {
      if (e.code === 'ENOENT') throw new Refused('age was not found; install it or pass --age <path to age>');
      throw e;
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  if (!opened) throw new Refused('the private key on stdin does not open any of the public keys given');
  return opened;
}

// ---------- modes ----------
export function count(root, opts = {}, deps = {}) {
  const s = scan(fs.realpathSync.native(root));
  const lanes = new Map();
  let bytes = 0, needed = 0, largest = 0, longPaths = 0, nonAscii = 0;
  for (const f of s.files) {
    const lane = f.rel.includes('/') ? f.rel.split('/')[0] : '(root)';
    const l = lanes.get(lane) ?? { files: 0, bytes: 0 };
    l.files += 1; l.bytes += f.size; lanes.set(lane, l);
    bytes += f.size; needed += spaceFor(f.size); largest = Math.max(largest, f.size);
    if (f.full.length >= 260) longPaths += 1;
    if (/[^\x20-\x7e]/.test(f.rel)) nonAscii += 1;
  }
  const report = {
    mode: 'count', files: s.files.length, bytes, largestFileBytes: largest, bytesNeeded: needed,
    // Folder names can be private too, so lanes are sizes only.
    topFolders: [...lanes.values()].sort((a, b) => b.bytes - a.bytes),
    longPaths, nonAsciiNames: nonAscii, linksSkipped: s.links, unreadable: s.unreadable, otherSkipped: s.other,
  };
  if (opts.out || opts.beside) report.bytesFree = freeBytes(resolveOut(root, opts), deps);
  return report;
}

export async function encrypt(root, opts, deps = {}) {
  const recipients = [...new Set(opts.recipients ?? [])];
  if (!recipients.length || !recipients.every(r => RECIPIENT.test(r))) throw new Refused('give one or more --recipient public keys (age1...)');
  const identity = parseIdentity(opts.identity);
  const realRoot = fs.realpathSync.native(root);
  const out = resolveOut(root, opts);
  checkNamesOut(opts.namesOut, root, out);
  const minFree = (opts.minFreeMb ?? 1024) * 1024 * 1024;
  const ctx = { age: opts.age ?? 'age', recipients, identity, deps };
  const head = checkRunFile(out, identity);
  if (head.exists && JSON.stringify([...head.recipients].sort()) !== JSON.stringify([...recipients].sort())) {
    throw new Refused('public keys differ from the ones this output folder was made with; use a new folder');
  }
  if (!head.exists && fs.existsSync(out) && !onlyStartLeftovers(out)) throw new Refused('output folder is not empty and was not made by this tool');
  const s = scan(realRoot);
  if (!s.files.length) throw new Refused('source folder has no files');
  const needed = s.files.reduce((n, f) => n + spaceFor(f.size), 0);

  if (!opts.apply) {
    const free = freeBytes(out, deps);
    return { mode: 'encrypt', dryRun: true, files: s.files.length, bytesNeeded: needed, bytesFree: free, enoughSpace: head.exists ? null : free >= needed + minFree, linksSkipped: s.links, unreadable: s.unreadable };
  }
  // On a resume most copies already exist, so space is checked file by file instead.
  if (!head.exists && freeBytes(out, deps) < needed + minFree) throw noSpace();

  fs.mkdirSync(join(out, 'data'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(join(out, 'records'), { recursive: true, mode: 0o700 });
  const unlock = lock(out);
  const r = { mode: 'encrypt', files: s.files.length, copied: 0, alreadyDone: 0, damagedSetAside: 0, changedDuringRun: 0, failed: 0, linksSkipped: s.links, unreadable: s.unreadable };
  const problems = [];
  try {
    for (const n of fs.readdirSync(out)) if (/^(probe-\d+|run\.json)\.tmp$/.test(n)) fs.rmSync(join(out, n), { force: true });
    for (const dir of ['data', 'records']) {
      // Half-written files from an interrupted run are this tool's own scratch files.
      for (const n of fs.readdirSync(join(out, dir))) if (n.endsWith('.tmp')) fs.rmSync(join(out, dir, n), { force: true });
    }
    await preflight(ctx, out);
    if (!head.exists) {
      fs.writeFileSync(`${head.file}.tmp`, JSON.stringify({ format: FORMAT, keyCheck: head.keyCheck, recipients }) + '\n', { mode: 0o600 });
      fs.renameSync(`${head.file}.tmp`, head.file);
    }
    const manifest = readManifest(out);

    for (const f of s.files) {
      try {
        const result = await encryptOne(ctx, out, f, manifest, minFree);
        r[result] += 1;
        if (result === 'changedDuringRun') problems.push({ path: f.rel, problem: 'changed-during-run' });
        if (ctx.setAside) { r.damagedSetAside += ctx.setAside; ctx.setAside = 0; }
        if (deps.afterFile) await deps.afterFile(f);
      } catch (e) {
        if (e.code === 'ENOSPC' || e.code === 'EDQUOT' || e.exitCode === 4) throw noSpace();
        if (e.interrupt) throw e;
        r.failed += 1; problems.push({ path: f.rel, problem: e.code ?? e.name });
      }
    }
    const before = new Set(s.files.map(f => f.rel));
    r.newSinceStart = scan(realRoot).files.filter(f => !before.has(f.rel)).length;
    r.verifiedCopies = r.copied + r.alreadyDone;
  } finally {
    unlock();
    if (opts.namesOut && problems.length) writeNames(opts.namesOut, problems);
  }
  return r;
}

async function encryptOne(ctx, out, f, manifest, minFree) {
  const st = () => { try { return fs.statSync(f.full); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const first = st();
  if (!first) return 'changedDuringRun';
  const src = await hashFile(f.full);
  const id = makeId(ctx.identity, f.rel, src.sha256);
  const data = dataFile(out, id), rec = recFile(out, id);

  // Finished earlier? Trust it only if both files still match what was verified, byte for byte.
  const entry = manifest.get(id);
  const hasData = fs.existsSync(data), hasRec = fs.existsSync(rec);
  if (entry && hasData && hasRec && (await hashFile(data)).sha256 === entry.copySha256 && (await hashFile(rec)).sha256 === entry.recordSha256) return 'alreadyDone';

  // Present but not proven (interrupted before the manifest line, or damaged): keep it only if it
  // opens to the right bytes. Otherwise rename it aside; nothing finished is ever overwritten.
  const setAside = file => {
    fs.renameSync(file, `${file}.damaged-${Date.now()}-${randomBytes(3).toString('hex')}`);
    ctx.setAside = (ctx.setAside ?? 0) + 1;
  };
  const opensTo = async (file, check) => { try { return await check(file); } catch (e) { if (e.code === 'AGE_DECRYPT_FAILED' || e instanceof SyntaxError) return false; throw e; } };
  let dataGood = hasData && await opensTo(data, async p => (await decryptHash(ctx, p)).sha256 === src.sha256);
  if (hasData && !dataGood) setAside(data);
  let recGood = hasRec && await opensTo(rec, async p => { const j = await decryptRecord(ctx, p); return j.path === f.rel && j.sha256 === src.sha256; });
  if (hasRec && !recGood) setAside(rec);

  if (freeBytes(out, ctx.deps) < spaceFor(f.size) + minFree) throw noSpace();
  const made = [];
  try {
    if (!dataGood) {
      const tmp = `${data}.tmp`; made.push(tmp);
      const read = await encryptTo(ctx, fs.createReadStream(f.full), tmp);
      if (ctx.deps.afterEncrypt) await ctx.deps.afterEncrypt(f, tmp);
      const now = st();
      const changed = !now || read.sha256 !== src.sha256 || now.size !== first.size || now.mtimeMs !== first.mtimeMs
        || (await hashFile(f.full)).sha256 !== src.sha256;
      if (changed) return 'changedDuringRun';
      const back = await decryptHash(ctx, tmp);
      if (back.sha256 !== src.sha256 || back.bytes !== src.bytes) throw fail('COPY_DOES_NOT_MATCH');
      fs.renameSync(tmp, data);
    }
    if (!recGood) {
      const tmp = `${rec}.tmp`; made.push(tmp);
      const body = Buffer.from(JSON.stringify({ path: f.rel, sha256: src.sha256, size: src.bytes, mtimeMs: first.mtimeMs }));
      const wrote = await encryptTo(ctx, Readable.from([body]), tmp);
      if ((await decryptHash(ctx, tmp)).sha256 !== wrote.sha256) throw fail('RECORD_DOES_NOT_MATCH');
      fs.renameSync(tmp, rec);
    }
    const copy = await hashFile(data);
    const line = { id, copySha256: copy.sha256, copyBytes: copy.bytes, recordSha256: (await hashFile(rec)).sha256, verifiedAt: new Date().toISOString() };
    appendManifest(out, line); manifest.set(id, line);
    return 'copied';
  } finally {
    for (const tmp of made) fs.rmSync(tmp, { force: true });
  }
}

// The report must never replace anything, above all an original. Checked before any work starts.
function checkNamesOut(namesOut, root, out) {
  if (!namesOut) return;
  if (inside(realish(namesOut), out) || inside(realish(namesOut), fs.realpathSync.native(root))) {
    throw new Refused('--names-out must be outside the source folder and the encrypted folder');
  }
  if (fs.lstatSync(namesOut, { throwIfNoEntry: false })) throw new Refused('--names-out already exists; give a new file name');
}

function writeNames(namesOut, rows) {
  // 'wx' refuses a file that appeared since the check, which also covers another name for an original.
  fs.closeSync(fs.openSync(namesOut, 'wx', 0o600));
  writePrivate(namesOut, rows);
}

function openExisting(opts, out) {
  const identity = parseIdentity(opts.identity);
  if (!checkRunFile(out, identity).exists) throw new Refused('not an encrypted folder made by this tool');
  return { age: opts.age ?? 'age', identity, deps: {} };
}

// Decrypt every copy again and check that every file now in the source folder has a good copy.
export async function verify(root, opts) {
  const out = resolveOut(root, opts);
  checkNamesOut(opts.namesOut, root, out);
  const ctx = openExisting(opts, out);
  const manifest = readManifest(out);
  const good = new Set();
  const r = { mode: 'verify', copiesListed: manifest.size, copiesGood: 0, copiesBad: 0, sourceFiles: 0, sourceCovered: 0, sourceNotCovered: 0 };
  for (const [id, entry] of manifest) {
    try {
      if ((await hashFile(dataFile(out, id))).sha256 !== entry.copySha256) throw fail('COPY_CHANGED');
      const j = await decryptRecord(ctx, recFile(out, id));
      if (makeId(ctx.identity, j.path, j.sha256) !== id) throw fail('RECORD_DOES_NOT_MATCH');
      if ((await decryptHash(ctx, dataFile(out, id))).sha256 !== j.sha256) throw fail('COPY_DOES_NOT_MATCH');
      good.add(id); r.copiesGood += 1;
    } catch { r.copiesBad += 1; }
  }
  const s = scan(fs.realpathSync.native(root));
  const problems = [];
  for (const f of s.files) {
    r.sourceFiles += 1;
    let covered = false;
    try { covered = good.has(makeId(ctx.identity, f.rel, (await hashFile(f.full)).sha256)); } catch { /* unreadable */ }
    if (covered) r.sourceCovered += 1; else { r.sourceNotCovered += 1; problems.push({ path: f.rel, problem: 'no-good-copy' }); }
  }
  Object.assign(r, { linksSkipped: s.links, unreadable: s.unreadable });
  if (opts.namesOut && problems.length) writeNames(opts.namesOut, problems);
  return r;
}

// Recovery: write the files back under their old names into a new, empty folder.
export async function restore(opts) {
  if (!opts.out || !opts.to) throw new Refused('restore needs --out <encrypted folder> and --to <new empty folder>');
  const out = fs.realpathSync.native(opts.out);
  const ctx = openExisting(opts, out);
  const to = realish(opts.to);
  if (inside(to, out) || inside(out, to)) throw new Refused('restore folder must be separate from the encrypted folder');
  if (fs.existsSync(to) && fs.readdirSync(to).length) throw new Refused('restore folder must be empty');
  const r = { mode: 'restore', listed: 0, restored: 0, olderVersions: 0, failed: 0 };
  const records = [];
  for (const [id] of readManifest(out)) {
    r.listed += 1;
    try { records.push({ id, ...(await decryptRecord(ctx, recFile(out, id))) }); } catch { r.failed += 1; }
  }
  records.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest version keeps the plain name
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const j of records) {
    let fd = null, target = null;
    try {
      const parts = String(j.path).split('/');
      if (parts.some(p => !p || p === '.' || p === '..' || (process.platform === 'win32' && /[\\:]/.test(p)))) throw fail('UNSAFE_PATH');
      target = join(to, ...parts);
      let older = false;
      if (fs.existsSync(target)) { older = true; target = join(dirname(target), `older-version-${j.id.slice(0, 8)}`, parts.at(-1)); }
      fs.mkdirSync(dirname(target), { recursive: true });
      fd = fs.openSync(target, 'wx', 0o600);
      const h = createHash('sha256');
      await decrypt(ctx, dataFile(out, j.id), c => { h.update(c); let n = 0; while (n < c.length) n += fs.writeSync(fd, c, n); });
      if (h.digest('hex') !== j.sha256) throw fail('COPY_DOES_NOT_MATCH');
      fs.closeSync(fd); fd = null;
      r.restored += 1; if (older) r.olderVersions += 1;
    } catch (e) {
      r.failed += 1;
      if (fd !== null) { fs.closeSync(fd); fs.rmSync(target, { force: true }); } // only a file this run created
      if (e.code === 'ENOSPC') throw noSpace();
    }
  }
  return r;
}

// ---------- command line ----------
async function readStdin() {
  if (process.stdin.isTTY) throw new Refused('pipe the private key in; do not type or paste it as an argument');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').replace(/\u0000/g, '');
}

export async function main(argv) {
  const [mode, ...rest] = argv;
  const flags = new Set(['--beside', '--apply', '--identity-stdin']);
  const valued = new Set(['--out', '--to', '--recipient', '--age', '--min-free-mb', '--names-out']);
  const positional = [], recipients = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (valued.has(a)) {
      if (rest[i + 1] === undefined || rest[i + 1].startsWith('--')) throw new Refused('an option is missing its value');
      if (a === '--recipient') recipients.push(rest[i + 1]);
      i += 1;
    } else if (a.startsWith('--')) { if (!flags.has(a)) throw new Refused('unknown option'); } else positional.push(a);
  }
  const root = positional[0];
  const needsRoot = mode !== 'restore';
  if (!['count', 'encrypt', 'verify', 'restore'].includes(mode) || positional.length !== (needsRoot ? 1 : 0)) {
    throw new Refused('usage: count|encrypt|verify <root> ... or restore --out <dir> --to <dir> (see the top of this file)');
  }
  const minFreeMb = Number(arg(rest, '--min-free-mb', '1024'));
  if (!Number.isFinite(minFreeMb) || minFreeMb < 0) throw new Refused('--min-free-mb must be a number');
  const opts = {
    out: arg(rest, '--out'), to: arg(rest, '--to'), beside: rest.includes('--beside'), apply: rest.includes('--apply'),
    recipients, age: arg(rest, '--age'), minFreeMb, namesOut: arg(rest, '--names-out'),
  };
  if (mode !== 'count') {
    if (!rest.includes('--identity-stdin')) throw new Refused('--identity-stdin is needed: every copy is checked by decrypting it');
    opts.identity = await readStdin();
  }
  const r = mode === 'count' ? count(root, opts) : mode === 'encrypt' ? await encrypt(root, opts) : mode === 'verify' ? await verify(root, opts) : await restore(opts);
  console.log(JSON.stringify(r, null, 2));
  const attention = (r.changedDuringRun ?? 0) + (r.failed ?? 0) + (r.unreadable ?? 0) + (r.linksSkipped ?? 0)
    + (r.newSinceStart ?? 0) + (r.copiesBad ?? 0) + (r.sourceNotCovered ?? 0);
  return mode !== 'count' && !r.dryRun && attention ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  runCli(async () => {
    try { return await main(process.argv.slice(2)); } catch (e) {
      if (e instanceof Refused) { console.error(`refused: ${e.message}`); return e.exitCode; }
      throw e;
    }
  });
}
