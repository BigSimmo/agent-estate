import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideUsageRetry, hasAssigneeProofSinceCheckout, parseSweeperArgs, staleDigestLists, sweepOnce } from './paperclip-sweeper.mjs';

const run = { id: 'run-1', status: 'failed', finishedAt: '2026-12-12T05:00:00Z' };
const at = (clock) => Date.parse('2026-12-12T' + clock + 'Z');

test('usage limits respect stated and fallback reset times', () => {
  for (const error of ['Usage limit reached; resets 05:20Z', 'Rate limit; resets at 2026-12-12T05:20:00Z',
    'Quota exceeded; retry after 20 minutes', "You've hit your limit; resets 1:20pm (Australia/Perth)"]) {
    assert.equal(decideUsageRetry({ ...run, error }, undefined, at('05:19:59')), 'waiting');
    assert.equal(decideUsageRetry({ ...run, error }, undefined, at('05:20:00')), 'retry');
  }
  assert.equal(decideUsageRetry({ ...run, errorCode: 'insufficient_quota' }, undefined, at('05:59:59')), 'waiting');
  assert.equal(decideUsageRetry({ ...run, errorCode: 'insufficient_quota' }, undefined, at('06:00:00')), 'retry');
  assert.equal(decideUsageRetry({ ...run, error: 'task timed out' }, undefined, at('06:00:00')), null);
});

test('usage retry skips an attempted run and caps a task at three', () => {
  const limited = { ...run, error: 'rate_limit_exceeded' };
  assert.equal(decideUsageRetry(limited, { count: 2, runId: 'run-1' }, at('06:00:00')), 'already_attempted');
  assert.equal(decideUsageRetry(limited, { count: 2, runId: 'older' }, at('06:00:00')), 'retry');
  assert.equal(decideUsageRetry(limited, { count: 3, runId: 'older' }, at('06:00:00')), 'exhausted');
});


test('stale digest covers only agent-owned active tasks at 48, 72 and 168 hours', () => {
  const now = at('06:00:00');
  const issue = (identifier, hours, status = 'todo', assigneeAgentId = 'agent') => ({
    identifier, status, assigneeAgentId, updatedAt: new Date(now - hours * 3_600_000).toISOString(),
  });
  assert.deepEqual(staleDigestLists([
    issue('fresh', 47.99), issue('stale', 48), issue('digest-only', 72, 'in_progress'),
    issue('josh-list', 168), issue('human', 170, 'todo', null), issue('blocked', 170, 'blocked'),
  ], now), {
    stale48h: ['josh-list', 'digest-only', 'stale'],
    stale72h: ['josh-list', 'digest-only'],
    stale7d: ['josh-list'],
  });
});


test('blocked proof must come from the assignee after the latest recorded checkout', () => {
  const issue = { status: 'blocked', assigneeAgentId: 'owner', createdAt: '2026-12-12T04:00:00Z' };
  const activity = [
    { action: 'issue.checked_out', createdAt: '2026-12-12T04:50:00Z' },
    { action: 'issue.updated', details: { _previous: { checkoutRunId: 'cleared', executionLockedAt: '2026-12-12T05:05:00Z' } } },
  ];
  const oldProof = { authorAgentId: 'owner', createdAt: '2026-12-12T05:00:00Z', body: '[PROOF] passed' };
  const newProof = { ...oldProof, createdAt: '2026-12-12T05:10:00Z' };
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [oldProof, { ...newProof, authorAgentId: 'other' }]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [{ ...newProof, deletedAt: '2026-12-12T05:30:00Z' }]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [newProof]), true);
  assert.equal(hasAssigneeProofSinceCheckout({ ...issue, status: 'todo' }, activity, [newProof]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, [], [oldProof]), true);
});


async function mockSweep(t, routes = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined;
    requests.push([req.method, req.url, body]);
    const entry = routes[req.url.split('?')[0]] ?? (req.url === '/worker-leases/status' ? { activeLeases: [] } : []);
    const data = typeof entry === 'function' ? entry(req) : entry;
    res.statusCode = data.statusCode || 200;
    res.end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-sweeper-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = server.address().port;
  const stateFile = join(dir, 'state.json');
  const options = { paperclipPort: port, sidecarPort: port, companyId: 'company', stateFile,
    nowMs: at('05:20:00'), notify: () => assert.fail('Unexpected notification') };
  return { options, requests, writes: () => requests.filter(([method]) => method !== 'GET') };
}

const blockedIssue = { id: 'task-1', identifier: 'JOSA-1', status: 'blocked', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z' };

test('old quota failures and overdue labels cannot reopen unrelated or changed holds', async t => {
  const quota = { ...run, error: 'Usage limit reached; resets 05:20Z' };
  for (const runs of [[], [quota]]) {
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': [{ ...blockedIssue, labels:['deferred-until:2026-12-11'] }],
      '/api/issues/task-1/runs': runs,
      '/api/issues/task-1': { ...blockedIssue, statusVersion: 5 },
    });
    await sweepOnce({ ...options, applyUsageRetry:true });
    assert.deepEqual(writes(), []);
  }
});

const held = { ...blockedIssue, statusVersion:4, executionRunId:null, checkoutRunId:null, executionLockedAt:null,
  assigneeUserId:null, metadata:{ usageHold:{runId:run.id,statusVersion:4} } };

test('changed version or active ownership supersedes even a matching usage hold', async t => {
  for (const after of [{ ...held, statusVersion:5 }, { ...held, checkoutRunId:'new' }, {}]) {
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': [held], '/api/issues/task-1':after,
      '/api/issues/task-1/runs': [{ ...run, error:'Usage limit reached; resets 05:20Z' }],
    });
    const report = await sweepOnce({ ...options, applyUsageRetry:true });
    assert.deepEqual(report.usageChecksUnavailable, ['JOSA-1']);
    assert.deepEqual(report.usageRetryReconciliation, []);
    assert.deepEqual(writes(), []);
  }
});

test('usage-limit retry previews by default and parks even a matching readback on opt-in', async (t) => {
  const { options, requests, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [held],
    '/api/issues/task-1':held,
    '/api/issues/task-1/runs': [{ ...run, runId: run.id, error: 'Usage limit reached; resets 05:20Z' }],
  });
  const preview = await sweepOnce({ ...options, dryRun: true, applyUsageRetry: true });
  assert.deepEqual(preview.usageRetries, [{ identifier: 'JOSA-1', attempt: 1 }]);
  assert.deepEqual(writes(), []);
  assert.equal(existsSync(options.stateFile), false);

  const defaultRun = await sweepOnce(options);
  assert.deepEqual(defaultRun.usageRetries, [{ identifier: 'JOSA-1', attempt: 1 }]);
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);

  for (const pass of [1, 2]) {
    // review-base replaced the 08:30 digest with the morning brief; the summary line carries this list.
    const applied = await sweepOnce({ ...options, applyUsageRetry: true });
    assert.deepEqual(writes(), []);
    assert.deepEqual(applied.usageRetryReconciliation, [{
      identifier: 'JOSA-1', issueId: held.id, runId: run.id, statusVersion: held.statusVersion,
      reason: 'legacy_usage_retry_requires_atomic_hold',
    }]);
    assert.deepEqual(applied.usageChecksUnavailable, []);
    assert.deepEqual(applied.requeued, []);
    assert.equal(requests.filter(([method, path]) => method === 'GET' && path === '/api/issues/task-1').length, pass);
    assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
  }
});

test('a tracking-only issue is not requeued after correction or lease expiry',async t=>{
  const {options,writes}=await mockSweep(t,{
    '/worker-leases/status':{activeLeases:[{leaseId:'expired',issueId:'held',expiresAt:0}]},
    '/api/companies/company/issues':[{id:'held',status:'in_progress',assigneeAgentId:'agent',kvLabels:{'tracking-only':'true'},updatedAt:'2026-12-05T00:30:00Z'}],
    '/api/companies/company/agents':[{id:'agent',status:'idle'}],
  });
  await sweepOnce({...options,nowMs:at('00:30:00'),notify:()=>({sent:true})});
  assert.deepEqual(writes(),[]);
});

test('default sweep re-wakes and escalates stale work without the old Telegram digest', async (t) => {
  const issue = { id: 'stale', identifier: 'JOSA-2', assigneeAgentId: 'agent', status: 'in_progress', updatedAt: '2026-12-05T00:30:00Z' };
  const activeLeases = [{ leaseId: 'expired', issueId: 'leased', expiresAt: 0 }];
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases },
    '/api/companies/company/issues': [
      issue,
      { ...issue, id: 'exhausted', identifier: 'JOSA-3' },
      { ...issue, id: 'leased', identifier: 'JOSA-4', updatedAt: '2026-12-12T00:00:00Z' },
    ],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
  });
  const messages = [];
  const input = { ...options, nowMs: at('00:30:00'), state: {
    rewakes: { exhausted: { count: 3 } }, escalations: {}, pendingNotify: [],
  }, notify: (message) => { messages.push(message); return { sent: true }; } };
  const report = await sweepOnce(input);
  assert.deepEqual(writes(), [
    ['PATCH', '/api/issues/stale', { status: 'backlog' }],
    ['PATCH', '/api/issues/stale', { status: 'todo' }],
  ]);
  assert.equal(report.escalated[0].reason, 'no_progress_after_3_rewakes');
  assert.deepEqual(report.stale48h, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.stale72h, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.stale7d, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.notified.map(({ kind }) => kind), ['escalations']);
  activeLeases.length = 0;
  await sweepOnce(input);
  assert.equal(messages.length, 1);
});

test('expired lease cannot disturb a replacement run, even via stale or deferred wake', async t => {
  for (const status of [{activeLeases:[{issueId:'task-1',leaseId:'A',runId:'A',expiresAt:1}]},{}]) {
    const {options,writes}=await mockSweep(t,{
      '/worker-leases/status':status,
      '/api/companies/company/issues':[{...blockedIssue,status:'in_progress',executionRunId:'B',labels:['deferred-until:2026-12-10']}],
    });
    const report=await sweepOnce(options);
    assert.deepEqual(writes(),[]);
    assert.deepEqual(report.forceReleased,[]);
    assert.deepEqual(report.requeued,[]);
    assert.equal(report.leaseStatusUnknown,!status.activeLeases);
    assert.deepEqual(report.expiredLeaseIssues,status.activeLeases ? ['task-1'] : []);
  }
});

test('blocked leases remain parked even after successful checks', async (t) => {
  const proofIssue = { ...blockedIssue, id: 'proven' };
  const unavailableIssue = { ...blockedIssue, id: 'unavailable' };
  const { options, requests, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases: [
      { leaseId: 'expired', issueId: blockedIssue.id, expiresAt: 0 },
      { leaseId: 'active', issueId: blockedIssue.id, expiresAt: at('05:21:00') },
      { leaseId: 'proven', issueId: proofIssue.id, expiresAt: 0 },
      { leaseId: 'unavailable', issueId: unavailableIssue.id, expiresAt: 0 },
    ] },
    '/api/companies/company/issues': [blockedIssue, proofIssue, unavailableIssue],
    '/api/issues/proven/comments': [{ authorAgentId: 'agent', createdAt: '2026-12-12T02:00:00Z', body: '[PROOF] passed' }],
    '/api/issues/unavailable/runs': {},
  });
  const report = await sweepOnce(options);
  assert.deepEqual(report.forceReleased, []);
  assert.deepEqual(report.requeued, []);
  assert.deepEqual(writes(), []);
  const paths = requests.map(([, url]) => url);
  for (const check of ['activity', 'comments', 'runs']) {
    const index = paths.indexOf(`/api/issues/task-1/${check}`);
    assert.ok(index >= 0);
  }
});

test('proven closure defaults to preview and reuses stored proof without posting a comment', async (t) => {
  const timestamp = '2026-12-12T04:00:00Z';
  const comment = (authorAgentId, body) => ({ authorAgentId, body, createdAt: timestamp });
  const recovery = {
    authorType: 'system', createdAt: timestamp,
    metadata: { recovery: {
      kind: 'disposition_repair_escalated', reason: 'unchanged_source_state_exhausted', assigneeAgentId: 'agent',
    } },
  };
  const valid = '[agent] ACK\n[PROOF] command=check exit_code=0 scope=assignment';
  const fixtures = [
    ['accepted', [recovery, comment('agent', valid)]],
    ['invalid', [recovery, comment('agent', 'ACK\n[PROOF] command=check exit_code=1 scope=assignment')]],
    ['other-author', [recovery, comment('agent', 'ACK'), comment('other', valid)]],
    ['no-ack', [recovery, comment('agent', '[PROOF] command=check exit_code=0 scope=assignment')]],
    ['unscoped', [recovery, comment('agent', '[agent] ACK\n[PROOF] command=check exit_code=0')]],
    ['no-stall', [comment('agent', valid)]],
    ['refused', [comment('agent', valid + '\nClose was refused: missing_issue_wide_proof')]],
  ];
  const issues = fixtures.map(([id]) => ({ ...blockedIssue, id, identifier: id }));
  const routes = {
    '/api/companies/company/issues': issues,
    '/api/issues/accepted': { status: 'done' },
    '/api/issues/refused': { status: 'blocked' },
  };
  for (const [id, comments] of fixtures) routes[`/api/issues/${id}/comments`] = comments;
  const { options, writes } = await mockSweep(t, routes);
  const preview = await sweepOnce({ ...options, dryRun: true, applyProvenClose: true });
  assert.deepEqual(preview.provenCloseCandidates, ['accepted', 'refused']);
  assert.deepEqual(preview.provenButBlocked, fixtures.map(([id]) => id));
  // Valid proof without scope=assignment is reported with its reason and never closed.
  assert.deepEqual(preview.provenCloseIneligible, [{ identifier: 'unscoped', reason: 'unscoped_assignee_proof' }]);
  assert.deepEqual(writes(), []);

  const result = await sweepOnce({ ...options, applyProvenClose: true, closeOnly: true });
  assert.deepEqual(result.provenClosed, ['accepted']);
  assert.deepEqual(result.provenCloseRefused, [{ identifier: 'refused', httpStatus: 200 }]);
  assert.deepEqual(result.provenButBlocked, fixtures.slice(1).map(([id]) => id));
  assert.deepEqual(writes(), [
    ['PATCH', '/api/issues/accepted', { status: 'done' }],
    ['PATCH', '/api/issues/refused', { status: 'done' }],
  ]);
});

test('proven closure ignores ACK and proof from before the latest checkout or reassignment', async (t) => {
  const recovery = (createdAt) => ({
    authorType: 'system', createdAt,
    metadata: { recovery: {
      kind: 'disposition_repair_escalated', reason: 'unchanged_source_state_exhausted', assigneeAgentId: 'agent',
    } },
  });
  const evidence = (createdAt) => ({
    authorAgentId: 'agent', createdAt, body: 'ACK\n[PROOF] command=check exit_code=0 scope=assignment',
  });
  const fixtures = [
    ['current', [], [recovery('2026-12-12T05:00:00Z'), evidence('2026-12-12T05:00:00Z')]],
    ['old-checkout', [{ action: 'issue.checked_out', createdAt: '2026-12-12T04:30:00Z' }],
      [recovery('2026-12-12T05:00:00Z'), evidence('2026-12-12T04:00:00Z')]],
    ['reassigned', [{ action: 'issue.updated', createdAt: '2026-12-12T04:30:00Z',
      details: { changes: { assigneeAgentId: { from: 'previous', to: 'agent' } } } }],
    [recovery('2026-12-12T05:00:00Z'), evidence('2026-12-12T04:00:00Z')]],
    ['reassigned-previous', [{ action: 'issue.updated', createdAt: '2026-12-12T04:30:00Z',
      details: { _previous: { assigneeAgentId: 'previous' } } }],
    [recovery('2026-12-12T05:00:00Z'), evidence('2026-12-12T04:00:00Z')]],
    ['unrelated-update', [{ action: 'issue.updated', createdAt: '2026-12-12T04:30:00Z',
      details: { _previous: { assigneeAgentId: 'agent', status: 'in_progress' } } }],
    [recovery('2026-12-12T05:00:00Z'), evidence('2026-12-12T04:00:00Z')]],
  ];
  const routes = {
    '/api/companies/company/issues': fixtures.map(([id]) => ({ ...blockedIssue, id, identifier: id })),
  };
  for (const [id, activity, comments] of fixtures) {
    routes[`/api/issues/${id}/activity`] = activity;
    routes[`/api/issues/${id}/comments`] = comments;
  }
  const { options, writes } = await mockSweep(t, routes);
  const preview = await sweepOnce({ ...options, dryRun: true, applyProvenClose: true });
  assert.deepEqual(preview.provenCloseCandidates, ['current', 'unrelated-update']);
  assert.deepEqual(preview.provenCloseIneligible, ['old-checkout', 'reassigned', 'reassigned-previous']
    .map((identifier) => ({ identifier, reason: 'stale_assignee_proof' })));
  assert.deepEqual(writes(), []);
});

test('a one-shot run with no action flag is a flagged preview; explicit flags keep their actions', () => {
  const node = ['node', 'paperclip-sweeper.mjs'];
  assert.deepEqual(parseSweeperArgs(node), {
    dryRun: true, defaultedToPreview: true, forceDigest: false,
    applyUsageRetry: false, applyProvenClose: false, closeOnly: false,
  });
  // The deployed systemd start line passes --apply-usage-retry, which keeps normal sweep actions.
  assert.deepEqual(parseSweeperArgs([...node, '--apply-usage-retry']), {
    dryRun: false, defaultedToPreview: false, forceDigest: false,
    applyUsageRetry: true, applyProvenClose: false, closeOnly: false,
  });
  assert.equal(parseSweeperArgs([...node, '--daemon']).dryRun, false);
  assert.equal(parseSweeperArgs([...node, '--daemon']).defaultedToPreview, false);
  assert.deepEqual(parseSweeperArgs([...node, '--apply']), {
    dryRun: false, defaultedToPreview: false, forceDigest: false,
    applyUsageRetry: false, applyProvenClose: true, closeOnly: true,
  });
  const explicit = parseSweeperArgs([...node, '--dry-run', '--force-digest', '--apply-usage-retry']);
  assert.equal(explicit.dryRun, true);
  assert.equal(explicit.defaultedToPreview, false);
  assert.equal(explicit.forceDigest, true);
});

test('publishes one 07:00 Perth document with ranked asks, due dates, safe proof and Sunday costs', async (t) => {
  const nowMs = Date.parse('2026-12-12T23:00:00Z');
  const route = '/api/issues/daily/documents/morning-brief-2026-12-13';
  const projectId = 'ops';
  const task = (id, fields = {}) => ({ id, identifier: `JOSA-${id}`, title: `Task ${id}`, status: 'backlog', ...fields });
  const issues = [
    task('daily', { title: 'Daily brief', projectId }),
    task('1', { assigneeUserId: 'josh', kvLabels: { recommended: 'Approve this draft' }, description: 'Private raw description' }),
    task('15', { kvLabels: { needs: 'josh' }, description: 'Recommended answer: Leaky free text' }),
    task('16', { kvLabels: { needs: 'josh', recommended: 'x'.repeat(300) } }),
    task('2', { status: 'blocked', unblockDescriptor: { owner: 'board' }, updatedAt: '2026-12-06T00:00:00Z' }),
    ...['3', '4', '5', '6'].map((id) => task(id, { kvLabels: { needs: 'josh' } })),
    task('8', { assigneeUserId: 'other-user', blockedByIssueIds: ['2', '2'] }),
    task('9', { labels: [{ name: 'deferred' }], kvLabels: { revisit: '2026-12-13' }, blockedByIssueIds: ['2'] }),
    task('10', { labels: ['deferred'], kvLabels: { revisit: '2026-12-14' } }),
    task('11', { labels: ['deferred'], kvLabels: { revisit: '2026-11-31' } }),
    task('12', { labels: ['idea'], title: 'Useful idea' }),
    task('13', { title: 'Patient: Jane Citizen A1234567', kvLabels: { needs: 'josh' }, blockedByIssueIds: [] }),
  ];
  const done = task('14', { status: 'done', assigneeAgentId: 'agent', completedAt: '2026-12-12T22:00:00Z' });
  const noProof = task('17', { status: 'done', assigneeAgentId: 'agent', completedAt: '2026-12-12T22:30:00Z' });
  const proofId = '99999999-0000-4000-8000-000000000001';
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [done, noProof] : issues,
    '/api/companies/company/projects': [{ id: projectId, name: 'Agent Ops' }],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': [{ agentId: 'agent', status: 'failed', finishedAt: '2026-12-12T22:00:00Z' }],
    '/api/issues/14/comments': [{ id: proofId, authorAgentId: 'agent', createdAt: '2026-12-12T21:00:00Z',
      body: '[PROOF] command=node exit_code=0\nRaw evidence must stay on the issue' }],
    '/api/issues/17/comments': [{ authorAgentId: 'agent', createdAt: '2026-12-12T21:00:00Z', body: 'finished, no proof line' }],
    [route]: ({ method }) => method === 'GET' ? { statusCode: 404 } : { statusCode: 200 },
  });
  const input = { ...options, nowMs, writerKey: 'synthetic', agentOpsProjectId: projectId,
    notify: () => ({ sent: true }), joshUserId: 'josh', vmCost: { month: '2026-12', aud: 45 } };
  await sweepOnce({ ...input, nowMs: nowMs - 1 });
  assert.deepEqual(writes(), []);
  const preview = await sweepOnce({ ...input, dryRun: true });
  assert.deepEqual(writes(), []);
  const first = await sweepOnce(input);
  assert.equal(first.morningBrief, preview.morningBrief);
  assert.ok(first.notified.every((entry) => entry.kind === 'escalations'));
  const body = first.morningBrief;
  assert.match(body, /Needs you\n1\. JOSA-2/);
  assert.match(body, /Recommended answer: Approve this draft/);
  assert.match(body, /\d+ more/);
  assert.doesNotMatch(body, /Leaky free text/);
  assert.doesNotMatch(body, /x{141}/);
  assert.match(body, /Recommended answer: x{140}\n/);
  assert.match(body, /JOSA-17 .*\(no proof\)/);
  assert.match(body, /Deferred due\n- JOSA-9 .*2026-12-13/);
  assert.match(body, new RegExp(`Done since yesterday\\n- JOSA-17 .*\\(no proof\\)\\n- JOSA-14 .*proof comment ${proofId}`));
  assert.match(body, /codex — 2 \/ 1 \/ 0/);
  assert.match(body, /Blocked more than 3 days\n- JOSA-2/);
  assert.match(body, /Useful idea/);
  assert.match(body, /AUD 45\.00 \/ AUD 60\.00 — 75% warning/);
  assert.doesNotMatch(body, /JOSA-(?:8|10|11)\b|Jane Citizen|A1234567|Raw evidence|Private raw/);
  await sweepOnce(input);
  assert.deepEqual(writes().map(([method, url]) => [method, url]), [['PUT', route]]);
});

test('reconciles an existing daily document after losing local state', async (t) => {
  const nowMs = Date.parse('2026-12-13T23:05:00Z');
  const { options, writes } = await mockSweep(t, {
    '/api/issues/daily/documents/morning-brief-2026-12-14': { body: 'already saved' },
  });
  await sweepOnce({ ...options, nowMs, briefIssueId: 'daily', writerKey: 'synthetic' });
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).lastMorningBriefDate, '2026-12-14');
});

test('expires only still-open test issues at the 24h boundary with one audit line', async (t) => {
  const nowMs = at('05:20:00');
  const task = (id, fields = {}) => ({ id, title: '[test] sample', status: 'blocked',
    createdAt: '2026-12-11T05:20:00Z', ...fields });
  const byTitle = task('title');
  const byLabel = task('label', { title: 'Sample', labels: [{ name: 'test' }], status: 'in_review' });
  const raced = task('raced');
  const current = { title: byTitle, label: byLabel, raced: { ...raced, status: 'done' } };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [byTitle, byLabel, raced, task('ordinary', { title: 'Regular work', status: 'backlog', assigneeUserId: 'someone' }),
      task('done', { status: 'done' }), task('cancelled', { status: 'cancelled' }),
      task('young', { status: 'backlog', createdAt: '2026-12-11T05:20:00.001Z' })],
    ...Object.fromEntries(Object.keys(current).map((id) => [`/api/issues/${id}`, ({ method }) => {
      if (method === 'PATCH') current[id] = { ...current[id], status: 'cancelled' };
      return current[id];
    }])),
  });
  const input = { ...options, nowMs, writerKey: 'synthetic' };
  assert.equal((await sweepOnce({ ...input, dryRun: true })).expiredTests.length, 3);
  assert.deepEqual(writes(), []);
  assert.deepEqual((await sweepOnce(input)).expiredTests, ['title', 'label']);
  await sweepOnce(input);
  assert.deepEqual(writes().map(([method, url, body]) => {
    assert.equal(body.status, 'cancelled');
    assert.match(body.comment, /^[^\r\n]+24 hours[^\r\n]+$/);
    return [method, url];
  }), [['PATCH', '/api/issues/title'], ['PATCH', '/api/issues/label']]);
});

test('test expiry never cancels a tracking-only issue', async (t) => {
  const held = { id: 'held', title: '[test] sample', status: 'blocked', createdAt: '2026-12-11T05:20:00Z',
    kvLabels: { 'tracking-only': 'true' } };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [held],
    '/api/issues/held': held,
  });
  const result = await sweepOnce({ ...options, nowMs: at('05:20:00'), writerKey: 'synthetic' });
  assert.deepEqual(result.expiredTests, []);
  assert.deepEqual(writes(), []);
});
