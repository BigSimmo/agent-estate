import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluateJobs, formatOverview, parseDirectory, runAutomationCheck, loadRegister, staleIssueTitle } from './paperclip-automation-checker.mjs';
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
    call: async () => ({ statusCode: 503 }), companyPath: '/api/companies/test', issues: [],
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
  assert.deepEqual(by, { fresh: 'fresh', old: 'stale', never: 'stale', paused: 'paused', retired: 'retired', nogap: 'unmonitored' });
  assert.equal(evaluateJobs(register, new Map(), NOW, { never: NOW - 1000 }).find((r) => r.id === 'never').state, 'fresh');
});

function fakePaperclip({ directory, issues = [] }) {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push({ method, route, body });
    if (method === 'GET' && route.endsWith('/documents/schedule-directory')) return { statusCode: 200, json: { body: directory } };
    if (method === 'GET' && route.endsWith('/documents/overview')) return { statusCode: 404, json: {} };
    return { statusCode: 200, json: {} };
  };
  return { call, calls };
}
const args = (extra) => ({ companyPath: '/api/companies/c', register, hubIssueId: 'hub', projectId: 'ops', nowMs: NOW,
  agentsById: new Map([['a1', { id: 'a1', name: 'Codex' }]]), ...extra });
const dirText = `| id | last |\n|---|---|\n| fresh | ${iso(10)} |\n| old | ${iso(300)} |`;

test('creates one issue per stale job under Agent Ops for the owner, then dedupes', async () => {
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), dryRun: false });
  assert.deepEqual(r.created.sort(), ['never', 'old']);
  const post = f.calls.find((c) => c.method === 'POST' && c.body.title === staleIssueTitle('old'));
  assert.equal(post.body.projectId, 'ops');
  assert.equal(post.body.assigneeAgentId, 'a1');
  assert.ok(f.calls.some((c) => c.method === 'PUT' && c.route.endsWith('/documents/overview')));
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
});

test('dry run and missing writer credential write nothing', async () => {
  const f = fakePaperclip({ directory: dirText });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), dryRun: true });
  assert.deepEqual(r.created.sort(), ['never', 'old']);
  assert.ok(r.overview.includes('Automation Overview'));
  assert.equal(f.calls.filter((c) => c.method !== 'GET').length, 0);
  const g = fakePaperclip({ directory: dirText });
  const r2 = await runAutomationCheck({ ...args({ call: g.call, issues: [] }), dryRun: false, writerKey: false });
  assert.equal(g.calls.filter((c) => c.method !== 'GET').length, 0);
  assert.ok(r2.failures.every((x) => x.reason === 'writer credential required'));
});

test('PHI filter blocks a write whose text carries patient detail', async () => {
  const reg = { hubIssue: 'JOSA-770', jobs: [job('x', { purpose: 'UMRN 1234567 patient John Smith DOB 01/02/1960 diagnosis schizophrenia' })] };
  const f = fakePaperclip({ directory: `| other | ${iso(5)} |` });
  const r = await runAutomationCheck({ ...args({ call: f.call, issues: [] }), register: reg, dryRun: false });
  assert.equal(f.calls.filter((c) => c.method === 'POST').length, 0);
  assert.ok(r.failures.some((x) => x.reason === 'phi_filter'));
});

test('unreadable directory is reported, not treated as every job stale', async () => {
  const call = async () => ({ statusCode: 404, json: {} });
  const r = await runAutomationCheck({ ...args({ call, issues: [] }), dryRun: false });
  assert.match(r.skipped, /unreadable/);
  assert.deepEqual(r.created, []);
});

test('overview lists stale and unmonitored jobs', () => {
  const t = formatOverview(evaluateJobs(register, new Map([['old', NOW - 300 * 60000], ['fresh', NOW - 60000]]), NOW), NOW);
  assert.match(t, /stale 2/);
  assert.match(t, /`nogap`/);
});

test('sweepOnce wires the check in as a dry run without writes', async () => {
  const { createServer } = await import('node:http');
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('/documents/schedule-directory')) return res.end(JSON.stringify({ body: dirText }));
    if (req.url.includes('/issues')) return res.end(JSON.stringify([{ id: 'hub', identifier: 'JOSA-770', status: 'todo', title: 'Automation Hub', updatedAt: new Date(NOW).toISOString() }]));
    res.end('[]');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const report = await sweepOnce({ paperclipHost: '127.0.0.1', paperclipPort: server.address().port, sidecarPort: 1, companyId: 'c',
      dryRun: true, nowMs: NOW, state: { rewakes: {} }, automationRegister: register, notify: async () => ({ sent: false }) });
    assert.deepEqual(report.automationCheck.created.sort(), ['never', 'old']);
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
  const f = fakePaperclip({ directory: `| other | ${iso(5)} |` });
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
