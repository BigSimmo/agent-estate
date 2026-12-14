import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const routeProofs = (status, overrides = {}) => ({
  ...Object.fromEntries(routes.map(route => [route, status])), ...overrides,
});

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
const launcher = fileURLToPath(new URL('./paperclip-starts.mjs', import.meta.url));
function recordWithLauncher(queueFile, starts) {
  for (const start of starts) {
    const ack = execFileSync(process.execPath, [launcher, 'record', queueFile], {
      encoding: 'utf8', input: JSON.stringify(start), timeout: 5_000, env: {},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    assert.deepEqual(JSON.parse(ack), { eventId: start.eventId, recorded: true });
  }
}

test('six confirmed starts cannot mask a missed sweep; late completion recovers the same incident', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const opensAtMs = Date.parse(at(-8));
  const deadlineAtMs = Date.parse(at(-3)); // A schedule start exists here, but is not completion evidence.
  const sweep = { opensAtMs, deadlineAtMs, coverage: { fromMs: opensAtMs, throughMs: now }, receipts: [] };
  const missed = validate(queueFile, board, { monitoring: { sweep } });
  assert.equal(missed.coverage.status, 'measured');
  assert.ok(routes.every(route => missed.coverage.routes[route].confirmed === 1));
  assert.equal(missed.monitor?.sweep.status, 'missed');
  assert.equal(missed.monitor.sweep.receiptCount, 0);
  const late = { id: 'synthetic-sweep-completion', atMs: deadlineAtMs };
  const recovered = validate(queueFile, board, { monitoring: { sweep: { ...sweep, receipts: [late, late] } } });
  assert.equal(recovered.monitor.sweep.status, 'recovered');
  assert.equal(recovered.monitor.sweep.incidentKey, missed.monitor.sweep.incidentKey);
  assert.equal(recovered.monitor.sweep.receiptCount, 1);
});

test('Perth digest uses its intended date and independent completion evidence even if start receipts are missing', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const perthDate = '2026-12-14';
  const opensAtMs = Date.parse('2026-12-14T00:30:00Z');
  const deadlineAtMs = Date.parse('2026-12-14T01:00:00Z');
  const coverage = { fromMs: opensAtMs, throughMs: now };
  const prior = { id: 'prior-day', perthDate: '2026-12-13', atMs: opensAtMs };
  const missingReceiptFeed = { ...board, receipts: null };
  const missed = validate(queueFile, missingReceiptFeed, { monitoring: { digest: { perthDate, coverage, receipts: [prior] } } });
  assert.equal(missed.coverage.status, 'unknown');
  assert.equal(missed.monitor?.digest.status, 'missed');
  assert.equal(missed.monitor.digest.opensAtMs, opensAtMs);
  assert.equal(missed.monitor.digest.deadlineAtMs, deadlineAtMs);
  assert.equal(missed.monitor.digest.incidentKey, `paperclip:digest:${perthDate}`);
  for (const [atMs, status] of [[deadlineAtMs - 1, 'ok'], [deadlineAtMs, 'recovered']]) {
    const current = { id: 'current-day', perthDate, atMs };
    const checked = validate(queueFile, missingReceiptFeed, { monitoring: { digest: { perthDate, coverage, receipts: [prior, current] } } });
    assert.equal(checked.monitor.digest.status, status);
    assert.equal(checked.monitor.digest.incidentKey, missed.monitor.digest.incidentKey);
    assert.equal(checked.monitor.digest.receiptCount, 1);
  }
});

test('incomplete evidence reports unknown, not measured zero or a missed completion', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const opensAtMs = Date.parse(at(-8));
  const deadlineAtMs = Date.parse(at(-3));
  const sweep = { opensAtMs, deadlineAtMs, receipts: [], coverage: { fromMs: opensAtMs, throughMs: now + 1 } };
  const digest = { perthDate: '2026-12-14', receipts: [],
    coverage: { fromMs: Date.parse('2026-12-14T00:30:00Z'), throughMs: now - 1 } };
  const receipts = routeFeed(board.receipts.rows, { coveredRoutes: routes.filter(route => route !== 'schedule') });
  const result = validate(queueFile, { ...board, receipts }, { monitoring: { nowMs: now + 1, sweep, digest } });
  assert.deepEqual(result.coverage.routes.schedule, unknown);
  assert.deepEqual(result.coverage.routes.worker, measured(1));
  assert.equal(result.shadow.status, 'healthy');
  assert.deepEqual(result.recoveryCandidates, []);
  for (const check of [result.monitor.sweep, result.monitor.digest]) {
    assert.equal(check.status, 'unknown');
    assert.equal(check.receiptCount, null);
  }
});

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

test('six routes join durable declarations to independent board receipts and shadow readbacks', t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  recordWithLauncher(queueFile, manifest);
  const result = validate(queueFile, board);
  assert.deepEqual(result, { coverage: { status: 'measured',
    routes: Object.fromEntries(routes.map(route => [route, measured(1)])) },
    startProof: { status: 'confirmed', routes: routeProofs('confirmed') }, shadow: healthy, recoveryCandidates: [] });

  const [telegram, ...otherReceipts] = board.receipts.rows;
  const wrongReceipt = { ...telegram, runId: id(9000) };
  const mismatch = validate(queueFile, { ...board, receipts: routeFeed([wrongReceipt, ...otherReceipts]) });
  assert.deepEqual(mismatch.coverage.routes.telegram, measured(0, 1));
  assert.deepEqual(mismatch.startProof, { status: 'unconfirmed', routes: routeProofs('confirmed', {
    telegram: 'receipt-mismatch',
  }) });
  assert.deepEqual(mismatch.shadow, healthy);

  const wrongRun = structuredClone(board);
  wrongRun.runs.rows[0].agentId = id(9001);
  const findings = validate(queueFile, wrongRun);
  assert.deepEqual(findings.coverage, result.coverage);
  assert.equal(findings.shadow.status, 'findings');
  assert.ok(findings.shadow.findings.some(row => row.issue === 'JOSA-1' && row.code === 'untracked-start'));
});

test('a silently empty initialized queue cannot prove that all six routes collected starts', t => {
  const queueFile = queuePath(t);
  openStarts(queueFile).close();
  const board = { issues: feed([]), runs: feed([]), receipts: routeFeed([]) };
  const result = validate(queueFile, board, { startFeed: routeFeed(manifest) }); // Only SQLite supplies starts.
  assert.equal(result.coverage.status, 'measured');
  assert.deepEqual(result.shadow, healthy);
  assert.deepEqual(result.startProof, { status: 'unconfirmed', routes: routeProofs('no-start') });
  recordWithLauncher(queueFile, manifest.map(start => ({ ...start, startedAt: at(-61) })));
  assert.deepEqual(validate(queueFile, board).startProof, result.startProof);
});

test('an absent route cannot be proven by a complete coverage envelope', t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  const omitSubagent = row => row.route !== 'subagent';
  recordWithLauncher(queueFile, manifest.filter(omitSubagent));
  board.receipts = routeFeed(board.receipts.rows.filter(omitSubagent));

  const claimed = validate(queueFile, board);
  assert.equal(claimed.coverage.status, 'measured');
  assert.deepEqual(claimed.startProof, { status: 'unconfirmed', routes: routeProofs('confirmed', {
    subagent: 'no-start',
  }) });
  const missing = validate(queueFile, board, { startFeed: routeFeed([], { coveredRoutes: routes.slice(0, -1) }) });
  assert.deepEqual(missing.coverage.routes.subagent, unknown);
  assert.deepEqual(missing.startProof, { status: 'unconfirmed', routes: routeProofs('confirmed', {
    subagent: 'unknown',
  }) });
  assert.equal(missing.shadow.status, 'unknown');
});

test('a verified queue delivery cannot replace a missing independent receipt', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  board.receipts = routeFeed(board.receipts.rows.filter(row => row.route !== 'worker'));
  const result = validate(queueFile, board);
  assert.deepEqual(result.coverage.routes.worker, measured(0));
  assert.deepEqual(result.shadow, healthy);
  assert.deepEqual(result.startProof, { status: 'unconfirmed', routes: routeProofs('confirmed', {
    worker: 'receipt-mismatch',
  }) });
  assert.deepEqual(result.recoveryCandidates, []);
});

test('readback outage and a missing or corrupt local queue cannot look like measured zero', async t => {
  const queueFile = queuePath(t);
  const board = boardFixture();
  await recordLinked(queueFile, board);
  const outage = validate(queueFile, { receipts: null, issues: null, runs: null });
  assert.equal(outage.coverage.status, 'unknown');
  for (const route of routes) assert.deepEqual(outage.coverage.routes[route], unknown);
  assert.deepEqual(outage.startProof, { status: 'unconfirmed', routes: routeProofs('unknown') });
  assert.deepEqual(outage.shadow, { ...healthy, status: 'unknown',
    coverage: { issues: 'missing', runs: 'missing', starts: 'complete' } });

  const missing = queuePath(t);
  const result = validate(missing, board);
  assert.deepEqual(result.coverage, outage.coverage);
  assert.deepEqual(result.startProof, outage.startProof);
  assert.equal(result.shadow.coverage.starts, 'missing');
  assert.equal(result.shadow.status, 'unknown');
  assert.equal(existsSync(missing), false);
  writeFileSync(missing, 'synthetic corrupt database');
  assert.deepEqual(validate(missing, board), result);
});

test('a lost write ACK across SQLite restart is reconciled by readback without a second issue', async t => {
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
  assert.deepEqual(unresolved.recoveryCandidates, []);

  const issue = await api('GET', `/issues/${issueId}`);
  const trackingReceipt = { eventId: issue.clientRequestId, issueId: issue.id, agentId: issue.assigneeAgentId,
    projectId: issue.projectId, route: 'cli', runId: id(701), startedAt: at(-3), confirmed: true };
  const boardAfterWrite = { ...board, issues: feed([...board.issues.rows, issue]),
    receipts: routeFeed([...board.receipts.rows, trackingReceipt]) };

  q = openStarts(queueFile);
  try {
    q.record(start);
    assert.equal(q.rows().length, 7);
    assert.equal(await q.deliver(start.eventId, api, company), 'uncertain');
    const before = validate(queueFile, boardAfterWrite);
    assert.deepEqual(before.recoveryCandidates, [{ eventId: start.eventId, issueId }]);
    assert.equal(before.shadow.coverage.starts, 'partial');
    assert.equal(q.rows().find(row => row.eventId === start.eventId).delivery, 'uncertain');
    for (const receipts of [
      routeFeed(boardAfterWrite.receipts.rows, { complete: false }),
      routeFeed(boardAfterWrite.receipts.rows, { observedAt: at(-11) }),
      routeFeed(boardAfterWrite.receipts.rows, { coveredRoutes: routes.filter(route => route !== 'cli') }),
      routeFeed([...boardAfterWrite.receipts.rows, { ...trackingReceipt, issueId: id(703) }]),
      routeFeed([...board.receipts.rows, { ...trackingReceipt, runId: id(704) }]),
    ]) {
      assert.deepEqual(validate(queueFile, { ...boardAfterWrite, receipts }).recoveryCandidates, []);
    }
    const [candidate] = before.recoveryCandidates;
    // An older/restored queue can lack the durable reservation. A recovery hint must never turn into a POST.
    const restored = openStarts(queuePath(t));
    try {
      restored.record(start);
      const noCalls = [];
      const staleHintApi = async (method, path) => {
        noCalls.push([method, path]);
        return { id: start.agentId, companyId: company };
      };
      const state = await restored.deliver(candidate.eventId, staleHintApi, company, candidate.issueId);
      assert.equal(state, 'pending');
      assert.deepEqual(noCalls, []);
    } finally { restored.close(); }
    for (const field of ['assigneeUserId', 'executionLockedAt', 'executionRunId', 'checkoutRunId', 'clientRequestId']) {
      const incompleteReadback = async (method, path) => {
        assert.equal(method, 'GET');
        if (path === `/issues/${issueId}`) {
          const { [field]: omitted, ...incomplete } = stored;
          return incomplete;
        }
        return { id: start.agentId, companyId: company };
      };
      assert.equal(await q.deliver(candidate.eventId, incompleteReadback, company, candidate.issueId), 'uncertain', field);
    }
    assert.equal(await q.deliver(candidate.eventId, api, company, candidate.issueId), 'verified');
    assert.equal(await q.deliver(start.eventId, api, company, issueId), 'verified');
  } finally { q.close(); }
  assert.deepEqual(writes, [[`/companies/${company}/issues`, { status: 'backlog',
    title: `Activity receipt: cli ${start.eventId}`, clientRequestId: start.eventId, kvLabels:{'tracking-only':'true'},
    assigneeAgentId: start.agentId, projectId: start.projectId }]]);
  assert.deepEqual(reads, ['/agents/me', `/issues/${issueId}`, '/agents/me', '/agents/me', `/issues/${issueId}`]);

  const recovered = validate(queueFile, boardAfterWrite);
  assert.deepEqual(recovered.recoveryCandidates, []);
  assert.equal(recovered.coverage.status, 'measured');
  assert.deepEqual(recovered.coverage.routes.cli, { ...measured(2), declared: 2, unconfirmed: 0 });
  assert.deepEqual(recovered.shadow, { ...healthy, status: 'findings',
    findings: [{ issue: 'JOSA-700', code: 'untracked-start' }] });
  assert.deepEqual(validate(queueFile, { ...boardAfterWrite, receipts: routeFeed([
    ...boardAfterWrite.receipts.rows, trackingReceipt,
  ]) }), recovered);
});
