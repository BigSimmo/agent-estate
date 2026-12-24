import assert from 'node:assert/strict';
import test from 'node:test';
import { ESTOP, fakeBoard, perth, seat, sweep } from './paperclip-pass-fixture.mjs';
import { alertTitle, heldByPaidPause, HOLD_ACTION, readingDue, runPaidPausePass, takeReading } from './paperclip-paid-pause.mjs';
import { collectSpend, publishSpend } from './paperclip-spend-meter.mjs';

// Synthetic data only.
const NOW = perth('2026-12-15T10:00');
const HOUR = 3600_000;
const SERVICES = ['Railway', 'Cloudflare', 'GCP Paperclip VM', 'OpenAI', 'Composio', 'Nous', 'Browser Use', 'TinyFish'];
const spend = { aud: 0, complete: true, reads: 0 };
const readers = Object.fromEntries(SERVICES.map((name, i) => [name, () => {
  if (i === 0) spend.reads += 1;
  return i === 0 ? { amounts: [{ amount: spend.aud, currency: 'AUD' }], complete: true }
    : { amounts: [{ amount: 0, currency: 'AUD' }], complete: spend.complete };
}]));
const noFx = async () => ({ ok: false });
const job = (id, extra = {}) => ({ id, title: `Tidy list ${id}`, status: 'todo', assigneeAgentId: 'id-codex', updatedAt: 'v1', projectId: 'p', kvLabels: {}, ...extra });
const agents = [seat('codex', NOW), seat('paidbot', NOW)];
const rows = () => [job('paid', { kvLabels: { paid: 'true', size: 'small' } }), job('label', { labels: [{ name: 'paid=true' }] }), job('agent', { assigneeAgentId: 'id-paidbot' }),
  job('free'), job('no', { kvLabels: { paid: 'false' } }), job('busy', { kvLabels: { paid: 'true' }, status: 'in_progress', executionRunId: 'r1' }),
  job('clinical', { kvLabels: { paid: 'true', lane: 'clinical' } })];
const options = { paidPause: 'on', paidAgents: 'paidbot', spendReaders: readers, spendFetch: noFx, agentOpsProjectId: 'ops' };
const go = (board, over = {}) => sweep(runPaidPausePass, board, { nowMs: NOW, agents, options, ...over });
const set = (aud, complete = true) => Object.assign(spend, { aud, complete, reads: 0 });
const alerts = (board) => [...board.db.values()].filter((i) => i.title.startsWith('Spend forecast'));

test('crossing the cap holds only waiting paid work, with one message, and gives it back when there is room', async () => {
  const board = fakeBoard(rows());
  const state = {};
  set(59);
  await go(board, { state });
  assert.equal(board.writes().length, 0);
  set(61);
  let at = NOW + 4 * HOUR;
  const report = await go(board, { state, nowMs: at });
  assert.deepEqual(report.paidPause.done.map((d) => d.issueId), ['paid', 'label', 'agent']);
  assert.deepEqual(report.paidPause.held, [{ issueId: 'clinical', reason: 'josh_or_clinical' }]);
  assert.ok(heldByPaidPause(board.db.get('paid')));
  assert.equal(board.db.get('paid').kvLabels.paid_pause_prev, 'todo');
  assert.deepEqual(['free', 'no', 'busy', 'clinical'].map((id) => board.db.get(id).status), ['todo', 'todo', 'in_progress', 'todo']);
  assert.equal(report.paidPause.alert, 'sent');
  for (let i = 0; i < 3; i += 1) await go(board, { state, nowMs: at += 4 * HOUR });
  assert.equal(alerts(board).length, 1);
  set(40);
  const back = await go(board, { state, nowMs: at += 4 * HOUR });
  assert.equal(back.paidPause.done.filter((d) => d.action === 'restore').length, 3);
  assert.deepEqual([board.db.get('paid').status, board.db.get('paid').kvLabels, board.db.get('paid').unblockDescriptor], ['todo', { paid: 'true', size: 'small' }, null]);
});

test('the spend meter and this pass share one alert, whichever is first', async () => {
  set(61);
  const publish = async (board) => {
    const docs = {};
    const call = async (method, route, body) => {
      if (!route.includes('/documents/')) return board.call(method, route, body);
      if (method === 'PUT') docs.saved = { key: route.split('/').at(-1), body: body.body };
      return docs.saved ? { statusCode: 200, json: docs.saved } : { statusCode: 404 };
    };
    const meter = await collectSpend(NOW, readers, noFx);
    await publishSpend({ call, companyPath: '/api/companies/c1', issueId: 'hub', projectId: 'ops', meter });
  };
  const full = (board) => alerts(board).filter((i) => i.title === alertTitle('2026-12', 60)).length;
  const first = fakeBoard([]);
  await publish(first);
  assert.equal((await go(first)).paidPause.alert, 'already_sent');
  assert.equal(full(first), 1);
  const second = fakeBoard([]);
  assert.equal((await go(second)).paidPause.alert, 'sent');
  await publish(second);
  assert.equal(full(second), 1);
});

test('quiet hours: work is held but the message waits for the morning', async () => {
  set(61);
  const board = fakeBoard(rows());
  const state = {};
  const night = await go(board, { state, nowMs: perth('2026-12-15T23:30') });
  assert.equal(night.paidPause.alert, 'waiting_for_morning');
  assert.equal(night.paidPause.done.length, 3);
  assert.equal(alerts(board).length, 0);
  await go(board, { state, nowMs: perth('2026-12-16T07:05') });
  assert.equal(alerts(board).length, 1);
});

test('incomplete or unreadable spend holds nothing and says so', async () => {
  const board = fakeBoard(rows());
  set(50, false);
  const report = await go(board);
  assert.deepEqual([report.paidPause.problem, report.paidPause.partial, report.paidPause.atCap], ['spend_incomplete', 50, false]);
  const none = await go(board, { options: { ...options, spendReaders: {} } });
  assert.equal(none.paidPause.problem, 'spend_unreadable');
  assert.equal(board.writes().length, 0);
  const memo = {};
  takeReading(memo, null, { nowMs: NOW, month: '2026-12', cap: 100 });
  assert.equal(memo.problem, 'spend_unreadable');
});

test('a partly read total at or over the cap already proves it, and a later failed reader does not undo that', async () => {
  const board = fakeBoard(rows());
  const state = {};
  set(100, false);
  const report = await go(board, { state });
  assert.equal(report.paidPause.atCap, true);
  assert.equal(report.paidPause.done.length, 3);
  assert.equal(alerts(board).length, 1);
  set(20, false);
  const later = await go(board, { state, nowMs: NOW + 4 * HOUR });
  assert.equal(later.paidPause.atCap, true);
  assert.equal(alerts(board).length, 1);
});

test('release gives every held task back, whatever the spend, and leaves no mark', async () => {
  const board = fakeBoard(rows());
  const state = {};
  set(100);
  await go(board, { state });
  assert.equal(board.db.get('paid').status, 'blocked');
  assert.equal((await go(board, { state, options: { ...options, paidPause: 'release' } })).paidPause.done.length, 3);
  assert.deepEqual([board.db.get('paid').status, board.db.get('paid').kvLabels], ['todo', { paid: 'true', size: 'small' }]);
});

test('a new month gives work back even before its spend can be read', async () => {
  const board = fakeBoard(rows());
  const state = {};
  set(61);
  await go(board, { state });
  const report = await go(board, { state, nowMs: perth('2027-01-01T08:00'), options: { ...options, spendReaders: {} } });
  assert.equal(report.paidPause.done.length, 3);
  assert.equal(board.db.get('paid').status, 'todo');
});

test('spend is read daily, and every 3 hours from 70% of the cap', async () => {
  const due = (total, hours, month = '2026-12') => readingDue({ checkedAt: NOW, month: '2026-12', total }, { nowMs: NOW + hours * HOUR, month, cap: 60 });
  assert.deepEqual([due(41, 23), due(41, 24), due(42, 2.9), due(42, 3), due(0, 1, '2027-01')], [false, true, false, true, true]);
  const state = {};
  set(61);
  for (const hours of [0, 1, 2]) await go(fakeBoard([]), { state, nowMs: NOW + hours * HOUR, options: { ...options, paidPause: 'report' } });
  assert.equal(spend.reads, 1);
});

test('only its own holds go back, and a task somebody resumed is left alone', async () => {
  set(61);
  const other = job('other', { status: 'blocked', kvLabels: { paid: 'true' }, unblockDescriptor: { owner: 'board', action: 'Waiting on a file' } });
  const edited = job('edited', { status: 'blocked', kvLabels: { paid: 'true', paid_pause_prev: 'todo', paid_pause_month: '2026-11' }, unblockDescriptor: { owner: 'board', action: 'Mine now' } });
  const board = fakeBoard([...rows(), other, edited]);
  const state = {};
  await go(board, { state });
  Object.assign(board.db.get('paid'), { status: 'todo', unblockDescriptor: null }); // a person put it back
  const report = await go(board, { state, nowMs: NOW + HOUR });
  assert.ok(report.paidPause.held.some((h) => h.issueId === 'paid' && h.reason === 'resumed_by_someone'));
  set(10);
  await go(board, { state, nowMs: NOW + 5 * HOUR });
  assert.deepEqual([board.db.get('other').status, board.db.get('edited').status, board.db.get('label').status], ['blocked', 'blocked', 'todo']);
});

test('off makes no calls; report and dry run write nothing', async () => {
  set(61);
  for (const mode of [undefined, 'off', 'yes please']) {
    const board = fakeBoard(rows());
    const report = await go(board, { options: { ...options, paidPause: mode } });
    assert.deepEqual([board.calls.length, report.paidPause, spend.reads], [0, undefined, 0]);
  }
  for (const over of [{ options: { ...options, paidPause: 'report' } }, { dryRun: true }]) {
    const board = fakeBoard(rows());
    const state = {};
    const report = await go(board, { ...over, state });
    assert.equal(report.paidPause.planned.length, 3);
    assert.equal(board.writes().length, 0);
    assert.equal(Boolean(state.paidPause), !over.dryRun);
  }
});

test('ESTOP, a lease, a live run, a change or a refusal all stop the write', async () => {
  set(61);
  const one = async (over = {}, prepare = () => {}) => {
    const board = fakeBoard([rows()[0]]);
    prepare(board);
    const { paidPause } = await go(board, over);
    return [[...paidPause.held, ...paidPause.failures][0]?.reason, board.db.get('paid').status, board];
  };
  for (const [reason, over, prepare] of [
    ['estop_active', { estopFile: ESTOP }], ['writer credential required', { writerKey: null }],
    ['lease_present', { leases: [{ issueId: 'paid' }] }], ['lease_state_unavailable', { leases: null }],
    ['run_active_or_unknown', {}, (b) => { b.runs.paid = [{ id: 'r', status: 'running' }]; }],
    ['HTTP 500', {}, (b) => { b.fail = (m) => (m === 'PATCH' ? { statusCode: 500 } : null); }],
    ['issue_changed', {}, (b) => { const { call } = b; b.call = async (m, r, body) => { if (r.endsWith('/runs')) b.db.get('paid').updatedAt = 'v2'; return call(m, r, body); }; }],
  ]) {
    const [got, status] = await one(over, prepare);
    assert.deepEqual([got, status], [reason, 'todo'], reason);
  }
  const [slipped, status] = await one({}, (b) => { b.onPatch = (i) => { if (i.status === 'blocked') b.runs.paid = [{ id: 'r', status: 'running' }]; }; });
  assert.deepEqual([slipped, status], ['run_started_hold_undone', 'todo']);
});

test('at most 20 tasks change in one pass', async () => {
  set(61);
  const board = fakeBoard(Array.from({ length: 25 }, (_, i) => job(`t${i}`, { kvLabels: { paid: 'true' } })));
  const report = await go(board);
  assert.equal(report.paidPause.done.length, 20);
  assert.ok(report.paidPause.held.some((h) => h.reason === 'pass_cap'));
  assert.ok(HOLD_ACTION.length < 200);
});
