import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findMatch, likeness, runSeenBeforePass, SEEN_BEFORE_DOC, seenBeforeMode } from './paperclip-seen-before.mjs';

const NOW = Date.parse('2026-12-24T02:00:00Z');
const dir = mkdtempSync(path.join(tmpdir(), 'sb-'));
const noStop = path.join(dir, 'none');
const stop = path.join(dir, 'ESTOP');
writeFileSync(stop, 'x');

let n = 0;
const task = (title, over = {}) => ({ id: `t${++n}`, identifier: `JOSA-${n}`, title, status: 'todo', projectId: 'p1', assigneeAgentId: 'a1',
  createdAt: '2026-12-24T01:00:00Z', updatedAt: '2026-12-24T01:00:00Z', ...over });
const done = (title, over = {}) => task(title, { status: 'done', createdAt: '2026-12-10T00:00:00Z', completedAt: '2026-12-12T00:00:00Z', ...over });

function world(tasks, { putStatus = 201, leases = [] } = {}) {
  const db = new Map(tasks.map((t) => [t.id, t]));
  const calls = [];
  const docs = new Map();
  const call = async (method, route, body) => {
    calls.push([method, route]);
    if (route.endsWith('/projects')) return { statusCode: 200, json: [{ id: 'p1', name: 'Agent Ops' }] };
    const [, id, rest] = /^\/api\/issues\/([^/]+)(?:\/(.*))?$/.exec(route);
    if (!rest) return { statusCode: 200, json: { ...db.get(id) } };
    if (method === 'PUT') { if (putStatus >= 300) return { statusCode: putStatus }; docs.set(id, body.body); return { statusCode: putStatus }; }
    return docs.has(id) ? { statusCode: 200, json: { body: docs.get(id) } } : { statusCode: 404 };
  };
  const ctx = (over = {}) => ({ report: {}, issues: tasks.filter((t) => t.status !== 'done').map((t) => ({ ...t })), call, dryRun: false, writerKey: 'k',
    estopFile: noStop, nowMs: NOW, options: { seenBefore: 'on' }, state: {}, readIssues: async () => tasks.filter((t) => t.status === 'done'),
    readLeases: async () => leases, companyPath: '/api/companies/c', ...over });
  return { calls, docs, ctx, writes: () => calls.filter(([m]) => m !== 'GET') };
}
const OLD = 'Install the printer driver on the office laptop';
const planted = (over) => [done(OLD), task('Install printer driver on office laptop', over)];

test('mode and matching', () => {
  assert.equal(seenBeforeMode({}, {}), 'off');
  assert.ok(likeness(OLD, 'install the printer driver on office laptop'));
  assert.equal(likeness(OLD, 'Install the scanner driver on the office laptop'), null);
  assert.equal(likeness('Review change 442 for the sweeper tests', 'Review change 443 for the sweeper tests'), null);
  assert.equal(likeness('Codex: check the shared library search route', 'Dot: check the shared library search route'), null);
  const t = task('Weekly tidy of the printer room shelves');
  assert.equal(findMatch(t, [t], [done(t.title)], NOW), null);
  assert.equal(findMatch(task(OLD), [], [done(OLD, { completedAt: '2026-11-01T00:00:00Z' })], NOW), null);
});

test('planted duplicate is noted once, nothing blocked, unrelated task not flagged', async () => {
  const [old, fresh] = planted();
  const other = task('Order more paper towels for the kitchen');
  const w = world([old, fresh, other]);
  const state = {};
  const ctx = w.ctx({ state });
  await runSeenBeforePass(ctx);
  assert.deepEqual(ctx.report.seenBefore.done, [{ issueId: fresh.id, matchId: old.id }]);
  assert.match(w.docs.get(fresh.id), new RegExp(`may already be done: ${old.identifier},.*check before starting`));
  assert.equal(w.docs.has(other.id), false);
  assert.deepEqual(w.writes(), [['PUT', `/api/issues/${fresh.id}/documents/${SEEN_BEFORE_DOC}`]]);
  const before = w.calls.length;
  await runSeenBeforePass(w.ctx({ state }));
  assert.equal(w.calls.length, before);
});

test('off no calls; report no writes; clinical or private by id only', async () => {
  const w = world(planted());
  await runSeenBeforePass(w.ctx({ options: {} }));
  assert.equal(w.calls.length, 0);
  const report = w.ctx({ options: { seenBefore: 'report' } });
  await runSeenBeforePass(report);
  assert.equal(report.report.seenBefore.planned.length, 1);
  assert.equal(w.writes().length, 0);
  for (const over of [{ labels: [{ name: 'clinical' }] }, { assigneeUserId: 'u', assigneeAgentId: null }]) {
    const c = world(planted(over));
    const ctx = c.ctx();
    await runSeenBeforePass(ctx);
    assert.equal(ctx.report.seenBefore.held[0].reason, 'josh_or_clinical');
    assert.equal(c.writes().length, 0);
  }
});

test('ESTOP, lease, changed task and HTTP failure write nothing and retry later', async () => {
  const run = async (opts, over = {}) => {
    const w = world(planted(), opts);
    const ctx = w.ctx(over);
    await runSeenBeforePass(ctx);
    assert.equal(w.docs.size, 0);
    assert.equal(Object.keys(ctx.state.seenBefore?.on ?? {}).length, 0);
    return ctx.report.seenBefore;
  };
  assert.equal((await run({}, { estopFile: stop })).failures[0].reason, 'estop_active');
  assert.equal((await run({ leases: null })).held[0].reason, 'lease_state_unavailable');
  assert.equal((await run({ putStatus: 500 })).failures[0].reason, 'HTTP 500');
  const [old, fresh] = planted();
  const w = world([old, fresh]);
  const ctx = w.ctx();
  ctx.issues[0].updatedAt = '2026-12-24T00:00:00Z';
  await runSeenBeforePass(ctx);
  assert.equal(ctx.report.seenBefore.held[0].reason, 'issue_changed');
});

test('at most 10 per pass', async () => {
  const tasks = Array.from({ length: 12 }, (_, i) => [done(`Repaint bay ${i} of the loading dock`), task(`Repaint bay ${i} of loading dock`)]).flat();
  const w = world(tasks);
  const ctx = w.ctx();
  await runSeenBeforePass(ctx);
  assert.equal(ctx.report.seenBefore.done.length, 10);
  assert.equal(ctx.report.seenBefore.held.filter((h) => h.reason === 'per_pass_cap').length, 2);
});
