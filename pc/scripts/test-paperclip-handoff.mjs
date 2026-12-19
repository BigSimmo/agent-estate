#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertSafePayload, assertTargetRunnable, buildCreateClientRequestId, expandAgentMentions, filterBlockingLiveRuns } from './paperclip-handoff.mjs';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'paperclip-handoff.mjs');
const V4_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const V5_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BAD_REQUEST_IDS = ['00000000-0000-0000-8000-000000000001', '00000000-0000-4000-0000-000000000001'];

test('create request IDs are deterministic UUIDs for retries', () => {
  const input = { title: 'Synthetic create', toAgent: 'codex' };
  const id = buildCreateClientRequestId(input);
  assert.match(id, V5_UUID);
  assert.equal(buildCreateClientRequestId(input), id);
  assert.notEqual(buildCreateClientRequestId({ ...input, handoffId: 'another request' }), id);
  assert.equal(buildCreateClientRequestId({ explicitId: id.toUpperCase() }), id);
});

test('create rejects request IDs with invalid UUID versions or variants', () => {
  for (const explicitId of BAD_REQUEST_IDS) {
    assert.throws(() => buildCreateClientRequestId({ explicitId }), /--client-request-id must be a valid UUID/);
  }
});

// 1. Mention expansion
const agents = [
  { id: '5ba497e4-5334-44ca-b6bc-d3edd50d2e87', name: 'codex' },
  { id: 'c0ae8356-0fcb-4a9e-b0ee-261aac71383c', name: 'hermes-cloud' },
];
const expanded = expandAgentMentions('Handing off to @codex, cc @hermes-cloud (not [@codex](agent://x))', agents);
assert.ok(expanded.includes('[@codex](agent://5ba497e4-5334-44ca-b6bc-d3edd50d2e87)'));
assert.ok(expanded.includes('[@hermes-cloud](agent://c0ae8356-0fcb-4a9e-b0ee-261aac71383c)'));

// 2. PHI & secret rejection
// Josh, 19 Dec 2026: only a UMRN next to a likely name blocks; a bare UMRN or a health.wa.gov.au mention passes.
assert.throws(() => assertSafePayload({ comment: 'Patient: Jane Citizen UMRN 12345' }), /safety guard/);
assert.doesNotThrow(() => assertSafePayload({ comment: 'Patient UMRN 12345' }));
assert.doesNotThrow(() => assertSafePayload({ comment: 'Email at health.wa.gov.au' }));
assert.throws(() => assertSafePayload({ title: `Leak ${['pcp', '_'].join('')}abc123456789` }), /safety guard|token prefix/);

// 3. Paused / interactive-only seat rejection
assert.throws(() => assertTargetRunnable({ name: 'grokbot', status: 'paused' }, false), /not runnable/);
assert.doesNotThrow(() => assertTargetRunnable({ name: 'grokbot', status: 'idle' }, false));
assert.throws(() => assertTargetRunnable({ name: 'claude-desktop', status: 'idle' }, false), /not runnable/);
assert.doesNotThrow(() => assertTargetRunnable({ name: 'codex', status: 'idle' }, false));
assert.doesNotThrow(() => assertTargetRunnable({ name: 'grokbot', status: 'paused' }, true));

// 3b. In-run live-runs filtering excludes caller's own runId
assert.equal(filterBlockingLiveRuns([{ id: 'run-self' }], 'run-self').length, 0);
assert.equal(filterBlockingLiveRuns([{ id: 'run-self' }, { id: 'run-other' }], 'run-self').length, 1);
assert.throws(() => filterBlockingLiveRuns(null), /could not be verified/);
assert.throws(() => filterBlockingLiveRuns([null]), /could not be verified/);

// 4. Dry-run CLI execution for handoff & create
const handoffOut = JSON.parse(
  execFileSync(process.execPath, [
    HELPER,
    'handoff',
    '--from', 'antigravity',
    '--to', 'codex',
    '--issue', 'JOSA-1',
    '--comment', '@codex Please verify PR diff',
    '--dry-run',
  ], { encoding: 'utf8' })
);
assert.equal(handoffOut.ok, true);
assert.equal(handoffOut.dryRun, true);
assert.deepEqual(handoffOut.steps, ['comment', 'release', 'patch_assignee']);
assert.equal(handoffOut.wakeup, 'managed_by_paperclip');
assert.ok(handoffOut.expandedComment.startsWith('[antigravity] '));
assert.ok(handoffOut.expandedComment.includes('codex Please verify PR diff'));
assert.ok(!handoffOut.expandedComment.includes('agent://'));

const handoffNoWakeOut = JSON.parse(
  execFileSync(process.execPath, [
    HELPER,
    'handoff',
    '--from', 'antigravity',
    '--to', 'codex',
    '--issue', 'JOSA-1',
    '--comment', '@codex Verify --no-wake',
    '--no-wake',
    '--dry-run',
  ], { encoding: 'utf8' })
);
assert.equal(handoffNoWakeOut.wakeup, 'defer_on_assignment');
assert.deepEqual(handoffNoWakeOut.steps, ['comment', 'release', 'patch_assignee']);

const createOut = JSON.parse(
  execFileSync(process.execPath, [
    HELPER,
    'create',
    '--from', 'claude-cli',
    '--to', 'hermes-cloud',
    '--project', 'Agent Ops',
    '--title', 'Verify cloud proxy',
    '--description', '@hermes-cloud check Tailscale route',
    '--wake',
    '--dry-run',
  ], { encoding: 'utf8' })
);
assert.equal(createOut.ok, true);
assert.equal(createOut.to, 'hermes-cloud');
assert.equal(createOut.wake, true);

// 5. Dry-run allows grokbot and blocks interactive-only claude-desktop
const grokCreateOut = JSON.parse(
  execFileSync(process.execPath, [
    HELPER,
    'create',
    '--from', 'antigravity',
    '--to', 'grokbot',
    '--title', 'Test grokbot create',
    '--dry-run',
  ], { encoding: 'utf8' })
);
assert.equal(grokCreateOut.ok, true);
assert.equal(grokCreateOut.to, 'grokbot');

let failedOnInteractiveDesktop = false;
try {
  execFileSync(process.execPath, [
    HELPER,
    'create',
    '--from', 'antigravity',
    '--to', 'claude-desktop',
    '--title', 'Test',
    '--dry-run',
  ], { encoding: 'utf8', stdio: 'pipe' });
} catch {
  failedOnInteractiveDesktop = true;
}
assert.equal(failedOnInteractiveDesktop, true);

const issueId = '00000000-0000-4000-8000-000000000001';
const companyId = '00000000-0000-4000-8000-000000000002';
const sourceId = '00000000-0000-4000-8000-000000000003';
const targetId = '00000000-0000-4000-8000-000000000004';
const runId = '00000000-0000-4000-8000-000000000005';
const fixtureAuth = 'synthetic-fixture-only';
const issuePath = `/api/issues/${issueId}`;
const commentPath = `${issuePath}/comments`;
const wakePath = `/api/agents/${targetId}/wakeup`;
const otherId = '00000000-0000-4000-8000-000000000006';
let state;

function currentIssue() {
  return {
    id: issueId, identifier: 'TST-1', companyId, statusVersion: state.version,
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, state.clock)).toISOString(),
    assigneeAgentId: state.assignee, assigneeUserId: state.userOwner, status: state.status,
    checkoutRunId: state.locked ? state.lockRun : null, executionRunId: null, executionLockedAt: null,
  };
}

const server = http.createServer(async (req, res) => {
  const { method, url } = req;
  state.requests.push(`${method} ${url}`);
  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const bearerScheme = ['Bear', 'er '].join('');
  if (req.headers.authorization !== `${bearerScheme}${fixtureAuth}` ||
      (method !== 'GET' && req.headers['x-paperclip-run-id'] !== (state.board ? undefined : runId))) {
    state.unexpected++;
    return reply(403, { error: 'Unexpected fixture authorization' });
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  if (method === 'GET' && url === `/api/companies/${companyId}/agents`) {
    return reply(200, [
      { id: sourceId, name: 'codex', status: 'idle' },
      { id: targetId, name: 'claude-cli', status: state.paused ? 'paused' : 'idle' },
    ]);
  }
  if (method === 'GET' && url === '/api/agents/me') {
    return reply(200, { id: state.wrongPrincipal ? otherId : sourceId, companyId });
  }
  if (method === 'GET' && url === '/api/companies/' + companyId + '/projects') {
    return reply(200, [{ id: otherId, name: 'Agent Ops' }]);
  }
  if (method === 'POST' && url === '/api/companies/' + companyId + '/issues') {
    assert.equal(body.assigneeAgentId, targetId);
    assert.equal(body.status, 'todo');
    assert.match(body.clientRequestId, V5_UUID);
    state.wakes++;
    return reply(201, { id: issueId, identifier: 'TST-1', assigneeAgentId: targetId, status: 'todo' });
  }
  if (method === 'GET' && url === issuePath) {
    return reply(200, state.invalidIssue ? { ...currentIssue(), statusVersion: null } : currentIssue());
  }
  if (method === 'GET' && url === `${issuePath}/live-runs`) {
    if (state.malformedRuns) return reply(200, {});
    if (state.board) return reply(200, []);
    return reply(200, [
      { id: runId, agentId: state.wrongActor ? otherId : sourceId },
      ...(state.busy ? [{ id: 'other-run', agentId: otherId }] : []),
    ]);
  }
  if (method === 'GET' && url === commentPath) return reply(200, state.hideComments ? [] : state.comments);
  if (method === 'GET' && url.startsWith(`${commentPath}/`)) {
    const comment = state.comments.find(({ id }) => url === `${commentPath}/${id}`);
    return comment ? reply(200, comment) : reply(404, { error: 'Unknown fixture comment' });
  }
  if (method === 'POST' && url === commentPath && typeof body.body === 'string') {
    assert.match(body.clientRequestId, V4_UUID);
    assert.ok(!body.body.includes('agent://'));
    assert.match(body.body, /\n\n<!-- paperclip-handoff:v2:/);
    assert.ok(!body.body.includes('\\n'));
    const id = '00000000-0000-4000-8000-' + String(100 + state.comments.length).padStart(12, '0');
    const comment = { id, issueId, authorAgentId: state.board ? null : state.wrongAuthor ? otherId : sourceId,
      authorUserId: state.board ? 'fixture-board-user' : null, createdByRunId: state.board ? null : state.wrongCommentRun ? otherId : runId,
      clientRequestId: state.board ? body.clientRequestId : null, body: body.body };
    state.comments.push(comment);
    if (state.changeAfterComment) {
      state.assignee = otherId;
      state.version++;
    }
    if (state.loseCommentResponse) return reply(503, { error: 'Synthetic response failure after comment stored' });
    return reply(200, comment);
  }
  if (method === 'POST' && url === `${issuePath}/release`) {
    state.locked = false;
    state.assignee = null;
    state.status = state.status === 'in_progress' ? 'todo' : state.status;
    state.version++;
    state.clock++;
    if (state.loseReleaseResponse) return reply(503, { error: 'Synthetic response failure after release' });
    return reply(200, currentIssue());
  }
  if (method === 'POST' && url === issuePath + '/admin/force-release') {
    assert.ok(state.board);
    state.locked = false;
    state.clock++;
    return reply(200, { issue: currentIssue() });
  }
  if (method === 'PATCH' && url === issuePath && body.assigneeAgentId === targetId) {
    assert.ok(!Object.hasOwn(body, 'expectedStatusVersion'));
    if (state.rejectPatch) return reply(409, { error: 'Synthetic conflict after release' });
    if (body.deferWakeForGoal) assert.deepEqual(Object.keys(body).sort(), ['assigneeAgentId', 'deferWakeForGoal']);
    if (state.noPatchApplied) return reply(200, currentIssue());
    state.assignee = targetId;
    state.status = body.status ?? state.status;
    state.version++;
    state.clock++;
    if (!body.deferWakeForGoal && !['backlog', 'done', 'cancelled'].includes(state.status)) state.wakes++;
    if (state.losePatchResponse) return reply(503, { error: 'Synthetic response failure after server wake' });
    const assigned = currentIssue();
    if (state.changeAfterPatch) {
      state.assignee = otherId;
      state.version++;
    }
    return reply(200, assigned);
  }
  state.unexpected++;
  return reply(400, { error: 'Unexpected fixture request' });
});

function resetFixture(overrides = {}) {
  state = { requests: [], comments: [], locked: true, lockRun: runId, assignee: sourceId, userOwner: null,
    status: 'in_progress', version: 10, clock: 0, wakes: 0, unexpected: 0, ...overrides };
}

test('loopback handoff, recovery and assignment wake', async (t) => {
const home = mkdtempSync(path.join(tmpdir(), 'handoff-'));
t.after(() => rmSync(home, { recursive: true, force: true }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
assert.notEqual(port, 3100);
const origin = `http://127.0.0.1:${port}`;
const preload = `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
cp.execFileSync = () => { throw new Error('Fixture forbids registry and subprocess calls'); };
syncBuiltinESMExports();
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  if (new URL(url).origin !== ${JSON.stringify(origin)}) throw new Error('Fixture forbids external network');
  return realFetch(url, { ...options, redirect: 'error' });
};`;
const env = Object.fromEntries(['SystemRoot', 'WINDIR'].filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
Object.assign(env, {
  HOME: home, USERPROFILE: home,
  PAPERCLIP_API_URL: origin,
  PAPERCLIP_COMPANY_ID: companyId,
  PAPERCLIP_RUN_ID: runId,
  PAPERCLIP_API_KEY: fixtureAuth,
  PAPERCLIP_AGENT_KEY_CODEX: fixtureAuth,
  NODE_USE_ENV_PROXY: '0',
  NO_PROXY: '127.0.0.1',
});

async function invoke(...command) {
  state.requests.length = 0;
  const childEnv = { ...env };
  if (state.board) {
    delete childEnv.PAPERCLIP_RUN_ID;
    delete childEnv.PAPERCLIP_API_KEY;
  }
  const child = spawn(process.execPath, [
    '--import', `data:text/javascript;base64,${Buffer.from(preload).toString('base64')}`,
    HELPER, ...command,
  ], { env: childEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { err += chunk; });
  const timeout = setTimeout(() => child.kill(), 15_000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.ok(code === 0 || code === 1, 'Expected ordinary CLI exit');
    const diagnostics = err.trim().split(/\r?\n/).filter(Boolean);
    const result = JSON.parse(code === 0 ? out : diagnostics.pop());
    if (code !== 0) assert.equal(out, '');
    for (const diagnostic of diagnostics) assert.match(diagnostic, /^\[warn: missing 4-line receipt \(.+\)\]$/);
    assert.equal(result.ok, code === 0);
    assert.equal(state.unexpected, 0);
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

const handoff = (...flags) => invoke('handoff', '--from', 'codex', '--to', 'claude-cli',
  '--issue', issueId, '--comment', 'Synthetic handoff fixture', ...flags);

const writes = () => state.requests.filter((request) => !request.startsWith('GET '));
const comment = `POST ${commentPath}`;
const release = `POST ${issuePath}/release`;
const assign = `PATCH ${issuePath}`;
const recover = (receipt, { explicitComment = true } = {}) => [
  '--attempt-id', receipt.attemptId, '--source-version', String(receipt.sourceVersion),
  ...(receipt.releasedAt ? ['--released-at', receipt.releasedAt] : []),
  ...(explicitComment && receipt.commentId ? ['--resume-comment-id', receipt.commentId] : []),
];

try {
  resetFixture();
  const completed = await handoff();
  assert.equal(completed.wakeup, 'managed_by_paperclip');
  assert.equal(completed.assignmentVersion, 12);
  assert.deepEqual(writes(), [comment, release, assign]);
  assert.deepEqual([state.comments.length, state.locked, state.assignee, state.wakes], [1, false, targetId, 1]);
  assert.equal((await handoff()).outcome, 'already_assigned');
  assert.deepEqual(writes(), []);
  assert.match((await handoff('--resume', 'wake')).error, /Wake-only recovery is disabled/);
  assert.deepEqual(writes(), []);

  resetFixture({ losePatchResponse: true });
  const assignedWithUncertainResponse = await handoff();
  assert.deepEqual([assignedWithUncertainResponse.outcome, assignedWithUncertainResponse.failedStep,
    assignedWithUncertainResponse.httpStatus], ['incomplete', 'assignment', 503]);
  assert.deepEqual([state.assignee, state.wakes], [targetId, 1]);
  assert.equal((await handoff(...recover(assignedWithUncertainResponse))).outcome, 'already_assigned');
  assert.deepEqual(writes(), []);
  state.assignee = otherId;
  state.version++;
  assert.equal((await handoff(...recover(assignedWithUncertainResponse))).ok, false);
  assert.deepEqual(writes(), []);

  resetFixture({ rejectPatch: true });
  const patchFailure = await handoff();
  assert.deepEqual([patchFailure.failedStep, patchFailure.httpStatus], ['assignment', 409]);
  assert.deepEqual([patchFailure.assignee, patchFailure.status, patchFailure.requestedAssignee,
    patchFailure.requestedStatus], [null, 'todo', 'claude-cli', 'todo']);
  assert.deepEqual(patchFailure.progress, { comment: 'confirmed', release: 'confirmed', assignment: 'unconfirmed', wakeup: 'unverified' });
  assert.deepEqual(writes(), [comment, release, assign]);
  assert.deepEqual([state.comments.length, state.locked, state.assignee, state.wakes], [1, false, null, 0]);
  state.rejectPatch = false;
  state.hideComments = true;
  assert.equal((await handoff(...recover(patchFailure, { explicitComment: false }),
    '--resume-comment-id', '00000000-0000-4000-8000-000000000099')).ok, false);
  assert.deepEqual(writes(), []);
  state.comments[0].authorAgentId = otherId;
  assert.match((await handoff(...recover(patchFailure))).error, /author could not be verified/);
  assert.deepEqual(writes(), []);
  state.comments[0].authorAgentId = sourceId;
  state.comments[0].createdByRunId = otherId;
  assert.match((await handoff(...recover(patchFailure))).error, /author could not be verified/);
  assert.deepEqual(writes(), []);
  state.comments[0].createdByRunId = runId;
  state.clock++;
  assert.match((await handoff(...recover(patchFailure))).error, /outside this handoff/);
  assert.deepEqual(writes(), []);
  state.clock--;
  assert.equal((await handoff(...recover(patchFailure))).ok, true);
  assert.deepEqual(writes(), [assign]);
  assert.deepEqual([state.comments.length, state.wakes], [1, 1]);

  resetFixture({ loseCommentResponse: true });
  const commentFailure = await handoff('--no-wake');
  assert.equal(commentFailure.failedStep, 'comment');
  assert.deepEqual(writes(), [comment]);
  state.loseCommentResponse = false;
  assert.match((await handoff('--no-wake')).error, /annotation.*already exists/);
  assert.deepEqual(writes(), []);
  assert.equal((await handoff('--no-wake', ...recover(commentFailure))).wakeup, 'deferred_by_request');
  assert.deepEqual(writes(), [release, assign]);
  assert.deepEqual([state.comments.length, state.wakes], [1, 0]);

  resetFixture({ loseReleaseResponse: true });
  const releaseFailure = await handoff();
  assert.equal(releaseFailure.failedStep, 'release');
  assert.deepEqual(writes(), [comment, release]);
  assert.equal((await handoff(...recover(releaseFailure))).ok, false);
  assert.deepEqual(writes(), []);

  for (const [overrides, expected] of [
    [{ assignee: otherId }, /outside this handoff/],
    [{ assignee: null }, /outside this handoff/],
    [{ userOwner: 'fixture-user' }, /outside this handoff/],
    [{ malformedRuns: true }, /could not be verified/],
    [{ invalidIssue: true }, /could not be verified/],
    [{ wrongPrincipal: true }, /authenticated agent does not match/],
    [{ wrongActor: true }, /does not belong to the sender/],
    [{ lockRun: otherId }, /lock is held by a different run/],
    [{ busy: true }, /1 live run/],
    [{ paused: true }, /not runnable/],
  ]) {
    resetFixture(overrides);
    assert.match((await handoff()).error, expected);
    assert.deepEqual(writes(), []);
  }
  resetFixture({ busy: true });
  assert.match((await handoff('--force')).error, /1 live run/);
  assert.deepEqual(writes(), []);

  resetFixture({ wrongAuthor: true });
  assert.equal((await handoff()).failedStep, 'comment');
  assert.deepEqual(writes(), [comment]);
  resetFixture({ wrongCommentRun: true });
  assert.equal((await handoff()).failedStep, 'comment');
  assert.deepEqual(writes(), [comment]);
  resetFixture({ changeAfterComment: true });
  assert.equal((await handoff()).failedStep, 'release');
  assert.deepEqual(writes(), [comment]);
  resetFixture({ noPatchApplied: true });
  assert.equal((await handoff()).failedStep, 'assignment');
  assert.deepEqual(writes(), [comment, release, assign]);
  assert.equal(state.wakes, 0);
  resetFixture({ changeAfterPatch: true });
  assert.equal((await handoff()).failedStep, 'assignment');
  assert.deepEqual(writes(), [comment, release, assign]);
  assert.equal(state.wakes, 1);
  assert.ok(!state.requests.includes('POST ' + wakePath));

  resetFixture({ locked: false, loseCommentResponse: true });
  const earlier = await handoff();
  state.loseCommentResponse = false;
  state.version += 2; // Source -> unrelated assignee -> source.
  assert.match((await handoff(...recover(earlier))).error, /has changed since its receipt/);
  assert.deepEqual(writes(), []);
  assert.equal((await handoff()).ok, true);
  assert.equal(state.comments.length, 2);
  assert.notEqual(state.comments[0].body, state.comments[1].body);
  resetFixture();
  assert.match((await handoff('--status', 'unsupported')).error, /Invalid issue status/);
  assert.deepEqual(state.requests, []);

  for (const id of BAD_REQUEST_IDS) {
    resetFixture();
    assert.match((await handoff('--attempt-id', id)).error, /--attempt-id must be a valid UUID/);
    assert.deepEqual(state.requests, []);
  }

  resetFixture({ locked: false, status: 'backlog' });
  const promotedWithAssignment = await handoff('--status', 'todo');
  assert.equal(promotedWithAssignment.status, 'todo');
  assert.deepEqual(writes(), [comment, assign]);
  assert.equal(state.wakes, 1);

  resetFixture({ board: true });
  assert.equal((await handoff()).wakeup, 'managed_by_paperclip');
  assert.deepEqual(writes(), [comment, 'POST ' + issuePath + '/admin/force-release', assign]);
  assert.equal(state.wakes, 1);
  resetFixture({ board: true, rejectPatch: true });
  const boardIncomplete = await handoff();
  assert.equal(boardIncomplete.failedStep, 'assignment');
  state.rejectPatch = false;
  assert.match((await handoff(...recover(boardIncomplete))).error, /outside this handoff/);
  assert.deepEqual(writes(), []);
  resetFixture({ board: true });
  assert.match((await handoff('--no-wake')).error, /assignment-only update/);
  assert.deepEqual(writes(), []);

  resetFixture();
  const created = await invoke('create', '--from', 'codex', '--to', 'claude-cli',
    '--title', 'Synthetic create fixture', '--wake');
  assert.equal(created.wakeup, 'managed_by_paperclip');
  assert.deepEqual(writes(), ['POST /api/companies/' + companyId + '/issues']);
  assert.equal(state.wakes, 1);
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

});
