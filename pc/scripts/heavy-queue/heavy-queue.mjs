#!/usr/bin/env node
// One heavy job at a time on Josh's PC. See README.md.
//   node heavy-queue.mjs run --job <id> [--jobs heavy-jobs.json]       a scheduled job, from the installed list
//   node heavy-queue.mjs run --name <label> [--limit-min N] -- <exe> [args...]   any other heavy job, e.g. from an agent
//   node heavy-queue.mjs status
// The turn is a named pipe that this process holds open. Windows drops it when the process ends, even in a crash,
// so there is no lock file to go stale. The log holds job names, times and exit codes, never command lines.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const num = (v, fallback) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : fallback);

export const settings = (env = process.env) => ({
  // On Linux (tests only) an abstract socket behaves the same way: the system drops it when the process ends.
  pipe: WIN ? `\\\\.\\pipe\\${env.HEAVY_QUEUE_PIPE || 'josh-heavy-queue'}` : `\0${env.HEAVY_QUEUE_PIPE || 'josh-heavy-queue'}`,
  maxWaitMs: num(env.HEAVY_QUEUE_MAX_WAIT_MS, 2 * 60 * 60_000), // then the job runs anyway: late is better than never
  pollMs: num(env.HEAVY_QUEUE_POLL_MS, 5_000),
  dir: env.HEAVY_QUEUE_DIR || HERE,
});

function log(dir, line) {
  try {
    const file = path.join(dir, 'heavy-queue.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 200_000) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch { /* logging never stops a job */ }
}

// Resolves to a release function, or null if another job has the turn.
export function tryTakeTurn(pipe, name) {
  return new Promise((resolve, reject) => {
    const since = new Date().toISOString();
    const server = net.createServer((c) => { c.on('error', () => {}); c.end(JSON.stringify({ name, since })); });
    server.once('error', (e) => (['EADDRINUSE', 'EACCES'].includes(e.code) ? resolve(null) : reject(e)));
    server.listen(pipe, () => { server.unref(); resolve(() => new Promise((done) => server.close(done))); });
  });
}

export function whoHasTurn(pipe) {
  return new Promise((resolve) => {
    let text = '';
    const c = net.connect(pipe);
    const done = (v) => { c.destroy(); resolve(v); };
    c.setTimeout(3_000, () => done({ name: 'unknown' }));
    c.on('data', (d) => { text += d; });
    c.on('end', () => { try { done(JSON.parse(text)); } catch { done({ name: 'unknown' }); } });
    c.on('error', (e) => done(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? null : { name: 'unknown' }));
  });
}

async function waitForTurn(name, s) {
  const start = Date.now();
  let told = false;
  for (;;) {
    const release = await tryTakeTurn(s.pipe, name);
    if (release) return { release, waitedMs: Date.now() - start };
    if (Date.now() - start >= s.maxWaitMs) return { release: null, waitedMs: Date.now() - start };
    if (!told) { told = true; log(s.dir, `${name}: waiting for ${(await whoHasTurn(s.pipe))?.name ?? 'another job'}`); }
    await new Promise((r) => setTimeout(r, s.pollMs * (0.8 + Math.random() * 0.4)));
  }
}

const expand = (t) => String(t ?? '').replace(/%([^%]+)%/g, (m, k) => process.env[k] ?? m);

// A scheduled job's own argument text is passed through untouched, so its quoting cannot change.
function start(job, env) {
  const opts = { cwd: expand(job.cwd) || undefined, env, stdio: 'inherit', windowsHide: true };
  if (Array.isArray(job.args)) return spawn(job.exe, job.args, opts);
  const exe = expand(job.exe).replace(/^"(.*)"$/, '$1');
  const args = expand(job.arguments);
  if (!WIN) return spawn('/bin/sh', ['-c', `exec "$0" ${args}`, exe], opts); // tests only
  if (/\.(cmd|bat)$/i.test(exe)) {
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${exe}" ${args}"`], { ...opts, windowsVerbatimArguments: true });
  }
  return spawn(exe, args ? [args] : [], { ...opts, argv0: `"${exe}"`, windowsVerbatimArguments: true });
}

function stopTree(child) {
  if (WIN) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGKILL');
}

export async function runJob(job, s = settings()) {
  const name = String(job.name).replace(/[^\w .()-]/g, '_').slice(0, 80);
  const nested = process.env.HEAVY_QUEUE_HELD === '1'; // started by a job that already has the turn: waiting would hang both
  const off = fs.existsSync(path.join(s.dir, 'heavy-queue.off'));
  let turn = { release: null, waitedMs: 0 };
  let note = nested ? 'inside another heavy job' : off ? 'queue off' : '';
  if (!nested && !off) {
    try {
      turn = await waitForTurn(name, s);
      if (!turn.release) note = 'waited too long, ran anyway';
    } catch (e) { note = `queue unavailable (${e.code || e.name}), ran anyway`; }
  }
  const began = Date.now();
  log(s.dir, `${name}: start, waited ${Math.round(turn.waitedMs / 1000)}s${note ? ` (${note})` : ''}`);
  try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keep the current priority */ }
  const code = await new Promise((resolve) => {
    let child;
    try { child = start(job, { ...process.env, HEAVY_QUEUE_HELD: '1' }); } catch (e) {
      log(s.dir, `${name}: could not start (${e.code || e.name})`);
      return resolve(127);
    }
    let timer;
    let timedOut = false;
    if (job.limitMin > 0) {
      timer = setTimeout(() => { timedOut = true; stopTree(child); }, Math.min(job.limitMin * 60_000, 2 ** 31 - 1));
    }
    child.once('error', (e) => { clearTimeout(timer); log(s.dir, `${name}: could not start (${e.code || e.name})`); resolve(127); });
    child.once('exit', (c, signal) => {
      clearTimeout(timer);
      if (timedOut) log(s.dir, `${name}: stopped at its ${job.limitMin} minute limit`);
      resolve(timedOut ? 124 : c ?? (signal ? 1 : 0));
    });
  });
  if (turn.release) await turn.release();
  log(s.dir, `${name}: end, exit ${code}, ran ${Math.round((Date.now() - began) / 1000)}s`);
  return code;
}

export function parseArgs(argv) {
  const cut = argv.indexOf('--');
  const head = cut < 0 ? argv : argv.slice(0, cut);
  const rest = cut < 0 ? [] : argv.slice(cut + 1);
  const o = { cmd: head[0] };
  for (let i = 1; i < head.length; i += 2) {
    const key = { '--job': 'job', '--jobs': 'jobs', '--name': 'name', '--limit-min': 'limitMin' }[head[i]];
    if (!key || head[i + 1] === undefined) throw new Error(`Unknown or incomplete option: ${head[i]}`);
    o[key] = head[i + 1];
  }
  return { ...o, rest };
}

async function main(argv) {
  const s = settings();
  const o = parseArgs(argv);
  if (o.cmd === 'status') {
    const who = await whoHasTurn(s.pipe);
    console.log(who ? `Running: ${who.name}${who.since ? ` since ${who.since}` : ''}` : 'Nothing heavy is running.');
    return 0;
  }
  if (o.cmd !== 'run') throw new Error('Use: run --job <id> | run --name <label> -- <exe> [args] | status');
  if (o.job) {
    const file = o.jobs || path.join(s.dir, 'heavy-jobs.json');
    const job = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')).jobs.find((j) => j.id === o.job);
    if (!job) throw new Error(`No heavy job called ${o.job}`);
    return runJob(job, s);
  }
  if (!o.name || !o.rest.length) throw new Error('run needs --name <label> and a command after --');
  return runJob({ name: o.name, exe: o.rest[0], args: o.rest.slice(1), limitMin: num(o.limitMin, 0) }, s);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => {
    log(settings().dir, `not run: ${e.code || e.name}. Command: ${process.argv.slice(2, 5).join(' ').slice(0, 120)}`);
    console.error(e.message);
    process.exitCode = 2;
  });
}
