import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CENSUS_JOB, CENSUS_KEY, censusFindings, parseCensus } from './paperclip-automation-census.mjs';
import { runAutomationCheck } from './paperclip-automation-checker.mjs';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const row = (id, extra = {}) => ({ id, name: id, schedule: '0 1 * * *', enabled: true, lastRunAt: '2026-12-22T11:30:00Z', lastResult: 'worked', problems: [], ...extra });
const census = (jobs = [row('gha-r-a')], extra = {}) => ({ version: 1, readAt: '2026-12-22T11:00:00Z',
  sources: [{ name: 'GitHub', jobs: jobs.length, problem: null }, { name: 'Claude', jobs: 1, problem: null }], vanished: [], jobs, ...extra });
const body = (payload, digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex')) =>
  `# Schedule census\n\n\`\`\`json\n${JSON.stringify({ digest, payload }, null, 1)}\n\`\`\`\n`;
const job = (id, extra = {}) => ({ id, owner: 'nobody', host: 'github-actions', status: 'active', maxGapMinutes: 1800, ...extra });

async function check({ status = 200, text = '', issues = [], jobs = [job(CENSUS_JOB), job('gha-r-a', { maxGapMinutes: 60 }), job('old')], unreadableSince = {}, directory = '| old | 2026-12-22T11:59:00Z |' }) {
  const writes = [];
  const call = async (method, route, payload) => {
    if (method !== 'GET') { writes.push({ method, route, payload }); return { statusCode: 200, json: {} }; }
    if (route.endsWith(`/documents/${CENSUS_KEY}`)) return { statusCode: status, json: { body: text } };
    if (route.endsWith('/documents/automation-freshness')) return { statusCode: 404 };
    return directory === null ? { statusCode: 503 } : { statusCode: 200, json: { body: directory } };
  };
  const report = await runAutomationCheck({ call, companyPath: '/api/companies/t', issues, agentsById: new Map(), projectId: 'ops',
    register: { hubIssue: 'JOSA-770', jobs }, hubIssueId: 'hub', nowMs: NOW, dryRun: false, unreadableSince });
  return { report, writes, state: Object.fromEntries((report.results ?? []).map((r) => [r.id, r.state])),
    page: writes.find((w) => w.method === 'PUT')?.payload.body };
}

test('a clean census is fresh and supplies run evidence for listed jobs', async () => {
  const { report, state, page } = await check({ text: body(census()) });
  assert.deepEqual(state, { [CENSUS_JOB]: 'fresh', 'gha-r-a': 'fresh', old: 'fresh' });
  assert.equal(report.complete, true);
  assert.match(page, /Read 2026-12-22T11:00:00\.000Z/);
  assert.match(page, /GitHub: 1 scheduled jobs/);
});

test('a failed run in the census counts as failed, and an unknown result as no evidence', async () => {
  assert.equal((await check({ text: body(census([row('gha-r-a', { lastResult: 'failed' })])) })).state['gha-r-a'], 'failed');
  assert.equal((await check({ text: body(census([row('gha-r-a', { lastResult: 'unknown' })])) })).state['gha-r-a'], 'never-reported');
});

test('a start never clears the failure of that same run, and its alert stays open', async () => {
  const table = (time, id = 'gha-r-a') => `| Job | State | Last |\n|---|---|---|\n| ${id} | observed · error | ${time} |\n| old | ok | 2026-12-22T11:59:00Z |`;
  const issues = [{ id: 'i1', issueNumber: 1, status: 'todo', title: 'Automation stale: gha-r-a', description: 'x' }];
  const jobs = [job(CENSUS_JOB), job('gha-r-a', { maxGapMinutes: 60, aliases: ['other-name'] }), job('old')];
  const run = (lastResult, lastRunAt, directory) => check({ text: body(census([row('gha-r-a', { lastResult, lastRunAt })])), directory, issues, jobs });
  const closes = ({ writes }) => writes.some((w) => w.route === '/api/issues/i1' && ['done', 'cancelled'].includes(w.payload.status));
  // The directory drops seconds and may hold the failure under another of the job's names.
  for (const [lastRunAt, id] of [['2026-12-22T11:30:00Z', 'gha-r-a'], ['2026-12-22T11:30:41Z', 'gha-r-a'], ['2026-12-22T11:30:41Z', 'other-name']]) {
    const same = await run('started', lastRunAt, table('2026-12-22T11:30:00Z', id));
    assert.equal(same.state['gha-r-a'], 'failed', `${lastRunAt} ${id}`);
    assert.equal(closes(same), false);
  }
  // A re-run that worked, or a later run, does replace it.
  for (const [lastResult, lastRunAt] of [['worked', '2026-12-22T11:30:00Z'], ['started', '2026-12-22T11:45:00Z']]) {
    const next = await run(lastResult, lastRunAt, table('2026-12-22T11:30:00Z'));
    assert.equal(next.state['gha-r-a'], 'fresh');
    assert.equal(closes(next), true);
  }
});

test('unlisted, late and vanished jobs raise one alert that stays unchanged between readings', async () => {
  const jobs = [row('gha-r-a'), row('gha-r-new', { problems: ['unlisted', 'late'] })];
  const first = await check({ text: body(census(jobs, { vanished: ['gone-job'] })) });
  assert.equal(first.state[CENSUS_JOB], 'attention');
  const made = first.writes.filter((w) => w.method === 'POST');
  assert.equal(made.length, 1);
  assert.match(made[0].payload.description, /not in the automation list[\s\S]*gha-r-new[\s\S]*Missed its last[\s\S]*gone-job/);
  assert.match(first.page, /gone-job/);
  assert.equal(first.report.complete, true);
  // The next day's identical finding must not create or rewrite anything but the page.
  const open = { id: 'i1', title: made[0].payload.title, status: 'todo', description: made[0].payload.description };
  const next = census(jobs, { vanished: ['gone-job'], readAt: '2026-12-22T11:50:00Z' });
  const again = await check({ text: body(next), issues: [open] });
  assert.equal(again.writes.filter((w) => w.method === 'POST').length, 0);
  // Recovery closes it.
  const fixed = await check({ text: body(census()), issues: [open] });
  assert.ok(fixed.writes.some((w) => w.route.endsWith('/issues/i1') && w.payload.status === 'done'));
});

test('a changed, future or malformed census is never believed, and alerts after a day', async () => {
  for (const text of [body(census(), 'bad'), body(census(undefined, { readAt: '2026-12-23T11:00:00Z' })), body(census([])), 'nothing']) {
    const now = await check({ text });
    assert.equal(now.report.failures[0].reason, 'schedule census unreadable');
    assert.equal(now.state[CENSUS_JOB], undefined);
    const later = await check({ text, unreadableSince: { [CENSUS_JOB]: NOW - 25 * 3600_000 } });
    assert.equal(later.state[CENSUS_JOB], 'unreadable');
  }
});

test('an old or missing census is stale, and one that stops arriving cannot hide behind the last copy', async () => {
  assert.equal((await check({ text: body(census(undefined, { readAt: '2026-12-20T11:00:00Z' })) })).state[CENSUS_JOB], 'stale');
  assert.equal((await check({ status: 404 })).state[CENSUS_JOB], 'stale');
});

test('the census is still checked when the PC-written directory cannot be read', async () => {
  const jobs = [row('gha-r-new', { problems: ['unlisted'] })];
  const { state, report } = await check({ text: body(census(jobs)), directory: null });
  assert.deepEqual(state, { [CENSUS_JOB]: 'attention' });
  assert.equal(report.complete, false);
});

test('sources that were never connected are shown but do not alert; unreadable ones do', () => {
  const sources = [...census().sources, { name: 'Cloudflare', jobs: 0, problem: 'not read: needs permission' }];
  assert.deepEqual(censusFindings(census(undefined, { sources })), []);
  assert.match(censusFindings(census(undefined, { sources: [{ name: 'GitHub', jobs: 1, problem: 'repo-x: HTTP 403' }] })).join('\n'), /repo-x: HTTP 403/);
});

test('a missing GitHub or Claude list raises an alert, whether it is marked not read or left out', async () => {
  const [github, claude] = census().sources;
  const notRead = (name) => ({ name, jobs: 0, problem: 'not read: no list supplied' });
  for (const [name, sources] of [['Claude', [github, notRead('Claude')]], ['Claude', [github]], ['GitHub', [claude, notRead('GitHub')]], ['GitHub', [claude]]]) {
    const { state, writes, page } = await check({ text: body(census(undefined, { sources })) });
    assert.equal(state[CENSUS_JOB], 'attention');
    assert.match(writes.find((w) => w.method === 'POST').payload.description, new RegExp(`Could not be read[\\s\\S]*${name}: `));
    assert.match(page, new RegExp(`${name}: `));
  }
});

test('a workflow GitHub switched off by itself is an alert', () => {
  const jobs = [row('gha-r-a', { enabled: false, problems: ['switched off by GitHub'] })];
  assert.match(censusFindings(census(jobs)).join('\n'), /Switched off by GitHub[\s\S]*gha-r-a/);
});

test('names cannot carry markup into the page or an alert', () => {
  const text = censusFindings(census([row('gha-r-a', { name: '[x](http://e) @josh `|` <b>', problems: ['late'] })])).join('\n');
  assert.doesNotMatch(text.replace(/^\*\*.*\*\*$/m, ''), /[[\]@`|<>]/);
  assert.equal(parseCensus(body(census()), NOW, 0).jobs.length, 1);
});

test('a malformed row makes the census unreadable without stopping the other checks', async () => {
  for (const bad of [census([null]), census([row(7)]), census([row('a', { problems: 'late' })]), census([row('a', { lastRunAt: 5 })]),
    census(undefined, { sources: [null] }), census(undefined, { sources: [{ name: 'GitHub', problem: {} }] }), census(undefined, { vanished: [null] })]) {
    const { report, state } = await check({ text: body(bad) });
    assert.ok(report.failures.some((f) => f.id === CENSUS_JOB && f.reason === 'schedule census unreadable'));
    assert.equal(state.old, 'fresh');
  }
});
