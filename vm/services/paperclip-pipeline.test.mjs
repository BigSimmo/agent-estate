import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStarts } from './paperclip-starts.mjs';
import { validatePipeline } from './paperclip-pipeline.mjs';

const routes = ['telegram', 'desktop', 'cli', 'schedule', 'worker', 'subagent'];
const now = Date.parse('2026-12-14T10:00:00.000Z');
const at = minutes => new Date(now + minutes * 60_000).toISOString();
const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const company = id(900);
const feed = (rows, extra) => ({ since: at(-60), observedAt: at(-1), complete: true, rows, ...extra });
const routeFeed = (rows, extra) => feed(rows, { coveredRoutes: routes, ...extra });
const measured = (confirmed, unmatchedReceipts = 0) => ({
  status: 'measured', declared: 1, confirmed, unconfirmed: 1 - confirmed, unmatchedReceipts,
});
const unknown = { status: 'unknown', declared: null, confirmed: null, unconfirmed: null, unmatchedReceipts: null };
const healthy = {
  status: 'healthy', coverage: { issues: 'complete', runs: 'complete', starts: 'complete' }, findings: [], unknowns: [],
};

// Both producers know the synthetic identities; board observations never read SQLite or use delivery status.
const manifest = routes.map((route, i) => ({ route, eventId: id(i + 1), runId: id(i + 101),
  issueId: id(i + 201), agentId: id(901), projectId: id(902), startedAt: at(-3) }));
function boardFixture() {
  const issues = manifest.map((row, i) => ({ id: row.issueId, identifier: `JOSA-${i + 1}`, companyId: company,
    projectId: row.projectId, assigneeAgentId: row.agentId, assigneeUserId: null, status: 'in_progress',
    statusSinceAt: at(-3), checkoutRunId: null, executionRunId: row.runId, executionLockedAt: at(-3) }));
  const runs = manifest.map(row => ({ id: row.runId, issueId: row.issueId, agentId: row.agentId,
    status: 'running', startedAt: at(-3), lastUsefulActionAt: null, nextCheckpointAt: null }));
  const receipts = manifest.map(({ issueId, ...identity }) => ({ ...identity,
    issueId: issues.find(issue => issue.executionRunId === identity.runId).id, confirmed: true }));
  return { issues: feed(issues), runs: feed(runs), receipts: routeFeed(receipts) };
}
function queuePath(t) {
  const dir = mkdtempSync(fileURLToPath(new URL('../../.paperclip-pipeline-', import.meta.url)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'starts.sqlite');
}
const validate = (queueFile, board, extra) => validatePipeline({ queueFile, since: at(-60), through: at(-2),
  startFeed: routeFeed([]), ...board, ...extra }, now);

async function recordLinked(queueFile, board) {
  const q = openStarts(queueFile);
  try {
    for (const start of manifest) {
      q.record(start);
      const reads = [];
      const state = await q.deliver(start.eventId, async (method, path) => {
        reads.push([method, path]);
        if (path === '/agents/me') return { id: start.agentId, companyId: company };
        return board.issues.rows.find(issue => path === `/issues/${issue.id}`);
      }, company);
      assert.equal(state, 'verified');
      assert.deepEqual(reads, [['GET', '/agents/me'], ['GET', `/issues/${start.issueId}`]]);
    }
  } finally { q.close(); }
}

test('six routes join durable declarations to independent board receipts and shadow readbacks', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const result = validate(queueFile, board);
  assert.deepEqual(result, { coverage: { status: 'measured',
    routes: Object.fromEntries(routes.map(route => [route, measured(1)])) }, shadow: healthy });

  const [telegram, ...otherReceipts] = board.receipts.rows;
  const wrongReceipt = { ...telegram, runId: id(9000) };
  const mismatch = validate(queueFile, { ...board, receipts: routeFeed([wrongReceipt, ...otherReceipts]) });
  assert.deepEqual(mismatch.coverage.routes.telegram, measured(0, 1));
  assert.deepEqual(mismatch.shadow, healthy);

  const wrongRun = structuredClone(board);
  wrongRun.runs.rows[0].agentId = id(9001);
  const findings = validate(queueFile, wrongRun);
  assert.deepEqual(findings.coverage, result.coverage);
  assert.equal(findings.shadow.status, 'findings');
  assert.ok(findings.shadow.findings.some(row => row.issue === 'JOSA-1' && row.code === 'untracked-start'));
});

test('readback outage and a missing or corrupt local queue cannot look like measured zero', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const outage = validate(queueFile, { receipts: null, issues: null, runs: null });
  assert.equal(outage.coverage.status, 'unknown');
  for (const route of routes) assert.deepEqual(outage.coverage.routes[route], unknown);
  assert.deepEqual(outage.shadow, { ...healthy, status: 'unknown',
    coverage: { issues: 'missing', runs: 'missing', starts: 'complete' } });

  const missing = queuePath(t);
  const result = validate(missing, board);
  assert.deepEqual(result.coverage, outage.coverage);
  assert.equal(result.shadow.coverage.starts, 'missing');
  assert.equal(result.shadow.status, 'unknown');
  assert.equal(existsSync(missing), false);
  writeFileSync(missing, 'synthetic corrupt database');
  assert.deepEqual(validate(missing, board), result);
});

test('replaying a lost write across SQLite restart verifies by readback without a second issue', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const start = { ...manifest[2], eventId: id(700), runId: id(701), issueId: null };
  const issueId = id(702);
  const writes = [];
  const reads = [];
  // The fixture service saves the write but loses its response. Independent GET only sees stored board state.
  let stored;
  const api = async (method, path, payload) => {
    if (method === 'POST') {
      writes.push([path, payload]);
      stored = { ...payload, id: issueId, companyId: company, identifier: 'JOSA-700', statusSinceAt: at(-3),
        assigneeUserId: null, checkoutRunId: null, executionRunId: null, executionLockedAt: null };
      throw Error('synthetic lost write response');
    }
    reads.push(path);
    if (path === '/agents/me') return { id: start.agentId, companyId: company };
    if (path === `/issues/${issueId}`) return structuredClone(stored);
  };
  let q = openStarts(queueFile);
  try {
    q.record(start);
    assert.equal(await q.deliver(start.eventId, async () => { throw Error('synthetic outage'); }, company), 'pending');
    assert.equal(await q.deliver(start.eventId, api, company), 'uncertain');
  } finally { q.close(); }

  const unresolved = validate(queueFile, board);
  assert.deepEqual(unresolved.coverage.routes.cli, { ...measured(1), declared: 2, unconfirmed: 1 });
  assert.equal(unresolved.shadow.status, 'unknown');
  assert.equal(unresolved.shadow.coverage.starts, 'partial');

  q = openStarts(queueFile);
  try {
    q.record(start);
    assert.equal(q.rows().length, 7);
    assert.equal(await q.deliver(start.eventId, api, company), 'uncertain');
    assert.equal(await q.deliver(start.eventId, api, company, issueId), 'verified');
    assert.equal(await q.deliver(start.eventId, api, company, issueId), 'verified');
  } finally { q.close(); }
  assert.deepEqual(writes, [[`/companies/${company}/issues`, { status: 'backlog',
    title: `Activity receipt: cli ${start.eventId}`, clientRequestId: start.eventId, kvLabels:{'tracking-only':'true'},
    assigneeAgentId: start.agentId, projectId: start.projectId }]]);
  assert.deepEqual(reads, ['/agents/me', '/agents/me', '/agents/me', `/issues/${issueId}`]);

  const issue = await api('GET', `/issues/${issueId}`);
  const trackingReceipt = { eventId: issue.clientRequestId, issueId: issue.id, agentId: issue.assigneeAgentId,
    projectId: issue.projectId, route: 'cli', runId: id(701), startedAt: at(-3), confirmed: true };
  const boardAfterReplay = { ...board, issues: feed([...board.issues.rows, issue]),
    receipts: routeFeed([...board.receipts.rows, trackingReceipt]) };
  const recovered = validate(queueFile, boardAfterReplay);
  assert.equal(recovered.coverage.status, 'measured');
  assert.deepEqual(recovered.coverage.routes.cli, { ...measured(2), declared: 2, unconfirmed: 0 });
  assert.deepEqual(recovered.shadow, { ...healthy, status: 'findings',
    findings: [{ issue: 'JOSA-700', code: 'untracked-start' }] });
  assert.deepEqual(validate(queueFile, { ...boardAfterReplay, receipts: routeFeed([
    ...boardAfterReplay.receipts.rows, trackingReceipt,
  ]) }), recovered);
});
