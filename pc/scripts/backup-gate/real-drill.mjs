#!/usr/bin/env node
// Real-backup restore drill (JOSA-1097). DRY-RUN IS THE DEFAULT.
//
//   node real-drill.mjs [--config FILE] [--paperclip DIR] [--hermes DIR] [--hermes-full DIR] [--openclaw DIR] [--ocenc DIR ...] [--browsernode DIR] [--wardflow DIR]
//                       [--apply] [--timeout-ms N] [--out FILE] [--post https://URL]
//
// Dry run: for each kind, lists the newest real backup it WOULD use (name, age, size). Writes nothing.
// --apply: per kind, decrypts/verifies the newest backup into a fresh temp folder, counts files, wipes the folder
//   in `finally` (success, failure, throw). Keys come ONLY from the key provider: by default environment variables
//   that `agentvault run` injects into this process, e.g.
//     agentvault run -- node real-drill.mjs --config drill.json --apply
//   (DRILL_OCENC_PRIVATE_KEY = RSA PEM, DRILL_AGE_IDENTITY = AGE-SECRET-KEY-..., DRILL_BROWSERNODE_PASSPHRASE).
//   Keys are never written to disk (age gets its identity on stdin), never logged, and never passed to children
//   except the age stdin pipe. Child processes use safeEnv() and carry a timeout.
// Output: one JSON line {checkedAt, ok, passed, failed, skipped, kinds:[{kind, ok, files, msElapsed, reason?}]}.
//   Counts only: no file names or content from inside a backup; reasons are generic. Exit 0 if ok, else 1 (2 = bad args).
// --post URL (needs --apply; Bearer from env EDGE_HUB_TOKEN): sends a counts-only result to the hub's /api/backup-gate
//   AFTER --out is written. Kinds are renamed real-<kind> so they are never mistaken for the synthetic gate's kinds;
//   backup names, ages and sizes are never sent. Exit 3 if the post fails (the JSON is still printed).
// Config JSON: {"paperclip":"DIR","hermes":"DIR","hermes-full":"DIR","openclaw":"DIR","ocenc":"DIR" or ["DIR",...],"browsernode":"DIR","wardflow":"DIR"}
//   (flags override). hermes/hermes-full/openclaw/ocenc all use the ocenc restore and the same DRILL_OCENC_PRIVATE_KEY; each folder is its
//   own result entry: `hermes`, `hermes-full`, `openclaw`, `ocenc` (single string, as before) or `ocenc:<folder name>` (a list or repeated --ocenc).
//   --timeout-ms (default 600000) is the limit for each kind; the child processes (git, age, tar) inside it share it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { safeEnv, rmTree } from './lib/kind-util.mjs';
import { decryptOcenc } from './lib/ocenc-decrypt.mjs';
import { restoreW5Envelope } from './lib/w5-envelope-decrypt.mjs';
import { decryptL308 } from './kinds/browsernode.mjs';
import { isSafeTarMember } from './kinds/paperclip-age.mjs';
import { postJson, cutReason, isPostUrl } from './lib/post.mjs';

// Per-kind limit AND per-child limit (git fsck on a 126 MB bundle took 62 s). A restore may use the whole kind budget.
export const DEFAULT_TIMEOUT_MS = 600000;
export const KINDS = [
  { kind: 'paperclip', ext: '.age' },
  { kind: 'ocenc', ext: '.enc' },
  { kind: 'browsernode', ext: '.ocbackup' },
  { kind: 'wardflow-bundle', ext: '.bundle' },
];
const CONFIG_KEY = { paperclip: 'paperclip', ocenc: 'ocenc', browsernode: 'browsernode', 'wardflow-bundle': 'wardflow' };
const CONFIG_KEYS = ['paperclip', 'ocenc', 'hermes', 'hermes-full', 'openclaw', 'browsernode', 'wardflow'];

// Reported name for an ocenc folder: ocenc:<folder basename> (a list), or the explicit key name (hermes, hermes-full, openclaw).
const baseName = (dir) => String(dir).split(/[\\/]+/).filter(Boolean).pop() || 'folder'; // works for Windows and POSIX paths on any host
export function expandTargets(locations = {}) {
  const targets = [];
  const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []).filter((x) => typeof x === 'string' && x);
  for (const { kind, ext } of KINDS) {
    if (kind !== 'ocenc') { targets.push({ name: kind, kind, ext, dir: locations[CONFIG_KEY[kind]] }); continue; }
    const list = asList(locations.ocenc), found = [];
    for (const k of ['hermes', 'hermes-full', 'openclaw']) for (const dir of asList(locations[k])) found.push({ name: k, dir });
    if (Array.isArray(locations.ocenc) ? list.length : false) {
      const seen = new Map();
      for (const dir of list) {
        let n = `ocenc:${baseName(dir)}`; const c = (seen.get(n) || 0) + 1; seen.set(n, c); if (c > 1) n += `-${c}`;
        found.push({ name: n, dir });
      }
    } else if (list.length) found.push({ name: 'ocenc', dir: list[0] });
    if (!found.length) targets.push({ name: 'ocenc', kind, ext, dir: undefined });
    for (const f of found) targets.push({ name: f.name, kind, ext, dir: f.dir });
  }
  return targets;
}

class DrillError extends Error { constructor(reason, extra = {}) { super(reason); this.reason = reason; Object.assign(this, extra); } }

// Default key provider: values injected into this process's env by `agentvault run`. Returns undefined if absent.
const ENV_NAMES = { paperclip: 'DRILL_AGE_IDENTITY', ocenc: 'DRILL_OCENC_PRIVATE_KEY', browsernode: 'DRILL_BROWSERNODE_PASSPHRASE' };
export const envKeyProvider = async (kind) => process.env[ENV_NAMES[kind]];

export function newestBackup(dir, ext, now = Date.now()) {
  let best;
  for (const name of fs.readdirSync(dir)) {
    if (!name.toLowerCase().endsWith(ext)) continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (!st.isFile()) continue;
    if (!best || st.mtimeMs > best.mtimeMs) best = { name, full, bytes: st.size, mtimeMs: st.mtimeMs };
  }
  return best && { ...best, ageHours: Math.max(0, Math.round(((now - best.mtimeMs) / 3600000) * 10) / 10) };
}

function run(bin, args, { input, cwd, tmp, timeoutMs }) {
  const env = safeEnv({ HOME: tmp, USERPROFILE: tmp, TEMP: tmp, TMP: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
  const r = spawnSync(bin, args, { input, cwd: cwd || tmp, env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  if (r.error?.code === 'ENOENT') throw new DrillError('required tool not installed', { missing: true });
  if (r.error?.code === 'ETIMEDOUT' || r.signal) throw new DrillError('timeout');
  if (r.error) throw new DrillError('tool error');
  return r;
}

// One budget shared by all the children of a restore: each gets only the time still left, so a slow restore ends
// inside its own limit and runs its normal clean-up.
const budget = (timeoutMs) => { const until = Date.now() + timeoutMs; return () => Math.max(1, until - Date.now()); };

// ---- minimal ZIP reader (central directory + CRC32), for the BrowserNode inner archive ----
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function verifyZip(buf) {
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('zip');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16);
  let count = 0, hasManifest = false;
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip');
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nl).toString('utf8'); p += 46 + nl + xl + cl;
    if (name.endsWith('/')) continue;
    if (buf.readUInt32LE(lho) !== 0x04034b50) throw new Error('zip');
    const ds = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(ds, ds + csize);
    const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, usize) }) : (() => { throw new Error('zip'); })();
    if (data.length !== usize || crc32(data) !== crc) throw new Error('zip');
    if (name === 'manifest.json') hasManifest = true; else count++;
  }
  if (!hasManifest) throw new Error('zip');
  return count;
}

// ---- per-kind restore: returns file count; temp folder `tmp` is owned (and wiped) by the caller ----
export const RESTORE = {
  async paperclip({ file, tmp, key, timeoutMs }) {
    if (!key) throw new DrillError('key unavailable');
    // tar runs in tmp with relative names: GNU tar reads a Windows 'D:\\…' path as a remote host (JOSA-1008).
    const tgz = path.join(tmp, 'restored.tar.gz');
    const left = budget(timeoutMs);
    const d = run('age', ['-d', '-i', '-', '-o', tgz, file], { input: key + '\n', tmp, timeoutMs: left() });
    if (d.status !== 0) throw new DrillError('decrypt failed');
    const list = run('tar', ['-tzf', 'restored.tar.gz'], { cwd: tmp, tmp, timeoutMs: left() });
    if (list.status !== 0) throw new DrillError('integrity check failed');
    const entries = list.stdout.toString('utf8').split('\n').filter(Boolean);
    if (!entries.every(isSafeTarMember)) throw new DrillError('integrity check failed');
    const out = path.join(tmp, 'x'); fs.mkdirSync(out);
    if (run('tar', ['-xzf', 'restored.tar.gz', '-C', 'x'], { cwd: tmp, tmp, timeoutMs: left() }).status !== 0) throw new DrillError('integrity check failed');
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
      if (e.isDirectory()) return n + walk(path.join(dir, e.name));
      if (e.isFile()) return n + 1;
      throw new DrillError('integrity check failed'); // symlink or special file
    }, 0);
    const files = walk(out);
    if (!files) throw new DrillError('empty backup');
    return files;
  },
  async ocenc({ file, tmp, key }) {
    if (!key) throw new DrillError('key unavailable');
    let m;
    try { const restored = restoreW5Envelope(file, path.join(tmp, 'f0'), key); if (restored) return restored; m = decryptOcenc(fs.readFileSync(file), key); } catch { throw new DrillError('decrypt failed'); }
    let i = 0;
    for (const data of m.values()) fs.writeFileSync(path.join(tmp, `f${i++}`), data); // indexed names, never backup paths
    if (!i) throw new DrillError('empty backup');
    return i;
  },
  async browsernode({ file, tmp, key }) {
    if (!key) throw new DrillError('key unavailable');
    let zip;
    try { zip = decryptL308(fs.readFileSync(file), key); } catch { throw new DrillError('decrypt failed'); }
    fs.writeFileSync(path.join(tmp, 'inner.zip'), zip);
    try { const n = verifyZip(zip); if (!n) throw new Error('empty'); return n; } catch { throw new DrillError('integrity check failed'); }
  },
  async 'wardflow-bundle'({ file, tmp, timeoutMs }) {
    const left = budget(timeoutMs);
    const git = (cwd, ...a) => run('git', a, { cwd, tmp, timeoutMs: left() });
    const scratch = path.join(tmp, 'scratch'); fs.mkdirSync(scratch);
    git(scratch, 'init', '-q'); // `bundle verify` needs a repository
    if (git(scratch, 'bundle', 'verify', file).status !== 0) throw new DrillError('integrity check failed');
    const dst = path.join(tmp, 'clone');
    if (git(tmp, 'clone', '-q', file, dst).status !== 0) throw new DrillError('integrity check failed');
    if (git(dst, 'fsck', '--no-progress').status !== 0) throw new DrillError('integrity check failed');
    const ls = git(dst, 'ls-files', '-z');
    const files = ls.stdout.toString('utf8').split('\0').filter(Boolean).length;
    if (!files) throw new DrillError('empty backup');
    return files;
  },
};

export async function runDrill({ locations = {}, apply = false, keyProvider = envKeyProvider, timeoutMs = DEFAULT_TIMEOUT_MS, restorers = RESTORE, tmpRoot = os.tmpdir(), now = Date.now(), rm = rmTree } = {}) {
  const kinds = [];
  for (const { name, kind, ext, dir } of expandTargets(locations)) {
    const t0 = Date.now();
    const done = (o) => kinds.push({ kind: name, files: 0, msElapsed: Date.now() - t0, ...o });
    if (!dir) { done({ ok: true, skipped: true, reason: 'location not configured' }); continue; }
    let newest;
    try { newest = newestBackup(dir, ext, now); } catch { done({ ok: false, reason: 'location unreadable' }); continue; }
    if (!newest) { done({ ok: false, reason: 'no backup found' }); continue; }
    if (!apply) { done({ ok: true, newest: { name: newest.name, ageHours: newest.ageHours, bytes: newest.bytes } }); continue; }
    let tmp, result;
    try {
      tmp = fs.mkdtempSync(path.join(tmpRoot, `real-drill-${kind}-`));
      let timer;
      const restore = (async () => {
        const key = kind === 'wardflow-bundle' ? undefined : await keyProvider(kind);
        return restorers[kind]({ file: newest.full, tmp, key, timeoutMs });
      })();
      restore.catch(() => {}); // a late rejection after timeout must not go unhandled
      const limit = new Promise((_, rej) => { timer = setTimeout(() => rej(new DrillError('timeout')), timeoutMs); });
      try { result = { ok: true, files: await Promise.race([restore, limit]) }; } finally { clearTimeout(timer); }
    } catch (e) {
      result = e?.missing ? { ok: false, reason: 'tool missing' } : { ok: false, reason: e instanceof DrillError ? e.reason : 'restore failed' };
    }
    if (tmp) {
      try { rm(tmp); } catch { result = { ok: false, reason: 'temp wipe failed' }; }
    }
    done(result);
  }
  const skipped = kinds.filter((k) => k.skipped).length;
  const failed = kinds.filter((k) => !k.ok).length;
  return { checkedAt: new Date().toISOString(), ok: failed === 0 && kinds.length > skipped, passed: kinds.length - failed - skipped, failed, skipped, kinds };
}

function usage(msg) { console.error('real-drill.mjs: ' + msg); process.exit(2); }
export function parseArgs(a) {
  const o = { locations: {} };
  const val = (i, f) => { if (a[i] === undefined || a[i].startsWith('--')) usage(`${f} needs a value`); return a[i]; };
  let config;
  const flagOcenc = []; // --ocenc may repeat
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--apply') o.apply = true;
    else if (a[i] === '--config') config = val(++i, '--config');
    else if (a[i] === '--out') o.out = val(++i, '--out');
    else if (a[i] === '--ocenc') { const f = a[i]; flagOcenc.push(path.resolve(val(++i, f))); }
    else if (['--paperclip', '--hermes', '--hermes-full', '--openclaw', '--browsernode', '--wardflow'].includes(a[i])) { const f = a[i]; o.locations[f.slice(2)] = path.resolve(val(++i, f)); }
    else if (a[i] === '--timeout-ms') { const v = val(++i, '--timeout-ms'); if (!/^[1-9]\d*$/.test(v)) usage('--timeout-ms must be a positive integer'); o.timeoutMs = Number(v); }
    else if (a[i] === '--post') { o.post = val(++i, '--post'); if (!isPostUrl(o.post)) usage('--post needs an https URL'); }
    else usage(`unknown argument ${a[i]}`);
  }
  if (o.post && !o.apply) usage('--post needs --apply (a dry run restores nothing, so it must not reach the hub)');
  if (flagOcenc.length) o.locations.ocenc = flagOcenc.length === 1 ? flagOcenc[0] : flagOcenc;
  if (config) {
    let c; try { c = JSON.parse(fs.readFileSync(config, 'utf8')); } catch { usage('cannot read --config'); }
    if (!c || typeof c !== 'object' || Array.isArray(c)) usage('--config must be a JSON object');
    for (const k of CONFIG_KEYS) {
      if (o.locations[k]) continue;
      if (typeof c[k] === 'string') o.locations[k] = path.resolve(c[k]);
      else if (k !== 'paperclip' && k !== 'browsernode' && k !== 'wardflow' && Array.isArray(c[k]) && c[k].length && c[k].every((x) => typeof x === 'string' && x)) o.locations[k] = c[k].map((x) => path.resolve(x));
    }
  }
  return o;
}

// The hub accepts /^[a-z0-9][a-z0-9-]{0,39}$/: lowercase, digits, hyphens. `ocenc:Some_Folder` -> `real-ocenc-some-folder`.
export const hubKind = (kind) => `real-${kind}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-+$/, '').slice(0, 40).replace(/-+$/, '');

// Hub body: only fields backupGate.ts keeps, kinds renamed real-<kind>, no names/ages/sizes. `source` is ignored by the hub today.
export function realHubBody(report) {
  return {
    source: 'real-drill',
    checkedAt: report.checkedAt, ok: report.ok, passed: report.passed, failed: report.failed, skipped: report.skipped,
    kinds: report.kinds.slice(0, 20).map((k) => ({
      kind: hubKind(k.kind), ok: k.ok, files: k.files, msElapsed: k.msElapsed, skipped: !!k.skipped,
      ...(k.reason !== undefined && { reason: cutReason(k.reason) }),
    })),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { out, post, ...opts } = parseArgs(process.argv.slice(2));
  const report = await runDrill(opts);
  const json = JSON.stringify(report);
  if (out) fs.writeFileSync(out, json + '\n');
  console.log(json);
  if (post) {
    const p = await postJson(post, realHubBody(report));
    console.error(`real-drill.mjs: post ${p.ok ? 'stored' : 'FAILED'} (status ${p.status}${p.error ? ', ' + p.error : ''})`);
    if (!p.ok) process.exit(3);
  }
  process.exit(report.ok ? 0 : 1);
}
