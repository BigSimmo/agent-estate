import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadRegister, runAutomationCheck, UNREADABLE_ALERT_MS } from './paperclip-automation-checker.mjs';
import { isSafeName, LISTING_JOB, listingEvidence, listingFindings, LISTINGS, nameKey } from './paperclip-automation-listings.mjs';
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
    register: { ...register, jobs: [...register.jobs, anchor] }, hubIssueId: 'hub', nowMs: NOW, dryRun: true,
    listingPaths: { server: listingPath, 'hermes-cloud': `${listingPath}.absent`, 'openclaw-cloud': `${listingPath}.absent` }, ...extra,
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
  for (const [extra, expected] of [[{ evidenceFrom: 'listing' }, 'fresh'], [{}, 'never-reported']]) {
    const { report } = await check(listed, { jobs: [job(), job({ id: 'a', aliases: ['server-timer-a.timer'], ...extra })] });
    assert.equal(report.results.find((r) => r.id === 'a').state, expected);
  }
});

test('the real register carries `known` and watches the installed server list', () => {
  const register = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  assert.equal(register.jobs.find((j) => j.id === LISTING_JOB).status, 'active');
  const mine = register.known.server.find((r) => r.labels.includes('server-timer-paperclip-schedule-list.timer'));
  assert.equal(mine.expected, true);
});

test('the real server records take evidence only from timers that must end before the hourly list', async (t) => {
  // The list is taken on the hour. A timer caught running has no finished run to show, which would read as stale.
  const register = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  const find = (id) => register.jobs.find((j) => j.id === id);
  const listed = register.jobs.filter((j) => j.evidenceFrom === 'listing');
  assert.ok(listed.length > 0);
  for (const j of listed) {
    // Daily or every few hours only, and the service's own time limit must end it before the next hour.
    const [, minute] = j.schedule.cron.match(/^(\d{1,2}) (?:\d{1,2}|\*\/\d{1,2}) \* \* \*$/) ?? assert.fail(`${j.id}: cadence`);
    const unit = j.aliases.find((a) => a.endsWith('.timer')).replace(/^server-timer-/, '').replace(/\.timer$/, '.service');
    const [, limit, unitOfTime] = fs.readFileSync(new URL(unit, import.meta.url), 'utf8').match(/^TimeoutStartSec=(\d+)(min)?$/m) ?? assert.fail(`${j.id}: no time limit`);
    assert.ok(Number(minute) > 0 && Number(minute) + Number(limit) / (unitOfTime ? 1 : 60) < 60, `${j.id}: can still be running on the hour`);
  }
  const timed = listed[0];
  const midRun = ['vm-paperclip-railway-snapshot-pull', 'vm-paperclip-r2-backup', 'vm-paperclip-drive-copy', 'vm-paperclip-cloudflare-export'].map(find);
  const states = async (age) => {
    const rows = [...midRun.map((j) => row(j.aliases[0])), row(timed.aliases[0], { lastRunAt: iso(age), lastResult: 'worked' })];
    const { report } = await check(file(t, render(listing(rows))), { jobs: [job(), ...midRun, timed] });
    return Object.fromEntries(report.results.map((r) => [r.id, r.state]));
  };
  const now = await states(60);
  for (const j of midRun) assert.equal(now[j.id], 'unmonitored', j.id);
  assert.equal(now[timed.id], 'fresh');
  assert.equal((await states(Number(timed.maxGapMinutes) + 60))[timed.id], 'stale'); // really overdue
});

test('a timer that gives no run time is still named when it fails or is switched off', () => {
  const register = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  const label = register.jobs.find((j) => j.id === 'vm-paperclip-drive-copy').aliases[0];
  const mine = register.known.server.filter((r) => r.labels.includes(label));
  assert.equal(mine.length, 1);
  for (const extra of [{ lastRunAt: iso(5), lastResult: 'failed', problems: ['failed'] }, { problems: ['not scheduled'] }]) {
    assert.ok(text(listingFindings(listing([row(label, extra)]), mine)).includes(label));
  }
});

test('the real register tells twin cron rows apart by their own ids', () => {
  const known = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url))).known.server
    .filter((r) => r.name.includes('e2scrub'));
  const twins = ['server-cron-e2scrub_all-23c26b59', 'server-cron-e2scrub_all-bf183aac'];
  assert.equal(known.length, 2);
  for (const [gone, left] of [twins, [...twins].reverse()]) {
    const out = text(listingFindings(listing([row(left, { name: 'cron e2scrub_all' })]), known));
    assert.ok(out.includes(gone.slice(-8)), out);
    assert.ok(!out.includes(left.slice(-8)), out);
  }
});

const CLOUD = LISTINGS['hermes-cloud'];
const cloudListing = (jobs, problem = null) => listing(jobs, { sources: [{ name: 'Hermes Cloud cron', jobs: jobs.length, problem }] });
const cloudRow = (native, name, extra = {}) => ({ ...row(`hermes-cloud-${native}`, { name, ...extra }), ...nameKey(name) });
const record = (label, name, extra = {}) => ({ ...known(label, extra), name: name.toLowerCase() });
const aliased = (label, aliases, extra = {}) => ({ ...known(label, extra), labels: [label, ...aliases] });
const PLACEHOLDER = record('hermes-cloud-cron-jobs', 'Hermes Cloud cron jobs', { checked: true });
const found = (jobs, records, problem, spec = CLOUD) => text(listingFindings(cloudListing(jobs, problem), records, new Set(), spec));

test('cloud rows match by bare alias, then full name, and the placeholder is never gone', () => {
  const names = ['Nightly synthetic canary [R37]', 'Backup/restore drill', 'PC health \u2014 changed-issue alerts'];
  const rows = [cloudRow('b85939a4d266', 'renamed since'), ...names.map((name, i) => cloudRow(`n${i}`, name))]
    // The collector replaces a name it may not show; the key still matches.
    .map((r) => (isSafeName(r.name) ? r : { ...r, name: `unnamed job ${r.id}` }));
  const records = [aliased('cloud-weekly', ['b85939a4d266']), PLACEHOLDER,
    ...names.map((name, i) => record(`hermes-cloud-0000000000000000${i}`, name))];
  assert.equal(found(rows, records), '');
});

test('cloud: unlisted, gone for bare records, and nothing gone after a partial read', () => {
  const records = [record('cloud-weekly', 'weekly'), record('hermes-cloud-00000000000000aa', 'gone'), PLACEHOLDER,
    record('hermes-cloud-00000000000000bb', 'retired', { expected: false })];
  const full = found([cloudRow('new1', 'brand new')], records);
  assert.match(full, /not in the automation list\*\*\n- brand new \(hermes-cloud-new1\)/);
  assert.match(full, /gone from its scheduler\*\*\n- cloud-weekly\n- hermes-cloud-00000000000000aa\n$/);
  const partial = found([cloudRow('new1', 'brand new')], records, 'partly read');
  assert.doesNotMatch(partial, /gone from/);
  assert.match(partial, /Could not be read\*\*\n- Hermes Cloud cron: partly read/);
});

test('one-shot rows are never unlisted, not scheduled or gone', () => {
  const once = { oneShot: true, enabled: false, problems: ['not scheduled'] };
  const records = [record('hermes-cloud-00000000000000aa', 'ran once'), record('hermes-cloud-00000000000000bb', 'twin')];
  assert.equal(found([cloudRow('a', 'ran once', once), cloudRow('b', 'other', once),
    cloudRow('c', 'twin', once), cloudRow('d', 'twin')], records), '');
});

test('PC comparison settings work per source and nothing reads a PC file', () => {
  assert.equal(LISTINGS.pc.path, undefined);
  assert.equal(LISTINGS.pc.job, undefined);
  const sources_ = LISTINGS.pc.groups.map((g) => ({ name: g.sources[0], jobs: 1, problem: g.prefix === 'codex-' ? 'not found' : null }));
  const rows = [row('pc-agentadminbroker', { name: 'AgentAdminBroker' }), row('pc-josh-leak-alarm', { name: 'Josh leak alarm' })];
  const records = [aliased('pc-agent-admin-broker', ['AgentAdminBroker']), aliased('pc-leak-alarm', ['Josh leak alarm']),
    record('pc-gone', 'gone'), record('codex-gone', 'gone too'), record('hermes-local-gone', 'also gone')];
  const out = text(listingFindings(listing(rows, { sources: sources_ }), records, new Set(), LISTINGS.pc));
  assert.match(out, /gone from its scheduler\*\*\n- pc-gone\n- hermes-local-gone\n\n/);
  assert.doesNotMatch(out, /codex-gone|not in the automation list/);
});

test('the shared name rule reads word underscores and still refuses the rest', () => {
  for (const name of ['SearchEverywhere_SavedAlerts', 'Paperclip_R2_Backup_Pull', 'Josh leak alarm']) assert.ok(isSafeName(name), name);
  for (const name of ['/srv/x', 'C:\\x', 'token=abc', 'a@example.invalid', 'https://example.invalid', 'run --force', 'x -y',
    'abcdefghijklmnopqrstuvwxyz', 'key_a1b2c3d4e5f6g7h8i9j0', 'sk_live_4eC39HqLyjWZpTMdqd', 'Zk9qLmT2_vB7nXc4RpW1sYd8',
    'please read all of the notes and then email them to everyone', 'x'.repeat(61)]) assert.ok(!isSafeName(name), name);
});

test('a bare native id gives evidence only on its own host', () => {
  const l = cloudListing([cloudRow('abc', 'x', { lastRunAt: iso(5), lastResult: 'worked' })]);
  const jobs = [{ id: 'here', host: 'hermes-cloud', aliases: ['abc'], evidenceFrom: 'listing' },
    { id: 'there', host: 'pc', aliases: ['abc'], evidenceFrom: 'listing' }];
  assert.deepEqual(Object.keys(listingEvidence(l, jobs, CLOUD)), ['here']);
});

const cloudJob = (extra = {}) => job({ id: CLOUD.job, owner: 'hermes', host: 'hermes-cloud', maxGapMinutes: 1560, ...extra });
const cloudCheck = (name, register, extra = {}) => check(`${name}.absent`, register,
  { listingPaths: { server: `${name}.absent`, 'hermes-cloud': name, 'openclaw-cloud': `${name}.absent` }, ...extra });

test('a cloud listing is read only when its record opts in', async (t) => {
  const name = file(t, render(cloudListing([cloudRow('new1', 'brand new')])));
  const records = { known: { 'hermes-cloud': [] } };
  for (const extra of [{ maxGapMinutes: 'unknown' }, {}, { listing: 'yes' }]) {
    const register = { jobs: [cloudJob(extra)], ...records };
    const withFile = await cloudCheck(name, register);
    assert.deepEqual(withFile.report, (await cloudCheck(`${name}.none`, register)).report);
    assert.doesNotMatch(JSON.stringify(withFile.report), /brand new|Hermes Cloud cron jobs/);
  }
  const { report } = await cloudCheck(name, { jobs: [cloudJob({ listing: true })], ...records });
  assert.equal(report.results.find((r) => r.id === CLOUD.job).state, 'attention');
  assert.match(report.overview, /## Hermes Cloud cron jobs[\s\S]*brand new/);
});

test('a failed cloud read is unreadable, never healthy', async (t) => {
  const name = file(t, render(cloudListing([], 'unreachable')));
  const register = { jobs: [cloudJob({ listing: true })] };
  const { report } = await cloudCheck(name, register, { unreadableSince: { [CLOUD.job]: NOW - UNREADABLE_ALERT_MS } });
  assert.equal(report.failures[0].reason, 'hermes-cloud schedule listing unreadable');
  assert.deepEqual(report.created, [CLOUD.job]);
  assert.equal(report.results.find((r) => r.id === CLOUD.job).state, 'unreadable');
});

test('the real register: every listing has `known`, and both cloud records opt in', () => {
  const register = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  assert.deepEqual(Object.keys(register.known), Object.keys(LISTINGS));
  for (const [key, spec] of Object.entries(LISTINGS)) {
    assert.ok(register.known[key].length, key);
    const mine = register.jobs.find((j) => j.id === spec.job);
    assert.equal(mine?.listing, key.endsWith('-cloud') ? true : undefined, key);
  }
});
