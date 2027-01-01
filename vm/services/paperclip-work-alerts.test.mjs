import test from 'node:test';
import assert from 'node:assert/strict';
import { countWork, isOverdue, runWorkAlertsPass } from './paperclip-work-alerts.mjs';

const H = 3600_000;
const NIGHT = Date.parse('2027-01-02T02:00:00+08:00');
const DAY = Date.parse('2027-01-02T10:00:00+08:00');
const runs = (n, at, status = 'failed') => Array.from({ length: n }, () => ({ status, finishedAt: new Date(at - 10 * 60_000).toISOString(), error: 'SECRET TEXT' }));
const world = (over = {}) => {
  const sent = [];
  return { sent, state: {}, pass: async function (o = {}) {
    const report = {};
    await runWorkAlertsPass({ report, issues: [], companyRuns: [], dryRun: false, nowMs: DAY, state: this.state,
      notify: async (t) => { if (over.refuse) return { sent: false }; sent.push(t); return { sent: true }; }, options: { workAlerts: 'on' }, ...o });
    return report.workAlerts;
  } };
};

test('ten failed runs in an hour are told at once, even at night, once a day, then once when over', async () => {
  const w = world();
  assert.deepEqual((await w.pass({ companyRuns: runs(9, NIGHT), nowMs: NIGHT })).sent, []);
  assert.deepEqual((await w.pass({ companyRuns: runs(10, NIGHT), nowMs: NIGHT })).sent, ['many_failed']);
  assert.deepEqual((await w.pass({ companyRuns: runs(30, NIGHT), nowMs: NIGHT })).sent, []);
  assert.deepEqual((await w.pass({ nowMs: NIGHT + H })).sent, []);
  assert.deepEqual((await w.pass({ nowMs: NIGHT + 2 * H })).sent, [], 'good news waits for the morning');
  assert.deepEqual((await w.pass({ nowMs: DAY })).sent, ['many_failed_over']);
  assert.deepEqual((await w.pass({ nowMs: DAY + H })).sent, []);
  assert.match(w.sent[0], /10 in the last hour/);
  assert.doesNotMatch(w.sent.join(), /SECRET/);
});

test('an unread run list is not "calm", and a refused message is tried again', async () => {
  const w = world({ refuse: true });
  assert.deepEqual((await w.pass({ companyRuns: runs(12, DAY) })).sent, []);
  assert.deepEqual((await w.pass({ companyRuns: runs(12, DAY) })).due, ['many_failed']);
  const q = world(); q.state.workAlerts = { open: true, calm: 1, manyAt: DAY - H };
  const r = await q.pass({ companyRuns: null });
  assert.equal(r.failedHour, null);
  assert.deepEqual(r.sent, []);
});

test('a full run list that does not cover the hour is unknown, and unknown restarts the calm count', async () => {
  const w = world(); w.state.workAlerts = { open: true, calm: 1, manyAt: DAY - H };
  assert.equal((await w.pass({ companyRuns: runs(200, DAY, 'succeeded') })).failedHour, null);
  assert.deepEqual((await w.pass()).sent, [], 'first calm sweep again');
  assert.deepEqual((await w.pass()).sent, ['many_failed_over']);
  const busy = [...runs(190, DAY, 'succeeded'), ...runs(10, DAY)];
  assert.equal(countWork({ issues: [], runs: busy, nowMs: DAY }).failedHour, 10, 'ten seen is enough, however short the list');
  assert.equal(countWork({ issues: [], runs: [...runs(199, DAY, 'succeeded'), ...runs(1, DAY - 2 * H, 'succeeded')], nowMs: DAY }).failedHour, 0);
});

const issues = [
  { identifier: 'JOSA-1', title: 'PRIVATE', status: 'blocked', updatedAt: new Date(DAY - H).toISOString() },
  { identifier: 'JOSA-2', status: 'blocked', updatedAt: new Date(DAY - 30 * H).toISOString() },
  { identifier: 'JOSA-3', status: 'todo', description: 'x\nDue: 2027-01-01\n' },
  { identifier: 'JOSA-4', status: 'done', description: 'Due: 2026-12-01' },
];

test('minor news is one line a day, only with the PC off, only in the daytime', async () => {
  const w = world();
  w.state.pcOn = true;
  assert.deepEqual((await w.pass({ issues, companyRuns: runs(2, DAY) })).sent, []);
  w.state.pcOn = false;
  assert.deepEqual((await w.pass({ issues, companyRuns: runs(2, NIGHT), nowMs: NIGHT })).sent, []);
  assert.deepEqual((await w.pass({ issues, companyRuns: runs(2, DAY) })).sent, ['work_daily']);
  assert.deepEqual((await w.pass({ issues, companyRuns: runs(2, DAY) })).sent, []);
  assert.match(w.sent[0], /2 agent jobs failed, 1 task became blocked, 1 task is overdue/);
  assert.doesNotMatch(w.sent[0], /JOSA|PRIVATE|SECRET/);
});

test('each kind is counted alone', () => {
  const only = (i, r = []) => countWork({ issues: i, runs: r, nowMs: DAY });
  assert.deepEqual(only([issues[0]]), { failedHour: 0, failedDay: 0, failedDayIsFloor: false, blocked: 1, overdue: 0 });
  assert.deepEqual(only([issues[2]]), { failedHour: 0, failedDay: 0, failedDayIsFloor: false, blocked: 0, overdue: 1 });
  assert.deepEqual(only([], runs(1, DAY, 'timed_out')), { failedHour: 1, failedDay: 1, failedDayIsFloor: false, blocked: 0, overdue: 0 });
});

test('a date alone is due at the end of that day in Perth', () => {
  assert.equal(isOverdue({ description: 'Due: 2027-01-02' }, DAY), false);
  assert.equal(isOverdue({ description: 'Due: 2027-01-02' }, DAY + 15 * H), true);
  assert.equal(isOverdue({ description: 'Due: 2027-01-02T09:00:00+08:00' }, DAY), true);
  assert.equal(isOverdue({ description: 'Due: soon' }, DAY), false);
});

test('off, report and dry run send nothing and keep nothing', async () => {
  for (const o of [{ options: { workAlerts: 'off' } }, { options: { workAlerts: 'report' } }, { dryRun: true }]) {
    const w = world();
    await w.pass({ companyRuns: runs(20, DAY), ...o });
    assert.deepEqual([w.sent, w.state], [[], {}]);
  }
});
