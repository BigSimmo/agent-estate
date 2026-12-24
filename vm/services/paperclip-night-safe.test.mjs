import assert from 'node:assert/strict';
import test from 'node:test';
import { ESTOP, fakeBoard as emptyBoard, perth, seat, sweep } from './paperclip-pass-fixture.mjs';
import { approvedByPerson, nightKey, runNightSafePass, unsafeReason } from './paperclip-night-safe.mjs';

// Synthetic data only.
const NOW = perth('2026-12-15T23:30');
const job = (id, extra = {}) => ({ id, identifier: `N-${id}`, title: 'Sort the synthetic word list', description: 'Put the words in order.', status: 'todo',
  assigneeAgentId: null, projectId: 'p', project: { name: 'Tools' }, updatedAt: 'v1', createdAt: '2026-12-15T01:00:00Z', createdByUserId: 'person',
  labels: ['skill:research'], kvLabels: { night: 'ok' }, ...extra });
const approval = (actorType, from = {}) => [{ action: 'issue.updated', actorType, createdAt: '2026-12-15T02:00:00Z', details: { changes: { kvLabels: { from, to: { night: 'ok' } } } } }];
/** A board where a person has marked every job night=ok. */
const fakeBoard = (rows) => {
  const board = emptyBoard(rows);
  for (const { id } of rows) board.activity[id] = approval('user');
  return board;
};
const cloud = (extra) => seat('hermes-cloud', NOW, extra);
const go = (board, over = {}) => sweep(runNightSafePass, board, { nowMs: NOW, agents: [cloud(), seat('claude-cli', NOW)], ...over,
  options: { nightSafeJobs: 'on', ...over.options } });

test('one approved night job is taken, and nothing is said', async () => {
  const board = fakeBoard([job('a')]);
  const state = {};
  const { nightSafe } = await go(board, { state });
  assert.deepEqual(nightSafe.done, [{ issueId: 'a', agentId: 'id-hermes-cloud' }]);
  assert.deepEqual(board.writes(), [{ method: 'PATCH', route: '/api/issues/a', body: { assigneeAgentId: 'id-hermes-cloud', assigneeUserId: null } }]);
  assert.deepEqual(state.nightSafe, { night: '2026-12-15', taken: ['a'] });
});

test('by day, off, in report or in a dry run nothing is taken', async () => {
  for (const [over, planned] of [[{ nowMs: perth('2026-12-15T12:00') }, 0], [{ nowMs: perth('2026-12-15T21:30') }, 0],
    [{ options: { nightSafeJobs: 'report' } }, 1], [{ dryRun: true }, 1]]) {
    const board = fakeBoard([job('a')]);
    const { nightSafe } = await go(board, { agents: [cloud({ lastHeartbeatAt: new Date(over.nowMs ?? NOW).toISOString() })], ...over });
    assert.deepEqual([nightSafe.planned.length, board.writes().length], [planned, 0]);
  }
  const board = fakeBoard([job('a')]);
  const report = await go(board, { options: { nightSafeJobs: undefined } });
  assert.deepEqual([report, board.calls.length], [{}, 0]);
});

test('only safe jobs', () => {
  assert.equal(unsafeReason(job('a'), NOW), null);
  assert.equal(unsafeReason(job('a', { kvLabels: { risk: 'low' } }), NOW), null);
  for (const [extra, why] of [[{ kvLabels: { lane: 'clinical' } }, 'josh_or_clinical'], [{ title: 'Check patient leaflet' }, 'josh_or_clinical'],
    [{ kvLabels: { needs: 'josh' } }, 'josh_or_clinical'], [{ assigneeUserId: 'person' }, 'josh_or_clinical'], [{ kvLabels: { paid: 'true' } }, 'paid'],
    [{ kvLabels: { risk: 'medium' } }, 'not_low_risk'], [{ labels: ['risk:high'] }, 'not_low_risk'], [{ description: 'RISK: high' }, 'not_low_risk'],
    [{ kvLabels: { live: 'true' } }, 'may_touch_live_system'], [{ title: 'Deploy the page' }, 'may_touch_live_system'], [{ description: 'then delete the folder' }, 'may_touch_live_system']]) {
    assert.equal(unsafeReason(job('a', extra), NOW), why, JSON.stringify(extra));
  }
});

test('approval comes from a person, not from a label an agent wrote', async () => {
  const byAgent = { createdByUserId: null, createdByAgentId: 'x', kvLabels: { night: 'ok' } };
  // Agents share josh's login, so who created the job proves nothing.
  assert.equal(approvedByPerson(job('a', { kvLabels: {} }), []), false);
  assert.equal(approvedByPerson(job('a', byAgent), []), false);
  assert.equal(approvedByPerson(job('a', byAgent), approval('agent')), false);
  assert.equal(approvedByPerson(job('a', byAgent), approval('user')), true);
  assert.equal(approvedByPerson(job('a', byAgent), approval('user', { night: 'ok' })), false);
  const board = emptyBoard([job('a', byAgent)]);
  assert.equal((await go(board)).nightSafe.held[0].reason, 'not_approved_by_a_person');
  assert.equal(board.writes().length, 0);
});

test('sleeping, busy, paid and unsure Claude agents get nothing', async () => {
  const taker = async (agents, options = {}, more = {}) => (await go(fakeBoard([job('a')]), { agents, options, ...more })).nightSafe.done[0]?.agentId ?? null;
  const claude = [seat('claude-cli', NOW), seat('hermes-local', NOW)];
  assert.equal(await taker([cloud({ lastHeartbeatAt: new Date(NOW - 7 * 3600_000).toISOString() })]), null);
  assert.equal(await taker([cloud({ status: 'paused' })]), null);
  assert.equal(await taker([cloud({ status: 'running' })]), null);
  assert.equal(await taker([cloud()], { paidAgents: 'hermes-cloud' }), null);
  assert.equal(await taker([cloud()], {}, { runHistoryByIssue: new Map([['z', [{ id: 'r', agentId: 'id-hermes-cloud', status: 'running' }]]]) }), null);
  assert.equal(await taker([cloud()], {}, { report: { selfAssign: { assigned: [{ identifier: 'N-9', agent: 'hermes-cloud' }] } } }), null);
  assert.equal(await taker(claude), null);
  assert.equal(await taker(claude, { claudeAllowanceOk: true }), 'id-claude-cli');
  assert.equal(await taker(claude, { claudeAllowanceOk: true }, { pcState: 'down' }), null);
});

test('three jobs a night, across midnight', async () => {
  const names = ['hermes-cloud', 'codex', 'antigravity', 'hermes-local'];
  const agents = names.map((n) => seat(n, NOW, { capabilities: ['research'] }));
  const board = fakeBoard(['a', 'b', 'c', 'd'].map((id) => job(id)));
  const state = {};
  assert.equal((await go(board, { agents, state })).nightSafe.done.length, 3);
  assert.equal((await go(board, { agents, state, nowMs: perth('2026-12-16T01:00') })).nightSafe.held[0].reason, 'nightly_cap');
  assert.equal(nightKey(perth('2026-12-16T05:59')), nightKey(NOW));
  assert.notEqual(nightKey(perth('2026-12-16T22:00')), nightKey(NOW));
});

test('ESTOP, a lease, a change or a refusal all stop it', async () => {
  for (const [reason, over, prepare = () => {}] of [
    ['estop_active', { estopFile: ESTOP }], ['lease_present', { leases: [{ issueId: 'a' }] }], ['lease_state_unavailable', { leases: null }],
    ['activity_unavailable', {}, (b) => { b.fail = (m, r) => (r.endsWith('/activity') ? { statusCode: 500 } : null); }],
    ['HTTP 403', {}, (b) => { b.fail = (m) => (m === 'PATCH' ? { statusCode: 403 } : null); }],
    ['josh_or_clinical', {}, (b) => { b.activity.a = [...approval('user'), { action: 'issue.updated', actorType: 'agent', createdAt: '2026-12-15T02:00:00Z', details: { changes: { assigneeUserId: { from: 'person', to: null } } } }]; }],
    ['project_unavailable', {}, (b) => { delete b.db.get('a').project; }],
    ['issue_changed', {}, (b) => { const { call } = b; b.call = async (m, r, body) => { if (r.endsWith('/runs')) b.db.get('a').updatedAt = 'v2'; return call(m, r, body); }; }],
  ]) {
    const board = fakeBoard([job('a')]);
    prepare(board);
    const { nightSafe } = await go(board, over);
    assert.equal([...nightSafe.held, ...nightSafe.failures][0]?.reason, reason);
    assert.equal(board.db.get('a').assigneeAgentId, null, reason);
  }
});
