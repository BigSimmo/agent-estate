import test from 'node:test';
import assert from 'node:assert/strict';
import { blockedOverWeek, hygieneCloseMode, isProtected, pickOwner, planAssignments, runHygienePass, supersededCandidates } from './paperclip-hygiene.mjs';

const now = Date.parse('2026-12-28T02:00:00Z'); // Monday 10:00 AWST
const agents = new Map([
  ['ag-codex', { id: 'ag-codex', name: 'codex', status: 'idle' }],
  ['ag-cloud', { id: 'ag-cloud', name: 'hermes-cloud', status: 'idle' }],
  ['ag-local', { id: 'ag-local', name: 'hermes-local', status: 'running' }],
  ['ag-ag', { id: 'ag-ag', name: 'antigravity', status: 'idle' }],
]);
const issue = (over) => ({ id: over.id, identifier: over.identifier, status: 'todo', title: 'code fix', description: '', createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-20T00:00:00Z', projectId: 'p1', ...over });

test('close mode defaults to report (dry-run)', () => {
  assert.equal(hygieneCloseMode({}, {}), 'report');
  assert.equal(hygieneCloseMode({}, { PAPERCLIP_HYGIENE_CLOSE: 'on' }), 'on');
});

test('never plans work on JOSA-1894 or JOSA-2092', () => {
  assert.equal(isProtected({ identifier: 'JOSA-1894' }), true);
  const plan = planAssignments([issue({ id: 'a', identifier: 'JOSA-1894' }), issue({ id: 'b', identifier: 'JOSA-2092' })], agents, { nowMs: now });
  assert.equal(plan.planned.length, 0);
  assert.deepEqual(plan.skipped.map((s) => s.reason), ['protected', 'protected']);
});

test('human-only review tasks are not auto-assigned', () => {
  const plan = planAssignments([
    issue({ id: 'h', identifier: 'JOSA-8', status: 'in_review', title: 'Review notes', reviewPolicy: 'human_only' }),
  ], agents, { nowMs: now });
  assert.equal(plan.planned.length, 0);
  assert.equal(plan.skipped[0].reason, 'human_review_only');
});

test('deferred project tasks are not assigned', () => {
  const plan = planAssignments([
    issue({ id: 'd', identifier: 'JOSA-9', title: 'Fix the code', projectId: 'deferred' }),
  ], agents, { nowMs: now, deferredIds: new Set(['deferred']) });
  assert.equal(plan.planned.length, 0);
  assert.equal(plan.skipped[0].reason, 'deferred');
});

test('routes unowned todo and in_review by keywords and review fallback', () => {
  assert.equal(pickOwner(issue({ title: 'Fix the code' }), agents).agent.name, 'codex');
  assert.equal(pickOwner(issue({ title: 'Windows PC slow' }), agents).agent.name, 'hermes-local');
  assert.equal(pickOwner(issue({ status: 'in_review', title: 'Please review PR 12' }), agents).agent.name, 'antigravity');
  const plan = planAssignments([
    issue({ id: '1', identifier: 'JOSA-1', title: 'Fix the code' }),
    issue({ id: '2', identifier: 'JOSA-2', status: 'in_review', title: 'Review notes' }),
    issue({ id: '3', identifier: 'JOSA-3', assigneeAgentId: 'ag-codex' }),
    issue({ id: '4', identifier: 'JOSA-4', assigneeUserId: 'josh' }),
  ], agents, { nowMs: now });
  assert.deepEqual(plan.planned.map((p) => p.issue.identifier), ['JOSA-1', 'JOSA-2']);
});

test('weekly list is identifiers only for blocked over 7 days', () => {
  const rows = blockedOverWeek([
    issue({ id: 'old', identifier: 'JOSA-989', status: 'blocked', updatedAt: '2026-12-19T00:00:00Z', title: 'SECRET TITLE' }),
    issue({ id: 'new', identifier: 'JOSA-10', status: 'blocked', updatedAt: '2026-12-27T00:00:00Z' }),
    issue({ id: 'prot', identifier: 'JOSA-1894', status: 'blocked', updatedAt: '2026-12-01T00:00:00Z' }),
  ], now);
  assert.deepEqual(rows.map((r) => r.identifier), ['JOSA-989']);
  assert.equal(JSON.stringify(rows).includes('SECRET'), false);
});

test('superseded means explicit closer or exact later duplicate', () => {
  const issues = [
    issue({ id: 'keep', identifier: 'JOSA-50', title: 'same work item here', createdAt: '2026-12-01T00:00:00Z' }),
    issue({ id: 'dup', identifier: 'JOSA-51', title: 'same work item here', createdAt: '2026-12-10T00:00:00Z' }),
    issue({ id: 'old', identifier: 'JOSA-52', title: 'legacy', description: 'superseded by JOSA-53', createdAt: '2026-12-02T00:00:00Z' }),
    issue({ id: 'done', identifier: 'JOSA-53', status: 'done', title: 'replacement' }),
    issue({ id: 'prot', identifier: 'JOSA-1894', title: 'same work item here', createdAt: '2026-12-11T00:00:00Z' }),
  ];
  const found = supersededCandidates(issues, { nowMs: now });
  assert.deepEqual(found.map((f) => f.issue.identifier).sort(), ['JOSA-51', 'JOSA-52']);
});

test('live assign writes; close stays dry-run unless mode is on', async () => {
  const store = new Map([['t1', issue({ id: 't1', identifier: 'JOSA-11', title: 'Fix the code' })]]);
  const patches = [];
  const call = async (method, url, body) => {
    if (method === 'GET' && url.endsWith('/runs')) return { statusCode: 200, json: [] };
    const id = decodeURIComponent(url.split('/')[3] || '');
    if (method === 'GET') return store.has(id) ? { statusCode: 200, json: store.get(id) } : { statusCode: 404, json: {} };
    if (method === 'PATCH') {
      patches.push({ id, body });
      store.set(id, { ...store.get(id), ...body });
      return { statusCode: 200, json: store.get(id) };
    }
    return { statusCode: 500, json: {} };
  };
  const report = {};
  await runHygienePass({
    report, issues: [...store.values()], call, dryRun: false, writerKey: 'k', estopFile: '/no/such/estop',
    nowMs: now, options: { hygieneClose: 'report' }, state: {}, agentsById: agents, readLeases: async () => [],
  });
  assert.equal(report.hygiene.assigned.length, 1);
  assert.equal(patches[0].body.assigneeAgentId, 'ag-codex');
  assert.equal(report.hygiene.closed.length, 0);
});
