import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCensus } from './paperclip-automation-census.mjs';
import { collect, cronRows, parseCrontab, writeListing } from './paperclip-schedule-list.mjs';

const NOW = Date.parse('2026-12-19T03:00:00Z');
const us = (minAgo) => (NOW - minAgo * 60000) * 1000;
// Invented canaries: none may reach the listing.
const CANARIES = ['/srv/canary-dir', '--token=x', 'canary@example.invalid', 'SECRETVALUE', 'canary-program'];

const units = {
  'good.timer': { FragmentPath: '/etc/systemd/system/good.timer', UnitFileState: 'enabled', ActiveState: 'active' },
  'late.timer': { FragmentPath: '/etc/systemd/system/late.timer', UnitFileState: 'enabled', ActiveState: 'active' },
  'stuck.timer': { FragmentPath: '/run/systemd/system/stuck.timer', UnitFileState: 'enabled', ActiveState: 'inactive' },
  'off.timer': { FragmentPath: '/etc/systemd/system/off.timer', UnitFileState: 'disabled', ActiveState: 'inactive' },
  'vendor.timer': { FragmentPath: '/usr/lib/systemd/system/vendor.timer', UnitFileState: 'enabled', ActiveState: 'active' },
  'snap.x.timer': { FragmentPath: '/etc/systemd/system/snap.x.timer', UnitFileState: 'enabled', ActiveState: 'active' },
  'run-r1.timer': { FragmentPath: '/run/systemd/transient/run-r1.timer', UnitFileState: 'transient', ActiveState: 'active' },
  'job@canary@example.invalid.timer': { FragmentPath: '/etc/systemd/system/job@.timer', UnitFileState: 'enabled', ActiveState: 'active' },
};
const times = [{ unit: 'good.timer', next: us(-60), last: us(30) }, { unit: 'late.timer', next: us(200), last: us(900) },
  { unit: 'job@canary@example.invalid.timer', next: us(-5), last: 0 }];
const fakeSystemctl = (command, ...args) => {
  if (command === 'list-timers') return JSON.stringify(times);
  if (command === 'list-unit-files') return [...Object.keys(units), 'tpl@.timer'].map((u) => `${u} enabled`).join('\n');
  return args.slice(args.indexOf('--') + 1).map((u) => (u.endsWith('.timer')
    ? `Id=${u}\nUnit=${u.replace('.timer', '.service')}\nDescription=SECRETVALUE\n${Object.entries(units[u]).map(([k, v]) => `${k}=${v}`).join('\n')}`
    : `Id=${u}\nResult=${u === 'late.service' ? 'exit-code' : 'success'}\nActiveState=inactive`)).join('\n\n');
};

function fakeRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text, mode = 0o644) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, { mode });
  };
  put('etc/crontab', 'MAILTO=canary@example.invalid\n# comment --token=x\n5 1 * * * root TOKEN="SECRETVALUE a" /srv/canary-dir/canary-program --token=x\n');
  put('etc/cron.d/twice', '0 2 * * * root /srv/canary-dir/canary-program a\n0 2 * * * root /srv/canary-dir/canary-program b\n');
  put('etc/cron.d/old.dpkg-old', '0 2 * * * root /bin/true\n');
  put('var/spool/cron/crontabs/worker', '@reboot /srv/canary-dir/canary-program canary@example.invalid\n');
  put('etc/cron.daily/tidy', '#!/bin/sh\n', 0o755);
  put('etc/cron.daily/notes', 'not executable');
  return { root, put };
}

test('lists timers and cron jobs without arguments, paths, settings or addresses', (t) => {
  const { root } = fakeRoot(t);
  const previous = new Map([['server-timer-off.timer', '2026-12-01T00:00:00.000Z']]);
  const payload = collect({ run: fakeSystemctl, root, previous, nowMs: NOW });
  const file = path.join(root, 'server.md');
  writeListing(file, payload);
  const body = fs.readFileSync(file, 'utf8');
  for (const canary of CANARIES) assert.ok(!body.includes(canary), canary);
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  assert.deepEqual(fs.readdirSync(root).filter((f) => f.endsWith('.tmp')), []);
  const read = parseCensus(body, NOW, 0);
  const by = new Map(read.jobs.map((j) => [j.id, j]));
  assert.equal(read.skipped, 3);
  assert.ok(read.sources.every((s) => s.problem === null));
  assert.equal(by.get('server-timer-good.timer').lastResult, 'worked');
  assert.deepEqual(by.get('server-timer-late.timer').problems, ['failed', 'late']);
  assert.deepEqual(by.get('server-timer-stuck.timer').problems, ['not scheduled']);
  assert.deepEqual(by.get('server-timer-off.timer').problems, []);
  assert.equal(by.get('server-timer-off.timer').enabled, false);
  assert.equal(by.get('server-timer-off.timer').lastRunAt, '2026-12-01T00:00:00.000Z');
  assert.equal(read.jobs.filter((j) => /^server-timer-x[0-9a-f]{8}$/.test(j.id)).length, 1);
  assert.equal(read.jobs.filter((j) => /^server-cron-twice-[0-9a-f]{8}(-2)?$/.test(j.id)).length, 2);
  assert.ok(read.jobs.some((j) => /^server-cron-crontab-[0-9a-f]{8}$/.test(j.id)));
  assert.ok(read.jobs.some((j) => /^server-cron-user-x[0-9a-f]{8}-[0-9a-f]{8}$/.test(j.id)));
  assert.doesNotMatch(JSON.stringify(read.jobs), /worker/, 'account names stay out of ids and names');
  assert.ok(by.has('server-cron-daily-tidy'));
  assert.ok(!by.has('server-cron-daily-notes'));
});

test('a source that fails is marked and the others are still listed, with no error text', (t) => {
  const { root, put } = fakeRoot(t);
  fs.mkdirSync(path.join(root, 'var/spool/cron/crontabs/broken'));
  put('etc/cron.d/odd', 'nonsense SECRETVALUE\n');
  const payload = collect({ run: () => { throw new Error('SECRETVALUE'); }, root, nowMs: NOW });
  assert.deepEqual(payload.sources.map((s) => s.problem), ['unreadable', 'some lines not understood', 'unreadable', null]);
  assert.ok(payload.jobs.some((j) => j.id.startsWith('server-cron-user-x')));
  assert.ok(!JSON.stringify(payload).includes('SECRETVALUE'));
});

test('cron ids ignore arguments and keep twins apart', () => {
  const id = (line) => cronRows(parseCrontab(line, 'a', false).jobs).map((j) => j.id);
  assert.deepEqual(id('1 * * * * /x/run one'), id('1 * * * * /y/run two'));
  assert.equal(id('1 * * * * run\n1 * * * * run')[1], `${id('1 * * * * run')[0]}-2`);
});

test('the service is a read-only root oneshot and the timer is hourly', () => {
  const service = fs.readFileSync(new URL('./paperclip-schedule-list.service', import.meta.url), 'utf8');
  for (const line of ['Type=oneshot', 'ExecStart=/usr/bin/node /opt/paperclip/services/paperclip-schedule-list.mjs',
    'CapabilityBoundingSet=CAP_DAC_READ_SEARCH', 'NoNewPrivileges=true', 'ProtectSystem=strict', 'PrivateNetwork=yes',
    'RestrictAddressFamilies=AF_UNIX', 'StateDirectory=paperclip-schedules']) assert.ok(service.split(/\r?\n/).includes(line), line);
  assert.doesNotMatch(service, /EnvironmentFile|ReadWritePaths|AmbientCapabilities/);
  const timer = fs.readFileSync(new URL('./paperclip-schedule-list.timer', import.meta.url), 'utf8');
  assert.match(timer, /^OnCalendar=hourly\r?$/m);
  assert.doesNotMatch(timer, /^\s*Unit=/m);
});
