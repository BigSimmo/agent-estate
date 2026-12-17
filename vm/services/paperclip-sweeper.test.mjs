import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decideUsageRetry, formatMorningBrief, hasAssigneeProofSinceCheckout, parseSweeperArgs, staleDigestLists, sweepOnce } from './paperclip-sweeper.mjs';

const run = { id: 'run-1', status: 'failed', finishedAt: '2026-12-12T05:00:00Z' };
const at = (clock) => Date.parse('2026-12-12T' + clock + 'Z');

function sundayVmCostLine(cost) {
  return formatMorningBrief({ issues: [], completed: [], failures: [], agents: [], cost,
    nowMs: Date.parse('2026-12-13T00:00:00Z') })
    .split('\n').find((line) => line.startsWith('- Paperclip VM — '));
}

test('Sunday cost report labels unverified amounts incomplete instead of displaying a total', () => {
  for (const fields of [{ aud: 0 }, { aud: 0, complete: false }, { aud: 0, complete: 'true' },
    { aud: 44.99, complete: false }, { aud: 20 }, { complete: false }]) {
    assert.equal(sundayVmCostLine({ month: '2026-12', ...fields }),
      '- Paperclip VM — incomplete billing data (AUD 60 cap)', JSON.stringify(fields));
  }
});

test('partial and legacy VM amounts still warn at the threshold', () => {
  for (const fields of [{}, { complete: false }]) {
    for (const aud of [44.99, 45, 61]) {
      const line = sundayVmCostLine({ month: '2026-12', ...fields, aud });
      assert.match(line, /incomplete billing data/);
      assert.equal(line.includes('75% warning'), aud >= 45);
    }
  }
});

test('Sunday cost report preserves confirmed zero and the existing cap warning', () => {
  for (const [aud, expected] of [[0, '0.00 / AUD 60.00'], [44.99, '44.99 / AUD 60.00'],
    [45, '45.00 / AUD 60.00 — 75% warning threshold reached']]) {
    assert.equal(sundayVmCostLine({ month: '2026-12', aud, complete: true, asOf: '2026-12-13T07:00:00+08:00' }),
      `- Paperclip VM — AUD ${expected}`);
  }
});

test('same-month billing without trustworthy recent asOf is partial and keeps the AUD 45 warning', () => {
  for (const asOf of [undefined, null, '2026-12-01T00:00:00Z', '2026-12-11T23:59:59.999Z',
    '2026-12-13T00:00:00.001Z', '2026-12-12', '2026-12-12T23:00:00', '2026-12-12T24:00:00Z', 'garbage', 1797120000000]) {
    for (const aud of [0, 44.99, 45]) {
      const line = sundayVmCostLine({ month: '2026-12', aud, complete: true, asOf });
      assert.match(line, /incomplete billing data/, String(asOf));
      assert.equal(line.includes('75% warning'), aud >= 45);
    }
  }
  assert.match(sundayVmCostLine({ month: '2026-12', aud: 0, complete: true, asOf: '2026-12-12T00:00:00Z' }), /AUD 0\.00 \/ AUD 60\.00/);
  assert.match(formatMorningBrief({ issues: [], completed: [], failures: [], agents: [],
    cost: { month: '2026-11', aud: 45, complete: true, asOf: '2026-10-31T23:59:59+08:00' },
    nowMs: Date.parse('2026-11-01T00:05:00+08:00') }), /incomplete billing data.*75% warning/);
});

test('Sunday cost report never displays missing, stale or invalid data as zero', () => {
  for (const cost of [undefined, null, {}, { month: '2026-11', aud: 0, complete: true },
    ...[null, '0', false, -1, Infinity, NaN].map((aud) => ({ month: '2026-12', aud, complete: true, asOf: '2026-12-13T00:00:00Z' }))]) {
    assert.equal(sundayVmCostLine(cost), '- Paperclip VM — not connected (AUD 60 cap)');
  }
});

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
    const path = req.url.split('?')[0];
    const entry = routes[path] ?? (path === '/worker-leases/status' ? { activeLeases: [] } : []);
    const data = typeof entry === 'function' ? entry(req, body, res) : entry;
    if (data === undefined) return; // Fixture drives the response directly.
    res.statusCode = data.statusCode || 200;
    res.end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-sweeper-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = server.address().port;
  const stateFile = join(dir, 'state.json');
  const options = { paperclipHost: '127.0.0.1', paperclipPort: port, sidecarHost: '127.0.0.1', sidecarPort: port,
    companyId: 'company', stateFile,
    nowMs: at('05:20:00'), notify: () => assert.fail('Unexpected notification') };
  return { options, requests, writes: () => requests.filter(([method]) => method !== 'GET') };
}

const blockedIssue = { id: 'task-1', identifier: 'JOSA-1', status: 'blocked', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z' };

test('timeouts never replay, even with quota text or a due defer label', async (t) => {
  const limited = { ...run, status: 'timed_out', error: 'HTTP 429; retry after 1 minute' };
  const issues = [blockedIssue,
    { ...blockedIssue, id: 'active', status: 'in_progress' },
    { ...blockedIssue, id: 'parked', status: 'backlog', labels: ['deferred-until:2026-12-12'] },
    { ...blockedIssue, id: 'failed-timeout' },
  ];
  const runs = issues.map((issue, i) => ({ ...limited, issueId: issue.id, id: `run-${i}`,
    ...(issue.id === 'failed-timeout' ? { status: 'failed', errorCode: 'execution_timeout' } : {}) }));
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': runs,
    ...Object.fromEntries(issues.flatMap((issue, i) => [[`/api/issues/${issue.id}`, issue],
      [`/api/issues/${issue.id}/runs`, [runs[i]]]])),
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true, notify: () => ({ sent: true }) });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(result.rewoken, []);
  assert.deepEqual(result.usageRetries, []);
  assert.equal(decideUsageRetry(limited, undefined, options.nowMs), null);
});

const pending = (issue, action, runId = null, reason = 'atomic_wake_unavailable') => ({
  issueId: issue.id, identifier: issue.identifier || issue.id, action, sourceStatus: issue.status, runId, reason,
  nextStep: 'Verify the issue, lease, and wake/run history before any manual action.',
});

test('interrupted runs with stale 429 text and explicit Josh holds are not retry candidates', async (t) => {
  const cases = [
    ['exit-124', {}, { exitCode: 124 }, 'run_timed_out'],
    ['exit-143', {}, { exitCode: 143 }, 'execution_uncertain_or_held'],
    ['lease-lost', {}, { errorCode: 'lease lost' }, 'execution_uncertain_or_held'],
    ['shutdown', {}, { reason: 'worker_shutdown' }, 'execution_uncertain_or_held'],
    ['needs-josh', { labels: [{ name: 'needs-josh' }] }, {}, 'execution_uncertain_or_held'],
    ['kv-needs-josh', { kvLabels: { needs: 'josh' } }, {}, 'execution_uncertain_or_held'],
  ];
  const issues = cases.map(([id, fields]) => ({ ...blockedIssue, ...fields, id }));
  const runs = cases.map(([id, , fields]) => ({ ...run, id: `run-${id}`, issueId: id,
    stderrExcerpt: 'HTTP 429; retry after 1 minute', ...fields }));
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/heartbeat-runs': runs,
    ...Object.fromEntries(issues.flatMap((issue, i) => [[`/api/issues/${issue.id}`, issue],
      [`/api/issues/${issue.id}/runs`, [runs[i]]]])),
  });
  const messages = [];
  const result = await sweepOnce({ ...options, applyUsageRetry: true,
    notify: (message) => { messages.push(message); return { sent: true }; } });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.usageRetries, []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(result.replayHeld, cases.map(([issueId, , , reason]) => ({ issueId, reason })));
  assert.equal(messages.length, 1);
  assert.match(messages[0], /run_timed_out/);
  assert.deepEqual(result.pendingReconciliation, []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
  for (const interrupted of runs.slice(0, 4)) {
    assert.equal(decideUsageRetry(interrupted, undefined, options.nowMs), null, interrupted.id);
  }
});

test('clean quota eligibility stays pending in preview, default, and opted-in sweeps', async (t) => {
  let current = blockedIssue;
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [blockedIssue],
    '/api/issues/task-1': (_req, body) => (body ? current = { ...current, ...body } : current),
    '/api/issues/task-1/runs': [{ ...run, runId: run.id, error: 'Usage limit reached; resets 05:20Z' }],
  });
  const preview = await sweepOnce({ ...options, dryRun: true, applyUsageRetry: true });
  assert.deepEqual(preview.usageRetries, []);
  assert.deepEqual(preview.pendingReconciliation, [pending(blockedIssue, 'usage_retry', run.id)]);
  assert.deepEqual(writes(), []);
  assert.equal(existsSync(options.stateFile), false);

  const defaultRun = await sweepOnce(options);
  assert.deepEqual(defaultRun.usageRetries, []);
  assert.deepEqual(defaultRun.pendingReconciliation, preview.pendingReconciliation);
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);

  const applied = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(applied.requeued, []);
  assert.deepEqual(applied.usageRetries, []);
  assert.deepEqual(applied.pendingReconciliation, preview.pendingReconciliation);
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
  assert.deepEqual((await sweepOnce({ ...options, applyUsageRetry: true })).pendingReconciliation, preview.pendingReconciliation);
  assert.deepEqual(writes(), []);
});

test('wake paths do not bypass a current lock, recovery hold, newer run, or unavailable execution state', async (t) => {
  const stale = { ...blockedIssue, status: 'in_progress', updatedAt: '2026-12-12T01:00:00Z' };
  const cases = [
    ['locked', { executionRunId: 'lock' }, []],
    ['checkout', { checkoutRunId: 'checkout' }, []],
    ['recovery', { unblockDescriptor: { owner: 'board', reason: 'execution_recovery' } }, []],
    ['uncertain', {}, [{ ...run, errorCode: 'execution_uncertain', error: 'HTTP 429' }]],
    ['newer', {}, [{ ...run, id: 'new', status: 'running', createdAt: '2026-12-12T05:19:00Z' },
      { ...run, createdAt: '2026-12-12T04:00:00Z' }]],
    ['unavailable', {}, { statusCode: 503 }],
    ['malformed', {}, [{}]],
    ['fresh-timeout', {}, [{ ...run, status: 'timed_out' }]],
  ];
  const issues = cases.map(([id]) => ({ ...stale, id }));
  const limited = { ...run, error: 'HTTP 429; retry after 1 minute' };
  const blocked = { ...blockedIssue, id: 'blocked-race' };
  const deferred = { ...stale, id: 'deferred-race', status: 'backlog', labels: ['deferred-until:2026-12-12'] };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [...issues, blocked, deferred],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': [{ ...run, issueId: 'newer' }, { ...limited, issueId: blocked.id }],
    ...Object.fromEntries(cases.flatMap(([id, delta, history]) => [
      [`/api/issues/${id}`, { ...stale, id, ...delta }], [`/api/issues/${id}/runs`, history],
    ])),
    '/api/issues/blocked-race': { ...blocked, executionLockedAt: '2026-12-12T05:19:00Z' },
    '/api/issues/blocked-race/runs': [limited],
    '/api/issues/deferred-race': { ...deferred, recoveryHold: true },
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.rewoken, []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(result.unsnoozed, []);
  const reasons = Object.fromEntries(result.replayHeld.map(({ issueId, reason }) => [issueId, reason]));
  assert.deepEqual(reasons, {
    locked: 'issue_locked', checkout: 'issue_locked', recovery: 'execution_uncertain_or_held',
    uncertain: 'execution_uncertain_or_held', newer: 'run_active_or_unknown', unavailable: 'run_history_unavailable',
    malformed: 'run_history_unavailable', 'fresh-timeout': 'run_timed_out', 'blocked-race': 'issue_locked',
    'deferred-race': 'execution_uncertain_or_held',
  });
});

test('default sweep holds a clean stale wake and still escalates without the old Telegram digest', async (t) => {
  const issue = { id: 'stale', identifier: 'JOSA-2', assigneeAgentId: 'agent', status: 'in_progress', updatedAt: '2026-12-05T00:30:00Z' };
  let current = issue;
  const activeLeases = [{ leaseId: 'expired', issueId: 'leased', expiresAt: 0 }];
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases },
    '/api/issues/stale': (_req, body) => (body ? current = { ...current, ...body } : current),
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
  assert.deepEqual(writes(), []);
  assert.deepEqual(report.expiredLeaseCandidates, [{ leaseId: 'expired', issueId: 'leased' }]);
  assert.deepEqual(report.rewoken, []);
  assert.deepEqual(report.pendingReconciliation, [pending(issue, 'rewake')]);
  assert.deepEqual(input.state.rewakes, { exhausted: { count: 3 } });
  assert.equal(report.escalated[0].reason, 'no_progress_after_3_rewakes');
  assert.deepEqual(report.stale48h, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.stale72h, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.stale7d, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.notified.map(({ kind }) => kind), ['escalations']);
  activeLeases.length = 0;
  await sweepOnce(input);
  assert.equal(messages.length, 1);
});

test('no first wake write can race a new checkout or accept a misleading 200', async (t) => {
  const issues = ['no-change', 'lock-appeared'].map((id) => ({ ...blockedIssue, id, status: 'in_progress', updatedAt: '2026-12-12T01:00:00Z' }));
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases: [] },
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    ...Object.fromEntries(issues.map((issue) => {
      let current = issue;
      return [`/api/issues/${issue.id}`, (req, body) => {
        if (req.method === 'PATCH' && issue.id === 'lock-appeared') {
          // The worker takes ownership after the last clean read, just before mutation.
          current = { ...current, executionRunId: 'new' };
          current = { ...current, status: body.status };
        }
        return req.method === 'PATCH' ? { status: body.status } : current;
      }];
    })),
  });
  const report = await sweepOnce(options);
  assert.deepEqual(writes(), []);
  assert.deepEqual(report.pendingReconciliation, issues.map((issue) => pending(issue, 'rewake')));
  assert.deepEqual(report.rewoken, []);
  assert.deepEqual(JSON.parse(readFileSync(options.stateFile)).rewakes, {});
});

test('a newer terminal run behind an older quota row still prevents replay', async (t) => {
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [blockedIssue],
    '/api/issues/task-1': blockedIssue,
    '/api/issues/task-1/runs': [
      { ...run, createdAt: '2026-12-12T04:00:00Z', error: 'HTTP 429; retry after 1 minute' },
      { ...run, id: 'newer', status: 'succeeded', createdAt: '2026-12-12T05:00:00Z' },
    ],
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.usageRetries, []);
  assert.deepEqual(result.replayHeld, [{ issueId: blockedIssue.id, reason: 'run_history_out_of_order' }]);
});

test('a quota write without a receipt is never sent or counted', async (t) => {
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [blockedIssue],
    '/api/issues/task-1': (req) => req.method === 'PATCH' ? { status: 'todo' } : blockedIssue,
    '/api/issues/task-1/runs': [{ ...run, error: 'HTTP 429; retry after 1 minute' }],
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(result.usageRetries, []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.unconfirmedWrites, []);
  assert.deepEqual(result.pendingReconciliation, [pending(blockedIssue, 'usage_retry', run.id)]);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
});

test('an ambiguous legacy retry marker and later todo without a receipt do not prove a wake', async (t) => {
  let current = blockedIssue;
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': () => [current],
    '/api/issues/task-1': () => current,
    '/api/issues/task-1/runs': [{ ...run, error: 'HTTP 429; retry after 1 minute' }],
  });
  const legacy = { count: 1, runId: run.id };
  const input = { ...options, applyUsageRetry: true, state: {
    rewakes: {}, escalations: {}, usageRetries: { [blockedIssue.id]: legacy },
  } };
  const first = await sweepOnce(input);
  assert.deepEqual(first.usageRetries, []);
  assert.deepEqual(first.pendingReconciliation, [pending(blockedIssue, 'usage_retry', run.id, 'legacy_retry_receipt_unverified')]);

  // An old request (or another actor) may finish later. Status alone cannot attribute it.
  current = { ...current, status: 'todo', updatedAt: '2026-12-12T05:20:00Z' };
  const late = await sweepOnce(input);
  assert.deepEqual(late.pendingReconciliation, [pending(current, 'usage_retry', run.id, 'legacy_retry_receipt_unverified')]);
  assert.deepEqual(late.usageRetries, []);
  assert.deepEqual(late.requeued, []);
  assert.deepEqual(late.rewoken, []);
  assert.deepEqual(writes(), []);
  assert.deepEqual(JSON.parse(readFileSync(options.stateFile)).usageRetries, { [blockedIssue.id]: legacy });
});

test('a clean due defer is pending, but a lease appearing after the snapshot holds it', async (t) => {
  const due = { ...blockedIssue, status: 'backlog', labels: ['deferred-until:2026-12-12'] };
  const claimed = { ...due, id: 'claimed' };
  let current = due;
  let reads = 0;
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': () => ({ activeLeases: ++reads === 1 ? [] : [
      { leaseId: 'replacement', issueId: claimed.id, expiresAt: Date.parse('2026-12-12T06:00:00Z') },
    ] }),
    '/api/companies/company/issues': [due, claimed],
    '/api/issues/task-1': (_req, body) => (body ? current = { ...current, ...body } : current),
    '/api/issues/claimed': claimed,
  });
  const result = await sweepOnce(options);
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.unsnoozed, []);
  assert.deepEqual(result.pendingReconciliation, [pending(due, 'unsnooze')]);
  assert.deepEqual(result.replayHeld, [{ issueId: claimed.id, reason: 'lease_present' }]);
});

test('expired blocked leases are report-only, including when a replacement exists', async (t) => {
  const proofIssue = { ...blockedIssue, id: 'proven' };
  const unavailableIssue = { ...blockedIssue, id: 'unavailable' };
  const { options, writes } = await mockSweep(t, {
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
  assert.deepEqual(report.expiredLeaseCandidates.map(({ leaseId }) => leaseId), ['expired', 'proven', 'unavailable']);
  assert.deepEqual(report.requeued, []);
  assert.deepEqual(writes(), []);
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
    '/api/issues/accepted': ({ method }) => ({ id: 'accepted', status: 'done', statusCode: method === 'PATCH' ? 204 : 200 }),
    '/api/issues/refused': { statusCode: 409, status: 'blocked' },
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
  assert.deepEqual(result.provenCloseRefused, [{ identifier: 'refused', httpStatus: 409 }]);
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
    notify: () => ({ sent: true }), joshUserId: 'josh', vmCost: { month: '2026-12', aud: 45, complete: true, asOf: '2026-12-12T22:00:00Z' } };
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

test('ambiguous ordering in either run feed holds quota candidates', async (t) => {
  const quota = { ...run, issueId: blockedIssue.id, createdAt: '2026-12-12T04:00:00Z', error: 'HTTP 429; retry after 1 minute' };
  const older = { ...quota, id: 'prior', status: 'succeeded', createdAt: '2026-12-12T03:00:00Z' };
  for (const history of [[{ ...quota, createdAt: undefined }, older], [quota, { ...older, createdAt: 'bad' }],
    [quota, { ...older, createdAt: quota.createdAt }], [quota, { ...older, id: quota.id }]]) {
    for (const feed of ['company', 'issue']) {
      const { options, writes } = await mockSweep(t, {
        '/api/companies/company/issues': [blockedIssue],
        '/api/companies/company/heartbeat-runs': feed === 'company' ? history : [quota],
        '/api/issues/task-1': blockedIssue,
        '/api/issues/task-1/runs': feed === 'issue' ? history : [quota],
      });
      const report = await sweepOnce({ ...options, applyUsageRetry: true });
      assert.deepEqual(report.pendingReconciliation, [], feed);
      assert.deepEqual(report.replayHeld, [{ issueId: blockedIssue.id, reason: 'run_history_order_ambiguous' }], feed);
      assert.deepEqual(writes(), []);
    }
  }
});

test('a dripping response body cannot outlast the request deadline', async (t) => {
  let sent = 0;
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': (_req, _body, res) => {
      res.write('{"activeLeases":[');
      const drip = setInterval(() => {
        if (++sent >= 15) { clearInterval(drip); res.end(']}'); }
        else res.write(' ');
      }, 20);
      res.once('close', () => clearInterval(drip));
    },
  });
  const report = await sweepOnce({ ...options, requestTimeoutMs: 100 });
  assert.equal(report.leaseCheckUnavailable, true);
  assert.ok(sent < 15, 'the deadline must abort the response before it finishes');
  assert.deepEqual(writes(), []);
});

test('a successful close response is unconfirmed when the exact issue readback fails', async (t) => {
  const issues = ['failed-read', 'wrong-issue', 'still-blocked'].map((id) => ({ ...blockedIssue, id, identifier: id }));
  const proof = { authorAgentId: 'agent', createdAt: '2026-12-12T04:00:00Z', body:
    '[agent] ACK\n[PROOF] command=check exit_code=0 scope=assignment\nClose was refused: missing_issue_wide_proof' };
  const reads = [{ statusCode: 503 }, { id: 'other', status: 'done' }, issues[2]];
  const { options, writes, requests } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    ...Object.fromEntries(issues.flatMap((issue, index) => [
      [`/api/issues/${issue.id}/comments`, [proof]],
      [`/api/issues/${issue.id}`, ({ method }) => method === 'PATCH' ? { ...issue, status: 'done' } : reads[index]],
    ])),
  });
  const report = await sweepOnce({ ...options, applyProvenClose: true, closeOnly: true });
  assert.deepEqual(report.provenClosed, []);
  assert.deepEqual(report.provenCloseRefused, []);
  assert.deepEqual(report.unconfirmedWrites.map(({ issueId }) => issueId), issues.map(({ id }) => id));
  assert.deepEqual(writes().map(([, path]) => path), issues.map(({ id }) => `/api/issues/${id}`));
  for (const { id } of issues) {
    assert.deepEqual(requests.filter(([, path]) => path === `/api/issues/${id}`).map(([method]) => method), ['PATCH', 'GET']);
  }
});

test('a capped Sunday run feed shows lower bounds even when rows are filtered out', async (t) => {
  const recent = { agentId: 'agent', finishedAt: '2026-12-12T22:00:00Z' };
  const rows = [
    { ...recent, id: 'failed', status: 'failed', exitCode: 75, stderrExcerpt: '[remote-run] queue_unclaimed' },
    { ...recent, id: 'active', status: 'running', finishedAt: null },
    ...Array.from({ length: 198 }, (_, i) => ({ ...recent, id: `old-${i}`, status: 'succeeded', finishedAt: '2026-11-30T00:00:00Z' })),
  ];
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [{ id: 'daily', title: 'Daily brief', projectId: 'ops', status: 'backlog' }],
    '/api/companies/company/projects': [{ id: 'ops', name: 'Agent Ops' }],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }, { id: 'other', name: 'other', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': ({ url }) => url.includes('agentId=agent') ? rows :
      url.includes('agentId=other') ? rows.map((row) => ({ ...row, agentId: 'other', status: 'succeeded' })) : [],
    '/api/issues/daily/documents/morning-brief-2026-12-13': { statusCode: 404 },
  });
  const report = await sweepOnce({ ...options, dryRun: true, nowMs: Date.parse('2026-12-12T23:00:00Z'), agentOpsProjectId: 'ops' });
  assert.match(report.morningBrief, /codex — 0 \/ ≥1 \/ 0 \(≥1 failures before worker pickup\)/);
  assert.match(report.morningBrief, /other — 0 \/ ≥0 \/ 0 \(≥0 failures before worker pickup\)/);
  assert.deepEqual(writes(), []);
});

test('old canaries are report-only, including canaries also marked as test', async (t) => {
  const canary = { status: 'backlog', createdAt: '2026-12-10T04:00:00Z' };
  const issues = [
    { ...canary, id: 'label', labels: [{ name: 'canary' }] },
    { ...canary, id: 'metadata', metadata: { isCanary: true }, title: '[test] synthetic' },
  ];
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/issues/metadata': ({ method }) => ({ ...issues[1], status: method === 'PATCH' ? 'cancelled' : 'backlog' }),
  });
  for (const dryRun of [true, false]) {
    const report = await sweepOnce({ ...options, writerKey: 'synthetic', dryRun });
    assert.deepEqual(writes(), []);
    assert.deepEqual(report.canaryCancelled, []);
    assert.deepEqual(report.staleCanaryCandidates, ['label', 'metadata']);
    assert.deepEqual(report.expiredTests, []);
  }
});
