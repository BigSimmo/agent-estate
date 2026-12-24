// Made-up jobs only. Runs on Windows and Linux; the parts that need Windows say so.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from './heavy-queue.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
let n = 0;

function rig(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy queue '));
  const env = { ...process.env, HEAVY_QUEUE_DIR: dir, HEAVY_QUEUE_PIPE: `heavy-test-${process.pid}-${n++}`, HEAVY_QUEUE_POLL_MS: '100', ...extra };
  delete env.HEAVY_QUEUE_HELD;
  const events = path.join(dir, 'events.txt');
  const script = path.join(dir, 'made up job.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs';
const [name, ms, code, ...more] = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(events)}, 'start ' + name + '\\n');
setTimeout(() => { fs.appendFileSync(${JSON.stringify(events)}, 'end ' + name + ' ' + JSON.stringify(more) + '\\n'); process.exit(Number(code)); }, Number(ms));`);
  const go = (args, e = env) => {
    const p = spawn(process.execPath, [path.join(HERE, 'heavy-queue.mjs'), ...args], { env: e, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.finished = new Promise((r) => p.on('exit', (code) => r({ code, out })));
    return p;
  };
  const job = (name, ms, code = 0, opts = []) => go(['run', '--name', name, ...opts, '--', process.execPath, script, name, String(ms), String(code)]);
  const read = () => (fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n').map((l) => l.replace(/ \[.*/, '')) : []);
  const until = async (line) => {
    for (let i = 0; i < 200; i++) { if (read().includes(line)) return; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`never saw: ${line}`);
  };
  const logText = () => fs.readFileSync(path.join(dir, 'heavy-queue.log'), 'utf8');
  return { dir, env, script, events, go, job, read, until, logText };
}

test('two heavy jobs run one after the other, and exit codes come back', async () => {
  const r = rig();
  const a = r.job('A', 900, 3);
  await r.until('start A');
  const b = r.job('B', 50);
  const status = await r.go(['status']).finished;
  assert.match(status.out, /Running: A since/);
  assert.equal((await a.finished).code, 3);
  assert.equal((await b.finished).code, 0);
  assert.deepEqual(r.read(), ['start A', 'end A', 'start B', 'end B']);
  assert.match(r.logText(), /B: waiting for A/);
  assert.match((await r.go(['status']).finished).out, /Nothing heavy/);
});

test('five jobs at once never overlap', async () => {
  const r = rig();
  await Promise.all(['1', '2', '3', '4', '5'].map((x) => r.job(x, 60).finished));
  const lines = r.read();
  assert.equal(lines.length, 10);
  for (let i = 0; i < 10; i += 2) assert.equal(lines[i].replace('start', 'end'), lines[i + 1]);
});

test('a queue that dies gives up its turn', async () => {
  const r = rig();
  const a = r.job('A', 6_000); // the made-up job itself outlives the kill, so keep it short
  await r.until('start A');
  a.kill('SIGKILL');
  assert.equal((await r.job('B', 10).finished).code, 0);
});

test('a job that waits too long still runs', async () => {
  const r = rig({ HEAVY_QUEUE_MAX_WAIT_MS: '300' });
  const a = r.job('A', 2_500);
  await r.until('start A');
  assert.equal((await r.job('B', 10).finished).code, 0);
  assert.deepEqual(r.read(), ['start A', 'start B', 'end B']);
  assert.match(r.logText(), /waited too long, ran anyway/);
  await a.finished;
});

test('the off switch lets jobs run together', async () => {
  const r = rig();
  fs.writeFileSync(path.join(r.dir, 'heavy-queue.off'), '');
  const a = r.job('A', 1_500);
  await r.until('start A');
  await r.job('B', 10).finished;
  assert.deepEqual(r.read(), ['start A', 'start B', 'end B']);
  await a.finished;
});

test('a heavy job started by a heavy job does not wait for itself', async () => {
  const r = rig();
  const inner = [process.execPath, path.join(HERE, 'heavy-queue.mjs'), 'run', '--name', 'inner', '--', process.execPath, r.script, 'inner', '10', '0'];
  assert.equal((await r.go(['run', '--name', 'outer', '--', ...inner]).finished).code, 0);
  assert.deepEqual(r.read(), ['start inner', 'end inner']);
});

test('a stuck job is stopped at its limit and the next one runs', async () => {
  const r = rig();
  const a = r.job('A', 60_000, 0, ['--limit-min', '0.02']);
  await r.until('start A');
  const b = r.job('B', 10);
  assert.equal((await a.finished).code, 124);
  assert.equal((await b.finished).code, 0);
  assert.ok(!r.read().includes('end A'));
});

test('a program that cannot start is a failure, not a success', async () => {
  const r = rig();
  assert.equal((await r.go(['run', '--name', 'gone', '--', path.join(r.dir, 'missing.exe')]).finished).code, 127);
});

test('a scheduled job keeps its exact arguments, and the log never holds them', async () => {
  const r = rig();
  const jobs = { jobs: [{ id: 'made-up', name: 'Made up', exe: process.execPath, arguments: `"${r.script}" M 10 7 "two words" --key=made-up-value`, cwd: r.dir, limitMin: 5 }] };
  fs.writeFileSync(path.join(r.dir, 'heavy-jobs.json'), `\uFEFF${JSON.stringify(jobs)}`);
  assert.equal((await r.go(['run', '--job', 'made-up']).finished).code, 7);
  assert.match(fs.readFileSync(r.events, 'utf8'), /end M \["two words","--key=made-up-value"\]/);
  assert.doesNotMatch(r.logText(), /made-up-value/);
  assert.equal((await r.go(['run', '--job', 'nope']).finished).code, 2);
  assert.match(r.logText(), /not run: .*nope/);
});

test('options are checked', () => {
  assert.throws(() => parseArgs(['run', '--nmae', 'x']), /Unknown/);
  assert.deepEqual(parseArgs(['run', '--name', 'x', '--', 'a', '--b']).rest, ['a', '--b']);
});

test('Windows: a batch file and the hidden launcher pass exit codes back', { skip: !WIN }, async () => {
  const r = rig();
  const bat = path.join(r.dir, 'made up.cmd');
  fs.writeFileSync(bat, '@echo off\r\nif "%~1"=="two words" exit /b 9\r\nexit /b 1\r\n');
  fs.writeFileSync(path.join(r.dir, 'heavy-jobs.json'), JSON.stringify({ jobs: [{ id: 'bat', name: 'bat', exe: bat, arguments: '"two words"' }] }));
  assert.equal((await r.go(['run', '--job', 'bat']).finished).code, 9);
  for (const f of ['heavy-queue.mjs', 'run-hidden.vbs']) fs.copyFileSync(path.join(HERE, f), path.join(r.dir, f));
  const w = spawnSync('wscript.exe', ['//B', '//Nologo', path.join(r.dir, 'run-hidden.vbs'), process.execPath, 'bat'], { env: r.env, timeout: 60_000 });
  assert.equal(w.status, 9);
  const gone = spawnSync('wscript.exe', ['//B', '//Nologo', path.join(r.dir, 'run-hidden.vbs'), path.join(r.dir, 'no-node.exe'), 'bat'], { env: r.env, timeout: 60_000 });
  assert.notEqual(gone.status ?? 0, 0, 'a failed launch must not look like success');
});

const shells = WIN ? ['powershell.exe', 'pwsh'] : ['pwsh'];
for (const shell of shells) {
  const there = spawnSync(shell, ['-NoProfile', '-Command', 'exit 0'], { timeout: 60_000 }).status === 0;
  test(`installer with a stand-in scheduler (${shell})`, { skip: !there }, () => {
    const p = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'test-install-heavy-queue.ps1')], { encoding: 'utf8', timeout: 100_000 });
    assert.equal(p.status, 0, p.stdout + p.stderr);
  });
}

// The real Task Scheduler, only on a throwaway build machine: one made-up task that is never started, then removed.
test('Windows: a real task joins the queue and comes back unchanged', { skip: !WIN || !process.env.GITHUB_ACTIONS }, () => {
  const p = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'test-real-scheduler.ps1')], { encoding: 'utf8', timeout: 100_000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
});
