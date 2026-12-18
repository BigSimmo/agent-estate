import assert from 'node:assert/strict';
import test from 'node:test';
import * as sweeper from './paperclip-sweeper.mjs';

const NOW = Date.parse('2026-12-14T04:00:00Z');
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
const feed = (rows, extra) => ({ observedAt: at(-1), complete: true, rows, ...extra });
const snapshot = ({ issues = [], runs = [], starts = [] } = {}) => ({
  expectedRoutes: ['chat', 'cli'],
  issues: feed(issues),
  runs: feed(runs, { since: at(-60) }),
  starts: feed(starts, { since: at(-60), coveredRoutes: ['cli', 'chat'] }),
});

test('sweeper shadow mode distinguishes a covered empty snapshot from unseen routes offline', async () => {
  assert.equal(typeof sweeper.reconcileShadow, 'function');
  const covered = snapshot();
  const partial = { ...covered, starts: { ...covered.starts, coveredRoutes: ['cli'] } };
  const shadowOptions = (shadowSnapshot) => ({
    nowMs: NOW, shadowSnapshot, applyUsageRetry: true, forceDigest: true,
    get paperclipHost() { assert.fail('shadow entered the live sweep'); },
    notify: () => assert.fail('shadow called notifier'),
  });
  assert.deepEqual(await sweeper.sweepOnce(shadowOptions(covered)), {
    shadow: { status: 'healthy', coverage: { issues: 'complete', runs: 'complete', starts: 'complete' }, findings: [], unknowns: [] },
  });
  const result = await sweeper.sweepOnce(shadowOptions(partial));
  assert.equal(result.shadow.status, 'unknown');
  assert.equal(result.shadow.coverage.starts, 'partial');
  assert.deepEqual(result.shadow, sweeper.reconcileShadow(partial, NOW));
  assert.equal((await sweeper.sweepOnce(shadowOptions(undefined))).shadow.status, 'unknown');
});

const issue = (fields = {}) => ({ id: 'issue-1', identifier: 'JOSA-1', status: 'in_progress',
  assigneeAgentId: 'agent-1', assigneeUserId: null, statusSinceAt: at(-30),
  checkoutRunId: null, executionRunId: null, executionLockedAt: null, ...fields });
const run = (fields = {}) => ({ id: 'run-1', issueId: 'issue-1', agentId: 'agent-1', status: 'running',
  startedAt: at(-2), lastUsefulActionAt: null, nextCheckpointAt: null, ...fields });
const start = (fields = {}) => ({ eventId: 'event-1', issueId: 'issue-1', agentId: 'agent-1',
  runId: 'run-1', route: 'cli', startedAt: at(-2), ...fields });
const report = (input) => sweeper.reconcileShadow(input, NOW);
const finding = (code, issue = 'JOSA-1') => ({ issue, code });

test('a blocked issue with a queued or running attempt is not safe to retry', () => {
  const blocked = issue({status:'blocked', monitorNextCheckAt:at(20), hasBlockedTrigger:true});
  for (const attempt of [run(), run({status:'queued', queuedAt:at(-2)})]) {
    assert.ok(report(runningSnapshot({issues:[blocked], runs:[attempt]})).findings
      .some(f => f.code === 'blocked-with-live-run'));
  }
  assert.deepEqual(report(snapshot({issues:[blocked]})).findings, []);
});

test('stored state mismatches and version changes cannot be silently discarded', () => {
  const archived = issue({statusSinceAt:at(-2), displayStatus:'blocked', destinationArchived:true});
  const result = report(snapshot({ issues:[archived] }));
  assert.ok(result.findings.some(f => f.code === 'display-status-mismatch'));
  assert.ok(result.findings.some(f => f.code === 'archived-without-run'));
  const versions = [1,2].map(statusVersion => issue({statusVersion}));
  assert.equal(report(snapshot({issues:versions})).coverage.issues, 'partial');
});

function runningSnapshot(overrides) {
  return snapshot({ issues: [issue()], runs: [run()], starts: [start()], ...overrides });
}

test('freshness and coverage are typed per feed; a fresh partial feed cannot prove absence', () => {
  const data = runningSnapshot();
  for (const [name, value, expected] of [
    ['issues', null, 'missing'],
    ['issues', { ...data.issues, observedAt: at(-11) }, 'stale'],
    ['issues', { ...data.issues, observedAt: at(1) }, 'invalid'],
    ['issues', { ...data.issues, observedAt: '2026-11-31T04:00:00Z' }, 'invalid'],
    ['starts', { ...data.starts, complete: 'true' }, 'invalid'],
    ['starts', { ...data.starts, rows: [], complete: false }, 'partial'],
    ['starts', { ...data.starts, since: null }, 'partial'],
    ['runs', { ...data.runs, rows: [], since: at(-40) }, 'partial'],
  ]) {
    const output = report({ ...data, [name]: value });
    assert.equal(output.status, 'unknown');
    assert.equal(output.coverage[name], expected);
    assert.deepEqual(output.findings, []);
  }
});

test('independent starts must match issue, assigned agent, and exact running attempt in both directions', () => {
  assert.equal(report(runningSnapshot()).status, 'healthy');
  for (const wrong of [start({ runId: 'run-other' }), start({ issueId: 'other-issue' }), start({ agentId: 'other-agent' })]) {
    const { findings } = report(runningSnapshot({ starts: [wrong] }));
    assert.ok(findings.some((row) => row.code === 'untracked-start'));
    assert.ok(findings.some((row) => row.issue === 'JOSA-1' && row.code === 'run-without-start'));
  }
  assert.deepEqual(report(runningSnapshot({ runs: [run({ issueId: 'wrong-issue' })], starts: [] })).findings,
    [finding('unmatched-run', null), finding('no-run')]);
});

test('mismatched collection windows cannot prove that a start or run was absent', () => {
  const data = runningSnapshot();
  const laterStart = start({ startedAt: at(-2) });
  const runs = { ...data.runs, observedAt: at(-3), rows: [] };
  const futureStart = report({ ...data, runs, issues: feed([issue({ statusSinceAt: at(-4) })]),
    starts: { ...data.starts, rows: [laterStart] } });
  assert.deepEqual(futureStart.findings, []);
  assert.deepEqual(futureStart.unknowns, [finding('start-link-unavailable')]);
  const starts = { ...data.starts, observedAt: at(-3), rows: [] };
  assert.deepEqual(report({ ...data, starts }).unknowns, [finding('start-coverage-unavailable')]);
  assert.equal(report({ ...data, starts: { ...starts, observedAt: at(-1), since: at(-1) } }).status, 'unknown');
  assert.deepEqual(report({ ...data, starts: { ...starts, observedAt: at(-1) } }).findings, [finding('run-without-start')]);
});

test('identical replay is harmless; conflicting definitions are quarantined independent of order', () => {
  assert.deepEqual(report(runningSnapshot({ starts: [start(), start()], runs: [run(), run()], issues: [issue(), issue()] })),
    report(runningSnapshot()));
  for (const [name, rows] of [
    ['issues', [issue(), issue({ status: 'done', completionProof: null })]],
    ['runs', [run(), run({ status: 'failed', errorCode: 'rate_limit', finishedAt: at(-1) })]],
    ['starts', [start(), start({ runId: 'other-run' })]],
  ]) {
    const first = report(runningSnapshot({ [name]: [...rows, rows[0]] }));
    assert.equal(first.status, 'unknown');
    assert.equal(first.coverage[name], 'partial');
    assert.deepEqual(first.findings, []);
    assert.deepEqual(first.unknowns, [finding(`conflicting-${name}`, null)]);
    assert.deepEqual(first, report(runningSnapshot({ [name]: [...rows, rows[0]].reverse() })));
  }
});

test('queue age is per attempt, not reset by comments or measured from issue status', () => {
  const queued = (fields) => run({ status: 'queued', startedAt: null, ...fields });
  const queuedSnapshot = (fields) => runningSnapshot({ issues: [issue({ lastActivityAt: at(0) })],
    runs: [queued(fields)], starts: [] });
  assert.deepEqual(report(queuedSnapshot({ queuedAt: at(-5) })).findings, [finding('queue-overdue')]);
  assert.equal(report(queuedSnapshot({ queuedAt: at(-4) })).status, 'healthy');
  assert.deepEqual(report(queuedSnapshot({})).unknowns, [finding('queue-age-unknown')]);
});

test('only meaningful progress or a current long-job checkpoint excuses quiet work', () => {
  const progress = (fields) => report(runningSnapshot({ runs: [run({ startedAt: at(-30),
    updatedAt: at(-1), ...fields })], starts: [start({ startedAt: at(-30) })] }));
  assert.deepEqual(progress({}).findings, [finding('quiet')]);
  assert.equal(progress({ lastUsefulActionAt: at(-2) }).status, 'healthy');
  assert.equal(progress({ nextCheckpointAt: at(5) }).status, 'healthy');
  assert.deepEqual(progress({ nextCheckpointAt: at(-2) }).findings, [finding('checkpoint-overdue')]);
  assert.deepEqual(progress({ lastUsefulActionAt: at(-31) }).unknowns, [finding('progress-unknown')]);
  assert.deepEqual(progress({ lastUsefulActionAt: undefined }).unknowns, [finding('progress-unknown')]);
});

test('blocked reviews expire even with dependencies and recent comments; missing dates are not fresh reviews', () => {
  const blocked = (fields) => report(snapshot({ issues: [issue({ status: 'blocked', lastActivityAt: at(0), ...fields })] }));
  assert.deepEqual(blocked({ hasBlockedTrigger: true, monitorNextCheckAt: at(0) }).findings, [finding('blocked-review-overdue')]);
  assert.equal(blocked({ hasBlockedTrigger: true, monitorNextCheckAt: null }).status, 'healthy');
  assert.equal(blocked({ hasBlockedTrigger: false, monitorNextCheckAt: at(5) }).status, 'healthy');
  assert.deepEqual(blocked({ hasBlockedTrigger: false, monitorNextCheckAt: null }).findings, [finding('missing-next-step')]);
  assert.deepEqual(blocked({ monitorNextCheckAt: 'later' }).unknowns, [finding('blocked-review-unknown')]);
});

test('repeated failures require three distinct recent attempts with the same explicit error code', () => {
  const failure = (n, errorCode, finishedAt = at(-n)) => run({ id: `run-${n}`, status: 'failed', errorCode, finishedAt });
  const check = (failures) => report(runningSnapshot({ runs: [run({ id: 'current' }), ...failures],
    starts: [start({ runId: 'current' })] }));
  const uncoded = check([failure(2), failure(3, null), failure(4, '')]);
  assert.equal(uncoded.status, 'unknown');
  assert.deepEqual(uncoded.findings, []);
  assert.deepEqual(uncoded.unknowns, [finding('failure-code-unknown')]);
  const rate = [failure(2, 'rate_limit'), failure(3, 'rate_limit'), failure(4, 'rate_limit')];
  assert.deepEqual(check(rate).findings, [finding('repeat-failure')]);
  assert.equal(check([rate[0], rate[0], rate[1], failure(4, 'rate_limit', at(-61))]).status, 'healthy');
  assert.equal(check([rate[0], rate[1], failure(4, 'quota')]).status, 'healthy');
  assert.deepEqual(check([failure(2, 'rate_limit', 'yesterday')]).unknowns, [finding('failure-age-unknown')]);
});

test('done needs verified proof for the exact successful run and explicit lock release', () => {
  const proof = { verified: true, runId: 'run-1', agentId: 'agent-1' };
  const done = (fields, runs = [run({ status: 'succeeded', finishedAt: at(-1) })]) =>
    report(snapshot({ issues: [issue({ status: 'done', ...fields })], runs }));
  assert.equal(done({ completionProof: proof }).status, 'healthy');
  assert.deepEqual(done({ completionProof: null, checkoutRunId: 'run-1' }).findings,
    [finding('done-without-proof'), finding('uncleared-lock')]);
  assert.deepEqual(done({ completionProof: { ...proof, agentId: 'other-agent' } }).findings, [finding('done-without-proof')]);
  assert.deepEqual(done({ completionProof: proof }, [run({ status: 'failed', finishedAt: at(-1) })]).findings,
    [finding('done-without-proof')]);
  assert.deepEqual(done({ completionProof: proof, checkoutRunId: undefined }).unknowns, [finding('lock-evidence-unavailable')]);
  assert.deepEqual(done({ comments: ['[PROOF]'] }).unknowns, [finding('proof-evidence-unavailable')]);
  assert.deepEqual(done({ completionProof: proof }, []).unknowns, [finding('proof-evidence-unavailable')]);
});

test('detects aged runless work and duplicate active attempts without using recent comments', () => {
  assert.deepEqual(report(snapshot({ issues: [issue({ lastActivityAt: at(0) })] })).findings, [finding('no-run')]);
  const twoRuns = runningSnapshot({ runs: [run(), run({ id: 'run-2' })],
    starts: [start(), start({ eventId: 'event-2', runId: 'run-2' })] });
  assert.deepEqual(report(twoRuns).findings, [finding('overlap')]);
});

test('terminal locks and active locks on finished attempts remain visible even with missing start coverage', () => {
  const data = snapshot({ issues: [issue({ checkoutRunId: 'run-1', status: 'blocked',
    monitorNextCheckAt: at(5), hasBlockedTrigger: false })],
  runs: [run({ status: 'succeeded', finishedAt: at(-1) })] });
  assert.deepEqual(report({ ...data, starts: undefined }).findings, [finding('uncleared-lock')]);
  assert.deepEqual(report(snapshot({ issues: [issue({ status: 'cancelled', executionLockedAt: at(-1) })] })).findings,
    [finding('uncleared-lock')]);
  assert.deepEqual(report({ ...data, runs: { ...data.runs, observedAt: at(-11) } }).unknowns,
    [finding('lock-evidence-unavailable')]);
});

test('start records with extra fields or invalid timestamps never leak content or imply absence', () => {
  for (const bad of [start({ body: 'not-for-shadow' }), start({ startedAt: at(1) }), start({ route: 'uncovered' })]) {
    const output = report(runningSnapshot({ starts: [bad] }));
    assert.equal(output.status, 'unknown');
    assert.equal(output.coverage.starts, 'partial');
    assert.deepEqual(output.unknowns, [finding('invalid-starts', null)]);
    assert.deepEqual(output.findings, []);
    assert.ok(!JSON.stringify(output).includes('not-for-shadow'));
  }
});
