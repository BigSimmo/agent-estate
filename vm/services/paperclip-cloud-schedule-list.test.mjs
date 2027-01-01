import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCensus } from './paperclip-automation-census.mjs';
import { LISTINGS, listingFindings } from './paperclip-automation-listings.mjs';
import { CLOUDS, collectClouds, hermesCommand, readers } from './paperclip-cloud-schedule-list.mjs';

const NOW = Date.parse('2026-12-19T03:00:00Z');
const HOUR = 3600000;
// Invented canaries: none may reach a listing.
const CANARIES = ['/srv/canary-dir', '--token=x', '--force', 'canary@example.invalid', 'SECRETVALUE',
  'Summarise the canary inbox'];
const job = (id, extra = {}) => ({ id, name: `Job ${id}`, schedule: '*/5 * * * *', enabled: true, oneShot: false,
  lastRunMs: NOW - HOUR, nextRunMs: NOW + HOUR, lastStatus: 'ok', broken: false, running: false, ...extra });

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, paths: { hermes: path.join(dir, 'h.md'), openclaw: path.join(dir, 'o.md') } };
}
const load = (file) => parseCensus(fs.readFileSync(file, 'utf8'), NOW, 0);

test('writes both listings with cloud ids, marked one-shots and problems, leaking nothing', (t) => {
  const { dir, paths } = folder(t);
  const hermes = [
    job('aaaa1111'),
    job('late', { nextRunMs: NOW - 4 * HOUR, lastStatus: 'delivery_failed' }),
    job('soon', { nextRunMs: NOW - 2 * HOUR }),
    job('off', { enabled: false, nextRunMs: null, lastStatus: 'error' }),
    job('once', { oneShot: true, schedule: 'once', nextRunMs: null }),
    job('stuck', { nextRunMs: null, broken: true }),
    job('p', { name: 'Summarise the canary inbox and send it to the boss today', schedule: '/srv/canary-dir --token=x',
      prompt: 'SECRETVALUE', deliver: 'canary@example.invalid', lastError: 'SECRETVALUE', description: 'SECRETVALUE' }),
    job('q', { name: '/srv/canary-dir/run', lastStatus: 'SECRETVALUE' }),
    job('r', { name: 'run --force now' }),
    job('s', { name: 'sync --token=x' }),
    job('canary@example.invalid'),
  ];
  const open = [job('0f8fad5b-d9cb-469f-a165-70867728950e'), job('twin'), job('twin', { name: null })];
  const results = collectClouds({ paths, nowMs: NOW,
    read: { hermes: () => ({ jobs: hermes, problem: null }), openclaw: () => ({ jobs: open, problem: 'SECRETVALUE' }) } });
  assert.ok(results.every((r) => r.written));
  for (const file of Object.values(paths)) {
    const body = fs.readFileSync(file, 'utf8');
    for (const canary of CANARIES) assert.ok(!body.includes(canary), canary);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), ['h.md', 'o.md']);
  const read = load(paths.hermes);
  const by = new Map(read.jobs.map((j) => [j.id, j]));
  assert.deepEqual(read.sources, [{ name: CLOUDS.hermes.source, jobs: hermes.length, problem: null }]);
  assert.equal(by.get('hermes-cloud-aaaa1111').name, 'Job aaaa1111');
  assert.equal(by.get('hermes-cloud-aaaa1111').schedule, '*/5 * * * *');
  assert.equal(by.get('hermes-cloud-aaaa1111').lastResult, 'worked');
  assert.deepEqual(by.get('hermes-cloud-late').problems, ['failed', 'late']);
  assert.deepEqual(by.get('hermes-cloud-soon').problems, []);
  assert.deepEqual(by.get('hermes-cloud-off').problems, []);
  assert.equal(by.get('hermes-cloud-once').oneShot, true);
  assert.deepEqual(by.get('hermes-cloud-once').problems, []);
  assert.deepEqual(by.get('hermes-cloud-stuck').problems, ['not scheduled']);
  assert.equal(by.get('hermes-cloud-p').name, 'unnamed job hermes-cloud-p');
  assert.equal(by.get('hermes-cloud-p').schedule, 'unknown');
  for (const id of ['q', 'r', 's']) assert.match(by.get(`hermes-cloud-${id}`).name, /^unnamed job /);
  assert.equal(read.jobs.filter((j) => /^hermes-cloud-x[0-9a-f]{8}$/.test(j.id)).length, 1);
  const other = load(paths.openclaw);
  assert.deepEqual(other.jobs.map((j) => j.id), ['openclaw-cloud-0f8fad5b-d9cb-469f-a165-70867728950e',
    'openclaw-cloud-twin', 'openclaw-cloud-twin-2']);
  assert.equal(other.sources[0].problem, 'unreadable');
});

test('a failed cloud shows as a problem, never as a list, and the other is still written', (t) => {
  const { paths } = folder(t);
  fs.writeFileSync(paths.hermes, 'old healthy copy');
  collectClouds({ paths, nowMs: NOW,
    read: { hermes: () => { throw new Error('SECRETVALUE'); }, openclaw: () => ({ jobs: [job('a')], problem: null }) } });
  const body = fs.readFileSync(paths.hermes, 'utf8');
  assert.ok(!body.includes('SECRETVALUE'));
  assert.match(body, /"problem": "unreachable"/);
  assert.throws(() => load(paths.hermes), /incomplete census/);
  assert.equal(load(paths.openclaw).sources[0].problem, null);
  collectClouds({ paths, nowMs: NOW,
    read: { hermes: () => ({ jobs: [], problem: null }), openclaw: () => ({ jobs: [job('a')], problem: 'partly read' }) } });
  assert.match(fs.readFileSync(paths.hermes, 'utf8'), /"problem": "no jobs found"/);
  assert.equal(load(paths.openclaw).sources[0].problem, 'partly read');
});

test('a file that cannot be written does not stop the other', (t) => {
  const { dir, paths } = folder(t);
  const read = { hermes: () => ({ jobs: [job('a')], problem: null }), openclaw: () => ({ jobs: [job('b')], problem: null }) };
  const results = collectClouds({ read, nowMs: NOW, paths: { ...paths, hermes: path.join(dir, 'missing', 'h.md') } });
  assert.deepEqual(results.map((r) => r.written), [false, true]);
});

test('Hermes is read over the worker SSH options with a fixed command and the script on stdin', () => {
  const env = { HERMES_CLOUD_SSH_HOST: 'cloud.example.invalid', HERMES_CLOUD_SSH_USER: 'svc' };
  const [command, args] = hermesCommand(env);
  assert.equal(command, 'ssh');
  assert.deepEqual(args.slice(-2), ['svc@cloud.example.invalid', 'python3 -I -']);
  assert.ok(args.includes('BatchMode=yes') && args.includes('PubkeyAuthentication=no'));
  const calls = [];
  const read = readers({ env, run: (...call) => { calls.push(call); return 'banner\n{"jobs":[],"problem":null}\n'; } });
  assert.deepEqual(read.hermes(), { jobs: [], problem: null });
  assert.match(calls[0][2], /def collect\(home=HOME\)/);
  read.openclaw();
  assert.match(calls[1][1].at(-1), /paperclip_cloud_schedule_openclaw\.py$/);
});

test('the Hermes script runs from stdin as it does over SSH', (t) => {
  const { dir } = folder(t);
  fs.mkdirSync(path.join(dir, 'cron'));
  fs.writeFileSync(path.join(dir, 'cron/jobs.json'), JSON.stringify({ jobs: [{ id: 'abc', name: 'Tidy', prompt: 'SECRETVALUE' }] }));
  const script = fs.readFileSync(new URL('./paperclip_cloud_schedule_hermes.py', import.meta.url), 'utf8');
  const out = execFileSync('python3', ['-I', '-', dir], { input: script, encoding: 'utf8' });
  assert.ok(!out.includes('SECRETVALUE'));
  assert.equal(JSON.parse(out).jobs[0].name, 'Tidy');
});

test('the service is a locked-down worker oneshot and the timer is six-hourly', () => {
  const service = fs.readFileSync(new URL('./paperclip-cloud-schedule-list.service', import.meta.url), 'utf8').split(/\r?\n/);
  for (const line of ['Type=oneshot', 'User=paperclip-worker', 'EnvironmentFile=/etc/paperclip/cloud-worker.env',
    'ExecStart=/usr/bin/node /opt/paperclip/services/paperclip-cloud-schedule-list.mjs', 'CapabilityBoundingSet=',
    'NoNewPrivileges=true', 'ProtectSystem=strict', 'ProtectHome=true', 'StateDirectory=paperclip-schedules/cloud',
    'ExecStartPre=+/usr/bin/ln -sfn cloud/hermes-cloud.md /var/lib/paperclip-schedules/hermes-cloud.md',
    'ExecStartPre=+/usr/bin/ln -sfn cloud/openclaw-cloud.md /var/lib/paperclip-schedules/openclaw-cloud.md']) {
    assert.ok(service.includes(line), line);
  }
  assert.ok(!service.some((l) => /^(ReadWritePaths|AmbientCapabilities|User=root)/.test(l)));
  const timer = fs.readFileSync(new URL('./paperclip-cloud-schedule-list.timer', import.meta.url), 'utf8');
  assert.match(timer, /^OnCalendar=\*-\*-\* 00\/6:20:00\r?$/m);
  assert.doesNotMatch(timer, /^\s*Unit=/m);
});

test('each list is written in the folder the worker owns, and the checker reads it through the parent link', (t) => {
  const service = fs.readFileSync(new URL('./paperclip-cloud-schedule-list.service', import.meta.url), 'utf8');
  const { dir: root } = folder(t);
  const at = (file) => path.join(root, file);
  fs.mkdirSync(at('var/lib/paperclip-schedules/cloud'), { recursive: true });
  const parent = at('var/lib/paperclip-schedules');
  for (const [, target, link] of service.matchAll(/^ExecStartPre=\+\/usr\/bin\/ln -sfn (\S+) (\S+)$/gm)) fs.symlinkSync(target, at(link));
  const before = fs.readdirSync(parent).sort();
  const paths = Object.fromEntries(Object.entries(CLOUDS).map(([key, cloud]) => [key, at(cloud.path)]));
  for (const file of Object.values(paths)) assert.equal(path.dirname(file), path.join(parent, 'cloud'));
  fs.chmodSync(parent, 0o555); // like the server, where root owns it
  try {
    const read = Object.fromEntries(Object.keys(CLOUDS).map((key) => [key, () => ({ jobs: [], problem: null })]));
    assert.ok(collectClouds({ read, paths, nowMs: Date.now() }).every((result) => result.written));
    assert.deepEqual(fs.readdirSync(parent).sort(), before);
    for (const key of ['hermes-cloud', 'openclaw-cloud']) {
      const link = at(LISTINGS[key].path);
      assert.ok(fs.lstatSync(link).isSymbolicLink());
      assert.match(fs.readFileSync(link, 'utf8'), /"digest"/);
    }
  } finally { fs.chmodSync(parent, 0o755); }
});

test('a job stuck on "running" or gone quiet is named, and a long normal run is not', (t) => {
  const { paths } = folder(t);
  const minutes = (n) => ({ schedule: `every ${n}m` });
  const open = [
    // The real case: marked running for two days, so the next run never came due and nothing looked late.
    job('watchdog', { ...minutes(5), lastRunMs: NOW - 48 * HOUR, running: true, runningSinceMs: NOW - 48 * HOUR, lastDurationMs: 2000 }),
    job('long', { running: true, runningSinceMs: NOW - 2 * HOUR, lastDurationMs: HOUR }),
    job('fresh', { running: true, runningSinceMs: NOW - HOUR / 2, lastDurationMs: 1000 }),
    job('off', { enabled: false, running: true, runningSinceMs: NOW - 48 * HOUR }),
    job('quiet', { ...minutes(5), lastRunMs: NOW - 4 * HOUR }),
    job('gated', { ...minutes(30), lastRunMs: NOW - 400 * HOUR, lastLookMs: NOW - HOUR }),
    job('gate-quiet', { ...minutes(30), lastRunMs: NOW - 400 * HOUR, lastLookMs: NOW - 4 * HOUR }),
    job('six-hourly', { ...minutes(360), lastRunMs: NOW - 17 * HOUR }),
    job('six-hourly-quiet', { ...minutes(360), lastRunMs: NOW - 19 * HOUR }),
    job('new', { ...minutes(5), lastRunMs: null }),
  ];
  collectClouds({ paths, nowMs: NOW,
    read: { hermes: () => ({ jobs: [job('a')], problem: null }), openclaw: () => ({ jobs: open, problem: null }) } });
  const list = load(paths.openclaw);
  const by = Object.fromEntries(list.jobs.map((j) => [j.id.replace('openclaw-cloud-', ''), j.problems]));
  assert.deepEqual(by, { watchdog: ['stuck'], long: [], fresh: [], off: [], quiet: ['late'], gated: [], 'gate-quiet': ['late'], 'six-hourly': [],
    'six-hourly-quiet': ['late'], new: [] });
  const text = listingFindings(list, undefined, new Set(), LISTINGS['openclaw-cloud']).join('\n');
  assert.match(text, /Marked as running for far too long[^]*openclaw-cloud-watchdog/);
});
