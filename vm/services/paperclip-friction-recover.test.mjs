import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXHAUSTED_NOTICE, PROOF_REQUEST_MARKER, RETRY_RECOVER_MARKER, hasProofRequest, isRetryStrand,
  closesWithoutReviewer, missingProofBlock, recoverCount, runMissingProofPass, runRetryRecoverPass, boardUserHold,
} from './paperclip-friction-recover.mjs';

const NOW = Date.parse('2026-12-30T06:00:00Z');
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const PROOF = '[PROOF] command=npm-test exit_code=0 scope=assignment';

const exhausted = (createdAt = ago(3)) => ({
  id: 'ex1', authorType: 'system', createdAt,
  body: 'Paperclip exhausted the bounded original-owner disposition repair without a durable source-state change.\n' +
    'Terminal reason: `unchanged_source_state_exhausted`\n' +
    'Next action: mark the task done if it is, or press Retry to let the agent continue from the saved work.',
});

function blocked(over = {}) {
  return { id: 'B1', identifier: 'JOSA-B1', title: 'Synthetic stranded', status: 'blocked', assigneeAgentId: 'a1',
    assigneeUserId: null, createdAt: ago(10), updatedAt: ago(3), kvLabels: {}, ...over };
}

function harness({ issue = blocked(), comments = [exhausted()], activity = [], estop = false, options = {}, fresh = null, pending = [] } = {}) {
  const writes = [];
  let current = { ...issue };
  const call = async (method, route, body) => {
    if (method !== 'GET') writes.push([method, route, body]);
    if (route.endsWith('/comments')) return { statusCode: 200, json: comments };
    if (route.endsWith('/activity')) return { statusCode: 200, json: activity };
    if (/\/(?:interactions|approvals)$/.test(route)) return { statusCode: 200, json: pending };
    if (method === 'PATCH') { current = { ...current, ...body }; return { statusCode: 200, json: current }; }
    return { statusCode: 200, json: fresh ? { ...current, ...fresh } : current };
  };
  const dir = mkdtempSync(join(tmpdir(), 'friction-'));
  if (estop) writeFileSync(join(dir, 'estop'), JSON.stringify({ reason: 'test' }));
  const report = {};
  return {
    writes, report, dir, issue: () => current,
    recover: (extra = {}) => runRetryRecoverPass({ report, issues: [issue], call, dryRun: false, writerKey: 'k',
      estopFile: join(dir, 'estop'), nowMs: NOW, options: { retryCap: 'apply', allowAgentTaskOps: true, ...options, ...extra } }),
    proof: (extra = {}) => runMissingProofPass({ report, issues: [issue], call, dryRun: false, writerKey: 'k',
      estopFile: join(dir, 'estop'), nowMs: NOW, options: { proofRequest: 'on', allowAgentTaskOps: true, ...options, ...extra } }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('retry strand matches Paperclip exhaustion comments and the sweeper retry-cap marker', () => {
  assert.equal(isRetryStrand(blocked(), [exhausted()]), true);
  assert.equal(isRetryStrand(blocked({ blockedTransitionAt: ago(2) }), [exhausted(ago(5))]), false);
  assert.equal(isRetryStrand(blocked(), [{ id: 'm', body: '[retry-cap I87] prior_status=in_progress', createdAt: ago(3) }]), true);
  assert.equal(isRetryStrand(blocked(), [{ id: 'x', authorAgentId: 'a1', body: 'Status: blocked\nNeed a key.', createdAt: ago(1) }]), false);
  assert.equal(EXHAUSTED_NOTICE.test('automatic repair attempts exhausted'), true);
  const recovered = [
    exhausted(ago(8)),
    { id: 'r', body: `${RETRY_RECOVER_MARKER} recovery 1/3`, createdAt: ago(5) },
    { id: 'b', authorAgentId: 'a1', body: 'Status: blocked\nNeed a named key.', createdAt: ago(1) },
  ];
  assert.equal(isRetryStrand(blocked({ unblockDescriptor: { action: 'Need a named key from Josh.' } }), recovered), false,
    'a later named blocker is not a retry strand');
});

test('retry recover: after backoff a stranded blocked task is requeued once, unrelated blocked tasks stay put', async () => {
  const stranded = harness();
  await stranded.recover();
  assert.equal(stranded.report.retryRecover.requeued.length, 1);
  assert.equal(stranded.writes[0][2].status, 'todo');
  assert.match(stranded.writes[0][2].comment, new RegExp(RETRY_RECOVER_MARKER.replace(/[[\]]/g, '\\$&')));
  stranded.cleanup();

  const other = harness({ comments: [{ id: 'c', authorAgentId: 'a1', body: 'Status: blocked\nWaiting on a named key.', createdAt: ago(3) }] });
  await other.recover();
  assert.deepEqual(other.report.retryRecover.candidates, []);
  assert.deepEqual(other.writes, []);
  other.cleanup();

  const raced = harness({
    fresh: { updatedAt: ago(0.1), unblockDescriptor: { action: 'Waiting on external dependency' } },
  });
  await raced.recover();
  assert.deepEqual(raced.writes, []);
  assert.equal(raced.report.retryRecover.held[0].reason, 'issue_changed');
  raced.cleanup();
});

test('retry recover: assignment-scoped proof closes; preflight proof does not; clinical and private tasks stay held, admin marks only with the flag off', async () => {
  const proved = harness({ comments: [exhausted(), { id: 'p', authorAgentId: 'a1', createdAt: ago(2), body: PROOF }] });
  await proved.recover();
  assert.equal(proved.report.retryRecover.closed.length, 1);
  assert.equal(proved.writes[0][2].status, 'done');
  proved.cleanup();

  const preflight = harness({ comments: [exhausted(), { id: 'p', authorAgentId: 'a1', createdAt: ago(2),
    body: '[PROOF] command=preflight exit_code=0 scope=preflight' }] });
  await preflight.recover();
  assert.equal(preflight.writes[0][2].status, 'todo');
  preflight.cleanup();

  const unfinished = harness({ comments: [exhausted(), { id: 'p', authorAgentId: 'a1', createdAt: ago(2),
    body: `Status: done\nThe work is still unfinished.\n${PROOF}` }] });
  await unfinished.recover();
  assert.equal(unfinished.writes[0][2].status, 'todo', 'a proof line beside unfinished work is not completion');
  unfinished.cleanup();

  // With agent task ops allowed (the default) an admin mark holds nothing, but a clinical or private one always does.
  for (const [extra, held] of [[{ kvLabels: { owner_only: 'true' } }, []], [{ labels: [{ name: 'Clinical' }] }, ['owner_closes_only']],
    [{ visibility: 'private' }, ['owner_closes_only']]]) {
    const b = harness({ issue: blocked(extra), comments: [exhausted(), { id: 'p', authorAgentId: 'a1', createdAt: ago(2), body: PROOF }] });
    await b.recover();
    assert.deepEqual(b.report.retryRecover.held.map((h) => h.reason), held, JSON.stringify(extra));
    assert.equal(b.writes.length, held.length ? 0 : 1, JSON.stringify(extra));
    b.cleanup();
  }

  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy hold.
  const strict = harness({ issue: blocked({ labels: [{ name: 'Clinical' }], kvLabels: { needs: 'josh' } }), options: { allowAgentTaskOps: false } });
  await strict.recover();
  assert.deepEqual(strict.writes, []);
  assert.equal(strict.report.retryRecover.held[0].reason, 'owner_closes_only');
  strict.cleanup();
});

test('retry recover: backoff, recover cap, lock, ESTOP, report mode and a missing writer make no unsafe writes', async () => {
  const early = harness({ comments: [exhausted(ago(0.5))] });
  await early.recover();
  assert.equal(early.report.retryRecover.held[0].reason, 'backoff');
  assert.deepEqual(early.writes, []);
  early.cleanup();

  const cappedComments = [exhausted(ago(20)),
    { id: 'r1', body: `${RETRY_RECOVER_MARKER} 1`, createdAt: ago(15) },
    { id: 'r2', body: `${RETRY_RECOVER_MARKER} 2`, createdAt: ago(8) },
    { id: 'r3', body: `${RETRY_RECOVER_MARKER} 3`, createdAt: ago(4) },
    exhausted(ago(3))];
  // With agent task ops allowed an exhausted strand is never left parked at the cap: it waits on the same backoff,
  // then goes back to todo.
  const cappedOpen = harness({ comments: cappedComments });
  await cappedOpen.recover();
  assert.notEqual(cappedOpen.report.retryRecover.held[0]?.reason, 'recover_cap');
  cappedOpen.cleanup();
  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the cap hold, with no writes.
  const capped = harness({ comments: cappedComments, options: { allowAgentTaskOps: false } });
  await capped.recover();
  assert.equal(capped.report.retryRecover.held[0].reason, 'recover_cap');
  assert.deepEqual(capped.writes, []);
  capped.cleanup();

  const lostProofIssue = blocked();
  const firstProofComments = [
    exhausted(ago(20)),
    { id: 'r1', body: `${RETRY_RECOVER_MARKER} 1`, createdAt: ago(15) },
    { id: 'r2', body: `${RETRY_RECOVER_MARKER} 2`, createdAt: ago(8) },
    { id: 'r3', body: `${RETRY_RECOVER_MARKER} 3`, createdAt: ago(4) },
    exhausted(ago(3)),
    { id: 'old', authorAgentId: 'a1', createdAt: ago(6), body: PROOF },
    { id: 'now', authorAgentId: 'a1', createdAt: ago(2), body: PROOF },
  ];
  const laterProofComments = firstProofComments.filter((comment) => comment.id !== 'now');
  let proofReads = 0;
  const lostProof = harness({ issue: lostProofIssue, comments: firstProofComments, activity: [{ action: 'issue.checked_out', createdAt: ago(2.5) }] });
  await runRetryRecoverPass({ report: lostProof.report, issues: [lostProofIssue], call: async (method, route, body) => {
    if (method !== 'GET') lostProof.writes.push([method, route, body]);
    if (route.endsWith('/comments')) {
      proofReads++;
      return { statusCode: 200, json: proofReads === 1 ? firstProofComments : laterProofComments };
    }
    if (route.endsWith('/activity')) return { statusCode: 200, json: [{ action: 'issue.checked_out', createdAt: ago(2.5) }] };
    return { statusCode: 200, json: lostProofIssue };
  }, dryRun: false, writerKey: 'k', estopFile: join(lostProof.dir, 'estop'), nowMs: NOW, options: { retryCap: 'apply', allowAgentTaskOps: false } });
  assert.deepEqual(lostProof.writes, []);
  assert.equal(lostProof.report.retryRecover.held[0].reason, 'recover_cap');
  lostProof.cleanup();

  const freshNoticeIssue = blocked();
  const firstNotice = [exhausted(ago(3))];
  const laterNotice = [exhausted(ago(3)), exhausted(ago(0.2))];
  let noticeReads = 0;
  const freshNotice = harness({ issue: freshNoticeIssue, comments: firstNotice });
  await runRetryRecoverPass({ report: freshNotice.report, issues: [freshNoticeIssue], call: async (method, route, body) => {
    if (method !== 'GET') freshNotice.writes.push([method, route, body]);
    if (route.endsWith('/comments')) {
      noticeReads++;
      return { statusCode: 200, json: noticeReads === 1 ? firstNotice : laterNotice };
    }
    if (route.endsWith('/activity')) return { statusCode: 200, json: [] };
    return { statusCode: 200, json: freshNoticeIssue };
  }, dryRun: false, writerKey: 'k', estopFile: join(freshNotice.dir, 'estop'), nowMs: NOW, options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.deepEqual(freshNotice.writes, []);
  assert.equal(freshNotice.report.retryRecover.held[0].reason, 'backoff');
  freshNotice.cleanup();

  const locked = harness({ issue: blocked({ executionRunId: 'run-live' }) });
  await locked.recover();
  assert.equal(locked.report.retryRecover.held[0].reason, 'execution_locked');
  locked.cleanup();

  const stopped = harness({ estop: true });
  await stopped.recover();
  assert.equal(stopped.report.retryRecover.failures[0].reason, 'estop_active');
  assert.deepEqual(stopped.writes, []);
  stopped.cleanup();

  const report = harness();
  await report.recover({ retryCap: 'report' });
  assert.equal(report.report.retryRecover.candidates[0].action, 'requeue');
  assert.deepEqual(report.writes, []);
  report.cleanup();
});

test('retry recover: Josh waits and open-task waits stay held like owner-closes-only', async () => {
  const joshPc = harness({
    issue: blocked({ unblockDescriptor: { owner: 'board', action: "Waiting for Josh's PC to come back online. press Retry" } }),
  });
  await joshPc.recover();
  assert.deepEqual(joshPc.writes, []);
  assert.equal(joshPc.report.retryRecover.held[0].reason, 'owner_closes_only');
  joshPc.cleanup();

  const typed = harness({
    comments: [exhausted(), { id: 'w', createdAt: ago(2), body: 'unblock owner: Josh. Waiting on a typed yes.' }],
  });
  await typed.recover();
  assert.deepEqual(typed.writes, []);
  assert.equal(typed.report.retryRecover.held[0].reason, 'owner_closes_only');
  typed.cleanup();

  const approval = harness({
    issue: blocked({ unblockDescriptor: { owner: { userId: 'josh' }, action: 'Waiting on an approval. press Retry' } }),
  });
  await approval.recover();
  assert.equal(approval.report.retryRecover.held[0].reason, 'owner_closes_only');
  approval.cleanup();

  assert.equal(boardUserHold(blocked({ unblockDescriptor: { action: "Waiting for Josh's PC to come back online" } })), 'owner_closes_only');

  const resolvedIssue = blocked({ unblockDescriptor: { action: 'press Retry to let the agent continue' } });
  const resolvedWait = harness({
    issue: resolvedIssue,
    comments: [
      { id: 'w', createdAt: ago(8), body: 'Waiting for Josh to confirm the approach.' },
      { id: 'ok', createdAt: ago(6), authorUserId: 'josh', body: 'Confirmed. Please continue.' },
      exhausted(ago(3)),
    ],
  });
  assert.equal(isRetryStrand(resolvedIssue, [
    { id: 'w', createdAt: ago(8), body: 'Waiting for Josh to confirm the approach.' },
    { id: 'ok', createdAt: ago(6), authorUserId: 'josh', body: 'Confirmed. Please continue.' },
    exhausted(ago(3)),
  ]), true);
  assert.equal(boardUserHold(resolvedIssue, [
    { id: 'w', createdAt: ago(8), body: 'Waiting for Josh to confirm the approach.' },
    { id: 'ok', createdAt: ago(6), authorUserId: 'josh', body: 'Confirmed. Please continue.' },
    exhausted(ago(3)),
  ]), null);
  await resolvedWait.recover();
  assert.equal(resolvedWait.writes[0][2].status, 'todo');
  resolvedWait.cleanup();

  const currentWait = harness({
    comments: [exhausted(ago(3)), { id: 'w', createdAt: ago(2), body: 'Waiting for Josh to confirm the approach.' }],
  });
  await currentWait.recover();
  assert.deepEqual(currentWait.writes, []);
  assert.equal(currentWait.report.retryRecover.held[0].reason, 'owner_closes_only');
  currentWait.cleanup();

  const resolvedInEpisode = blocked({ unblockDescriptor: { action: 'press Retry to let the agent continue' } });
  const resolvedEpisodeComments = [
    exhausted(ago(4)),
    { id: 'w', createdAt: ago(3), body: 'Waiting for Josh to confirm the approach.' },
    { id: 'ok', createdAt: ago(2.5), authorUserId: 'josh', body: 'Confirmed. Please continue.' },
  ];
  assert.equal(boardUserHold(resolvedInEpisode, resolvedEpisodeComments, 'josh'), null);
  assert.equal(boardUserHold(resolvedInEpisode, [
    exhausted(ago(4)),
    { id: 'w', createdAt: ago(3), body: 'Waiting for Josh to confirm the approach.' },
    { id: 'ok', createdAt: ago(2.5), authorUserId: 'josh', body: '[wait-release] confirmed' },
  ], 'josh'), null);
  const resolvedEpisode = harness({ issue: resolvedInEpisode, comments: resolvedEpisodeComments, options: { boardUserId: 'josh' } });
  await resolvedEpisode.recover();
  assert.equal(resolvedEpisode.writes[0][2].status, 'todo');
  resolvedEpisode.cleanup();

  const keptBlocked = blocked({ unblockDescriptor: { action: 'press Retry to let the agent continue' } });
  const keptComments = [
    exhausted(ago(4)),
    { id: 'w', createdAt: ago(3), body: 'Waiting for Josh to confirm the approach.' },
    { id: 'no', createdAt: ago(2), authorUserId: 'josh', body: 'Keep this blocked. Do not continue yet.' },
  ];
  assert.equal(boardUserHold(keptBlocked, keptComments, 'josh'), 'owner_closes_only');
  const kept = harness({ issue: keptBlocked, comments: keptComments, options: { boardUserId: 'josh' } });
  await kept.recover();
  assert.deepEqual(kept.writes, []);
  assert.equal(kept.report.retryRecover.held[0].reason, 'owner_closes_only');
  kept.cleanup();

  const ownerIssue = blocked({ unblockDescriptor: { action: 'press Retry to let the agent continue' } });
  const wait = { id: 'w', createdAt: ago(3), body: 'Waiting for Josh to confirm the approach.' };
  assert.equal(boardUserHold(ownerIssue, [exhausted(ago(4)), wait,
    { id: 'no', createdAt: ago(2), authorUserId: 'josh', body: 'I do not confirm.' }], 'josh'), 'owner_closes_only');
  assert.equal(boardUserHold(ownerIssue, [exhausted(ago(4)), wait,
    { id: 'ok', createdAt: ago(2), authorUserId: 'someone-else', body: 'Confirmed. Please continue.' }], 'josh'), 'owner_closes_only');
  assert.equal(boardUserHold(ownerIssue, [exhausted(ago(4)), wait,
    { id: 'ok', createdAt: ago(2.5), authorUserId: 'josh', body: 'Confirmed. Please continue.' },
    { id: 'no', createdAt: ago(2), authorUserId: 'josh', body: 'Keep this blocked.' }], 'josh'), 'owner_closes_only');

  const editedIssue = blocked({
    blockedTransitionAt: ago(5),
    updatedAt: ago(0.2),
    unblockDescriptor: { action: 'finished without accepted completion proof' },
  });
  assert.equal(boardUserHold(editedIssue, [
    { id: 'w', createdAt: ago(4), body: 'Waiting for Josh to confirm the approach.' },
  ]), 'owner_closes_only');

  assert.equal(boardUserHold(ownerIssue, [exhausted(ago(4)), wait,
    { id: 'q', createdAt: ago(2), authorUserId: 'josh', body: 'Can you confirm which approach you mean?' }], 'josh'), 'owner_closes_only');
  assert.equal(boardUserHold(ownerIssue, [exhausted(ago(4)), wait,
    { id: 'c', createdAt: ago(2), authorUserId: 'josh', body: 'If the plan is ready, please continue.' }], 'josh'), 'owner_closes_only');
  assert.equal(boardUserHold(ownerIssue, [exhausted(ago(4)), wait,
    { id: 'c', createdAt: ago(2), authorUserId: 'josh', body: 'They said "please continue" but I have not decided.' }], 'josh'), 'owner_closes_only');

  const noticeAfterWait = blocked({
    blockedTransitionAt: ago(5),
    unblockDescriptor: { action: 'press Retry to let the agent continue' },
  });
  assert.equal(boardUserHold(noticeAfterWait, [
    { id: 'w', createdAt: ago(4), body: 'Waiting for Josh to confirm the approach.' },
    exhausted(ago(3)),
  ]), 'owner_closes_only');

  const supersededWait = blocked({
    blockedTransitionAt: ago(2),
    unblockDescriptor: { action: 'press Retry to let the agent continue' },
  });
  assert.equal(boardUserHold(supersededWait, [
    exhausted(ago(6)),
    { id: 'w', createdAt: ago(4), body: 'Waiting for Josh to confirm the approach.' },
  ]), null);

  const openIssue = blocked({ unblockDescriptor: { action: 'press Retry' } });
  const openWait = harness({
    issue: openIssue,
    comments: [exhausted(), { id: 'd', createdAt: ago(2), body: 'waiting on JOSA-1167' }],
  });
  const openIssues = [openIssue, { id: 'dep', identifier: 'JOSA-1167', status: 'in_progress' }];
  await runRetryRecoverPass({ report: openWait.report, issues: openIssues, call: async (method, route, body) => {
    if (method !== 'GET') openWait.writes.push([method, route, body]);
    if (route.endsWith('/comments')) return { statusCode: 200, json: [exhausted(), { id: 'd', createdAt: ago(2), body: 'waiting on JOSA-1167' }] };
    if (route.endsWith('/activity')) return { statusCode: 200, json: [] };
    return { statusCode: 200, json: openIssues.find((row) => route.includes(row.id) || route.includes(row.identifier)) || openIssue };
  }, dryRun: false, writerKey: 'k', estopFile: join(openWait.dir, 'estop'), nowMs: NOW, options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.deepEqual(openWait.writes, []);
  assert.equal(openWait.report.retryRecover.held[0].reason, 'waiting_on_open_task');
  openWait.cleanup();

  const closedIssue = blocked({ unblockDescriptor: { action: 'press Retry' } });
  const closedWait = harness({
    issue: closedIssue,
    comments: [exhausted(), { id: 'd', createdAt: ago(2), body: 'waiting on JOSA-1167' }],
  });
  const closedIssues = [closedIssue, { id: 'dep', identifier: 'JOSA-1167', status: 'done' }];
  await runRetryRecoverPass({ report: closedWait.report, issues: closedIssues, call: async (method, route, body) => {
    if (method !== 'GET') closedWait.writes.push([method, route, body]);
    if (route.endsWith('/comments')) return { statusCode: 200, json: [exhausted(), { id: 'd', createdAt: ago(2), body: 'waiting on JOSA-1167' }] };
    if (route.endsWith('/activity')) return { statusCode: 200, json: [] };
    if (method === 'PATCH') return { statusCode: 200, json: { ...closedIssue, ...body } };
    return { statusCode: 200, json: closedIssues.find((row) => route.includes(row.id) || route.includes(row.identifier)) || closedIssue };
  }, dryRun: false, writerKey: 'k', estopFile: join(closedWait.dir, 'estop'), nowMs: NOW, options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.equal(closedWait.writes[0][2].status, 'todo');
  closedWait.cleanup();

  const staleDepIssue = blocked({ unblockDescriptor: { action: 'press Retry to let the agent continue' } });
  const staleDepComments = [
    { id: 'd', createdAt: ago(8), body: 'waiting on JOSA-1167' },
    exhausted(ago(3)),
  ];
  const staleDep = harness({ issue: staleDepIssue, comments: staleDepComments });
  const staleDepIssues = [staleDepIssue, { id: 'dep', identifier: 'JOSA-1167', status: 'in_progress' }];
  await runRetryRecoverPass({ report: staleDep.report, issues: staleDepIssues, call: async (method, route, body) => {
    if (method !== 'GET') staleDep.writes.push([method, route, body]);
    if (route.endsWith('/comments')) return { statusCode: 200, json: staleDepComments };
    if (route.endsWith('/activity')) return { statusCode: 200, json: [] };
    if (method === 'PATCH') return { statusCode: 200, json: { ...staleDepIssue, ...body } };
    return { statusCode: 200, json: staleDepIssues.find((row) => route.includes(row.id) || route.includes(row.identifier)) || staleDepIssue };
  }, dryRun: false, writerKey: 'k', estopFile: join(staleDep.dir, 'estop'), nowMs: NOW, options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.equal(staleDep.writes[0][2].status, 'todo');
  staleDep.cleanup();
});

test('missing proof: a hermes-cloud proof-less block is asked once; a later request is not repeated', async () => {
  const issue = blocked({
    unblockDescriptor: { owner: { agentId: 'a1' }, action: 'Cloud run run_x finished and its reply is posted, without accepted completion proof. Check the reply.' },
  });
  assert.equal(missingProofBlock(issue), true);
  const first = harness({ issue, comments: [{ id: 'r', authorAgentId: 'a1', createdAt: ago(1),
    body: '[hermes-cloud] Cloud run run_x returned a diagnostic receipt (not task completion):\nRecovered and heartbeating.' }] });
  await first.proof();
  assert.equal(first.report.missingProof.requested.length, 1);
  assert.equal(first.writes[0][2].status, 'todo');
  assert.match(first.writes[0][2].comment, /\[sweeper:proof-request\]/);
  first.cleanup();

  const again = harness({ issue, comments: [{ id: 'q', body: `${PROOF_REQUEST_MARKER} already asked`, createdAt: ago(1) }] });
  assert.equal(hasProofRequest([{ body: PROOF_REQUEST_MARKER }]), true);
  await again.proof();
  assert.equal(again.report.missingProof.held[0].reason, 'already_requested');
  assert.deepEqual(again.writes, []);
  again.cleanup();
});

test('missing proof: valid proof closes; unrelated blocked tasks are unchanged; the flag off holds an owner task', async () => {
  const issue = blocked({
    unblockDescriptor: { action: 'finished without accepted completion proof' },
  });
  const proved = harness({ issue, comments: [{ id: 'p', authorAgentId: 'a1', createdAt: ago(1), body: `Status: done\n${PROOF}` }] });
  await proved.proof();
  assert.equal(proved.writes[0][2].status, 'done');
  proved.cleanup();

  const unfinished = harness({ issue, comments: [{ id: 'p', authorAgentId: 'a1', createdAt: ago(1),
    body: `Status: done\nThe work is still unfinished.\n${PROOF}` }] });
  await unfinished.proof();
  assert.notEqual(unfinished.writes[0]?.[2]?.status, 'done');
  unfinished.cleanup();

  const other = harness({ issue: blocked({ unblockDescriptor: { action: 'Needs a reviewer: assign one.' } }),
    comments: [{ id: 'c', body: 'Status: in_review', createdAt: ago(1) }] });
  await other.proof();
  assert.deepEqual(other.report.missingProof.candidates, []);
  assert.deepEqual(other.writes, []);
  other.cleanup();

  // With agent task ops allowed (the default) no owner mark keeps a stranded task blocked.
  const josh = harness({ issue: { ...issue, kvLabels: { needs: 'josh' } } });
  await josh.proof();
  assert.deepEqual(josh.report.missingProof.held, []);
  josh.cleanup();

  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy hold.
  const strictJosh = harness({ issue: { ...issue, kvLabels: { needs: 'josh' } }, options: { allowAgentTaskOps: false } });
  await strictJosh.proof();
  assert.equal(strictJosh.report.missingProof.held[0].reason, 'owner_closes_only');
  assert.deepEqual(strictJosh.writes, []);
  strictJosh.cleanup();

  const lateWaitIssue = blocked({
    unblockDescriptor: { action: 'finished without accepted completion proof' },
  });
  const firstComments = [{ id: 'r', authorAgentId: 'a1', createdAt: ago(1),
    body: '[hermes-cloud] Cloud run run_x returned a diagnostic receipt (not task completion):\nRecovered and heartbeating.' }];
  const laterComments = [...firstComments, { id: 'w', createdAt: ago(0.1), body: 'Waiting for Josh to confirm the approach.' }];
  let commentReads = 0;
  const lateWait = harness({ issue: lateWaitIssue, comments: firstComments });
  await runMissingProofPass({ report: lateWait.report, issues: [lateWaitIssue], call: async (method, route, body) => {
    if (method !== 'GET') lateWait.writes.push([method, route, body]);
    if (route.endsWith('/comments')) {
      commentReads++;
      return { statusCode: 200, json: commentReads === 1 ? firstComments : laterComments };
    }
    if (route.endsWith('/activity')) return { statusCode: 200, json: [] };
    return { statusCode: 200, json: lateWaitIssue };
  }, dryRun: false, writerKey: 'k', estopFile: join(lateWait.dir, 'estop'), nowMs: NOW, options: { proofRequest: 'on', allowAgentTaskOps: true } });
  assert.deepEqual(lateWait.writes, []);
  assert.equal(lateWait.report.missingProof.held[0].reason, 'owner_closes_only');
  lateWait.cleanup();
});

test('a finished read-only task needs no reviewer: proof closes it, no proof is asked for once; clinical, patient and stop tasks keep one', async () => {
  const action = 'Needs a reviewer: assign one or give a review path before resuming.';
  const readOnly = (over = {}) => blocked({ title: 'Check the backup list', unblockDescriptor: { action }, kvLabels: { read_only: 'true' }, ...over });
  const answer = (body) => [{ id: 'p', authorAgentId: 'a1', createdAt: ago(1), body }];
  const parked = '[paperclip-wrapper] Completion not recorded: explicit task proof or approval is missing. Waiting for review.';
  const go = async (issue, comments, extra = {}) => { const h = harness({ issue, comments, ...extra }); await h.proof(); h.cleanup(); return h; };

  assert.equal((await go(readOnly(), answer(`Status: done\nTwelve backups.\n${PROOF}`))).writes[0][2].status, 'done');
  assert.equal((await go(readOnly({ kvLabels: {}, labels: [{ name: 'read-only' }] }), answer('Status: done\nTwelve backups.'))).writes[0][2].status, 'todo');
  assert.equal((await go(readOnly({ status: 'in_review', unblockDescriptor: null }), answer(`Twelve backups.\n\n${parked}`))).writes[0][2].status, 'todo');
  assert.deepEqual((await go(readOnly(), [{ id: 'q', body: PROOF_REQUEST_MARKER, createdAt: ago(1) }])).writes, [], 'asked once only');
  assert.deepEqual((await go(readOnly(), answer('Status: done\nTwelve.'), { estop: true })).writes, []);

  const proved = answer(`Status: done\nTwelve backups.\n${PROOF}`);
  const later = (over) => [...proved, { id: 'z', createdAt: ago(0.5), ...over }];
  for (const [name, issue, comments, extra] of [
    ['waiting for a review', readOnly({ status: 'in_review', unblockDescriptor: null }), answer('[paperclip-wrapper] Waiting for review.')],
    ['asks for a decision', readOnly(), answer('Status: in_review\nPlease decide which copy to keep.')],
    ['done, but asks for a review', readOnly(), answer(`Status: done\nTwelve backups. Please review the result.\n${PROOF}`)],
    ['done, but needs a second review', readOnly(), answer('Status: done\nThis needs an independent review.')],
    ["the agent's own block", readOnly({ unblockDescriptor: { action: 'Needs a reviewer to approve the firewall result.' } }), proved],
    ['a person spoke after it', readOnly(), later({ authorUserId: 'josh', body: 'Leave this one open, I want to read it first.' })],
    ['another agent spoke after it', readOnly(), later({ authorAgentId: 'a2', body: 'Two are missing.' })],
    ['a newer reply says it is not finished', readOnly(), later({ authorAgentId: 'a1', body: 'Two more missing, not finished.' })],
    ['an approval is waiting', readOnly(), proved, { pending: [{ status: 'pending' }] }],
    ['approvals cannot be read', readOnly(), proved, { pending: null }],
  ]) assert.deepEqual((await go(issue, comments, extra)).writes, [], name);
  const newest = await go(readOnly(), later({ authorAgentId: 'a1', body: 'Status: done\nNow thirteen.' }));
  assert.equal(newest.writes[0][2].status, 'todo', 'an older proof does not close a newer reply');

  for (const over of [{ kvLabels: {} }, { title: 'Check the patient list' }, { title: 'Check the emergency stop' }, { title: 'Check readEstop handling' }, { title: 'Check the PHI filter' }, { description: 'estop_active' },
    { description: 'PAPERCLIP_ESTOP_FILE' }, { description: 'List MRNs' }, { description: 'discharge summary' }, { description: 'medication chart' }, { projectId: 'p1' }, { description: 'Is ESTOP clear?' },
    { description: 'Stop-test sheet' }, { title: 'Clinical wording check' }, { description: 'lithium 400 mg' }, { labels: [{ name: 'Clinical' }] },
    { project: { name: 'Clinical library' } }, { visibility: 'private' }, { kvLabels: { read_only: 'true', needs: 'josh' } },
    { kvLabels: { read_only: 'true', revisit: '2099-01-01' } }, { labels: [{ name: 'deferred-until:2099-01-01' }] }, { labels: [{ name: 'deferred' }] },
    { kvLabels: { read_only: 'true', reviewer: 'codex' } }, { executionPolicy: { stages: [{ type: 'approval' }] } }, { reviewPolicy: 'human_only' },
    { assigneeUserId: 'josh' }]) {
    const held = await go(readOnly(over), answer(`Status: done\n${PROOF}`));
    assert.deepEqual(held.writes, [], JSON.stringify(over));
    assert.equal(closesWithoutReviewer(readOnly(over)), false, JSON.stringify(over));
  }
});

test('a read-only answer parked by the wrapper as "no usable result" is asked for proof once, then closes on it', async () => {
  const action = 'Read the last result, then close this task, ask for a review, or say what to do next.';
  const notice = { id: 'n', authorAgentId: 'a1', createdAt: ago(1),
    body: '[paperclip-wrapper] The last run ended without a usable result, so this task is waiting. The job was not run again.' };
  const reply = (body) => ({ id: 'r', authorAgentId: 'a1', createdAt: ago(2), body: `[codex] Run result:\n${body}` });
  const go = async (comments, over = {}, fresh = null) => {
    const h = harness({ fresh, issue: blocked({ title: 'Count the backups', unblockDescriptor: { action }, kvLabels: { read_only: 'true' }, ...over }), comments });
    await h.proof(); h.cleanup();
    return h.writes.map((w) => w[2].status);
  };
  assert.deepEqual(await go([reply('Status: done\nTwelve.'), notice]), ['todo']);
  assert.deepEqual(await go([reply(`Status: done\nTwelve.\n${PROOF}`), notice]), ['done']);
  assert.deepEqual(await go([reply('Status: blocked\nNo access.'), notice]), []);
  assert.deepEqual(await go([notice]), [], 'no finished answer');
  assert.deepEqual(await go([reply('Status: done\nTwelve.'), { ...notice, authorAgentId: 'a2' }]), [], 'another agent wrote last');
  assert.deepEqual(await go([reply(`Status: done\n${PROOF}`), notice], { kvLabels: {} }), [], 'not marked read-only');
  assert.deepEqual(await go([reply(`Status: done\n${PROOF}`), notice], { title: 'Count the patient lists' }), [], 'patient task');
  // The live list gives only projectId; the full task gives the name.
  const done = [reply(`Status: done\n${PROOF}`), notice];
  assert.deepEqual(await go(done, { projectId: 'p1' }, { project: { name: 'Agent Ops' } }), ['done']);
  assert.deepEqual(await go(done, { projectId: 'p1' }, { project: { name: 'Clinical library' } }), [], 'clinical project');
  assert.deepEqual(await go(done, { projectId: 'p1' }), [], 'project unreadable');
});
