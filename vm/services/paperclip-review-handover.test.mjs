import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chooseReviewer, findVerdict, moveLimit, reviewHandoverMode, runReviewHandoverPass, usesReviewHandover } from './paperclip-review-handover.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const T0 = Date.parse('2026-12-23T02:00:00Z'); // 10:00 in Perth
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();
const agent = (name, extra = {}) => ({ id: `id-${name}`, name, status: 'idle', ...extra });
const allAgents = (over = {}) => ['hermes-cloud', 'openclaw-cloud', 'claude-duet', 'codex', 'claude-cli', 'Dot'].map((n) => agent(n, over[n]));
const job = (labels = {}, extra = {}) => ({ id: 'i1', identifier: 'JOSA-1', title: 'Review the change', status: 'todo',
  assigneeAgentId: 'id-hermes-cloud', description: `Check commit ${HEAD}.`,
  kvLabels: { kind: 'review', handover: 'auto', author: 'claude-code', head: HEAD, size: 'small', ...labels }, ...extra });
const run = (status, startMin, extra = {}) => ({ id: 'r1', agentId: 'id-hermes-cloud', status, createdAt: iso(T0 + startMin * MIN),
  startedAt: status === 'queued' ? null : iso(T0 + startMin * MIN), ...extra });
const note = (body, extra = {}) => ({ id: 'c1', authorAgentId: 'id-hermes-cloud', createdAt: iso(T0 + 5 * MIN), body, ...extra });

function board(t, { issue = job(), runs = [], comments = [], agents = allAgents(), leases = [], cancel, onCall, outOfUsage, options: defaultOptions = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const b = { issue, runs, comments, leases, writes: [], state: {}, alerts: [], estop: path.join(dir, 'ESTOP') };
  const ok = (json) => ({ statusCode: 200, json: structuredClone(json) });
  const call = async (method, route, body) => {
    const early = onCall?.(method, route, body, b);
    if (early) return early;
    if (method !== 'GET') b.writes.push([method, route, body]);
    if (route.endsWith('/cancel')) {
      if (cancel) return cancel(b);
      b.runs = b.runs.map((r) => (route.includes(r.id) ? { ...r, status: 'cancelled', finishedAt: iso(b.now) } : r));
      return ok({});
    }
    if (route.endsWith('/runs')) return ok(b.runs);
    if (route.endsWith('/comments')) return ok(b.comments);
    if (route.endsWith('/activity')) return ok(b.activity ?? []);
    if (method === 'PATCH') { const { comment, ...rest } = body; b.issue = { ...b.issue, ...rest }; }
    return ok(b.issue);
  };
  b.sweep = async (min, options = { reviewHandover: 'on', ...defaultOptions }, extra = {}) => {
    b.now = T0 + min * MIN;
    const report = {};
    await runReviewHandoverPass({ report, issues: [structuredClone(b.issue)], call, readLeases: async () => b.leases, dryRun: false, writerKey: 'k',
      estopFile: b.estop, nowMs: b.now, state: b.state, agentsById: new Map(agents.map((a) => [a.id, a])), companyRuns: b.runs,
      atomicReviewWrite: ({ method, route, body }) => call(method, route, body),
      outOfUsage, newEscalations: b.alerts, options, ...extra });
    return report.reviewHandover;
  };
  return b;
}

test('mode is report unless switched on', () => {
  assert.equal(reviewHandoverMode({}, {}), 'report');
  assert.equal(reviewHandoverMode({}, { SWEEPER_REVIEW_HANDOVER: 'ON' }), 'on');
  assert.equal(reviewHandoverMode({}, { SWEEPER_REVIEW_HANDOVER: 'off' }), 'off');
  assert.equal(reviewHandoverMode({}, { SWEEPER_REVIEW_HANDOVER: 'typo' }), 'report');
});

test('a review nobody starts moves once at 30 minutes, then is reported, never moved again', async (t) => {
  const b = board(t);
  assert.deepEqual((await b.sweep(0)).onTime, ['JOSA-1']);
  assert.deepEqual((await b.sweep(29)).onTime, ['JOSA-1']);
  assert.deepEqual((await b.sweep(30)).moved, [{ id: 'JOSA-1', from: 'hermes-cloud', to: 'openclaw-cloud', due: 'not_started' }]);
  assert.equal(b.issue.assigneeAgentId, 'id-openclaw-cloud');
  assert.equal(b.issue.kvLabels.handovers, '1');
  assert.deepEqual((await b.sweep(55)).onTime, ['JOSA-1']);
  assert.equal((await b.sweep(61)).stuck[0].reason, 'already_moved_once');
  assert.equal(b.issue.assigneeAgentId, 'id-openclaw-cloud');
  assert.equal(b.issue.kvLabels.handover, 'stuck');
  await b.sweep(90);
  assert.equal(b.alerts.length, 1);
});

test('a queued run is not proof of a start; it is cancelled before the move', async (t) => {
  const b = board(t, { runs: [run('queued', 0)] });
  await b.sweep(0);
  assert.equal((await b.sweep(31)).moved.length, 1);
  assert.deepEqual(b.writes.map(([m, r]) => `${m} ${r}`), ['POST /api/heartbeat-runs/r1/cancel', 'PATCH /api/issues/i1', 'PATCH /api/issues/i1']);
  assert.deepEqual(b.writes.slice(1).map(([, , w]) => w.assigneeAgentId), [null, 'id-openclaw-cloud'], 'taken off the old reviewer before anyone else gets it');
});

test('a working reviewer keeps the job until its time limit, counted across continued runs', async (t) => {
  const b = board(t, { runs: [run('running', 30, { id: 'r2' }), run('succeeded', 1, { finishedAt: iso(T0 + 29 * MIN) })] });
  await b.sweep(0);
  assert.deepEqual((await b.sweep(45)).onTime, ['JOSA-1']);
  assert.equal((await b.sweep(46)).moved[0].due, 'out_of_time');
});

test('a run that ends without a verdict moves after a short grace', async (t) => {
  const b = board(t, { runs: [run('succeeded', 1, { finishedAt: iso(T0 + 6 * MIN) })] });
  await b.sweep(0);
  assert.equal((await b.sweep(15)).onTime.length, 1);
  assert.equal((await b.sweep(16)).moved[0].due, 'ended_without_verdict');
});

test('an unavailable or out-of-credit reviewer is replaced at once', async (t) => {
  const down = board(t, { agents: allAgents({ 'hermes-cloud': { status: 'error' } }) });
  assert.equal((await down.sweep(0)).moved[0].due, 'reviewer_unavailable');
  const broke = board(t, { outOfUsage: (a) => a.name === 'hermes-cloud' });
  assert.equal((await broke.sweep(0)).moved[0].to, 'openclaw-cloud');
});

test('nobody is assigned while the old run, its worker or its lock may still be active', async (t) => {
  const noEnd = board(t, { runs: [run('running', 0)], cancel: () => ({ statusCode: 200, json: {} }) });
  await noEnd.sweep(0);
  assert.equal((await noEnd.sweep(50)).held[0].reason, 'old_run_not_ended');
  const leased = board(t, { runs: [run('running', 0)], leases: [{ issueId: 'i1' }] });
  await leased.sweep(0);
  assert.equal((await leased.sweep(50)).held[0].reason, 'old_worker_still_attached');
  assert.equal((await leased.sweep(110)).held.length, 1);
  await leased.sweep(115);
  assert.equal(leased.alerts.length, 1);
  leased.leases = null;
  assert.equal((await leased.sweep(120)).held[0].reason, 'lease_state_unavailable');
  leased.leases = [];
  assert.equal((await leased.sweep(125)).moved.length, 1);
  const refused = board(t, { runs: [run('running', 0)], cancel: () => ({ statusCode: 409 }) });
  await refused.sweep(0);
  assert.equal((await refused.sweep(50)).failures[0].reason, 'HTTP 409');
  for (const b of [noEnd, refused]) assert.equal(b.issue.assigneeAgentId, 'id-hermes-cloud');
});

test('a verdict arriving while the old run is being stopped is kept and nothing moves', async (t) => {
  const b = board(t, { runs: [run('running', 0)], cancel: (x) => {
    x.runs = [run('cancelled', 0, { finishedAt: iso(x.now) })];
    x.comments = [note(`VERDICT ${HEAD}: APPROVE`)];
    return { statusCode: 200, json: {} };
  } });
  await b.sweep(0);
  assert.equal((await b.sweep(50)).held[0].reason, 'verdict_arrived');
  assert.deepEqual((await b.sweep(55)).verdicts, [{ id: 'JOSA-1', verdict: 'approve', by: 'hermes-cloud' }]);
  assert.equal(b.issue.status, 'done');
  assert.equal(b.issue.kvLabels.verdict_head, HEAD);
});

test('a verdict waits for the reviewer to finish, and is still recorded after a restart or when stuck', async (t) => {
  const b = board(t, { issue: job({ handover: 'stuck', handovers: '1' }), comments: [note(`[hermes-cloud] REVIEW: CHANGES ${HEAD}\nreasons`)], runs: [run('running', 0)] });
  assert.equal((await b.sweep(10)).held[0].reason, 'verdict_given_run_finishing');
  b.runs = [run('succeeded', 0, { finishedAt: iso(T0 + 11 * MIN) })];
  b.state = {};
  assert.equal((await b.sweep(500)).verdicts[0].verdict, 'changes');
});

test('only the assigned reviewer counts, on the exact commit, at the start of a line', () => {
  const find = (c, over = {}) => findVerdict([c], { reviewerId: 'id-hermes-cloud', head: HEAD, ...over });
  assert.equal(find(note(`VERDICT ${HEAD}: APPROVE`)).verdict, 'approve');
  assert.equal(find(note(`VERDICT ${HEAD}: APPROVE\nVERDICT ${HEAD}: CHANGES`)).verdict, 'changes');
  for (const c of [note(`VERDICT ${OLD}: APPROVE`), note(`> VERDICT ${HEAD}: APPROVE`), note(`VERDICT ${HEAD}: APPROVE if tests pass`),
    note(`VERDICT ${HEAD}: APPROVE`, { authorAgentId: 'id-codex' }), note(`VERDICT ${HEAD}: APPROVE`, { authorAgentId: null, authorUserId: 'u' }),
    note(`VERDICT ${HEAD}: APPROVE`, { deletedAt: iso(T0) })]) assert.equal(find(c), null, c.body);
});

test('a late verdict from the replaced reviewer is ignored', async (t) => {
  const b = board(t);
  await b.sweep(0);
  await b.sweep(30);
  b.comments = [note(`VERDICT ${HEAD}: APPROVE`, { createdAt: iso(T0 + 32 * MIN) })];
  assert.deepEqual((await b.sweep(35)).onTime, ['JOSA-1']);
  b.comments.push(note(`VERDICT ${HEAD}: CHANGES`, { id: 'c2', authorAgentId: 'id-openclaw-cloud', createdAt: iso(T0 + 36 * MIN) }));
  assert.equal((await b.sweep(40)).verdicts[0].verdict, 'changes');
});

test('a late objection during closure leaves the assignment open', async t => {
  let reads = 0;
  const b = board(t, { comments: [note(`VERDICT ${HEAD}: APPROVE`)], onCall(method, route, body, board) {
    if (route.endsWith('/comments') && ++reads === 2) board.comments.push(note(`VERDICT ${HEAD}: CHANGES`, { id: 'late' }));
  } });
  assert.equal((await b.sweep(10)).held[0].reason, 'verdict_changed');
  assert.deepEqual(b.writes, []);
  assert.equal((await b.sweep(11)).verdicts[0].verdict, 'changes');
  assert.match(b.writes[0][2].comment, /comment late/);
});

test('closure waits for a known clear lease and no issue lock', async t => {
  for (const [extra, leases, reason] of [[{}, null, 'lease_state_unavailable'],
    [{}, [{ issueId: 'i1' }], 'old_worker_still_attached'], [{ executionRunId: 'r1' }, [], 'still_locked']]) {
    const b = board(t, { issue: job({}, extra), leases, comments: [note(`VERDICT ${HEAD}: APPROVE`)] });
    assert.equal((await b.sweep(10)).held[0].reason, reason);
    assert.deepEqual(b.writes, []);
  }
});

test('report identifies held targeted fix checks without replaying a saved message', async t => {
  const b = board(t, { issue: job({}, { title: 'Final targeted review of the fix', kvLabels: {},
    executionBlocker: { savedMessageCount: 1 } }) });
  assert.equal((await b.sweep(120, { reviewHandover: 'report' })).held[0].reason, 'recovery_pending');
  assert.deepEqual(b.writes, []);
});

test('a late fault from the replaced reviewer on the same commit still blocks an approval', async (t) => {
  const b = board(t);
  await b.sweep(0);
  await b.sweep(30);
  b.comments = [note(`VERDICT ${HEAD}: CHANGES`, { createdAt: iso(T0 + 32 * MIN) }),
    note(`VERDICT ${HEAD}: APPROVE`, { id: 'c2', authorAgentId: 'id-openclaw-cloud', createdAt: iso(T0 + 36 * MIN) })];
  assert.equal((await b.sweep(40)).verdicts[0].verdict, 'changes');
  assert.equal(b.issue.kvLabels.verdict, 'changes');
  assert.match(b.writes.at(-1)[2].comment, /by hermes-cloud \(comment c1\)/);
  assert.doesNotMatch(b.writes.at(-1)[2].comment, /comment c2/);
});

test('a reviewer that says it cannot review is replaced at once', async (t) => {
  const b = board(t, { runs: [run('succeeded', 1, { finishedAt: iso(T0 + 4 * MIN) })], comments: [note('CANNOT-REVIEW: the file will not open')] });
  assert.equal((await b.sweep(6)).moved[0].due, 'cannot_review');
});

test('when nobody else is available the job stays put, its run is left alone, and it is reported once', async (t) => {
  const spare = agent('openclaw-cloud', { status: 'paused' });
  const b = board(t, { runs: [run('running', 0)], agents: [agent('hermes-cloud'), spare] });
  await b.sweep(0);
  assert.equal((await b.sweep(50)).held[0].reason, 'no_reviewer_available');
  assert.deepEqual(b.writes, []);
  assert.equal(b.issue.assigneeAgentId, 'id-hermes-cloud');
  await b.sweep(55);
  assert.equal(b.alerts.length, 1);
  spare.status = 'idle';
  assert.equal((await b.sweep(60)).moved[0].to, spare.name);
});

test('jobs limited to one agent or mentioning private material never move or get cancelled', async (t) => {
  for (const issue of [job({ only: 'codex' }), job({ private: 'true' }), job({}, { description: `Private code on the PC. ${HEAD}` }),
    job({}, { description: `Uses patient data. ${HEAD}` })]) {
    const b = board(t, { issue, runs: [run('running', 0)] });
    await b.sweep(0);
    const out = await b.sweep(60);
    assert.equal(out.moved.length, 0);
    assert.equal(out.stuck.length, 1);
    assert.equal(b.writes.some(([m]) => m === 'POST'), false);
    assert.equal(b.issue.assigneeAgentId, 'id-hermes-cloud');
  }
  assert.equal(moveLimit(job()), null);
  assert.equal(moveLimit(job({}, { title: 'Review the patient filter' })), null);
});

test('incomplete or out-of-date requests are held, with no writes', async (t) => {
  for (const [issue, reason] of [[job({ head: 'abc' }), 'head_missing'], [job({ head: OLD }), 'text_out_of_date'], [job({ author: '' }), 'author_unknown'],
    [job({ kind: 'build' }), 'not_marked_review'], [job({ round: '3' }), 'round_limit'], [job({ needs: 'josh' }), 'owner_only'],
    [job({ handovers: 'x' }), 'bad_counter'], [job({ author: 'hermes-cloud' }), 'reviewer_is_author']]) {
    const b = board(t, { issue });
    await b.sweep(0);
    assert.equal((await b.sweep(90)).held[0].reason, reason);
    assert.deepEqual(b.writes, []);
  }
});

test('a review kept for a person is never given to an agent', async (t) => {
  const person = { stages: [{ type: 'review', participants: [{ type: 'user', userId: 'u1' }] }] };
  for (const extra of [{ reviewPolicy: 'human_only' }, { reviewPolicy: { mode: 'human_only' } }, { executionPolicy: person }]) {
    for (const assigneeAgentId of [null, 'id-hermes-cloud']) {
      const b = board(t, { issue: job({}, { assigneeAgentId, ...extra }) });
      await b.sweep(0);
      assert.equal((await b.sweep(90)).held[0].reason, 'owner_only');
      assert.deepEqual(b.writes, []);
    }
  }
  const b = board(t, { issue: job({ reviewPolicy: 'human_only' }, { assigneeAgentId: null }) });
  assert.equal((await b.sweep(0)).held[0].reason, 'owner_only');
});

test('a new commit restarts the clock and voids the old run as proof', async (t) => {
  const b = board(t, { runs: [run('running', 0)] });
  await b.sweep(0);
  b.issue = job({ head: OLD }, { description: `Check ${OLD}` });
  assert.equal((await b.sweep(44)).onTime.length, 1);
  assert.equal((await b.sweep(60)).onTime.length, 1);
  assert.equal((await b.sweep(74)).moved[0].due, 'not_started');
});

test('an unassigned job gets the first available reviewer', async (t) => {
  const b = board(t, { issue: job({}, { assigneeAgentId: null }) });
  assert.deepEqual((await b.sweep(0)).assigned, [{ id: 'JOSA-1', to: 'hermes-cloud' }]);
  assert.equal(b.issue.assigneeAgentId, 'id-hermes-cloud');
});

test('reviewer choice: author excluded, PC and small-only agents need a label, Duet only by day', () => {
  const pick = (labels, over = {}) => chooseReviewer({ issue: job(labels), agentsByName: new Map(allAgents(over.agents).map((a) => [a.name.toLowerCase(), a])),
    outOfUsage: () => false, liveRuns: over.live ?? new Map(), nowMs: over.nowMs ?? T0, notId: over.notId })?.name ?? null;
  assert.equal(pick({ author: 'hermes-cloud' }), 'openclaw-cloud');
  assert.equal(pick({ author: 'hermes-cloud', size: '' }), 'claude-duet');
  assert.equal(pick({ author: 'hermes-cloud', size: '' }, { nowMs: T0 + 12 * 60 * MIN }), null,
    'no eligible reviewer at night, even with an idle unlisted agent');
  assert.equal(pick({}, { live: new Map(allAgents().map(a => [a.id, 2])) }), null);
  assert.equal(pick({ author: 'hermes-cloud', size: '', pc: 'ok' }, { nowMs: T0 + 12 * 60 * MIN }), 'codex');
  assert.equal(chooseReviewer({
    issue: job({ author: 'hermes-cloud', size: '', pc: '' }),
    agentsByName: new Map([['codex', agent('codex')]]),
    outOfUsage: () => false, liveRuns: new Map(), nowMs: T0 + 12 * 60 * MIN,
  }), null, 'fallback still needs pc=ok for Codex');
  assert.equal(pick({}, { live: new Map([['id-hermes-cloud', 1]]) }), 'openclaw-cloud');
});

test('hold a mixed template even with the correct commit in the instructions', async (t) => {
  const b = board(t, { issue: job({}, { description: `Check ${HEAD}.\nREVIEW: APPROVE ${OLD}` }) });
  assert.equal((await b.sweep(120)).held[0].reason, 'text_out_of_date');
  assert.deepEqual(b.writes, []);
});

test('do not close unresolved recovery or monitored dispatches', async (t) => {
  for (const state of [{ executionBlocker: { savedMessageCount: 1 } }, { activeRecoveryAction: { id: 'a' } },
    { executionState: { monitor: { status: 'triggered', clearedAt: null, attemptCount: 19 } } }]) {
    for (const labels of [{}, { handover: '' }]) {
      const b = board(t, { issue: job(labels, state), comments: [note(`VERDICT ${HEAD}: APPROVE`)] });
      assert.equal((await b.sweep(120)).held[0].reason, 'recovery_pending');
      assert.deepEqual(b.writes, []);
    }
  }
});

test('a new recovery hold on an unassigned issue prevents cancellation before assignment', async (t) => {
  const b = board(t, { issue: job({}, { assigneeAgentId: null }), runs: [run('running', 0)],
    onCall(method, route, body, board) {
      if (method === 'GET' && route.endsWith('/i1')) return { statusCode: 200, json: { ...board.issue, executionBlocker: {} } };
    } });
  assert.equal((await b.sweep(120)).held[0].reason, 'changed');
  assert.deepEqual(b.writes, []);
});

test('conflicting title, abbreviated verdict and named review stages stop dispatch', async t => {
  for (const extra of [{ title: 'Review ' + OLD }, { description: `Check ${HEAD}\nREVIEW: APPROVE aaaaaaa` },
    { executionPolicy: { stages: [{ type: 'review', participants: [{ type: 'agent', agentId: 'id-codex' }] }] } }]) {
    const b = board(t, { issue: job({}, { assigneeAgentId: null, ...extra }) });
    assert.equal((await b.sweep(0)).held.length, 1);
    assert.deepEqual(b.writes, []);
  }
});

test('CHANGES survives later approval and reopening on the same commit', () => {
  const objection = note(`VERDICT ${HEAD}: CHANGES`);
  const approval = note(`VERDICT ${HEAD}: APPROVE`, { createdAt: iso(T0 + 8 * MIN) });
  for (const rows of [[objection, approval], [approval, objection]]) {
    assert.equal(findVerdict(rows, { reviewerId: objection.authorAgentId, head: HEAD, since: T0 + 7 * MIN }).verdict, 'changes');
  }
});

test('write conflicts never retry as ordinary requests', async t => {
  for (const setup of [{ issue: job({}, { assigneeAgentId: null }) }, { comments: [note(`VERDICT ${HEAD}: APPROVE`)] },
    { runs: [run('running', 0)] }, {}]) {
    const b = board(t, setup);
    const atomicReviewWrite = ({ expected }) => {
      assert.equal(expected.id, b.issue.id);
      return { statusCode: 409 };
    };
    await b.sweep(0, undefined, { atomicReviewWrite });
    const result = await b.sweep(120, undefined, { atomicReviewWrite });
    assert.equal(result.failures[0].reason, 'HTTP 409');
    assert.deepEqual(b.writes, []);
  }
});

test('reject conflicting abbreviated commit links on labelled and plain reviews', async t => {
  for (const kvLabels of [job().kvLabels, {}]) {
    for (const hash of [HEAD, OLD]) {
      const issue = job({}, { kvLabels, description: `Check ${HEAD}. https://github.com/example/repo/commit/${hash.slice(0, 8)}?diff=1` });
      const b = board(t, { issue });
      const report = await b.sweep(0, { reviewHandover: 'report' });
      assert.equal(report.held.some(h => h.reason === 'text_out_of_date'), hash === OLD);
    }
  }
});

test('report reserves the last slot and shares one cap across assignments and moves', async t => {
  const jobs = Array.from({ length: 5 }, (_, i) => job({ pc: 'ok' }, {
    id: 'i' + i, identifier: 'JOSA-' + i, assigneeAgentId: i ? 'id-hermes-cloud' : null,
  }));
  const b = board(t, { outOfUsage: a => a.name === 'hermes-cloud' });
  const report = await b.sweep(0, { reviewHandover: 'report' }, { issues: jobs });
  assert.equal(report.assigned.length, 1);
  assert.equal(report.moved.length, 2);
  assert.equal(report.held.filter(h => h.reason === 'sweep_limit').length, 2);
  const narrow = board(t, { agents: [agent('hermes-cloud'), agent('openclaw-cloud')],
    outOfUsage: a => a.name === 'hermes-cloud' });
  const scarce = await narrow.sweep(0, { reviewHandover: 'report' }, {
    issues: jobs.slice(1), companyRuns: [run('running', 0, { agentId: 'id-openclaw-cloud' })],
  });
  assert.equal(scarce.moved.length, 1);
  assert.equal(scarce.held.filter(h => h.reason === 'no_reviewer_available').length, 3);
  assert.deepEqual([...b.writes, ...narrow.writes], []);
});

test('report mode and dry runs change nothing', async (t) => {
  const b = board(t);
  await b.sweep(0, {});
  assert.equal((await b.sweep(35, {})).moved.length, 1);
  assert.equal((await b.sweep(35, { reviewHandover: 'on' }, { dryRun: true })).moved.length, 1);
  assert.deepEqual(b.writes, []);
  assert.deepEqual(b.alerts, []);
});

test('the emergency stop, a missing feed or a change mid-way blocks every write', async (t) => {
  const b = board(t);
  await b.sweep(0);
  fs.writeFileSync(b.estop, JSON.stringify({ active: true }));
  assert.equal((await b.sweep(35)).failures[0].reason, 'estop_active');
  assert.deepEqual(b.writes, []);
  const feed = board(t);
  assert.equal((await feed.sweep(25, { reviewHandover: 'on' }, { companyRuns: null })).failures.length, 1);
  const partial = board(t, { onCall: (m, r) => (r.endsWith('/comments') ? { statusCode: 200, json: { comments: [], hasMore: true } } : null) });
  await partial.sweep(0);
  assert.equal((await partial.sweep(35)).failures[0].reason, 'comments_unavailable');
  const raced = board(t, { onCall: (m, r, body, x) => { if (m === 'GET' && r.endsWith('/runs')) x.issue = { ...x.issue, assigneeAgentId: 'id-codex' }; } });
  await raced.sweep(0);
  raced.issue = job();
  assert.equal((await raced.sweep(35)).held[0].reason, 'changed');
  assert.deepEqual(raced.writes, []);
});

test('review jobs that did not opt in are listed, not touched', async (t) => {
  const b = board(t, { issue: job({ handover: '' }) });
  assert.deepEqual((await b.sweep(500)).notEnrolled, ['JOSA-1']);
  assert.deepEqual(b.writes, []);
  assert.equal(usesReviewHandover(b.issue), false);
});

const HEAD2 = 'b'.repeat(40);
const plain = (extra = {}) => job({ handover: undefined, kind: undefined, author: undefined, head: undefined },
  { description: `Please review commit ${HEAD} of the example repository.`, ...extra });

test('a review task without the labels closes on its own reviewer\'s verdict for the commit it names', async (t) => {
  const b = board(t, { issue: plain(), comments: [note(`REVIEW: APPROVE ${HEAD}`)] });
  assert.deepEqual((await b.sweep(10, {})).verdicts.map((v) => v.verdict), ['approve']);
  assert.deepEqual(b.writes, [], 'report mode writes nothing');
  await b.sweep(10);
  assert.equal(b.issue.status, 'done');
  assert.equal(b.issue.kvLabels.verdict_head, HEAD);
  assert.match(b.writes.at(-1)[2].comment, /^\[PROOF\]/m);
  // Reopened on the same commit: that verdict has been used.
  b.issue.status = 'todo';
  assert.deepEqual((await b.sweep(20)).held, [{ id: 'JOSA-1', reason: 'verdict_already_recorded' }]);
  assert.equal(b.writes.length, 1);
});

test('without the labels, nothing closes on a loose, foreign or ambiguous verdict', async (t) => {
  for (const [issue, comments, reason] of [
    [plain(), [note(`> REVIEW: APPROVE ${HEAD}`)]],
    [plain(), [note(`I say REVIEW: APPROVE ${HEAD}`)]],
    [plain(), [note(`REVIEW: APPROVE ${HEAD2}`)]],
    [plain(), [note(`REVIEW: APPROVE ${HEAD}`, { authorAgentId: 'id-codex' })]],
    [plain({ title: 'Fix the review comments' }), [note(`REVIEW: APPROVE ${HEAD}`)]],
    [plain({ description: 'Review the change' }), [note(`REVIEW: APPROVE ${HEAD}`)]],
    [plain({ description: `Review ${HEAD}, not ${HEAD2}` }), [note(`REVIEW: APPROVE ${HEAD}`)], 'several_commits_named'],
    [plain({ createdByAgentId: 'id-hermes-cloud' }), [note(`REVIEW: APPROVE ${HEAD}`)], 'reviewer_is_author'],
    [plain({ description: `AUTHOR-AGENT: hermes-cloud\nReview ${HEAD}` }), [note(`REVIEW: APPROVE ${HEAD}`)], 'reviewer_is_author'],
    [plain({ executionPolicy: { stages: [{ type: 'review', participants: [{ type: 'agent', agentId: 'id-codex' }] }] } }), [note(`REVIEW: APPROVE ${HEAD}`)], 'review_stage_decides'],
    [plain({ executionRunId: 'r1' }), [note(`REVIEW: APPROVE ${HEAD}`)], 'still_locked'],
    [plain({ visibility: 'private' }), [note(`REVIEW: APPROVE ${HEAD}`)], 'private'],
    [plain({ kvLabels: { 'tracking-only': 'true' } }), [note(`REVIEW: APPROVE ${HEAD}`)], 'tracking_only'],
    [plain({ kvLabels: { revisit: '2099-01-01' } }), [note(`REVIEW: APPROVE ${HEAD}`)], 'parked_until_later'],
  ]) {
    const b = board(t, { issue, comments });
    const out = await b.sweep(10);
    assert.deepEqual(b.writes, []);
    assert.deepEqual(out.held.map((h) => h.reason), reason ? [reason] : []);
  }
  const busy = board(t, { issue: plain(), comments: [note(`REVIEW: APPROVE ${HEAD}`)], runs: [run('running', 1)] });
  assert.equal((await busy.sweep(10)).held[0].reason, 'verdict_given_run_finishing');
  const stopped = board(t, { issue: plain(), comments: [note(`REVIEW: APPROVE ${HEAD}`)] });
  fs.writeFileSync(stopped.estop, '{}');
  assert.equal((await stopped.sweep(10)).failures[0].reason, 'estop_active');
  assert.deepEqual([...busy.writes, ...stopped.writes], []);
});

test("a verdict never closes a clinical task or one of Josh's when allowAgentTaskOps=false", async (t) => {
  for (const mark of [{ title: 'Review the clinical wording' }, { labels: ['clinical'] }, { project: { name: 'Clinical library' } }]) {
    for (const issue of [job({}, mark), plain(mark)]) {
      const b = board(t, { issue, comments: [note(`REVIEW: APPROVE ${HEAD}`)], options: { allowAgentTaskOps: false } });
      const out = await b.sweep(10);
      assert.deepEqual(out.held, [{ id: 'JOSA-1', reason: 'josh_or_clinical' }]);
      assert.deepEqual([out.verdicts, b.writes], [[], []]);
    }
  }
  // Marked between the list and the write.
  const late = board(t, { comments: [note(`REVIEW: APPROVE ${HEAD}`)], options: { allowAgentTaskOps: false },
    onCall: (m, r, body, b) => (m === 'GET' && r.endsWith('/i1') ? { statusCode: 200, json: { ...b.issue, labels: ['clinical'] } } : null) });
  assert.equal((await late.sweep(10)).held[0].reason, 'josh_or_clinical');
  assert.deepEqual(late.writes, []);
});

/** Starts a retry by the old reviewer at the moment the job is taken off it, after every earlier check has passed. */
const retryAtPark = (status = 'running') => (m, r, body, x) => {
  if (m === 'PATCH' && body.assigneeAgentId === null) x.runs = [...x.runs, run(status, 31, { id: 'r9' })];
};

test('a retry that starts as the job is taken over is stopped before the replacement is assigned', async (t) => {
  const b = board(t, { onCall: retryAtPark('queued') });
  await b.sweep(0);
  assert.equal((await b.sweep(31)).moved.length, 1);
  assert.deepEqual(b.writes.map(([m, , w]) => (m === 'POST' ? 'cancel' : w.assigneeAgentId)), [null, 'cancel', 'id-openclaw-cloud']);
  assert.equal(b.runs.every((r) => r.status === 'cancelled'), true);
});

test('if that retry will not stop, nobody is assigned; a later sweep finishes the move, and an hour of waiting is reported once', async (t) => {
  const b = board(t, { onCall: retryAtPark(), cancel: () => ({ statusCode: 200, json: {} }) });
  await b.sweep(0);
  assert.equal((await b.sweep(31)).held[0].reason, 'old_run_not_ended');
  assert.equal(b.issue.assigneeAgentId, null);
  assert.equal(b.issue.kvLabels.handovers, '1');
  assert.equal((await b.sweep(60)).held.length, 1);
  assert.equal(b.alerts.length, 0);
  await b.sweep(91);
  await b.sweep(96);
  assert.equal(b.alerts.length, 1);
  b.runs = [];
  b.leases = [{ issueId: 'i1' }];
  assert.equal((await b.sweep(98)).held[0].reason, 'old_worker_still_attached');
  b.leases = [];
  b.state = {}; // even after the sweeper loses its memory
  assert.deepEqual((await b.sweep(100)).moved.map((m) => [m.from, m.to]), [['hermes-cloud', 'openclaw-cloud']], 'never back to the first reviewer');
});

test('a run of the old reviewer that appears as the replacement is assigned is stopped at once', async (t) => {
  const b = board(t, { onCall: (m, r, body, x) => { if (m === 'PATCH' && body.assigneeAgentId === 'id-openclaw-cloud') x.runs = [run('running', 31)]; } });
  await b.sweep(0);
  await b.sweep(31);
  assert.equal(b.runs[0].status, 'cancelled');
});

test('a fault from the replaced reviewer is recorded even if the replacement never answers', async (t) => {
  const fault = note(`VERDICT ${HEAD}: CHANGES`, { createdAt: iso(T0 + 32 * MIN) });
  const idle = board(t);
  await idle.sweep(0);
  await idle.sweep(30);
  idle.comments = [fault];
  assert.deepEqual((await idle.sweep(35)).verdicts, [{ id: 'JOSA-1', verdict: 'changes', by: 'hermes-cloud' }]);
  assert.equal(idle.issue.status, 'done');

  const busy = board(t);
  await busy.sweep(0);
  await busy.sweep(30);
  busy.comments = [fault];
  busy.runs = [run('running', 33, { id: 'r2', agentId: 'id-openclaw-cloud' })];
  assert.equal((await busy.sweep(40)).verdicts.length, 0, 'a working replacement may finish');
  assert.equal((await busy.sweep(63)).held[0].reason, 'verdict_given_run_finishing');
  busy.runs[0].status = 'succeeded';
  assert.equal((await busy.sweep(64)).verdicts[0].by, 'hermes-cloud');

  const early = board(t, { onCall: (m, r, body, x) => { if (m === 'PATCH' && body.assigneeAgentId === null) x.comments = [note(`VERDICT ${HEAD}: CHANGES`)]; } });
  await early.sweep(0);
  assert.equal((await early.sweep(30)).verdicts[0].verdict, 'changes', 'a fault that lands during the move closes it');
  assert.equal(early.issue.assigneeAgentId, null);
});

test('a fault found by the replaced reviewer is recorded even when nobody is free to take the job', async (t) => {
  const agents = [agent('hermes-cloud'), agent('openclaw-cloud')];
  const b = board(t, { agents, onCall: (m, r, body) => (m === 'PATCH' && body.assigneeAgentId === 'id-openclaw-cloud' ? { statusCode: 500 } : null) });
  await b.sweep(0);
  await b.sweep(30);
  assert.equal(b.issue.assigneeAgentId, null);
  agents[1].status = 'paused';
  assert.equal((await b.sweep(35)).held[0].reason, 'no_reviewer_available');
  b.comments = [note(`VERDICT ${HEAD}: CHANGES`, { createdAt: iso(T0 + 36 * MIN) })];
  assert.equal((await b.sweep(40)).verdicts[0].verdict, 'changes');
  assert.equal(b.issue.status, 'done');
});

test('a run of the replaced reviewer that would not stop is tried again on the next sweep, without holding up the new one', async (t) => {
  let refuse = true;
  const b = board(t, { onCall: (m, r, body, x) => {
    if (m === 'PATCH' && body.assigneeAgentId === 'id-openclaw-cloud') x.runs = [run('running', 31)];
    return refuse && r.endsWith('/cancel') ? { statusCode: 409 } : null;
  } });
  await b.sweep(0);
  assert.equal((await b.sweep(31)).failures[0].reason, 'HTTP 409');
  assert.equal(b.issue.assigneeAgentId, 'id-openclaw-cloud');
  const next = await b.sweep(36);
  assert.equal(next.failures[0].reason, 'earlier_run_not_stopped');
  assert.deepEqual(next.onTime, ['JOSA-1']);
  refuse = false;
  await b.sweep(41);
  assert.equal(b.runs[0].status, 'cancelled');
});

test('a verdict never closes a task an agent took from Josh, or one whose project cannot be read', async (t) => {
  const comments = [note(`VERDICT ${HEAD}: APPROVE`)];
  const taken = [{ action: 'issue.updated', actorType: 'agent', createdAt: iso(T0 - MIN),
    details: { changes: { assigneeUserId: { from: 'josh', to: null }, assigneeAgentId: { from: null, to: 'id-hermes-cloud' } } } }];
  const ordinary = board(t, { comments, runs: [run('succeeded', 1)] });
  assert.equal((await ordinary.sweep(10)).verdicts.length, 1);
  for (const [extra, activity, reason] of [[{}, taken, 'josh_or_clinical'], [{ projectId: 'p' }, [], 'project_unavailable']]) {
    const b = board(t, { issue: job({}, extra), comments, runs: [run('succeeded', 1)], options: { allowAgentTaskOps: false } });
    b.activity = activity;
    assert.equal((await b.sweep(10)).held[0].reason, reason);
    assert.equal(b.issue.status, 'todo');
  }
});

test('default allowAgentTaskOps holds clinical tasks while closing non-clinical Josh-assigned review handovers', async (t) => {
  const clinical = board(t, { issue: job({}, { title: 'Review the clinical wording', labels: ['clinical'] }), comments: [note(`REVIEW: APPROVE ${HEAD}`)] });
  const clinOut = await clinical.sweep(10);
  assert.deepEqual(clinOut.held.map((h) => h.reason), ['josh_or_clinical']);
  assert.notEqual(clinical.issue.status, 'done');

  const routine = board(t, { issue: job({}, { title: 'Review non-clinical ops docs', createdByUserId: 'josh', createdByAgentId: null }), comments: [note(`REVIEW: APPROVE ${HEAD}`)] });
  const routOut = await routine.sweep(10);
  assert.deepEqual(routOut.held, []);
  assert.equal(routOut.verdicts.length, 1);
  assert.equal(routine.issue.status, 'done');
});
