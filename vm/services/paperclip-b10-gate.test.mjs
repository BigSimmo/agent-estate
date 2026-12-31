import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGate, formatGate, titleKey, hasProofComment, canaryResult } from './paperclip-b10-gate.mjs';

const NOW = Date.parse('2026-12-20T00:00:00Z');
const H = 3600_000;
const iso = (ms) => new Date(ms).toISOString();
const P_OPS = 'p-ops', P_DEF = 'p-deferred', P_LES = 'p-lessons';
const projects = [{ id: P_OPS, name: 'Agent Ops' }, { id: P_DEF, name: 'Deferred' }, { id: P_LES, name: 'Lessons' }];
const AGENT = 'agent-1';
let n = 0;
const task = (over = {}) => ({ id: `id-${++n}`, identifier: `T-${n}`, title: `Fixture task number ${n}`, status: 'todo',
  projectId: P_OPS, assigneeAgentId: AGENT, createdAt: iso(NOW - 10 * H), updatedAt: iso(NOW - H), ...over });
const canary = (over = {}) => task({ title: 'Fixture stuck canary', status: 'in_progress',
  kvLabels: { b10_gate: 'stuck-canary', b10_stalled_at: iso(NOW - 3 * H) }, ...over });
const rescued = (stalledMs, afterMs, actorType = 'system') => [{ action: 'issue.updated', actorType,
  createdAt: iso(stalledMs + afterMs), details: { changes: { status: { from: 'in_progress', to: 'todo' } } } }];

test('Duet queue waives ownership only for the exact label, not project, proof or duplicates', () => {
  const queue = { assigneeAgentId: null, kvLabels: { for: 'claude-duet' }, title: 'Duplicate queue task' };
  const first = task(queue), second = task({ ...queue, projectId: null });
  const other = task({ assigneeAgentId: null, kvLabels: { for: 'claude-duet-extra' } });
  const done = task({ ...queue, status: 'done', completedAt: iso(NOW - H) });
  const { checks } = evaluateGate({ issues: [first, second, other, done], projects, nowMs: NOW });
  assert.deepEqual(checks.noOwner.ids, [other.identifier]);
  assert.deepEqual(checks.noProject.ids, [second.identifier]);
  assert.deepEqual(checks.doneWithoutProof.ids, [done.identifier]);
  assert.deepEqual(checks.duplicateFamilies.families, [[first.identifier, second.identifier].sort()]);
});

test('clean snapshot passes every check', () => {
  const c = canary();
  const done = task({ status: 'done', completedAt: iso(NOW - 2 * H) });
  const r = evaluateGate({ issues: [task(), task(), done, c], projects, nowMs: NOW,
    commentsByIssue: { [done.id]: [{ body: '[codex] [PROOF] command=node --test exit_code=0' }] },
    canaryActivity: rescued(NOW - 3 * H, 40 * 60_000) });
  assert.equal(r.pass, true, formatGate(r));
  assert.equal(r.checks.stuckCanary.rescuedAfterMin, 40);
});

test('open task without project or owner fails; Deferred may be unowned', () => {
  const a = task({ projectId: null }), b = task({ assigneeAgentId: null }), d = task({ projectId: P_DEF, assigneeAgentId: null });
  const r = evaluateGate({ issues: [a, b, d], projects, nowMs: NOW });
  assert.deepEqual(r.checks.noProject.ids, [a.identifier]);
  assert.deepEqual(r.checks.noOwner.ids, [b.identifier]);
  assert.equal(r.pass, false);
});

test('a person as assignee counts as an owner', () => {
  const r = evaluateGate({ issues: [task({ assigneeAgentId: null, assigneeUserId: 'user-1' })], projects, nowMs: NOW });
  assert.equal(r.checks.noOwner.pass, true);
});

test('recent done without [PROOF] fails; Lessons and old done tasks are exempt', () => {
  const bad = task({ status: 'done', completedAt: iso(NOW - H) });
  const lesson = task({ status: 'done', projectId: P_LES, completedAt: iso(NOW - H) });
  const old = task({ status: 'done', completedAt: iso(NOW - 9 * 24 * H) });
  const midLine = task({ status: 'done', completedAt: iso(NOW - H) });
  const r = evaluateGate({ issues: [bad, lesson, old, midLine], projects, nowMs: NOW,
    commentsByIssue: { [midLine.id]: [{ body: 'closing, see [PROOF] later' }] } });
  assert.deepEqual(r.checks.doneWithoutProof.ids, [bad.identifier, midLine.identifier].sort());
});

test('deleted proof comments do not count', () => {
  assert.equal(hasProofComment([{ body: '[PROOF] PR 12 merged', deletedAt: iso(NOW) }]), false);
  assert.equal(hasProofComment([{ body: 'note\n[PROOF] PR 12 merged abc123' }]), true);
  assert.equal(hasProofComment([{ body: '[PROOF]   ' }]), false);
});

test('duplicate family: two open copies fail, one open plus a cancelled copy passes', () => {
  const a = task({ title: 'Fix the queue timeout (JOSA-1)' }), b = task({ title: '[retry] fix the queue timeout' });
  const c = task({ title: 'Rotate keys weekly' }), d = task({ title: 'Rotate keys weekly', status: 'cancelled' });
  const r = evaluateGate({ issues: [a, b, c, d], projects, nowMs: NOW });
  assert.deepEqual(r.checks.duplicateFamilies.families, [[a.identifier, b.identifier].sort()]);
  assert.equal(titleKey('JOSA-12 Fix: the Queue (copy)'), 'fix the queue');
  assert.notEqual(titleKey('Run phase-1 checks'), titleKey('Run phase-2 checks'));
});

test('canary: missing, pending, late, rescued by a person do not pass', () => {
  assert.equal(evaluateGate({ issues: [task()], projects, nowMs: NOW }).checks.stuckCanary.status, 'missing');
  const fresh = canary({ kvLabels: { b10_gate: 'stuck-canary', b10_stalled_at: iso(NOW - H) } });
  assert.equal(canaryResult(fresh, [], NOW).status, 'pending');
  const c = canary();
  assert.equal(canaryResult(c, rescued(NOW - 3 * H, 150 * 60_000), NOW).status, 'fail');
  assert.equal(canaryResult(c, rescued(NOW - 3 * H, 10 * 60_000, 'user'), NOW).status, 'fail');
  assert.equal(canaryResult(c, rescued(NOW - 3 * H, 10 * 60_000, 'agent'), NOW).status, 'pass');
  const checkout = [{ action: 'issue.checked_out', actorType: 'agent', createdAt: iso(NOW - 2 * H) }];
  assert.equal(canaryResult(c, checkout, NOW).status, 'pass');
  assert.equal(canaryResult(c, [{ action: 'issue.comment_added', actorType: 'agent', createdAt: iso(NOW - 2 * H) }], NOW).status, 'fail');
});

test('canary is not counted in the other checks', () => {
  const c = canary({ assigneeAgentId: null });
  const r = evaluateGate({ issues: [c], projects, nowMs: NOW, canaryActivity: rescued(NOW - 3 * H, 5 * 60_000) });
  assert.equal(r.checks.noOwner.pass, true);
  assert.equal(r.pass, true);
});

test('output names ids only, never titles', () => {
  const secretTitle = 'Fixture private title words';
  const r = evaluateGate({ issues: [task({ title: secretTitle, projectId: null }), task({ title: secretTitle })], projects, nowMs: NOW });
  const out = formatGate(r) + JSON.stringify(r);
  assert.equal(out.includes('private title'), false);
  assert.match(formatGate(r), /^B10 gate FAIL/);
});

test('review fixes: stall event itself is not a rescue; odd change shapes; done canary; id-less projects', () => {
  const c = canary();
  const atStall = [{ action: 'issue.updated', actorType: 'agent', createdAt: c.kvLabels.b10_stalled_at, details: { changes: { status: {} } } }];
  assert.equal(canaryResult(c, atStall, NOW).status, 'fail');
  assert.equal(canaryResult(c, [{ action: 'issue.updated', actorType: 'agent', createdAt: iso(NOW - 2 * H), details: { changes: 'status' } }], NOW).status, 'fail');
  const doneCanary = canary({ status: 'done', completedAt: iso(NOW - H) });
  assert.equal(evaluateGate({ issues: [doneCanary], projects, nowMs: NOW }).checks.doneWithoutProof.pass, true);
  const orphan = task({ projectId: undefined, assigneeAgentId: null });
  const r = evaluateGate({ issues: [orphan], projects: [{ name: 'Deferred' }], nowMs: NOW });
  assert.deepEqual(r.checks.noOwner.ids, [orphan.identifier]);
});

// JOSA-1159: a done task whose latest reported result is a failure must not look proven. Made-up data only.
const OK = '[PROOF] command="node --test" exit_code=0';
const BAD = '[PROOF] command="node --test" exit_code=1';
const at = (hoursAgo, body, over = {}) => ({ body, createdAt: iso(NOW - hoursAgo * H), ...over });
const failedIds = (threads, over = {}) => {
  const done = threads.map(() => task({ status: 'done', completedAt: iso(NOW - H), ...over }));
  const r = evaluateGate({ issues: done, projects, nowMs: NOW,
    commentsByIssue: Object.fromEntries(done.map((d, i) => [d.id, threads[i]])) });
  return { r, flagged: done.map((d) => r.checks.doneFailedResult.ids.includes(d.identifier)) };
};

test('failed final result with a proof marker or nonzero exit is flagged', () => {
  const { r, flagged } = failedIds([
    [at(2, BAD)],
    [at(2, `Status: failed\n${OK}`)],
    [at(2, '[agent] [PROOF] command=check status=failed verified_at=2026-12-19T00:00:00Z')],
    [at(2, 'exit_code=2')],
    [at(2, `${OK}\n[PROOF] command=lint exit_code=1`)],
    [at(2, '[PROOF] command="node --test" exit_code=-1')],
  ]);
  assert.deepEqual(flagged, [true, true, true, true, true, true]);
  assert.equal(r.pass, false);
  assert.match(formatGate(r), /FAIL doneFailedResult 6: T-/);
});

test('earlier success cannot mask a later explicit failure, whatever the list order', () => {
  const { flagged } = failedIds([
    [at(3, OK), at(2, BAD)],
    [at(2, '**Status:** failed. Tests are red.'), at(3, OK)],
    [at(3, OK), at(2, '[agent] Result: FAILED'), at(1, 'Closing this now.')],
  ]);
  assert.deepEqual(flagged, [true, true, true]);
});

test('clean success passes, including one after an earlier failure', () => {
  const { r, flagged } = failedIds([
    [at(2, OK)],
    [at(3, BAD), at(2, OK)],
    [at(2, `${OK}\nStatus: failed checks were all re-run and fixed`)],
    [at(2, '[PROOF] command="tool --exit_code=1" exit_code=0')],
    [at(2, '[PROOF] PR 12 merged abc123')],
  ]);
  assert.deepEqual(flagged, [false, false, false, false, false]);
  assert.equal(r.checks.doneFailedResult.pass, true);
});

test('quoted examples neither flag nor mask', () => {
  const { flagged } = failedIds([
    [at(3, OK), at(2, `Example only:\n\`\`\`\n${BAD}\nStatus: failed\n\`\`\``)],
    [at(3, OK), at(2, `> ${BAD}\n> Status: failed`)],
    [at(3, OK), at(2, `~~~~\n\`\`\`\n${BAD}\n~~~~`)],
    [at(3, BAD), at(2, `\`\`\`\n${OK}\n\`\`\``)],
    [at(3, BAD), at(2, `> ${OK}`)],
  ]);
  assert.deepEqual(flagged, [false, false, false, true, true]);
});

test('deleted comments neither flag nor mask', () => {
  const gone = { deletedAt: iso(NOW) };
  const { flagged } = failedIds([
    [at(3, OK), at(2, BAD, gone)],
    [at(3, BAD), at(2, OK, gone)],
  ]);
  assert.deepEqual(flagged, [false, true]);
});

test('failed-result check keeps missing-proof reporting, its exemptions and ids-only output', () => {
  const none = failedIds([[at(2, 'Fixture private words')], [at(2, 'Status: failed')]]);
  assert.deepEqual(none.flagged, [false, false]);
  assert.equal(none.r.checks.doneWithoutProof.count, 2);
  assert.deepEqual(failedIds([[at(2, BAD)]], { projectId: P_LES }).flagged, [false]);
  assert.deepEqual(failedIds([[at(2, BAD)]], { completedAt: iso(NOW - 9 * 24 * H) }).flagged, [false]);
  const { r } = failedIds([[at(2, `${BAD}\nFixture private words`)]]);
  assert.equal((formatGate(r) + JSON.stringify(r)).includes('private words'), false);
});

test('parked backlog work needs no owner, and a missing test task is reported as not run', () => {
  const parked = task({ status: 'backlog', assigneeAgentId: null });
  const r = evaluateGate({ issues: [task(), parked], projects, nowMs: NOW });
  assert.equal(r.checks.noOwner.pass, true);
  assert.equal(r.checks.stuckCanary.pass, null);
  assert.equal(r.pass, true);
  assert.match(formatGate(r), /^NOT RUN stuckCanary: missing$/m);
  // Parked work still needs a project, and a test task that nobody rescued still fails.
  const bad = evaluateGate({ issues: [task({ status: 'backlog', projectId: null }), canary()], projects, nowMs: NOW });
  assert.equal(bad.checks.noProject.count, 1);
  assert.equal(bad.checks.stuckCanary.pass, false);
});
