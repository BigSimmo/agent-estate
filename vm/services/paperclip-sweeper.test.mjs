import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideUsageRetry, hasAssigneeProofSinceCheckout, staleDigestLists, sweepOnce } from './paperclip-sweeper.mjs';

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
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [newProof]), false);
  const verified = { ...newProof, createdByRunId: 'cleared', body: '[PROOF] command="node --test fixture.mjs" exit_code=0 scope=assignment' };
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [verified]), true);
  for (const change of [{authorAgentId:'other'}, {createdByRunId:'prior'}, {createdAt:oldProof.createdAt}, {deletedAt:newProof.createdAt}, {body:'[PROOF] passed'}]) {
    assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [{...verified, ...change}]), false);
  }
  assert.equal(hasAssigneeProofSinceCheckout({ ...issue, status: 'todo' }, activity, [newProof]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, [], [oldProof]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, [], [verified]), false);
});


async function mockSweep(t, routes = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined;
    requests.push([req.method, req.url, body]);
    const data = routes[req.url.split('?')[0]] ?? (req.url === '/worker-leases/status' ? { activeLeases: [] } : []);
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
    const applied = await sweepOnce({ ...options, applyUsageRetry: true, forceDigest: true });
    assert.match(applied.digest, /Usage retry held for reconciliation — JOSA-1/);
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

test('default sweep sends the due digest once and still re-wakes and escalates stale work', async (t) => {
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
  for (const label of ['48 hours stale', '72 hours stale', '7 days stale']) {
    assert.match(report.digest, new RegExp(`${label}.*JOSA-2, JOSA-3`));
  }
  assert.deepEqual(report.notified.map(({ kind }) => kind), ['escalations', 'digest']);
  assert.equal(messages[1], report.digest);
  activeLeases.length = 0;
  await sweepOnce(input);
  assert.equal(messages.length, 2);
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
