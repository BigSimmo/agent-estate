import assert from 'node:assert/strict';
import test from 'node:test';
import { textHasValidProof } from './paperclip-ops-common.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluateJobs, formatOverview, parseDirectory, parseDocKeys, runAutomationCheck, loadRegister, staleIssueTitle,
  CANCELLED_ALERT_PAUSE_MS, CLOSED_STALE_PAUSE_MS, COMPLETE_CHECK_MAX_AGE_MS, DEFAULT_DOC_KEYS, completeCheckOverdue, ensureHubOpen, readDirectory, resolveRegister, UNREADABLE_ALERT_MS } from './paperclip-automation-checker.mjs';
import { sweepOnce } from './paperclip-sweeper.mjs';

const NOW = Date.parse('2026-12-19T03:00:00Z');
const iso = (minAgo) => new Date(NOW - minAgo * 60000).toISOString();
const job = (id, extra = {}) => ({ id, owner: 'codex', host: 'codex-automation', status: 'active', maxGapMinutes: 60,
  schedule: { cron: '0 * * * *', tz: 'UTC' }, purpose: 'p', evidence: 'e', undo: 'u', ...extra });
const register = { hubIssue: 'JOSA-770', jobs: [job('fresh'), job('old'), job('never'), job('paused', { status: 'paused' }),
  job('retired', { status: 'retired' }), job('nogap', { maxGapMinutes: 'unknown' })] };

test('real register file is valid and every job has the required fields', () => {
  const reg = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  const hosts = ['pc', 'hermes-cloud', 'openclaw-cloud', 'paperclip-vm', 'cloudflare', 'railway', 'github-actions', 'claude-routine', 'codex-automation', 'unknown'];
  for (const j of reg.jobs) {
    for (const k of ['id', 'owner', 'host', 'schedule', 'purpose', 'maxGapMinutes', 'evidence', 'status', 'undo']) assert.ok(k in j, `${j.id} missing ${k}`);
    assert.ok(hosts.includes(j.host), `${j.id} host ${j.host}`);
    assert.ok(['active', 'paused', 'retired'].includes(j.status));
  }
  for (const j of reg.jobs.filter((x) => /crosswalk/i.test(x.id))) assert.equal(j.status, 'retired');
  assert.ok(reg.jobs.find((j) => j.id === 'paperclip-sweeper'));
});

test('observes actual Edge inbox completion and ignores manual or future timestamps', async () => {
  const id = 'edge-hub-inbox-drain';
  const edgeRegister = { jobs: [job(id, { maxGapMinutes: 30 })] };
  const call = async () => ({ statusCode: 200, json: { body: `| ${id} | ${iso(0)} |` } });
  for (const [timestamp, expected] of [[iso(5), 'fresh'], [iso(31), 'stale'], [iso(-20), 'stale'], [null, 'stale']]) {
    const report = await runAutomationCheck({
      call, companyPath: '/api/companies/test', issues: [], agentsById: new Map(),
      register: edgeRegister, hubIssueId: 'hub', nowMs: NOW, dryRun: true,
      request: async (url) => {
        assert.equal(url, 'https://edge.joshsimpson.me/health');
        return Response.json({ ok: true, service: 'josh-edge-hub', inboxDrainCompletedAt: timestamp });
      },
    });
    assert.equal(report.results[0].state, expected);
  }
});

test('checks the Edge pulse independently when the directory is unavailable', async () => {
  const id = 'edge-hub-inbox-drain';
  const report = await runAutomationCheck({
    call: async () => ({ statusCode: 503 }), companyPath: '/api/companies/test', issues: [], projectId: 'ops',
    agentsById: new Map(), register: { jobs: [job(id), job('directory-only')] },
    hubIssueId: 'hub', nowMs: NOW, dryRun: true, request: async () => new Response(null, { status: 503 }),
  });
  assert.deepEqual(report.created, [id]);
  assert.match(report.directoryProblem, /HTTP 503/);
  assert.equal(report.overviewWritten, false);
});

test('parseDirectory reads table rows and JSON blocks, keeping the newest', () => {
  const m = parseDirectory(['| id | last |', '|---|---|', `| fresh | ${iso(10)} |`, `| fresh | ${iso(500)} |`, '| bad | not a date |',
    '```json', JSON.stringify({ jobs: { old: { lastEvidenceAt: iso(300) } } }), '```'].join('\n'));
  assert.equal(m.get('fresh'), NOW - 10 * 60000);
  assert.equal(m.get('old'), NOW - 300 * 60000);
  assert.equal(m.has('bad'), false);
});

test('evaluateJobs classifies fresh, stale, never-seen, paused, retired and unmonitored', () => {
  const dir = new Map([['fresh', NOW - 10 * 60000], ['old', NOW - 300 * 60000]]);
  const by = Object.fromEntries(evaluateJobs(register, dir, NOW).map((r) => [r.id, r.state]));
  assert.deepEqual(by, { fresh: 'fresh', old: 'stale', never: 'never-reported', paused: 'paused', retired: 'retired', nogap: 'unmonitored' });
  assert.equal(evaluateJobs(register, new Map(), NOW, { never: NOW - 1000 }).find((r) => r.id === 'never').state, 'fresh');
});

test('time with the PC off does not make a PC job late, but cloud jobs, failures and real lateness still show', () => {
  const jobs = [{ ...job('late'), host: 'pc' }, { ...job('broken'), host: 'pc' }, { ...job('cloudy'), host: 'cloud' }];
  const dir = new Map(jobs.map((j) => [j.id, NOW - 300 * 60000]));
  const run = (offMinutes, directory = dir, reported = {}) => Object.fromEntries(evaluateJobs({ jobs }, directory, NOW, {},
    { reported, pcOffMs: () => offMinutes * 60000, failedRuns: new Map([['broken', NOW - 300 * 60000]]) }).map((r) => [r.id, r.state]));
  assert.deepEqual(run(290), { late: 'held', broken: 'stale', cloudy: 'stale' });
  assert.deepEqual(run(5), { late: 'stale', broken: 'stale', cloudy: 'stale' });
  assert.equal(run(290, new Map(), { late: NOW - 300 * 60000 }).late, 'held');
  assert.equal(run(0, new Map(), { late: NOW - 300 * 60000 }).late, 'stale');
});

test('time with the PC off moves the first-evidence deadline of a PC job, but not of a cloud job or a failed one', () => {
  const due = NOW - 60 * 60000;
  const jobs = ['waiting', 'broken', 'cloudy'].map((id) => ({ ...job(id), host: id === 'cloudy' ? 'cloud' : 'pc', firstEvidenceDueAt: new Date(due).toISOString() }));
  const run = (offMinutes) => Object.fromEntries(evaluateJobs({ jobs }, new Map(), NOW, { broken: { failed: true } },
    { pcOffMs: () => offMinutes * 60000 }).map((r) => [r.id, r.state]));
  assert.deepEqual(run(90), { waiting: 'held', broken: 'stale', cloudy: 'stale' });
  assert.deepEqual(run(30), { waiting: 'stale', broken: 'stale', cloudy: 'stale' });
});

function fakePaperclip({ directory, issues = [] }) {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === 'GET' && route.endsWith('/documents/overview')) return { statusCode: 404, json: {} };
    if (method === 'GET' && route.includes('/documents/')) return { statusCode: 200, json: { body: directory } };
    return { statusCode: 200, json: {} };
  };
  return { call, calls };
}
const args = (extra) => ({ companyPath: '/api/companies/c', register, hubIssueId: 'hub', projectId: 'ops', nowMs: NOW,
  agentsById: new Map([['a1', { id: 'a1', name: 'Codex' }]]), ...extra });
const dirText = `| id | last |\n|---|---|\n| fresh | ${iso(10)} |\n| old | ${iso(300)} |`;

test('ai-rules freshness uses GitHub scheduled successes and holds on lookup failure', async () => {
  const id = 'gha-ai-rules-agent-approved-merge';
  const githubRun = (minutes, fields = {}) => ({
    event: 'schedule', status: 'completed', conclusion: 'success', created_at: iso(minutes), ...fields,
  });
  const run = (response, directoryStatus = 200) => runAutomationCheck(args({
    register: { jobs: [job(id, { maxGapMinutes: 120 }), job('fresh')] },
    dryRun: true,
    issues: [{ id: 'alert', title: staleIssueTitle(id), status: 'in_progress' }],
    call: async () => ({ statusCode: directoryStatus, json: { body: `${dirText}\n| ${id} | ${iso(1)} |` } }),
    request: async (url, options) => {
      assert.equal(url, 'https://api.github.com/repos/BigSimmo/ai-rules/actions/workflows/agent-approved-merge.yml/runs?event=schedule&status=success&per_page=1');
      assert.equal(options.headers?.Authorization, undefined);
      return response;
    },
  }));
  const fresh = await run(Response.json({ workflow_runs: [githubRun(15)], total_count: 1 }), 503);
  assert.equal(fresh.results[0].lastEvidenceAt, iso(15));
  assert.deepEqual(fresh.closed, [id]);
  for (const response of [
    Response.json({ workflow_runs: [githubRun(121)], total_count: 1 }),
    Response.json({ workflow_runs: [], total_count: 0 }),
  ]) {
    const stale = await run(response);
    assert.deepEqual(stale.stale, [id]);
    assert.deepEqual(stale.closed, []);
  }
  for (const response of [
    new Response(null, { status: 403 }),
    Response.json({ workflow_runs: [githubRun(1, { event: 'check_suite' })], total_count: 1 }),
    Response.json({ workflow_runs: [githubRun(1, { conclusion: 'failure' })], total_count: 1 }),
    Response.json({ workflow_runs: [githubRun(-6)], total_count: 1 }),
  ]) {
    const held = await run(response);
    assert.deepEqual(held.failures, [{ id, reason: 'GitHub scheduled runs unreadable' }]);
    assert.deepEqual(held.results.map((result) => result.id), ['fresh']);
    assert.deepEqual(held.closed, []);
  }
});

test('Local Chats uses its scheduled receipt independently of the daily directory', async () => {
  const id = 'codex-refresh-local-chats';
  const issue = { id: 'receipt-issue', identifier: 'JOSA-722', responsibleUserId: 'owner' };
  const receipt = (minutes, fields = {}) => ({ issueId: issue.id, origin: 'comment', authorType: 'user',
    authorUserId: issue.responsibleUserId, createdAt: iso(minutes),
    body: 'Desktop completed. Dot reported takeover.\n\n💻 Codex scheduled refresh', ...fields });
  const falseReceipts = [receipt(2, { authorUserId: 'someone-else' }), receipt(3, { deletedAt: iso(0) }),
    receipt(4, { body: 'Manual check' }), receipt(5, { issueId: 'another-issue' }), receipt(-1)];
  const register = { jobs: [job(id, { maxGapMinutes: 360 }), job('fresh')] };
  const run = (comments, directoryStatus = 200) => runAutomationCheck(args({
    register, dryRun: true, issues: [{ id: 'alert', title: staleIssueTitle(id), status: 'in_progress' }],
    call: async (_method, route) => {
      if (route === '/api/issues/JOSA-722') return { statusCode: 200, json: issue };
      if (route === '/api/issues/receipt-issue/comments?order=desc&limit=20') {
        return comments ? { statusCode: 200, json: comments } : { statusCode: 503 };
      }
      return { statusCode: directoryStatus, json: { body: `${dirText}\n| ${id} | ${iso(1)} |` } };
    },
  }));
  const fresh = await run([...falseReceipts, receipt(30)], 503);
  assert.equal(fresh.results[0].lastEvidenceAt, iso(30));
  assert.deepEqual(fresh.closed, [id]);
  const stale = await run([...falseReceipts, receipt(361)]);
  assert.equal(stale.results.find((entry) => entry.id === id).lastEvidenceAt, iso(361));
  assert.deepEqual(stale.stale, [id]);
  assert.deepEqual(stale.closed, []);
  const unavailable = await run(null);
  assert.deepEqual(unavailable.failures, [{ id, reason: 'scheduled receipt source unreadable' }]);
  assert.deepEqual(unavailable.results.map((entry) => entry.id), ['fresh']);
});

test('stale recurrence reuses newest closed record; multiple live matches are held', async () => {
  const f = fakePaperclip({ directory: dirText });
  const rows = ['done', 'done'].map((status, i) => ({ id: `old${i}`, issueNumber: i, status, title: staleIssueTitle('old'), projectId: 'ops', description: 'Automation `old` has no fresh evidence.' }));
  const live = ['todo', 'blocked'].map((status, i) => ({ id: `live${i}`, status, title: staleIssueTitle('fresh') }));
  const report = await runAutomationCheck(args({ call: f.call, issues: [...rows, ...live], dryRun: false }));
  assert.ok(f.calls.some(x => x.route === '/api/issues/old1' && x.body.status === 'todo'));
  assert.deepEqual(report.created, []);
  assert.ok(!f.calls.some(x => x.route.includes('/live')));
  assert.ok(report.failures.some(x => x.id === 'fresh'));
});

test('no project, no creation', async () => {
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck(args({ call: f.call, issues: [], projectId: null, dryRun: false }));
  assert.deepEqual(r.created, []);
  assert.ok(r.failures.some(x => x.id === 'old'));
  assert.ok(!f.calls.some(x => x.method === 'POST'));
});

test('creates one issue per stale job under Agent Ops for the owner, then dedupes', async () => {
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), dryRun: false });
  assert.deepEqual(r.created, ['old']);
  const post = f.calls.find((c) => c.method === 'POST' && c.body.title === staleIssueTitle('old'));
  assert.equal(post.body.projectId, 'ops');
  assert.equal(post.body.assigneeAgentId, 'a1');
  assert.ok(f.calls.some((c) => c.method === 'PUT' && c.route.endsWith('/documents/automation-freshness')));
  assert.ok(!f.calls.some((c) => c.method === 'PUT' && c.route.endsWith('/documents/overview')));
  // second pass with the issues now open: no new POST
  const open = ['old', 'never'].map((id) => ({ id: `i-${id}`, title: staleIssueTitle(id), status: 'todo', description: 'x' }));
  const f2 = fakePaperclip({ directory: dirText });
  const r2 = await runAutomationCheck({ ...args({ call: f2.call, issues: open }), dryRun: false });
  assert.deepEqual(r2.created, []);
  assert.equal(f2.calls.filter((c) => c.method === 'POST').length, 0);
});

test('auto-closes the issue when the job is fresh again', async () => {
  const f = fakePaperclip({ directory: `| id | last |\n| old | ${iso(5)} |\n| never | ${iso(5)} |\n| fresh | ${iso(5)} |` });
  const open = [{ id: 'i-old', title: staleIssueTitle('old'), status: 'blocked' }];
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: open }), dryRun: false });
  assert.deepEqual(r.closed, ['old']);
  const patch = f.calls.find((c) => c.method === 'PATCH');
  assert.equal(patch.body.status, 'done');
  assert.match(patch.body.comment, /fresh evidence/);
  // The VM guard refuses a done close without structured [PROOF] (HTTP 422 missing_issue_wide_proof).
  assert.equal(textHasValidProof(patch.body.comment).valid, true);
});

test('cancels, not completes, the issue of a paused job', async () => {
  const paused = { ...register, jobs: register.jobs.map((j) => (j.id === 'old' ? { ...j, status: 'paused' } : j)) };
  const f = fakePaperclip({ directory: dirText });
  const open = [{ id: 'i-old', title: staleIssueTitle('old'), status: 'todo' }];
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: open }), register: paused, dryRun: false });
  assert.deepEqual(r.closed, ['old']);
  const patch = f.calls.find((c) => c.method === 'PATCH' && c.route.includes('i-old'));
  assert.equal(patch.body.status, 'cancelled');
  assert.doesNotMatch(patch.body.comment, /\[PROOF\]/);
});

test('cancels, not completes, the issue of a job removed from the register', async () => {
  const f = fakePaperclip({ directory: dirText });
  const open = [{ id: 'i-gone', title: staleIssueTitle('gone'), status: 'todo' }];
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: open }), dryRun: false });
  assert.deepEqual(r.closed, ['gone']);
  const patch = f.calls.find((c) => c.method === 'PATCH' && c.route.includes('i-gone'));
  assert.equal(patch.body.status, 'cancelled');
});

test('Atlas waits for its first evidence deadline and keeps existing alerts open until evidence arrives', async () => {
  const reg = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  const id = 'codex-weekly-atlas-review';
  for (const retired of [id, 'codex-atlas-tuesday-recovery']) {
    assert.equal(reg.jobs.find(j => j.id === retired).status, 'retired');
  }
  // Both replacements were switched off on 1 January 2027: a weekly review run elsewhere took over.
  for (const replacement of ['cloud-sunday-review', 'cloud-quarterly-rule-prune']) {
    const current = reg.jobs.find(j => j.id === replacement);
    assert.equal(current.status, 'paused');
    assert.ok(current.maxGapMinutes > 0 && Date.parse(current.firstEvidenceDueAt));
  }
  // Replay the old active policy to retain deadline regression coverage.
  const atlas = { ...reg.jobs.find((j) => j.id === id), status: 'active' };
  const due = Date.parse(atlas.firstEvidenceDueAt);
  assert.equal(due, Date.parse('2026-12-22T00:00:00Z'));
  const monitored = { jobs: [atlas, job('fresh', { maxGapMinutes: 1e6 })] };
  const directory = (last) => [
    '| Source and ID | Job | Schedule | State and evidence | Last | Next |',
    '|---|---|---|---|---|---|',
    `| fresh | Other job | Daily | Active | ${iso(5)} | — |`,
    `| Codex f03cd94b7614f305 | Weekly AI Productivity Atlas review | Weekly MO 08:00 | Active | ${last} | 2026-12-21 08:01 |`,
  ].join('\n');
  const open = [{ id: 'atlas-alert', title: staleIssueTitle(id), status: 'in_progress', description: 'original alert' }];
  const check = (nowMs, last, issues) => runAutomationCheck({
    ...args({ call: fakePaperclip({ directory: directory(last) }).call, issues }),
    nowMs, register: monitored, dryRun: true,
  });
  const pending = await check(NOW, '—', open);
  assert.equal(pending.results[0].state, 'awaiting-first-evidence');
  assert.match(pending.overview, /codex-weekly-atlas-review.*first evidence due/);
  assert.deepEqual([...pending.created, ...pending.updated, ...pending.closed], []);
  const overdue = await check(due, '—', []);
  assert.deepEqual([overdue.neverReported, overdue.created], [[], [id]], 'a missed first deadline is alerted');
  const written = fakePaperclip({ directory: directory('—') });
  const pass = (issues, call) => runAutomationCheck({ ...args({ call, issues }), nowMs: due, register: monitored, dryRun: false });
  await pass([], written.call);
  const { description } = written.calls.find((c) => c.method === 'POST').body;
  const repeat = fakePaperclip({ directory: directory('—') });
  const kept = await pass([{ ...open[0], description }], repeat.call);
  assert.deepEqual([kept.stale, kept.created, kept.updated, kept.closed], [[id], [], [], []], 'one open task, kept and not repeated');
  assert.ok(!repeat.calls.some((c) => c.method === 'PATCH' || c.method === 'POST'));
  const fresh = await check(due, '2026-12-21 08:01', open);
  assert.ok(fresh.closed.includes(id));
  const later = await check(due + 8 * 24 * 60 * 60 * 1000, '2026-12-21 08:01', []);
  assert.ok(later.created.includes(id));
});

test('dry run and missing writer credential write nothing', async () => {
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), dryRun: true });
  assert.deepEqual(r.created, ['old']);
  assert.ok(r.overview.includes('Automation Overview'));
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  const g = fakePaperclip({ directory: dirText });
  const r2 = await runAutomationCheck({ ...args({ call: g.call, issues: [] }), dryRun: false, writerKey: false });
  assert.equal(g.calls.filter((c) => c.method !== 'GET').length, 0);
  assert.ok(r2.failures.every((x) => x.reason === 'writer credential required'));
});

test('PHI filter blocks a write whose text carries patient detail', async () => {
  const reg = { hubIssue: 'JOSA-770', jobs: [job('x', { purpose: 'UMRN 1234567 patient John Smith DOB 01/02/1960 diagnosis schizophrenia' })] };
  const f = fakePaperclip({ directory: `| x | ${iso(500)} |` });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), register: reg, dryRun: false });
  const posts = f.calls.filter((c) => c.method === 'POST');
  assert.ok(posts.length > 0, 'the alert is still written');
  const written = JSON.stringify(f.calls.filter((c) => c.method !== 'GET'));
  assert.ok(written.includes('UMRN [patient number hidden] patient John Smith DOB 01/02/1960 diagnosis schizophrenia'), written);
  assert.ok(!written.includes('1234567'), written);
  assert.ok(!r.failures.some((x) => x.reason === 'phi_filter'));
});

test('unreadable directory is reported, not treated as every job stale', async () => {
  const call = async () => ({ statusCode: 404, json: {} });
  const r = await runAutomationCheck({ ...args({ call, issues: [] }), dryRun: false });
  assert.match(r.skipped, /unreadable/);
  assert.deepEqual(r.created, []);
});

test('overview lists stale and unmonitored jobs', () => {
  const t = formatOverview(evaluateJobs(register, new Map([['old', NOW - 300 * 60000], ['fresh', NOW - 60000]]), NOW), NOW);
  assert.match(t, /stale 1 .* can't be monitored yet 1/);
  assert.match(t, /## Can't be monitored yet\n\n.*\n\n- `never` \(codex, codex-automation\)\n\n## Unmonitored/);
  assert.match(t, /`nogap`/);
});

test('sweepOnce wires the check in as a dry run without writes', async () => {
  const { createServer } = await import('node:http');
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/documents/') && !req.url.includes('/documents/overview')) return res.end(JSON.stringify({ body: dirText }));
    if (req.url.includes('/issues')) return res.end(JSON.stringify([{ id: 'hub', identifier: 'JOSA-770', projectId: 'ops', status: 'todo', title: 'Automation Hub', updatedAt: new Date(NOW).toISOString() }]));
    res.end('[]');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const report = await sweepOnce({ paperclipHost: '127.0.0.1', paperclipPort: server.address().port, sidecarPort: 1, companyId: 'c',
      dryRun: true, nowMs: NOW, state: { rewakes: {} }, automationRegister: register, notify: async () => ({ sent: false }) });
    assert.deepEqual(report.automationCheck.created, ['old']);
    assert.equal(seen.filter((s) => !s.startsWith('GET')).length, 0);
  } finally { server.close(); }
});

test('empty or unparseable directory is skipped, not a burst of stale issues', async () => {
  const f = fakePaperclip({ directory: 'nothing useful here' });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), dryRun: false });
  assert.match(r.skipped, /no parseable evidence/);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
});

test('new stale issues are capped per pass', async () => {
  const many = { hubIssue: 'JOSA-770', jobs: Array.from({ length: 12 }, (_, i) => job(`j${i}`)) };
  const f = fakePaperclip({ directory: many.jobs.map((j) => `| ${j.id} | ${iso(500)} |`).join('\n') });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), register: many, dryRun: false });
  assert.equal(r.created.length, 5);
  assert.ok(r.failures.some((x) => x.reason === 'create cap reached'));
});

test('stale issue body is stable between passes', async () => {
  const { staleIssueBody } = await import('./paperclip-automation-checker.mjs');
  const [entry] = evaluateJobs({ jobs: [job('old')] }, new Map([['old', NOW - 300 * 60000]]), NOW);
  const [later] = evaluateJobs({ jobs: [job('old')] }, new Map([['old', NOW - 300 * 60000]]), NOW + 30 * 60000);
  assert.equal(staleIssueBody(job('old'), entry, register, NOW), staleIssueBody(job('old'), later, register, NOW + 30 * 60000));
});

test('an empty register is refused', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const f = join(mkdtempSync(join(tmpdir(), 'reg-')), 'r.json');
  writeFileSync(f, JSON.stringify({ jobs: [] }));
  assert.throws(() => loadRegister(f), /empty/);
});

// Synthetic fixtures shaped like the live JOSA-770 split documents (19 Dec 2026). No real data.
const perth = (minAgo) => {
  const d = new Date(NOW - minAgo * 60000 + 8 * 3600000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)}`;
};
const liveAgents = [
  '# Schedule directory · agents',
  `**${perth(0)} Perth** · 3 tracked records · JOSA-770`,
  '| Source and ID | Job | Schedule | State and evidence | Last | Next |',
  '|---|---|---|---|---|---|',
  `| Codex aaaaaaaaaaaaaaaa | Refresh the demo register | Daily 09:35 | observed · ACTIVE · Last trigger only | ${perth(30)} | ${perth(-600)} |`,
  `| Codex bbbbbbbbbbbbbbbb | Demo weekly review | Weekly MO 08:00 | observed · ACTIVE · No last trigger recorded | — | ${perth(-60)} |`,
  `| Hermes Cloud cccccccccccccccc | Demo mirror | Map estimate · hourly | observed · Enabled · mirrored · ok as of ${perth(1)} | ${perth(400)} | ${perth(-20)} |`,
  `| Claude Desktop dddddddddddddddd | demo-ledger | 0 8 \\* \\* \\* | observed · Enabled · Last trigger ${iso(45)} | — | — |`,
].join('\n');
const liveProjects = [
  '| Source and ID | Job | Schedule | State and evidence | Last | Next |',
  '|---|---|---|---|---|---|',
  `| GitHub · demo-repo eeeeeeeeeeeeeeee | demo-merge | \\*/15 \\* \\* \\* \\* UTC | observed · active · success | ${perth(20)} | — |`,
].join('\n');
const liveWindowsAL = ['| Source and ID | Inventory |', '|---|---|', '| Windows ffffffffffffffff | observed |'].join('\n');
const liveWindowsMZ = ['| Source and ID | Job | State | Evidence |', '|---|---|---|---|',
  '| Windows 1111111111111111 | Demo\\_Task | Ready | Scheduler code 0 |'].join('\n');
const liveDocs = { agents: liveAgents, projects: liveProjects, 'windows-a-l': liveWindowsAL, 'windows-m-z': liveWindowsMZ };
const liveCall = (docs = liveDocs) => {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push({ method, route, body });
    const key = decodeURIComponent(route.split('/documents/')[1] ?? '');
    if (method === 'GET' && key === 'automation-freshness') return { statusCode: 404, json: {} };
    if (method === 'GET' && route.includes('/documents/')) {
      return key in docs ? { statusCode: 200, json: { body: docs[key] } } : { statusCode: 404, json: {} };
    }
    return { statusCode: 200, json: {} };
  };
  return { call, calls };
};
test('fleet freshness requires a complete published edition even with a fresh launch or edit', async () => {
  const id = 'codex-fleet-automation-register';
  const register = { jobs: [job(id, { aliases: ['aaaaaaaaaaaaaaaa'] }), job('demo-merge')] };
  const complete = (age) => `# Automation Hub\n**${perth(age)} Perth** · 3 tracked records · JOSA-770`;
  const open = { id: 'fleet-incident', title: staleIssueTitle(id), status: 'in_progress' };
  for (const [body, expected] of [
    [complete(15), 'fresh'],
    [complete(75), 'stale'],
    [complete(-20), 'stale'],
    [complete(15) + '\nPartial directory refresh', 'stale'],
    ['# Automation Overview\nGenerated by checker', 'stale'],
    [undefined, 'stale'],
  ]) {
    const docs = { ...liveDocs };
    if (body !== undefined) docs.overview = body;
    const f = liveCall(docs);
    const report = await runAutomationCheck({
      ...args({ register, issues: [open], dryRun: false, call: async (method, route, value) => {
        const response = await f.call(method, route, value);
        if (method === 'GET' && route.endsWith('/documents/overview') && response.statusCode === 200) {
          response.json.updatedAt = iso(0);
        }
        return response;
      }}),
    });
    assert.equal(report.results.find((row) => row.id === id).state, expected);
    assert.equal(report.closed.includes(id), expected === 'fresh');
    assert.ok(!f.calls.some(({ method, route }) => method === 'PUT' && route.endsWith('/documents/overview')));
  }
});

const liveRegister = { hubIssue: 'JOSA-770', jobs: [
  job('demo-register', { aliases: ['aaaaaaaaaaaaaaaa'], maxGapMinutes: 60 }),
  job('demo-weekly', { aliases: ['Demo weekly review'], maxGapMinutes: 60 }),
  job('demo-mirror', { aliases: ['Demo Mirror  '], maxGapMinutes: 60 }),
  job('demo-ledger', { maxGapMinutes: 60 }),
  job('demo-merge', { aliases: ['GitHub · demo-repo eeeeeeeeeeeeeeee'], maxGapMinutes: 60 }),
  job('demo-task', { aliases: ['Demo_Task'], maxGapMinutes: 60 }),
] };

test('default document keys match the live JOSA-770 split directory and the env override is validated', () => {
  assert.deepEqual(DEFAULT_DOC_KEYS, ['agents', 'projects', 'windows-a-l', 'windows-m-z']);
  assert.deepEqual(parseDocKeys(undefined), [...DEFAULT_DOC_KEYS]);
  assert.deepEqual(parseDocKeys(' agents, extra-doc ,agents'), ['agents', 'extra-doc']);
  assert.deepEqual(parseDocKeys('agents,../etc'), [...DEFAULT_DOC_KEYS]);
});

test('parseDirectory reads the live row shape: Last column in Perth time, never Next or mirror times', () => {
  const m = parseDirectory(liveAgents);
  assert.equal(m.get('aaaaaaaaaaaaaaaa'), NOW - 30 * 60000);
  assert.equal(m.get('codex aaaaaaaaaaaaaaaa'), NOW - 30 * 60000);
  assert.equal(m.get('refresh the demo register'), NOW - 30 * 60000);
  assert.equal(m.has('bbbbbbbbbbbbbbbb'), false, 'a Next time is not evidence');
  assert.equal(m.get('cccccccccccccccc'), NOW - 400 * 60000, 'the "ok as of" mirror time is not evidence');
  assert.equal(m.get('demo-ledger'), NOW - 45 * 60000, '"Last trigger <ISO>" text counts');
  assert.equal(parseDirectory(liveWindowsAL).size, 0);
  assert.equal(parseDirectory(liveWindowsMZ).size, 0);
});

test('reads every split document and matches register ids or aliases case-insensitively', async () => {
  const f = liveCall();
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), register: liveRegister, dryRun: true });
  const gets = f.calls.filter((c) => c.method === 'GET').map((c) => c.route.split('/documents/')[1]);
  for (const key of DEFAULT_DOC_KEYS) assert.ok(gets.includes(key), `read ${key}`);
  const by = Object.fromEntries(r.results.map((x) => [x.id, x.state]));
  assert.deepEqual(by, { 'demo-register': 'fresh', 'demo-weekly': 'never-reported', 'demo-mirror': 'stale', 'demo-ledger': 'fresh',
    'demo-merge': 'fresh', 'demo-task': 'never-reported' });
  assert.deepEqual(r.evidenceMatched.sort(), ['demo-ledger', 'demo-merge', 'demo-mirror', 'demo-register']);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
});

test('one unreadable split document holds the pass back instead of marking its jobs stale', async () => {
  const { 'windows-m-z': _omit, ...rest } = liveDocs;
  const f = liveCall(rest);
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), register: liveRegister, dryRun: false });
  assert.match(r.skipped, /"windows-m-z" unreadable \(HTTP 404\)/);
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
});

test('evidence that matches no register id or alias is skipped, not a burst of stale issues', async () => {
  const f = liveCall();
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), register: { jobs: [job('unlisted')] }, dryRun: false });
  assert.match(r.skipped, /matches no register id or alias/);
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
});

test('an alias cannot mask the directly observed Edge pulse, and future rows are ignored', async () => {
  const docs = { ...liveDocs, projects: `${liveProjects}\n| Cloudflare 2222222222222222 | edge interval | x | y | ${perth(1)} | — |\n| Codex 3333333333333333 | future | x | y | ${perth(-120)} | — |` };
  const reg = { jobs: [job('edge-hub-inbox-drain', { aliases: ['2222222222222222'], maxGapMinutes: 30 }),
    job('demo-register', { aliases: ['aaaaaaaaaaaaaaaa'] }), job('future-job', { aliases: ['3333333333333333'] })] };
  const r = await runAutomationCheck({ ...args({ call: liveCall(docs).call, issues: [] }), register: reg, dryRun: true,
    request: async () => new Response(null, { status: 503 }) });
  const by = Object.fromEntries(r.results.map((x) => [x.id, x.state]));
  assert.equal(by['edge-hub-inbox-drain'], 'stale');
  assert.equal(by['future-job'], 'never-reported');
  assert.equal(by['demo-register'], 'fresh');
});

test('real register aliases are unique and match the live label shapes', () => {
  const reg = loadRegister(fileURLToPath(new URL('../../docs/automation-register.json', import.meta.url)));
  const seen = new Map();
  for (const j of reg.jobs) {
    for (const a of [j.id, ...(j.aliases ?? [])]) {
      const k = a.trim().toLowerCase();
      assert.ok(!seen.has(k) || seen.get(k) === j.id, `alias ${a} used by ${seen.get(k)} and ${j.id}`);
      seen.set(k, j.id);
    }
    if (j.aliases) assert.ok(Array.isArray(j.aliases) && j.aliases.every((a) => typeof a === 'string' && a.trim()));
  }
  assert.ok(reg.jobs.filter((j) => j.aliases?.length).length >= 10);
});

const cancelledAlert = (ago, extra = {}) => ({ id: 'c1', issueNumber: 9, status: 'cancelled', projectId: 'ops', title: staleIssueTitle('old'),
  description: 'Automation `old` has no fresh evidence.', updatedAt: new Date(NOW - ago).toISOString(), ...extra });

test('a cancelled alert pauses the job, then a new alert is raised without reopening the cancelled one', async () => {
  const f = fakePaperclip({ directory: dirText });
  const paused = await runAutomationCheck(args({ call: f.call, issues: [cancelledAlert(CANCELLED_ALERT_PAUSE_MS - 60_000)], dryRun: false }));
  assert.deepEqual(paused.paused, [{ id: 'old', until: new Date(NOW + 60_000).toISOString() }]);
  assert.deepEqual(paused.created, []);
  assert.deepEqual(paused.failures, []);
  const page = f.calls.find((c) => c.method === 'PUT').body.body;
  assert.match(page, /## Alert closed, still not healthy\n\n- `old`: a new alert is raised after/);

  for (const old of [cancelledAlert(CANCELLED_ALERT_PAUSE_MS), cancelledAlert(0, { updatedAt: undefined }),
    cancelledAlert(0, { cancelledAt: new Date(NOW - CANCELLED_ALERT_PAUSE_MS).toISOString() })]) {
    const g = fakePaperclip({ directory: dirText });
    const again = await runAutomationCheck(args({ call: g.call, issues: [old], dryRun: false }));
    assert.deepEqual(again.created, ['old']);
    assert.ok(!g.calls.some((c) => c.route.includes('/c1')));
  }
});

test('a closed record that is not one of our alerts never blocks a new alert', async () => {
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck(args({ call: f.call, dryRun: false,
    reported: { never: NOW - 300 * 60_000 },
    issues: [cancelledAlert(24 * 60 * 60_000, { status: 'done', projectId: null }), cancelledAlert(0, { id: 'n', status: 'done', title: staleIssueTitle('never'), description: 'typed by hand' })] }));
  assert.deepEqual(r.created.sort(), ['never', 'old']);
});

test('an alert closed while the job is still late comes back after seven days, or sooner if the job reports and stops again', async () => {
  const body = (last) => `Automation \`old\` has no fresh evidence.\n\n- Last evidence: ${last}\n`;
  const run = async (prior, directory = dirText, extra = {}) => {
    const f = fakePaperclip({ directory });
    return { f, r: await runAutomationCheck(args({ call: f.call, issues: [prior], dryRun: false, ...extra })) };
  };
  const longAgo = CLOSED_STALE_PAUSE_MS - 60 * 60_000;
  const until = new Date(NOW + 60 * 60_000).toISOString();
  for (const status of ['done', 'cancelled']) {
    const { f, r } = await run(cancelledAlert(longAgo, { status, description: body(iso(300)) }));
    assert.deepEqual([r.stale, r.created, r.updated, r.paused], [['old'], [], [], [{ id: 'old', until }]], status);
    assert.equal(r.complete, true);
    assert.match(f.calls.find((c) => c.method === 'PUT').body.body, /- `old`: a new alert is raised after/);
    // Seven days on and still dead: exactly one task, reopened when it was finished, new when it was cancelled.
    const week = await run(cancelledAlert(CLOSED_STALE_PAUSE_MS, { status, description: body(iso(300)) }));
    assert.deepEqual([week.r.created, week.r.updated, week.r.paused], [...(status === 'done' ? [[], ['old']] : [['old'], []]), []], status);
    assert.equal(week.f.calls.filter((c) => c.method === 'POST' || (c.method === 'PATCH' && c.body.status === 'todo')).length, 1);
    // The date it was closed counts, not a later edit, and an unreadable date never silences it.
    const key = status === 'done' ? 'completedAt' : 'cancelledAt';
    for (const dates of [{ [key]: iso(CLOSED_STALE_PAUSE_MS / 60_000) }, { updatedAt: undefined }]) {
      assert.deepEqual((await run(cancelledAlert(0, { status, description: body(iso(300)), ...dates }))).r.paused, []);
    }
  }
  // The same for a job with its own check that finds nothing.
  for (const [age, paused] of [[longAgo, [{ id: 'old', until }]], [CLOSED_STALE_PAUSE_MS, []]]) {
    const own = await run(cancelledAlert(age, { status: 'done', description: body('none recorded') }), `| fresh | ${iso(5)} |`, { selfEvidence: { old: undefined } });
    assert.deepEqual([own.r.stale, own.r.paused, own.r.updated], [['old'], paused, paused.length ? [] : ['old']]);
  }
  // It reported after that alert (400 minutes ago), then stopped: a real new failure.
  assert.deepEqual((await run(cancelledAlert(longAgo, { description: body(iso(400)) }))).r.created, ['old']);
  assert.deepEqual((await run(cancelledAlert(longAgo, { description: body('none recorded') }))).r.created, ['old']);
  const again = (await run(cancelledAlert(longAgo, { status: 'done', description: body(iso(400)) }))).f;
  assert.ok(again.calls.some((c) => c.method === 'PATCH' && c.route.endsWith('/c1') && c.body.status === 'todo'), 'a finished alert is reopened, not duplicated');
  // A closed "late" alert says nothing about a failed run.
  const failing = stateTable('observed · error', '2026-12-19 10:50').replace('| fresh |', '| old |');
  assert.deepEqual((await run(cancelledAlert(longAgo, { description: body(iso(5)) }), failing)).r.created, ['old']);
});

test('a job that never reported is listed once, and its open alert is cancelled; one that reported before still alarms', async () => {
  const open = [{ id: 'i-never', title: staleIssueTitle('never'), status: 'todo', description: 'Automation `never` has no fresh evidence.\n\n- Last evidence: none recorded\n' }];
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck(args({ call: f.call, issues: open, dryRun: false }));
  assert.deepEqual([r.neverReported, r.closed, r.created], [['never'], ['never'], ['old']]);
  const patch = f.calls.find((c) => c.route.endsWith('/i-never')).body;
  assert.equal(patch.status, 'cancelled');
  assert.match(patch.comment, /never reported a run/);

  // The first report is remembered. When the row later disappears, that is a job that stopped.
  const reported = {};
  const pass = (directory, issues = []) => runAutomationCheck(args({ call: fakePaperclip({ directory }).call, issues, dryRun: false, reported }));
  await pass(`${dirText}\n| never | ${iso(5)} |`);
  assert.equal(reported.never, NOW - 5 * 60_000);
  const gone = await pass(dirText);
  assert.deepEqual([gone.neverReported, gone.created.sort()], [[], ['never', 'old']]);
  assert.equal(gone.results.find((x) => x.id === 'never').lastEvidenceAt, iso(5));

  // On the first pass after an upgrade, an earlier alert that names a last run is proof enough.
  const known = await runAutomationCheck(args({ call: fakePaperclip({ directory: dirText }).call, dryRun: false,
    issues: [{ ...open[0], description: open[0].description.replace('none recorded', iso(900)) }] }));
  assert.deepEqual([known.neverReported, known.closed], [[], []]);
});

test('a dry run remembers nothing', async () => {
  const reported = {};
  await runAutomationCheck(args({ call: fakePaperclip({ directory: dirText }).call, issues: [], dryRun: true, reported }));
  assert.deepEqual(reported, {});
});

const stateTable = (state, last) => ['| Source and ID | Job | Schedule | State and evidence | Last | Next |', '|---|---|---|---|---|---|',
  `| Hermes Cloud 7a41812008a6bb01 | fresh | x | ${state} | ${last} | — |`].join('\n');

test('a job whose last run failed is failed, not fresh, and gets an alert', async () => {
  const state = 'observed · Enabled · direct scheduler read · error as of 2026-12-19 10:55';
  const only = { hubIssue: 'JOSA-770', jobs: [job('fresh')] };
  const f = fakePaperclip({ directory: stateTable(state, '2026-12-19 10:50') });
  const r = await runAutomationCheck(args({ call: f.call, issues: [], register: only, dryRun: false }));
  assert.deepEqual([r.failed, r.stale, r.created], [['fresh'], [], ['fresh']]);
  assert.match(f.calls.find((c) => c.method === 'POST').body.description, /^Automation `fresh` ran, but its last run failed\./);
  assert.match(f.calls.find((c) => c.method === 'PUT').body.body, /fresh 0 · stale 0 · last run failed 1/);

  // The next good run closes it.
  const g = fakePaperclip({ directory: stateTable(state.replace('error', 'ok'), '2026-12-19 10:58') });
  const ok = await runAutomationCheck(args({ call: g.call, register: only, dryRun: false,
    issues: [{ id: 'i', title: staleIssueTitle('fresh'), status: 'todo' }] }));
  assert.deepEqual([ok.failed, ok.closed], [[], ['fresh']]);
});

test('only the newest run decides failure, and prose that mentions errors does not', () => {
  const rows = (...states) => `| ID | State | Last |\n|---|---|---|\n${states.map(([s, t]) => `| a | ${s} | ${t} |`).join('\n')}`;
  assert.equal(readDirectory(rows(['error', '2026-12-19 09:00'], ['ok', '2026-12-19 10:00'])).failed.size, 0);
  assert.equal(readDirectory(rows(['ok', '2026-12-19 10:00'], ['error', '2026-12-19 09:00'])).failed.size, 0);
  assert.equal(readDirectory(rows(['observed · Cloud error collector ok', '2026-12-19 10:00'])).failed.size, 0);
  assert.equal(readDirectory(rows(['Enabled · FAILED', '2026-12-19 10:00'])).failed.size, 1);
  // Newer direct evidence of a success clears a failed directory row.
  const [row] = evaluateJobs({ jobs: [job('a')] }, new Map([['a', NOW - 600_000]]), NOW, { a: NOW }, { failedRuns: new Map([['a', NOW - 600_000]]) });
  assert.equal(row.state, 'fresh');
});

test('the reviewed register is used when sound and the installed copy when it is not', async () => {
  const installed = { hubIssue: 'JOSA-770', jobs: ['a', 'b', 'c', 'd'].map((id) => job(id)) };
  const from = (value, status = 200) => resolveRegister(installed, { request: async () => new Response(typeof value === 'string' ? value : JSON.stringify(value), { status }) });
  assert.deepEqual((await from(installed)).check, { source: 'reviewed', matches: true, problem: null });
  const newer = { ...installed, jobs: [...installed.jobs.slice(1), job('a', { status: 'retired' }), job('e')] };
  const used = await from(newer);
  assert.equal(used.check.matches, false);
  assert.ok(used.register.jobs.some((j) => j.id === 'e'));
  const gutted = { ...installed, jobs: installed.jobs.slice(2) };
  const unwatched = { ...installed, jobs: installed.jobs.map((j) => ({ ...j, maxGapMinutes: 'unknown' })) };
  for (const bad of [from(gutted), from(unwatched), from({ jobs: [] }), from('not json'), from('', 404), from({ jobs: [job('a'), job('a')] }),
    resolveRegister(installed, { request: async () => { throw new Error('offline'); } })]) {
    const { register: kept, check } = await bad;
    assert.equal(kept, installed);
    assert.equal(check.matches, null);
    assert.ok(check.problem);
  }
});

test('a check is complete only when the directory was read and every write landed', async () => {
  const good = fakePaperclip({ directory: dirText });
  assert.equal((await runAutomationCheck(args({ call: good.call, issues: [], dryRun: false }))).complete, true);
  const refused = async (method, route, body) => (method === 'PUT' ? { statusCode: 500, json: {} } : good.call(method, route, body));
  const noAlerts = async (method, route, body) => (method === 'POST' ? { statusCode: 403, json: {} } : good.call(method, route, body));
  const unread = async () => ({ statusCode: 503, json: {} });
  for (const call of [refused, noAlerts, unread]) {
    assert.equal((await runAutomationCheck(args({ call, issues: [], dryRun: false }))).complete, false);
  }
  assert.equal((await runAutomationCheck(args({ call: good.call, issues: [], dryRun: false, hubIssueId: null }))).complete, false);
});

test('a closed hub is still found, reopened to the backlog at most when allowed, and never blocks checking', async () => {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push({ method, route, body });
    return { statusCode: 200, json: { id: 'hub', identifier: 'JOSA-770', status: 'done', projectId: 'ops' } };
  };
  const base = { call, hubKey: 'JOSA-770', open: undefined, dryRun: false, writerKey: true, mayReopen: true };
  const reopened = await ensureHubOpen(base);
  assert.deepEqual([reopened.hub.id, reopened.reopened], ['hub', true]);
  assert.equal(calls.at(-1).body.status, 'backlog');
  for (const change of [{ dryRun: true }, { writerKey: false }, { mayReopen: false }]) {
    calls.length = 0;
    const held = await ensureHubOpen({ ...base, ...change });
    assert.equal(held.hub.id, 'hub');
    assert.equal(held.reopened, false);
    assert.ok(calls.every((c) => c.method === 'GET'));
  }
  assert.equal((await ensureHubOpen({ ...base, call: async () => ({ statusCode: 404 }) })).hub, null);
});

test('the outside watch is overdue after three hours without a complete check, including one that never ran', () => {
  assert.equal(completeCheckOverdue({}, NOW), false);
  assert.equal(completeCheckOverdue({ automationWatchSince: NOW - COMPLETE_CHECK_MAX_AGE_MS }, NOW), true);
  assert.equal(completeCheckOverdue({ automationWatchSince: 1, lastAutomationCompleteAt: NOW - 60_000 }, NOW), false);
  assert.equal(completeCheckOverdue({ lastAutomationCompleteAt: NOW - COMPLETE_CHECK_MAX_AGE_MS }, NOW), true);
});

test('sweepOnce: a check that is stopped or broken for three hours is reported as overdue; a closed hub is still checked', async () => {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/documents/') && !req.url.includes('/documents/overview')) return res.end(JSON.stringify({ body: dirText }));
    // The hub is done, so it is missing from the open list and only a direct read finds it.
    if (req.url === '/api/issues/JOSA-770') return res.end(JSON.stringify({ id: 'hub', identifier: 'JOSA-770', projectId: 'ops', status: 'done' }));
    res.end('[]');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const sweep = (state, extra) => sweepOnce({ paperclipHost: '127.0.0.1', paperclipPort: server.address().port, sidecarPort: 1, companyId: 'c',
    dryRun: true, nowMs: NOW, state: { rewakes: {}, ...state }, automationRegister: register, notify: async () => ({ sent: false }), ...extra });
  try {
    const closedHub = await sweep({});
    assert.equal(closedHub.automationCheck.skipped, null);
    assert.equal(closedHub.automationCheck.hub, 'hub issue is done');
    assert.deepEqual(closedHub.automationCheck.created, ['old']);
    const old = { lastAutomationCompleteAt: NOW - COMPLETE_CHECK_MAX_AGE_MS };
    assert.equal((await sweep(old, { automationCheck: false })).automationCheckOverdue, true);
    assert.equal((await sweep(old, { automationRegister: undefined, automationRegisterPath: '/does/not/exist' })).automationCheckOverdue, true);
    assert.equal((await sweep({ lastAutomationCompleteAt: NOW - 60_000 }, { automationCheck: false })).automationCheckOverdue, false);
  } finally { server.close(); }
});

test('the fallback list never cancels alerts, and the checker cancelling one does not pause the job', async () => {
  const open = [{ id: 'i-gone', title: staleIssueTitle('gone'), status: 'todo' }, { id: 'i-nogap', title: staleIssueTitle('nogap'), status: 'todo' }];
  const f = fakePaperclip({ directory: dirText });
  const fallback = await runAutomationCheck(args({ call: f.call, issues: open, dryRun: false, registerCheck: { problem: 'HTTP 503' } }));
  assert.deepEqual(fallback.closed, []);
  const g = fakePaperclip({ directory: dirText });
  await runAutomationCheck(args({ call: g.call, issues: open, dryRun: false }));
  const cancel = g.calls.find((c) => c.route.endsWith('/i-gone')).body;
  assert.equal(cancel.status, 'cancelled');
  const back = { hubIssue: 'JOSA-770', jobs: [job('gone'), job('fresh')] };
  const again = await runAutomationCheck(args({ call: fakePaperclip({ directory: dirText }).call, register: back, dryRun: false, reported: { gone: NOW - 300 * 60_000 },
    issues: [{ id: 'i-gone', issueNumber: 1, title: staleIssueTitle('gone'), projectId: 'ops', updatedAt: iso(1), ...cancel }] }));
  assert.deepEqual([again.created, again.paused], [['gone'], []]);
});

test('a job whose own source stays unreadable for a day gets an alert, and recovery clears the clock', async () => {
  const id = 'gha-ai-rules-agent-approved-merge';
  const run = (unreadableSince, response, dryRun = false) => runAutomationCheck(args({ register: { jobs: [job(id), job('fresh')] }, dryRun,
    call: fakePaperclip({ directory: dirText }).call, issues: [], unreadableSince, request: async () => response }));
  const clock = {};
  const first = await run(clock, new Response(null, { status: 403 }));
  assert.deepEqual([clock[id], first.created, first.complete], [NOW, [], true]);
  clock[id] = NOW - UNREADABLE_ALERT_MS;
  const day = await run(clock, new Response(null, { status: 403 }));
  assert.deepEqual([day.unreadable, day.created], [[id], [id]]);
  await run(clock, Response.json({ total_count: 1, workflow_runs: [{ event: 'schedule', status: 'completed', conclusion: 'success', created_at: iso(5) }] }));
  assert.deepEqual(clock, {});
});
