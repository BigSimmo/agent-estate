import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as bridge from './paperclip-start-bridge.mjs';
import { openStarts } from './paperclip-starts.mjs';

const companyId = randomUUID();
const origins = ['telegram', 'desktop', 'cli', 'schedule', 'worker', 'subagent'];
const queuePath = () => join(mkdtempSync(join(tmpdir(), 'josa-start-bridge-')), 'queue.db');
const sample = (route = 'cli', issueId = null) => ({
  eventId: randomUUID(), runId: randomUUID(), issueId, agentId: randomUUID(),
  projectId: randomUUID(), startedAt: '2026-12-14T00:00:00.000Z', route,
});
function rows(queueFile) {
  const q = openStarts(queueFile);
  try { return q.rows(); } finally { q.close(); }
}

test('local ingress records exactly the start metadata for all six origins, even with no client', () => {
  const queueFile = queuePath();
  const starts = origins.map(route => sample(route));
  for (const start of starts) {
    assert.deepEqual(bridge.recordStart(queueFile, start), { eventId: start.eventId, recorded: true });
    bridge.recordStart(queueFile, start);
  }
  const start = starts[0];
  for (const bad of [null, { ...start, transcript: 'synthetic' }, { ...start, route: 'unknown' },
    { ...start, eventId: ` ${start.eventId}` }, { ...start, startedAt: '2026-12-14' },
    { ...start, agentId: randomUUID() }, { ...start, eventId: randomUUID() },
    Object.create(start), { ...start, [Symbol()]: 'synthetic' }]) {
    assert.throws(() => bridge.recordStart(queueFile, bad));
  }
  assert.deepEqual(rows(queueFile), starts.map(start => ({ ...start, delivery: 'pending' })));
});

function fakeBoard(start, { loseResponse = false, linked = false } = {}) {
  const calls = [];
  const issueId = start.issueId ?? randomUUID();
  const actor = { id: start.agentId, companyId };
  const unclaimed = { assigneeUserId: null, executionRunId: null, checkoutRunId: null, executionLockedAt: null };
  let issue = linked ? { id: issueId, companyId, projectId: start.projectId, assigneeAgentId: start.agentId,
    executionRunId: start.runId, checkoutRunId: null } : null;
  return {
    calls, issueId, actor,
    get issue() { return issue; },
    set issue(value) { issue = value; },
    async api(method, path, body) {
      calls.push([method, path, body]);
      if (method === 'GET' && path === '/agents/me') return { ...actor };
      if (method === 'POST' && path === `/companies/${companyId}/issues`) {
        issue = { ...body, ...unclaimed, companyId, id: issueId };
        if (loseResponse) throw Error('synthetic lost response');
        return { id: issueId }; // An acknowledgement is not an independent receipt.
      }
      if (method === 'GET' && path === `/issues/${issueId}`) return structuredClone(issue);
      throw Error('unexpected request');
    },
  };
}
const delivery = (queueFile, start, api) => ({ queueFile, eventId: start.eventId, companyId, api });

test('all six origins get one tracking-only POST and exact independent readback', async () => {
  const queueFile = queuePath();
  for (const route of origins) {
    const start = sample(route);
    bridge.recordStart(queueFile, start);
    const board = fakeBoard(start);
    const options = delivery(queueFile, start, board.api);
    assert.equal(await bridge.deliverStart(options), 'verified');
    assert.equal(await bridge.deliverStart(options), 'verified');
    assert.deepEqual(board.calls, [
      ['GET', '/agents/me', undefined],
      ['POST', `/companies/${companyId}/issues`, { projectId: start.projectId,
        assigneeAgentId: start.agentId, status: 'backlog', title: `Activity receipt: ${route} ${start.eventId}`,
        kvLabels: { 'tracking-only': 'true', 'start-event': start.eventId } }],
      ['GET', `/issues/${board.issueId}`, undefined],
    ]);
    assert.deepEqual(rows(queueFile).find(row => row.eventId === start.eventId),
      { ...start, issueId: board.issueId, delivery: 'verified' });
  }
});

test('a POST target is not proof: require marker, identity and inactive tracking state on the GET', async () => {
  const queueFile = queuePath();
  const start = sample();
  bridge.recordStart(queueFile, start);
  const board = fakeBoard(start);
  const options = delivery(queueFile, start, async (method, path, body) => {
    const response = await board.api(method, path, body);
    if (path.startsWith('/issues/')) response.kvLabels = { 'tracking-only': 'true' };
    return response;
  });
  assert.equal(await bridge.deliverStart(options), 'uncertain');
  const exact = board.issue;
  for (const wrong of [
    { kvLabels: { 'tracking-only': 'true', 'start-event': randomUUID() } }, { id: randomUUID() },
    { companyId: randomUUID() }, { assigneeAgentId: randomUUID() }, { projectId: randomUUID() },
    { title: 'synthetic mismatch' }, { status: 'todo' }, { kvLabels: {} },
    { assigneeUserId: randomUUID() }, { executionRunId: start.runId },
    { checkoutRunId: start.runId }, { executionLockedAt: start.startedAt },
  ]) {
    board.issue = { ...exact, ...wrong };
    assert.equal(await bridge.deliverStart({ ...options, api: board.api }), 'uncertain', Object.keys(wrong)[0]);
  }
  board.issue = exact;
  assert.equal(await bridge.deliverStart({ ...options, api: board.api }), 'verified');
  assert.equal(board.calls.filter(([method]) => method === 'POST').length, 1);
});

test('linked starts only read, verify the exact run, and reject a different actor or company', async () => {
  const queueFile = queuePath();
  const start = sample('worker', randomUUID());
  bridge.recordStart(queueFile, start);
  const board = fakeBoard(start, { linked: true });
  const options = delivery(queueFile, start, board.api);
  board.actor.id = randomUUID();
  assert.equal(await bridge.deliverStart(options), 'pending');
  board.actor.id = start.agentId;
  board.actor.companyId = randomUUID();
  assert.equal(await bridge.deliverStart(options), 'pending');
  assert.deepEqual(board.calls.map(([, path]) => path), ['/agents/me', '/agents/me']);
  board.actor.companyId = companyId;
  board.issue.checkoutRunId = randomUUID();
  assert.equal(await bridge.deliverStart(options), 'pending');
  board.issue.checkoutRunId = null;
  assert.equal(await bridge.deliverStart(options), 'verified');
  assert.ok(board.calls.every(([method]) => method === 'GET'));
});

test('a recovery hint cannot create a receipt issue or replay a lost response across opens', async () => {
  const queueFile = queuePath();
  const start = sample();
  const board = fakeBoard(start, { loseResponse: true });
  const options = delivery(queueFile, start, board.api);
  const candidate = { ...options, candidateIssueId: board.issueId };
  bridge.recordStart(queueFile, start);
  assert.equal(await bridge.deliverStart(candidate), 'pending');
  assert.deepEqual(board.calls, []);
  assert.equal(await bridge.deliverStart(options), 'uncertain');
  assert.equal(await bridge.deliverStart(options), 'uncertain');
  assert.equal(await bridge.deliverStart({ ...candidate, candidateIssueId: randomUUID() }), 'uncertain');
  assert.equal(await bridge.deliverStart(candidate), 'verified');
  assert.equal(board.calls.filter(([method]) => method === 'POST').length, 1);
});

test('stalled transport is aborted, and late POST response cannot cause a readback or retry', { timeout: 2_000 }, async () => {
  const queueFile = queuePath();
  const start = sample();
  bridge.recordStart(queueFile, start);
  let lateResponse, signal;
  const calls = [];
  const api = (method, path, _body, opts) => {
    calls.push([method, path]);
    signal = opts.signal;
    if (method === 'POST') return new Promise(resolve => { lateResponse = resolve; });
    return { id: start.agentId, companyId };
  };
  const options = { ...delivery(queueFile, start, api), timeoutMs: 60 };
  assert.equal(await bridge.deliverStart(options), 'uncertain');
  assert.equal(signal.aborted, true);
  lateResponse({ id: randomUUID() });
  assert.equal(await bridge.deliverStart(options), 'uncertain');
  assert.deepEqual(calls, [['GET', '/agents/me'], ['POST', `/companies/${companyId}/issues`], ['GET', '/agents/me']]);
  assert.deepEqual(rows(queueFile), [{ ...start, delivery: 'uncertain' }]);
});

test('timeout before dispatch leaves a pending start, and racing deliveries cannot duplicate POST', { timeout: 2_000 }, async () => {
  const queueFile = queuePath();
  const start = sample();
  const board = fakeBoard(start);
  bridge.recordStart(queueFile, start);
  const calls = [];
  const stalled = (method, path) => {
    calls.push([method, path]);
    return new Promise(() => {});
  };
  assert.equal(await bridge.deliverStart({ ...delivery(queueFile, start, stalled), timeoutMs: 40 }), 'pending');
  assert.deepEqual(calls, [['GET', '/agents/me']]);
  const options = delivery(queueFile, start, board.api);
  const results = await Promise.all([bridge.deliverStart(options), bridge.deliverStart(options)]);
  assert.ok(results.includes('verified'));
  assert.equal(board.calls.filter(([method]) => method === 'POST').length, 1);
  assert.equal(rows(queueFile)[0].delivery, 'verified');
});
