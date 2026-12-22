import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRegister, runAutomationCheck, UNREADABLE_ALERT_MS } from './paperclip-automation-checker.mjs';
import { LISTING_JOB, listingFindings } from './paperclip-automation-listings.mjs';
import { render } from './paperclip-schedule-list.mjs';

const NOW = Date.parse('2026-12-19T03:00:00Z');
const iso = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const row = (id, extra = {}) => ({ id, name: id, schedule: 'timer', enabled: true, lastRunAt: null, lastResult: 'unknown', problems: [], ...extra });
const known = (label, extra = {}) => ({ labels: [label], name: label, expected: true, checked: false, ...extra });
const sources = (bad) => ['systemd timers', 'system crontabs', 'user crontabs', 'cron folders']
  .map((name) => ({ name, jobs: 1, problem: name === bad ? 'unreadable' : null }));
const listing = (jobs, extra = {}) => ({ version: 1, readAt: iso(10), sources: sources(), vanished: [], jobs, skipped: 2, ...extra });
const job = (extra = {}) => ({ id: LISTING_JOB, owner: 'paperclip-ops', host: 'paperclip-vm', status: 'active', maxGapMinutes: 180,
  schedule: { cron: '0 * * * *', tz: 'UTC' }, purpose: 'p', evidence: 'e', undo: 'u', ...extra });
const text = (lines) => lines.join('\n');

function file(t, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = path.join(dir, 'server.md');
  if (body !== undefined) fs.writeFileSync(name, body);
  return name;
}

async function check(listingPath, register, extra = {}) {
  // One Schedule directory row for an unrelated job, so the pass is complete and the page is built.
  const anchor = job({ id: 'anchor' });
  const report = await runAutomationCheck({
    call: async (method, route) => (route.includes('/documents/') ? { statusCode: 200, json: { body: `| anchor | ${iso(1)} |` } } : { statusCode: 404 }),
    companyPath: '/api/companies/test', issues: [], projectId: 'ops', agentsById: new Map(),
    register: { ...register, jobs: [...register.jobs, anchor] }, hubIssueId: 'hub', nowMs: NOW, dryRun: true, listingPath, ...extra,
  });
  return { report, state: report.results?.find((r) => r.id === LISTING_JOB)?.state };
}

test('reports unlisted, vanished, not scheduled and twin names', () => {
  const found = text(listingFindings(listing([
    row('server-timer-a.timer'), row('server-timer-new.timer'),
    row('server-timer-b.timer', { problems: ['not scheduled'] }),
    row('server-timer-c.timer', { enabled: false }),
    row('server-cron-x-11111111', { name: 'cron x' }), row('server-cron-x-22222222', { name: 'cron x' }),
  ]), [known('server-timer-a.timer'), known('server-timer-b.timer'), known('server-timer-c.timer'), known('server-timer-gone.timer'),
    known('server-timer-retired.timer', { expected: false }), known('server-schedule-listing'), { ...known('other'), name: 'cron x' }]));
  assert.match(found, /not in the automation list\*\*\n- server-timer-new\.timer .*\n- cron x \(server-cron-x-22222222\)\n\n/);
  assert.match(found, /No longer scheduled.*\n- server-timer-b\.timer .*\n- server-timer-c\.timer /);
  assert.match(found, /gone from its scheduler\*\*\n- server-timer-gone\.timer\n$/);
});

test('a source with a problem never makes its jobs vanished', () => {
  const records = [known('server-timer-gone.timer'), known('server-cron-gone-11111111')];
  const rows = [row('server-timer-a.timer')];
  const partial = text(listingFindings(listing(rows, { sources: sources('user crontabs') }), records));
  assert.match(partial, /gone from its scheduler\*\*\n- server-timer-gone\.timer\n\n/);
  assert.doesNotMatch(partial, /server-cron-gone/);
  assert.match(partial, /Could not be read\*\*\n- user crontabs: unreadable/);
  assert.doesNotMatch(text(listingFindings(listing(rows, { sources: sources('systemd timers') }), records)), /server-timer-gone/);
});

test('failures alert only for watched records', () => {
  const rows = [row('server-timer-a.timer', { problems: ['failed'] })];
  assert.equal(text(listingFindings(listing(rows), [known('server-timer-a.timer')])), '');
  assert.match(text(listingFindings(listing(rows), [known('server-timer-a.timer', { checked: true })])), /Last run failed/);
});

test('an active listing attaches findings and hides unsafe names', async (t) => {
  const canaries = ['/srv/canary-dir/run', 'run --token=x', 'canary@example.invalid'];
  const rows = canaries.map((name, i) => row(`server-timer-n${i}.timer`, { name }));
  const { report, state } = await check(file(t, render(listing(rows))), { jobs: [job()], known: { server: [] } });
  assert.equal(state, 'attention');
  assert.deepEqual(report.created, [LISTING_JOB]);
  assert.match(report.overview, /unnamed job server-timer-n0\.timer/);
  for (const canary of canaries) assert.ok(!JSON.stringify(report).includes(canary), canary);
});

test('without `known` the comparison is skipped and the page says so', async (t) => {
  const { report, state } = await check(file(t, render(listing([row('server-timer-a.timer')]))), { jobs: [job()] });
  assert.equal(state, 'fresh');
  assert.match(report.overview, /Not compared with the automation list/);
  assert.doesNotMatch(report.overview, /Running but not in/);
});

test('a missing or old listing alerts', async (t) => {
  for (const body of [undefined, render(listing([row('a')], { readAt: iso(181) }))]) {
    const { report, state } = await check(file(t, body), { jobs: [job()], known: { server: [] } });
    assert.equal(state, 'stale');
    assert.deepEqual(report.created, [LISTING_JOB]);
  }
});

test('an altered or empty listing is never fresh and alerts after a day', async (t) => {
  for (const body of [render(listing([row('a')])).replace('"a"', '"b"'), render(listing([])), 'nothing']) {
    const unreadableSince = {};
    const first = await check(file(t, body), { jobs: [job()] }, { dryRun: false, writerKey: false, unreadableSince });
    assert.equal(first.state, undefined);
    assert.equal(first.report.failures[0].reason, 'server schedule listing unreadable');
    unreadableSince[LISTING_JOB] = NOW - UNREADABLE_ALERT_MS;
    const later = await check(file(t, body), { jobs: [job()] }, { unreadableSince });
    assert.deepEqual(later.report.created, [LISTING_JOB]);
  }
});

test('an inactive record changes nothing', async (t) => {
  const path_ = file(t, render(listing([row('server-timer-new.timer')])));
  const register = { jobs: [job({ status: 'paused' }), job({ id: 'other', evidenceFrom: 'listing', aliases: ['server-timer-new.timer'] })], known: { server: [] } };
  const withFile = await check(path_, register);
  const without = await check(`${path_}.absent`, register);
  assert.deepEqual(withFile.report, without.report);
  assert.doesNotMatch(JSON.stringify(withFile.report), /server-timer-new\.timer \(|Server timers/);
});

test('only a record that opts in takes run evidence from the listing', async (t) => {
  const listed = file(t, render(listing([row('server-timer-a.timer', { lastRunAt: iso(5), lastResult: 'worked' })])));
  for (const [extra, expected] of [[{ evidenceFrom: 'listing' }, 'fresh'], [{}, 'stale']]) {
    const { report } = await check(listed, { jobs: [job(), job({ id: 'a', aliases: ['server-timer-a.timer'], ...extra })] });
    assert.equal(report.results.find((r) => r.id === 'a').state, expected);
  }
});

test('the real register carries `known` and ships the listing inactive', () => {
  const register = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  assert.equal(register.jobs.find((j) => j.id === LISTING_JOB).status, 'paused');
  const mine = register.known.server.find((r) => r.labels.includes('server-timer-paperclip-schedule-list.timer'));
  assert.equal(mine.expected, false);
});
