import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runAutomationCheck, staleIssueTitle, UNREADABLE_ALERT_MS } from './paperclip-automation-checker.mjs';
import { censusFindings } from './paperclip-automation-census.mjs';
import { BACKUP_JOB, DIGEST_JOB, LIBRARY_JOB, notePcLife, PC_JOB, PROOF_JOB, WEEKLY_JOB } from './paperclip-automation-direct-checks.mjs';
import { buildBody } from './paperclip-rules-digest.mjs';

const NOW = Date.parse('2026-12-22T03:00:00Z'); // 11:00 in Perth
const iso = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const job = (id, extra = {}) => ({ id, owner: 'codex', host: 'h', status: 'active', maxGapMinutes: 60,
  schedule: { cron: '0 * * * *', tz: 'UTC' }, purpose: 'p', evidence: 'e', undo: 'u', ...extra });
const ALL = [job(BACKUP_JOB, { maxGapMinutes: 1800 }), job(LIBRARY_JOB, { maxGapMinutes: 1560 }),
  job(WEEKLY_JOB, { maxGapMinutes: 11520 }), job(DIGEST_JOB, { maxGapMinutes: 1440 }), job(PC_JOB, { maxGapMinutes: 30 })];

const run = (minAgo, extra = {}) => ({ id: 7, event: 'schedule', conclusion: 'success', run_started_at: iso(minAgo), ...extra });
const github = ({ runs = [run(60)], note = 'hermes-r2 fresh newest=x', core = 'rules\n' } = {}) => async (url) => {
  if (url.startsWith('https://raw.githubusercontent.com/BigSimmo/ai-rules/')) return new Response(core);
  if (url.includes('/runs?')) return Response.json({ total_count: runs.length, workflow_runs: runs });
  if (url.endsWith('/jobs')) return Response.json({ jobs: [{ id: 9 }] });
  return Response.json(note ? [{ title: 'other', message: 'x' }, { title: 'backup-verdict', message: note }] : []);
};
const digestBody = (checkedMin, core = 'rules\n') => buildBody({ commit: 'a'.repeat(40), installedUtc: iso(checkedMin),
  checkedUtc: iso(checkedMin), coreSha256: createHash('sha256').update(core).digest('hex') }, core);
const polls = (minAgo, extra = {}) => ({ statusCode: 200, json: { activeLeases: [],
  lastPoll: minAgo === null ? {} : { pc: { at: NOW - minAgo * 60000, workerId: 'desk' } }, ...extra } });

async function check({ jobs = ALL, request = github(), doc = { statusCode: 200, json: { body: digestBody(10) } },
  workerStatus = polls(1), issues = [], directory = `| id | last |\n|---|---|\n| other | ${iso(1)} |`, ...rest } = {}) {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push({ method, route, body });
    if (route.endsWith('/documents/shared-rules')) return doc;
    if (route.endsWith('/documents/schedule')) return { statusCode: 200, json: { body: directory } };
    return { statusCode: 200, json: {} };
  };
  const report = await runAutomationCheck({ call, companyPath: '/api/companies/c', issues, agentsById: new Map(),
    register: { jobs: [job('other'), ...jobs] }, hubIssueId: 'hub', projectId: 'ops', nowMs: NOW, dryRun: true,
    request, docKeys: ['schedule'], workerStatus, ...rest });
  const state = (id) => report.results.find((r) => r.id === id)?.state;
  return { report, calls, state };
}
const openAlert = (id) => ({ id: 'alert', title: staleIssueTitle(id), status: 'todo', description: '' });

test('without active records nothing is requested, judged or written differently', async () => {
  for (const jobs of [[], ALL.map((j) => ({ ...j, status: 'paused' }))]) {
    const requests = [];
    const directState = {};
    const { report, calls } = await check({ jobs, directState, dryRun: false, request: async (url) => { requests.push(url); throw new Error(); } });
    assert.deepEqual(requests, []);
    assert.deepEqual(directState, {});
    assert.ok(!calls.some((c) => c.route.includes('shared-rules')));
    assert.deepEqual(report.failures, []);
    assert.equal(report.results.filter((r) => r.state !== 'paused').length, 1);
    assert.doesNotMatch(calls.find((c) => c.method === 'PUT').body.body, /Held|Could not check/);
  }
  const saved = undefined;
  assert.equal(notePcLife(saved, polls(1), NOW), null);
});

test('a poll and a lease heartbeat are kept apart: only a poll shows the worker is asking for work', () => {
  const lease = { workerProfile: 'pc', kind: 'run', lastHeartbeatAt: NOW - 1000 };
  const saved = {};
  notePcLife(saved, { statusCode: 200, json: { lastPoll: {}, activeLeases: [lease] } }, NOW);
  assert.deepEqual([saved.lastSeenAt, saved.lastPollAt], [NOW - 1000, undefined]);
  notePcLife(saved, { statusCode: 200, json: { lastPoll: { pc: { at: NOW - 5000, workerId: 'w' } }, activeLeases: [lease] } }, NOW);
  assert.deepEqual([saved.lastSeenAt, saved.lastPollAt], [NOW - 1000, NOW - 5000]);
});

test('all five are fresh from their own sources, and a directory row is ignored', async () => {
  const good = await check();
  for (const j of ALL) assert.equal(good.state(j.id), 'fresh', j.id);
  const rows = `| id | last |\n|---|---|\n| other | ${iso(1)} |\n${ALL.map((j) => `| ${j.id} | ${iso(0)} |`).join('\n')}`;
  const bad = await check({ directory: rows, request: github({ runs: [] }), doc: { statusCode: 404 }, workerStatus: polls(null) });
  for (const j of ALL) assert.equal(bad.state(j.id), 'stale', j.id);
});

test('the five are still checked when the directory cannot be read', async () => {
  const { report, state } = await check({ directory: 'nothing here' });
  assert.ok(report.directoryProblem);
  for (const j of ALL) assert.equal(state(j.id), 'fresh', j.id);
});

test('workflow runs: failed, too old, and cancelled runs', async () => {
  for (const [id, gap] of [[LIBRARY_JOB, 1560], [WEEKLY_JOB, 11520]]) {
    const at = async (runs) => (await check({ request: github({ runs }) })).state(id);
    assert.equal(await at([run(60, { conclusion: 'failure' }), run(90)]), 'failed');
    assert.equal(await at([run(60, { conclusion: 'timed_out' })]), 'failed');
    assert.equal(await at([run(10, { conclusion: 'cancelled' }), run(60)]), 'fresh');
    assert.equal(await at([run(60, { event: 'push' }), run(gap + 5)]), 'stale');
    assert.equal(await at([run(gap + 5, { event: 'workflow_dispatch' })]), 'stale');
  }
});

test('backup: the verdict of the last run decides, within 30 hours', async () => {
  const at = async (options) => (await check({ request: github(options) })).state(BACKUP_JOB);
  assert.equal(await at({ note: 'hermes-r2 stale newest=none' }), 'stale');
  assert.equal(await at({ runs: [run(1801)] }), 'stale');
  assert.equal(await at({ runs: [run(60, { conclusion: 'failure' })] }), 'failed');
  assert.equal(await at({ runs: [run(60, { conclusion: 'failure' })], note: 'hermes-r2 stale newest=x' }), 'stale');
  for (const note of [null, 'hermes-r2 skipped newest=none', 'hermes-r2 error newest=none', 'agent-backups fresh newest=x']) {
    const { report, state } = await check({ request: github({ note }) });
    assert.equal(state(BACKUP_JOB), undefined, String(note));
    assert.ok(report.failures.some((f) => f.id === BACKUP_JOB), String(note));
  }
});

test('any unreadable source is never fresh, keeps its alert, and alerts after a day', async () => {
  const broken = [
    async () => new Response(null, { status: 403 }),
    async () => new Response(null, { status: 404 }),
    async () => new Response(null, { status: 429 }),
    async () => Response.json({ workflow_runs: [], total_count: 3 }),
    async () => Response.json({}),
    async () => { throw new Error('offline'); },
  ];
  for (const request of broken) {
    const unreadableSince = {};
    const options = { request, doc: { statusCode: 500 }, workerStatus: null, issues: ALL.map((j) => ({ ...openAlert(j.id), id: j.id })) };
    const first = await check({ ...options, unreadableSince, dryRun: false });
    assert.equal(first.report.failures.length, 5);
    assert.deepEqual(first.report.closed, []);
    assert.equal(first.report.complete, true);
    for (const id of Object.keys(unreadableSince)) unreadableSince[id] -= UNREADABLE_ALERT_MS;
    const later = await check({ ...options, unreadableSince });
    assert.deepEqual(later.report.unreadable.sort(), ALL.map((j) => j.id).sort());
  }
});

test('one broken check does not stop the others', async () => {
  const { report, state } = await check({ doc: null, jobs: [...ALL.slice(0, 4), job(PC_JOB, { maxGapMinutes: 30, plannedSleep: 5 })] });
  assert.deepEqual(report.failures.map((f) => f.id), [DIGEST_JOB]);
  for (const id of [BACKUP_JOB, LIBRARY_JOB, WEEKLY_JOB, PC_JOB]) assert.equal(state(id), 'fresh', id);
});

test('digest: old check time, lasting difference, missing and unreadable', async () => {
  const doc = (body) => ({ statusCode: 200, json: { body } });
  const at = async (options) => (await check(options));
  assert.equal((await at({ doc: doc(digestBody(1441)) })).state(DIGEST_JOB), 'stale');
  assert.equal((await at({ doc: doc(digestBody(1441)), request: async () => new Response(null, { status: 500 }) })).state(DIGEST_JOB), 'stale');
  assert.equal((await at({ doc: { statusCode: 404 } })).state(DIGEST_JOB), 'stale');
  for (const options of [{ doc: doc('no header') }, { doc: doc(digestBody(-60)) }, { request: github({ runs: [run(1)] }), doc: { statusCode: 500 } },
    { request: async () => new Response(null, { status: 404 }) }]) {
    assert.equal((await at(options)).state(DIGEST_JOB), undefined);
  }

  const directState = {};
  const behind = { request: github({ core: 'new rules\n' }), directState, dryRun: false };
  assert.equal((await at(behind)).state(DIGEST_JOB), 'fresh');
  assert.equal(directState.digest.behind.since, NOW);
  directState.digest.behind.since = NOW - 25 * 3600_000;
  assert.equal((await at(behind)).state(DIGEST_JOB), 'stale');
  // A dry run does not move the saved time.
  await at({ directState, dryRun: true });
  assert.ok(directState.digest.behind);
  // The copy moving on restarts the clock; a match clears it.
  assert.equal((await at({ ...behind, doc: doc(digestBody(10, 'middle\n')) })).state(DIGEST_JOB), 'fresh');
  assert.equal(directState.digest.behind.since, NOW);
  await at({ directState, dryRun: false });
  assert.equal(directState.digest.behind, undefined);
});

test('PC: heartbeats count, restarts are survived, strangers and sidecar-made leases do not', async () => {
  const lease = (extra) => ({ workerProfile: 'pc', kind: 'wakeup', lastHeartbeatAt: NOW - 60000, ...extra });
  const at = async (workerStatus, pc = {}) => (await check({ workerStatus, directState: { pc }, dryRun: false })).state(PC_JOB);
  assert.equal(await at(polls(31)), 'stale');
  assert.equal(await at(polls(31, { activeLeases: [lease()] })), 'fresh');
  assert.equal(await at(polls(31, { activeLeases: [lease({ kind: 'remote_run' }), lease({ kind: 'reconciled' }), lease({ workerProfile: undefined })] })), 'stale');
  assert.equal(await at(polls(null), { lastSeenAt: NOW - 60000 }), 'fresh');
  assert.equal(await at(polls(null)), 'stale');
  assert.equal(await at(polls(1), { workerId: 'another', lastSeenAt: NOW - 3600_000 }), 'stale');
  // A saved time never stands in for a status that cannot be read.
  for (const status of [null, { statusCode: 503 }, { statusCode: 200, json: { activeLeases: [] } }]) {
    assert.equal(await at(status, { lastSeenAt: NOW }), undefined);
  }
});

test('PC planned sleep holds an open alert, then allows 30 minutes to wake', async () => {
  const asleep = async (start, end, workerStatus = polls(300)) => {
    const jobs = [job(PC_JOB, { maxGapMinutes: 30, plannedSleep: [{ start, end }] })];
    return check({ jobs, workerStatus, issues: [openAlert(PC_JOB)] });
  };
  for (const [start, end] of [['10:00', '12:00'], ['23:00', '11:30'], ['07:00', '10:45']]) {
    const { report, state } = await asleep(start, end);
    assert.equal(state(PC_JOB), 'held', `${start}-${end}`);
    assert.deepEqual([report.closed, report.created, report.updated], [[], [], []]);
  }
  assert.equal((await asleep('10:00', '12:00', polls(1))).state(PC_JOB), 'held');
  assert.equal((await asleep('07:00', '10:45', polls(1))).state(PC_JOB), 'fresh');
  for (const [start, end] of [['07:00', '10:00'], ['12:00', '13:00'], ['10:00', 'soon'], ['10:00', '10:00']]) {
    assert.equal((await asleep(start, end)).state(PC_JOB), 'stale', `${start}-${end}`);
  }
});

test('census run problems for these jobs are left to their own alert', () => {
  const rows = ['late', 'failed', 'switched off by GitHub', 'unlisted'].map((problem, i) => ({ id: `gha-r-${i}`, name: 'n', problems: [problem] }));
  const census = { jobs: rows, vanished: [], sources: [{ name: 'GitHub' }, { name: 'Claude' }] };
  const text = censusFindings(census, new Set(rows.map((r) => r.id))).join('\n');
  assert.match(text, /gha-r-3/);
  assert.doesNotMatch(text, /gha-r-[012]/);
  assert.match(censusFindings(census).join('\n'), /gha-r-0/);
});

test('proof: jobs that left nothing behind are named, a stopped check goes late, and a bad list is unreadable', async () => {
  const at = async (proof, extra = {}, statusCode = 200) => {
    const body = `# Readings\n\n\`\`\`json\n${JSON.stringify({ version: 1, jobs: [], ...(proof && { proof }) })}\n\`\`\`\n`;
    const calls = [];
    const report = await runAutomationCheck({ companyPath: '/api/companies/c', issues: [], agentsById: new Map(), hubIssueId: 'hub', projectId: 'ops',
      register: { jobs: [job('other'), job(PROOF_JOB, { maxGapMinutes: 1800, ...extra })] }, nowMs: NOW, dryRun: false, docKeys: ['schedule'],
      request: async () => { throw new Error('no outside request expected'); },
      call: async (method, route, sent) => {
        calls.push({ method, sent });
        if (route.endsWith('/documents/hub-jobs-claude')) return { statusCode, json: { body } };
        return { statusCode: 200, json: { body: `| id | last |\n|---|---|\n| other | ${iso(1)} |` } };
      } });
    return { report, state: report.results.find((r) => r.id === PROOF_JOB)?.state, alert: calls.find((c) => c.method === 'POST')?.sent };
  };
  assert.equal((await at({ checked: iso(60), of: 9, missing: [] })).state, 'fresh');
  const missing = await at({ checked: iso(60), of: 9, missing: ['weekly-b', 'daily-a'] });
  assert.equal(missing.state, 'attention');
  assert.equal(missing.alert.title, staleIssueTitle(PROOF_JOB));
  assert.match(missing.alert.description, /No proof of work from: daily-a, weekly-b\./);
  assert.equal((await at({ checked: iso(1801), of: 9, missing: [] })).state, 'stale');
  assert.equal((await at(null, { firstEvidenceDueAt: iso(-60) })).state, 'awaiting-first-evidence');
  assert.equal((await at(null, { firstEvidenceDueAt: iso(60) })).state, 'stale');
  const good = { checked: iso(60), of: 9, missing: [] };
  for (const bad of [{ ...good, checked: 'x' }, { ...good, checked: iso(-60) }, { ...good, of: 0 }, { ...good, missing: 'none' }, { ...good, missing: ['Some free text'] }]) {
    const { report, state } = await at(bad);
    assert.equal(state, undefined);
    assert.deepEqual(report.failures.map((f) => f.reason), ['job proof unreadable']);
  }
  assert.equal((await at(good, {}, 500)).state, undefined);
});
