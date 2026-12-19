#!/usr/bin/env node
// Backup gate runner: proves each backup FORMAT can be restored and opened, using made-up data only.
//
// Kind interface (one file per kind in ./kinds/<name>.mjs; files named test-*.mjs are ignored):
//   export async function check({ tmpDir })
//     -> { kind, ok, files, msElapsed, skipped?, reason? }
//   - tmpDir is a fresh empty directory the runner deletes afterwards; build everything (keys, fake data) there.
//   - Never throw for "tool missing": return { ok: true, skipped: true, reason }.
//   - Never read real backups, real keys, secrets or the network.
//   - Running a kind file directly (node kind.mjs [tmpDir]) prints its JSON result; end the file with `await runDirect(import.meta.url, check)` from lib/kind-util.mjs.
// The runner turns a throw into { kind:<file basename>, ok:false, reason } and runs each kind in its own child process and kills it on timeout.
//
// Usage: node run.mjs [--only KIND_OR_FILE,...] [--out FILE] [--strict] [--timeout-ms N] [--kinds-dir DIR]
// Prints one JSON line {checkedAt, ok, passed, failed, skipped, kinds}; exit 0 if ok else 1.
// Exit 2 on bad arguments. ok:false (exit 1) if --only names an unknown kind or no kinds run.
// ok = no failures (and, with --strict, no skipped kinds).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTree } from './lib/kind-util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const KIND_FILES = new Map([
  ['paperclip', 'paperclip-age'],
  ['wardflow-bundle', 'git-bundle'],
]);

// Runs one kind file in its own child process so a blocking kind can still be killed on timeout.
function runKind(file, tmpDir, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file, tmpDir], { stdio: ['ignore', 'pipe', 'pipe'], detached: !WIN });
    let out = '', err = '', timedOut = false, done = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const finish = (code) => {
      if (done) return; done = true; clearTimeout(timer);
      if (timedOut) return resolve({ ok: false, reason: `timeout after ${timeoutMs} ms` });
      try { return resolve(JSON.parse(out.trim().split('\n').pop())); } catch {}
      resolve({ ok: false, reason: `kind exited ${code} without a JSON result: ${err.slice(0, 300)}` });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { WIN ? spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000 }) : process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      child.once('exit', () => finish(null));
      setTimeout(() => finish(null), 5000).unref(); // never hang on a stuck exit
    }, timeoutMs);
    child.on('error', (e) => { err += e.message; finish(null); });
    child.on('close', (code) => { if (!timedOut) finish(code); });
  });
}

export async function runGate({ kindsDir = path.join(HERE, 'kinds'), only, strict = false, timeoutMs = 120000 } = {}) {
  const found = fs.readdirSync(kindsDir).filter((f) => f.endsWith('.mjs') && !f.startsWith('test-')).map((f) => f.slice(0, -4)).sort();
  const fileFor = (name) => found.includes(name) ? name : KIND_FILES.get(name);
  const unknown = (only || []).filter((name) => !found.includes(fileFor(name)));
  const selected = new Set((only || []).map(fileFor));
  const names = only?.length ? found.filter((name) => selected.has(name)) : found;
  const kinds = [];
  for (const name of names) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `backup-gate-${name}-`));
    const t0 = Date.now();
    try {
      const r = await runKind(path.join(kindsDir, name + '.mjs'), tmpDir, timeoutMs);
      kinds.push({ files: 0, msElapsed: Date.now() - t0, ...r, kind: r.kind || name });
    } finally { rmTree(tmpDir); }
  }
  const skipped = kinds.filter((k) => k.skipped).length;
  const failed = kinds.filter((k) => !k.ok && !k.skipped).length;
  const reason = unknown.length ? `unknown kind(s) in --only: ${unknown.join(',')}` : !names.length ? 'no kinds selected or discovered' : undefined;
  return {
    checkedAt: new Date().toISOString(),
    ok: !reason && failed === 0 && !(strict && skipped > 0),
    passed: kinds.length - failed - skipped, failed, skipped, ...(reason && { reason }), kinds,
  };
}

function usage(msg) { console.error('run.mjs: ' + msg); process.exit(2); }
function need(a, i, flag) { if (a[i] === undefined || a[i].startsWith('--')) usage(`${flag} needs a value`); return a[i]; }

function parseArgs(a) {
  const o = {};
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--strict') o.strict = true;
    else if (a[i] === '--only') {
      o.only = need(a, ++i, '--only').split(',').map((s) => s.trim()).filter(Boolean);
      if (!o.only.length) usage('--only needs at least one kind name');
    }
    else if (a[i] === '--out') o.out = need(a, ++i, '--out');
    else if (a[i] === '--timeout-ms') {
      const v = need(a, ++i, '--timeout-ms');
      if (!/^[1-9]\d*$/.test(v)) usage('--timeout-ms must be a positive integer');
      o.timeoutMs = Number(v);
    } else if (a[i] === '--post') {
      o.post = need(a, ++i, '--post');
      if (!/^https:\/\//.test(o.post)) usage('--post needs an https URL');
    } else if (a[i] === '--kinds-dir') o.kindsDir = path.resolve(need(a, ++i, '--kinds-dir'));
    else usage(`unknown argument ${a[i]}`);
  }
  return o;
}

// Body for the hub's POST /api/backup-gate: same shape as the report, reasons cut to 160 chars.
export function hubBody(report) {
  const cut = (r) => (r === undefined ? undefined : String(r).slice(0, 160));
  return { ...report, reason: cut(report.reason), kinds: report.kinds.slice(0, 20).map((k) => ({ ...k, reason: cut(k.reason) })) };
}

// POST the report; token from env EDGE_HUB_TOKEN (never printed). Returns { ok, status }.
export async function postReport(url, report, { token = process.env.EDGE_HUB_TOKEN, fetchImpl = fetch } = {}) {
  if (!token) return { ok: false, status: 0, error: 'EDGE_HUB_TOKEN not set' };
  try {
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(hubBody(report)), signal: AbortSignal.timeout(30000) });
    return { ok: r.ok, status: r.status };
  } catch (e) { return { ok: false, status: 0, error: e.name }; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { out, post, ...opts } = parseArgs(process.argv.slice(2));
  const report = await runGate(opts);
  const json = JSON.stringify(report);
  if (out) fs.writeFileSync(out, json + '\n');
  console.log(json);
  if (post) {
    const p = await postReport(post, report);
    console.error(`run.mjs: post ${p.ok ? 'stored' : 'FAILED'} (status ${p.status}${p.error ? ', ' + p.error : ''})`);
    if (!p.ok) process.exit(3);
  }
  process.exit(report.ok ? 0 : 1);
}
