#!/usr/bin/env node
// Real-backup restore drill (JOSA-1097). DRY-RUN IS THE DEFAULT.
//
//   node real-drill.mjs [--config FILE] [--paperclip DIR] [--ocenc DIR] [--browsernode DIR] [--wardflow DIR]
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
// Config JSON: {"paperclip":"DIR","ocenc":"DIR","browsernode":"DIR","wardflow":"DIR"} (flags override).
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

const CHILD_TIMEOUT_MS = 60000;
export const KINDS = [
  { kind: 'paperclip', ext: '.age' },
  { kind: 'ocenc', ext: '.enc' },
  { kind: 'browsernode', ext: '.ocbackup' },
  { kind: 'wardflow-bundle', ext: '.bundle' },
];
const CONFIG_KEY = { paperclip: 'paperclip', ocenc: 'ocenc', browsernode: 'browsernode', 'wardflow-bundle': 'wardflow' };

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
const RESTORE = {
  async paperclip({ file, tmp, key, timeoutMs }) {
    if (!key) throw new DrillError('key unavailable');
    // tar runs in tmp with relative names: GNU tar reads a Windows 'D:\\…' path as a remote host (JOSA-1008).
    const tgz = path.join(tmp, 'restored.tar.gz');
    const d = run('age', ['-d', '-i', '-', '-o', tgz, file], { input: key + '\n', tmp, timeoutMs });
    if (d.status !== 0) throw new DrillError('decrypt failed');
    const list = run('tar', ['-tzf', 'restored.tar.gz'], { cwd: tmp, tmp, timeoutMs });
    if (list.status !== 0) throw new DrillError('integrity check failed');
    const entries = list.stdout.toString('utf8').split('\n').filter(Boolean);
    if (!entries.every(isSafeTarMember)) throw new DrillError('integrity check failed');
    const out = path.join(tmp, 'x'); fs.mkdirSync(out);
    if (run('tar', ['-xzf', 'restored.tar.gz', '-C', 'x'], { cwd: tmp, tmp, timeoutMs }).status !== 0) throw new DrillError('integrity check failed');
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
    const git = (cwd, ...a) => run('git', a, { cwd, tmp, timeoutMs });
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

export async function runDrill({ locations = {}, apply = false, keyProvider = envKeyProvider, timeoutMs = 120000, tmpRoot = os.tmpdir(), now = Date.now(), rm = rmTree } = {}) {
  const kinds = [];
  for (const { kind, ext } of KINDS) {
    const t0 = Date.now();
    const done = (o) => kinds.push({ kind, files: 0, msElapsed: Date.now() - t0, ...o });
    const dir = locations[CONFIG_KEY[kind]];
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
        return RESTORE[kind]({ file: newest.full, tmp, key, timeoutMs: Math.min(timeoutMs, CHILD_TIMEOUT_MS) });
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
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--apply') o.apply = true;
    else if (a[i] === '--config') config = val(++i, '--config');
    else if (a[i] === '--out') o.out = val(++i, '--out');
    else if (['--paperclip', '--ocenc', '--browsernode', '--wardflow'].includes(a[i])) o.locations[a[i].slice(2)] = path.resolve(val(++i, a[i]));
    else if (a[i] === '--timeout-ms') { const v = val(++i, '--timeout-ms'); if (!/^[1-9]\d*$/.test(v)) usage('--timeout-ms must be a positive integer'); o.timeoutMs = Number(v); }
    else if (a[i] === '--post') { o.post = val(++i, '--post'); if (!isPostUrl(o.post)) usage('--post needs an https URL'); }
    else usage(`unknown argument ${a[i]}`);
  }
  if (o.post && !o.apply) usage('--post needs --apply (a dry run restores nothing, so it must not reach the hub)');
  if (config) {
    let c; try { c = JSON.parse(fs.readFileSync(config, 'utf8')); } catch { usage('cannot read --config'); }
    if (!c || typeof c !== 'object' || Array.isArray(c)) usage('--config must be a JSON object');
    for (const k of ['paperclip', 'ocenc', 'browsernode', 'wardflow']) if (typeof c[k] === 'string' && !o.locations[k]) o.locations[k] = path.resolve(c[k]);
  }
  return o;
}

// Hub body: only fields backupGate.ts keeps, kinds renamed real-<kind>, no names/ages/sizes. `source` is ignored by the hub today.
export function realHubBody(report) {
  return {
    source: 'real-drill',
    checkedAt: report.checkedAt, ok: report.ok, passed: report.passed, failed: report.failed, skipped: report.skipped,
    kinds: report.kinds.slice(0, 20).map((k) => ({
      kind: `real-${k.kind}`, ok: k.ok, files: k.files, msElapsed: k.msElapsed, skipped: !!k.skipped,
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
