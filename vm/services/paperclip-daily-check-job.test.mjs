import assert from 'node:assert/strict';
import test from 'node:test';
import { ESTOP, fakeBoard, perth, seat, sweep } from './paperclip-pass-fixture.mjs';
import { brokenLink, nextAgent, runDailyCheckJobPass, turnList } from './paperclip-daily-check-job.mjs';

// Synthetic data only.
const NOW = perth('2026-12-15T09:30');
const MIN = 60_000;
const crew = (at) => ['hermes-cloud', 'codex', 'claude-cli', 'antigravity', 'hermes-local'].map((n) => seat(n, at));
const setup = (rows = []) => ({ board: fakeBoard(rows), state: {}, newEscalations: [] });
const go = (s, minutes = 0, over = {}) => {
  const nowMs = NOW + minutes * MIN;
  return sweep(runDailyCheckJobPass, s.board, { nowMs, state: s.state, newEscalations: s.newEscalations, agents: crew(nowMs), ...over,
    options: { dailyCheckJob: 'on', agentOpsProjectId: 'ops', ...over.options } }).then((r) => r.dailyCheckJob);
};
const run = (extra = {}) => ({ id: 'r1', agentId: 'id-hermes-cloud', status: 'succeeded', startedAt: 'x', ...extra });
const proof = (s) => [{ authorAgentId: 'id-hermes-cloud', body: `[PROOF] command=daily-check-${s.state.dailyCheckJob.job.token} exit_code=0 scope=assignment` }];

test('one labelled test job a day, followed to the end in silence', async () => {
  const s = setup();
  assert.equal((await go(s)).done[0].action, 'created');
  const made = s.board.db.get('new1');
  assert.match(made.title, /^\[test\] Daily check job 2026-12-15$/);
  assert.equal(made.assigneeAgentId, 'id-hermes-cloud');
  assert.equal((await go(s, 10)).waitingFor, 'picked_up');
  s.board.runs.new1 = [run()];
  s.board.comments.new1 = proof(s);
  assert.equal((await go(s, 20)).waitingFor, 'done');
  made.status = 'done';
  assert.equal((await go(s, 30)).done[0].action, 'passed');
  await go(s, 240);
  assert.equal(s.board.writes().length, 1);
  assert.equal(s.newEscalations.length, 0);
  await go(s, 24 * 60);
  assert.equal(s.board.db.get('new2').assigneeAgentId, 'id-codex');
});

test('a broken link is reported once, then only the test job is cancelled', async () => {
  const other = { id: 'other', title: '[test] Daily check job 2026-12-15', status: 'todo', assigneeAgentId: 'id-codex', kvLabels: { daily_check: '2026-12-15' }, updatedAt: 'v' };
  const s = setup([other]);
  await go(s);
  // The usual case: queued, never started. The queued claim must not stop the clean-up.
  s.board.runs.new1 = [run({ status: 'queued', startedAt: null })];
  s.board.db.get('new1').executionRunId = 'r1';
  assert.equal((await go(s, 119)).broken, undefined);
  s.board.fail = (m) => (m === 'PATCH' ? { statusCode: 500 } : null);
  assert.deepEqual((await go(s, 121)).broken, { issueId: 'new1', agentId: 'id-hermes-cloud', link: 'picked_up' });
  s.board.fail = () => null;
  const next = await go(s, 131);
  assert.deepEqual([next.broken, next.done], [undefined, [{ issueId: 'new1', action: 'cancelled' }]]);
  await go(s, 141);
  assert.deepEqual(s.newEscalations.map((e) => e.reason), ['chain broke at picked_up']);
  assert.deepEqual([s.board.db.get('new1').status, s.board.db.get('other').status], ['cancelled', 'todo']);
});

test('each link is told apart', () => {
  const base = { token: 'tok', agentId: 'id-hermes-cloud', issue: { status: 'done' }, runs: [run()], comments: [{ authorAgentId: 'id-hermes-cloud', body: '[PROOF] command=daily-check-tok exit_code=0' }] };
  const at = (extra) => brokenLink({ ...base, ...extra });
  assert.equal(at({}), null);
  assert.equal(at({ issue: null }), 'created');
  assert.equal(at({ runs: [run({ status: 'queued', startedAt: null })] }), 'picked_up');
  assert.equal(at({ runs: [run({ agentId: 'someone' })] }), 'picked_up');
  assert.equal(at({ runs: [run({ status: 'failed' })] }), 'ran');
  assert.equal(at({ comments: [] }), 'proof');
  assert.equal(at({ comments: [{ authorAgentId: 'someone', body: base.comments[0].body }] }), 'proof');
  assert.equal(at({ issue: { status: 'in_progress' } }), 'done');
});

test('turns skip sleeping, busy and paid agents', () => {
  const pick = (over, last, options) => nextAgent({ agents: crew(NOW).map((a) => ({ ...a, ...over[a.name] })), turns: turnList(options), last, nowMs: NOW, pcState: 'healthy' })?.name;
  assert.equal(pick({}), 'hermes-cloud');
  assert.equal(pick({}, 'hermes-local'), 'hermes-cloud');
  assert.equal(pick({ codex: { lastHeartbeatAt: new Date(NOW - 7 * 60 * MIN).toISOString() }, 'claude-cli': { status: 'running' } }, 'hermes-cloud'), 'antigravity');
  assert.equal(pick({}, 'hermes-cloud', { paidAgents: 'codex', claudeAllowanceOk: false }), 'antigravity');
});

test('a lost create answer is matched up, never repeated; a refused one is reported once', async () => {
  const lost = setup();
  const { call } = lost.board;
  lost.board.call = async (m, r, b) => { const res = await call(m, r, b); return m === 'POST' ? null : res; };
  await go(lost);
  await go(lost, 10);
  assert.equal(lost.state.dailyCheckJob.job.id, 'new1');
  assert.equal(lost.board.writes().length, 1);
  const refused = setup();
  refused.board.fail = (m) => (m === 'POST' ? { statusCode: 403 } : null);
  await go(refused);
  assert.equal((await go(refused, 10)).broken.link, 'created');
  await go(refused, 20);
  assert.deepEqual([refused.newEscalations.length, refused.board.writes().length], [1, 1]);
});

test('off, report, dry run, night, ESTOP and no key create nothing', async () => {
  for (const [over, planned] of [[{ options: { dailyCheckJob: 'report' } }, 1], [{ dryRun: true }, 1], [{ nowMs: perth('2026-12-15T21:30') }, 0],
    [{ estopFile: ESTOP }, 1], [{ writerKey: null }, 1], [{ agents: [] }, 0]]) {
    const s = setup();
    const out = await go(s, 0, over);
    assert.deepEqual([out.planned.length, s.board.writes().length], [planned, 0]);
  }
  const s = setup();
  assert.equal(await go(s, 0, { options: { dailyCheckJob: undefined } }), undefined);
  assert.equal(s.board.calls.length, 0);
});

test('its own job is not cancelled under a lease, a started run, ESTOP, or once someone has changed it', async () => {
  for (const [reason, over, prepare = () => {}] of [['lease_present', { leases: [{ issueId: 'new1' }] }], ['estop_active', { estopFile: ESTOP }],
    ['run_active_or_unknown', {}, (b) => { b.runs.new1 = [run({ status: 'running' })]; }],
    ['not_our_job', {}, (b) => { b.db.get('new1').assigneeAgentId = 'id-codex'; }],
    ['not_our_job', {}, (b) => { b.db.get('new1').title = 'Real work now'; }]]) {
    const s = setup();
    await go(s);
    prepare(s.board);
    const out = await go(s, 125, over);
    assert.equal([...out.held, ...out.failures][0]?.reason, reason);
    assert.equal(s.board.db.get('new1').status, 'todo');
  }
});
