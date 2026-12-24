import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BLOCKED_SORT_DOC, blockedSortMode, classifyBlocked, futureDate, keeperOf, runBlockedSortPass, runBlockedSortUndo } from './paperclip-blocked-sort.mjs';

const NOW = Date.parse('2026-12-24T02:00:00Z'); // 10:00 Perth
const dir = mkdtempSync(path.join(tmpdir(), 'bs-'));
const noStop = path.join(dir, 'none');
const stop = path.join(dir, 'ESTOP');
writeFileSync(stop, 'x');

let n = 0;
const task = (over = {}) => ({ id: `t${++n}`, identifier: `JOSA-${n}`, title: `Tidy the widget shelf ${n}`, status: 'blocked', projectId: 'p1',
  assigneeAgentId: 'a1', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', ...over });

function world(tasks, { failPatch = 0, comments = {}, activity = {}, leases = [] } = {}) {
  const db = new Map(tasks.map((t) => [t.id, { ...t }]));
  const calls = [];
  const docs = new Map();
  const call = async (method, route, body) => {
    calls.push([method, route, body]);
    if (route.endsWith('/projects')) return { statusCode: 200, json: [{ id: 'p1', name: 'Agent Ops' }] };
    const m = /^\/api\/issues\/([^/]+)(?:\/(.*))?$/.exec(route);
    const [, id, rest] = m;
    if (!rest) {
      if (method === 'PATCH') { if (failPatch) return { statusCode: failPatch }; Object.assign(db.get(id), body); return { statusCode: 200, json: {} }; }
      return db.has(id) ? { statusCode: 200, json: { ...db.get(id), project: { name: 'Agent Ops' } } } : { statusCode: 404 };
    }
    if (rest === 'comments') return { statusCode: 200, json: comments[id] ?? [] };
    if (rest === 'runs') return { statusCode: 200, json: [] };
    if (rest === 'activity') return { statusCode: 200, json: activity[id] ?? [] };
    if (method === 'PUT') { docs.set(id, body.body); return { statusCode: 201, json: {} }; }
    return { statusCode: 404 };
  };
  const ctx = (over = {}) => ({ report: {}, issues: [...db.values()].filter((t) => t.status !== 'done' && t.status !== 'cancelled').map((t) => ({ ...t })),
    call, dryRun: false, writerKey: 'k', estopFile: noStop, nowMs: NOW, options: { blockedSort: 'on' }, state: {},
    agentsById: new Map([['a1', { id: 'a1', status: 'idle' }]]), readIssues: async () => [...db.values()].filter((t) => t.status === 'done'),
    readLeases: async () => leases, companyPath: '/api/companies/c', ...over });
  return { db, calls, docs, ctx, writes: () => calls.filter(([m]) => m !== 'GET') };
}

const cleared = (over) => { const dep = task({ status: 'done' }); return [dep, task({ blockedBy: [{ id: dep.id }], ...over })]; };

test('mode: off unless set to report or on', () => {
  assert.equal(blockedSortMode({}, {}), 'off');
  assert.equal(blockedSortMode({}, { PAPERCLIP_BLOCKED_SORT: 'yes' }), 'off');
  assert.equal(blockedSortMode({}, { PAPERCLIP_BLOCKED_SORT: 'report' }), 'report');
});

test('each blocked task lands in one group', () => {
  const open = [task({ status: 'todo', title: 'Rotate the printer drum' })];
  const group = (over, extra = {}) => { const issue = task(over); return classifyBlocked({ issue, open: [...open, issue], nowMs: NOW, ...extra }).group; };
  assert.equal(group({ title: 'Review medication wording' }), 'clinical');
  assert.equal(group({ assigneeUserId: 'u' }), 'waiting_on_josh');
  assert.equal(group({ unblockDescriptor: { owner: 'board', action: 'Go-live needs his say' } }), 'waiting_on_josh');
  assert.equal(group({ unblockDescriptor: { owner: 'board', action: '[repeat-block] prior_status=todo' } }), 'handled_elsewhere');
  assert.equal(group({}, { owned: true }), 'handled_elsewhere');
  const proof = [{ authorAgentId: 'a1', createdAt: '2026-12-21', body: '[PROOF] command=x exit_code=0' }];
  assert.equal(group({}, { comments: proof }), 'proof_present');
  assert.notEqual(group({}, { comments: [{ ...proof[0], body: `Blocked: no gate.\n${proof[0].body}` }] }), 'proof_present');
  assert.equal(group({ title: 'Rotate the printer drum', createdAt: '2026-12-22T00:00:00Z' }), 'duplicate');
  assert.equal(group({ kvLabels: { revisit: '2027-01-03' } }), 'dated_wait');
  assert.equal(group({}, { blockers: [{ id: 'x', status: 'todo' }] }), 'waiting_on_task');
  assert.equal(group({}, { blockers: [{ id: 'x', status: 'cancelled' }] }), 'waiting_on_task');
  assert.equal(group({ unblockDescriptor: { owner: { agentId: 'a' }, action: 'Resume once JOSA-900 passes' } }, { refStatus: new Map([['JOSA-900', 'blocked']]) }), 'waiting_on_task');
  assert.equal(group({}, { blockers: [{ id: 'x', status: 'done' }] }), 'dependency_cleared');
  assert.equal(group({}), 'stale_no_reason');
  assert.equal(group({ updatedAt: '2026-12-24T01:00:00Z' }), 'other');
});

test('dates: a stated next run or revisit counts, a past one does not', () => {
  assert.equal(futureDate({}, ['next run recorded for **25 December** at 09:33'], NOW), '2026-12-25');
  assert.equal(futureDate({}, ['revisit 2 Jan'], NOW), '2027-01-02');
  assert.equal(futureDate({}, ['until 20 Dec'], NOW), null);
});

test('duplicates need the same numbers, project and an older keeper', () => {
  const keeper = task({ status: 'todo', title: 'Review change 442' });
  assert.equal(keeperOf(task({ title: 'Review change 443', createdAt: '2026-12-22' }), [keeper]), null);
  assert.equal(keeperOf(task({ title: 'Review change 442', createdAt: '2026-12-19' }), [keeper]), null);
  assert.equal(keeperOf(task({ title: 'review change 442!', createdAt: '2026-12-22' }), [keeper])?.id, keeper.id);
  for (const other of [{ parentId: 'x' }, { assigneeAgentId: 'someone-else' }, { description: 'Different work' }, { parentId: keeper.id }]) {
    assert.equal(keeperOf(task({ title: 'Review change 442', createdAt: '2026-12-22', ...other }), [keeper]), null, JSON.stringify(other));
  }
});

test('off makes no calls and report makes no writes', async () => {
  const w = world(cleared());
  await runBlockedSortPass(w.ctx({ options: {} }));
  assert.equal(w.calls.length, 0);
  const ctx = w.ctx({ options: { blockedSort: 'report', briefIssueId: 'brief' } });
  await runBlockedSortPass(ctx);
  assert.equal(ctx.report.blockedSort.planned.length, 1);
  assert.equal(w.writes().length, 0);
});

test('planted duplicate and cleared task are acted on, others untouched, and undo puts both back', async () => {
  const [dep, ready] = cleared();
  const keeper = task({ status: 'todo', title: 'Sweep the depot yard' });
  const dup = task({ title: 'Sweep the depot yard', createdAt: '2026-12-22T00:00:00Z', unblockDescriptor: { owner: { agentId: 'a1' }, action: 'x' } });
  const josh = task({ title: 'Sweep the depot yard', assigneeUserId: 'u', assigneeAgentId: null, createdAt: '2026-12-22T00:00:00Z' });
  const brief = task({ status: 'todo' });
  const w = world([dep, ready, keeper, dup, josh, brief]);
  const state = {};
  const ctx = w.ctx({ state, options: { blockedSort: 'on', briefIssueId: brief.id } });
  await runBlockedSortPass(ctx);
  assert.equal(w.db.get(ready.id).status, 'todo');
  assert.equal(w.db.get(dup.id).status, 'cancelled');
  assert.equal(w.db.get(josh.id).status, 'blocked');
  assert.equal(w.db.get(keeper.id).status, 'todo');
  assert.deepEqual(state.blockedSort.reopen.map((r) => [r.id, r.from, r.to]), [[ready.id, 'blocked', 'todo'], [dup.id, 'blocked', 'cancelled']]);
  assert.match(w.docs.get(brief.id), new RegExp(`${ready.id} blocked todo`));
  assert.ok(w.calls.some(([m, r]) => m === 'PUT' && r.endsWith(BLOCKED_SORT_DOC)));
  // once a day
  const again = w.ctx({ state });
  const before = w.calls.length;
  await runBlockedSortPass(again);
  assert.equal(w.calls.length, before);
  const report = {};
  await runBlockedSortUndo({ report, call: ctx.call, apply: true, writerKey: 'k', estopFile: noStop, state, readLeases: async () => [], nowMs: NOW });
  assert.equal(w.db.get(ready.id).status, 'blocked');
  assert.equal(w.db.get(dup.id).status, 'blocked');
  assert.ok(w.db.get(ready.id).unblockDescriptor.action); // Paperclip refuses blocked without a reason
  assert.equal(w.db.get(dup.id).unblockDescriptor.action, 'x');
  assert.equal(state.blockedSort.reopen.length, 0);
});

test('before 07:00 Perth nothing is read', async () => {
  const w = world(cleared());
  await runBlockedSortPass(w.ctx({ nowMs: Date.parse('2026-12-23T22:00:00Z') }));
  assert.equal(w.calls.length, 0);
});

const holds = async (opts, over = {}, taskOver = {}) => {
  const [dep, ready] = cleared(taskOver);
  const w = world([dep, ready], opts);
  const ctx = w.ctx(over);
  await runBlockedSortPass(ctx);
  assert.equal(w.writes().filter(([m]) => m === 'PATCH').length, opts.failPatch ? 1 : 0);
  return ctx.report.blockedSort;
};

test('ESTOP, lease, changed task, HTTP failure, person and paused agent all hold', async () => {
  assert.equal((await holds({}, { estopFile: stop })).failures[0].reason, 'estop_active');
  assert.equal((await holds({ leases: null })).held[0].reason, 'lease_state_unavailable');
  assert.equal((await holds({}, { agentsById: new Map([['a1', { status: 'paused' }]]) })).held[0].reason, 'agent_paused_or_unknown');
  assert.equal((await holds({}, {}, { unblockDescriptor: { owner: { agentId: 'a1' }, action: 'x' } })).held[0].reason, 'has_unblock_descriptor');
  const state = {};
  assert.equal((await holds({ failPatch: 403 }, { state })).failures[0].reason, 'HTTP 403');
  assert.equal(state.blockedSort.reopen.length, 0);
  const [dep, ready] = cleared();
  const w = world([dep, ready]);
  const ctx = w.ctx({ readLeases: async () => [{ issueId: ready.id }] });
  await runBlockedSortPass(ctx);
  assert.equal(ctx.report.blockedSort.held[0].reason, 'lease_present');
  const changed = w.ctx();
  changed.issues = changed.issues.map((i) => ({ ...i, updatedAt: '2026-12-01T00:00:00Z' }));
  await runBlockedSortPass(changed);
  assert.equal(changed.report.blockedSort.held[0].reason, 'issue_changed');
  const activity = { [ready.id]: [{ action: 'issue.updated', actorType: 'user', createdAt: '2026-12-20T00:00:00Z', details: { status: 'blocked' } }] };
  const person = world([dep, ready], { activity });
  const p = person.ctx();
  await runBlockedSortPass(p);
  assert.equal(person.db.get(ready.id).status, 'blocked');
});

test('at most 5 writes a day', async () => {
  const all = Array.from({ length: 7 }, () => cleared()).flat();
  const w = world(all);
  const ctx = w.ctx();
  await runBlockedSortPass(ctx);
  assert.equal(ctx.report.blockedSort.done.length, 5);
  assert.equal(ctx.report.blockedSort.held.filter((h) => h.reason === 'daily_cap').length, 2);
});
