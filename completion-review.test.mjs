import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import './pc/adapters/tests/fixtures/paperclip-filters.mjs';

// Run from the read-only worktree; optional absolute source path as J543_SOURCE.
// Every request in this harness uses an in-process stub; it opens no sockets.
const root = resolve(process.env.J543_SOURCE || process.cwd());
const load = relative => import(pathToFileURL(resolve(root, relative)).href);
const { completionProof, postRunComment, reportRunResult } = await load('pc/adapters/paperclip-run-helper.mjs');
const { hasAssigneeProofSinceCheckout } = await load('vm/services/paperclip-sweeper.mjs');
const { evaluateOpenClawOutput } = await load('pc/adapters/run-openclaw.mjs');
const { reportCloudResult } = await load('pc/adapters/run-hermes-cloud.mjs');
const lock = '2026-01-01T00:01:00Z';
const posted = '2026-01-01T00:02:00Z';
const run = 'synthetic-run';
const agent = 'synthetic-agent';
const routine = { id: 'synthetic-issue', companyId: 'synthetic-company', title: 'Compile the sample index', description: '',
  status: 'in_progress', statusVersion: 3, assigneeAgentId: agent, assigneeUserId: null,
  executionRunId: run, checkoutRunId: run, executionLockedAt: lock, startedAt: lock,
  createdAt: '2026-01-01T00:00:00Z', blockedBy: [] };
const multi = { ...routine, title: 'Compile and archive the sample index' };
const single = '[PROOF] command="node compile-fixture.mjs" exit_code=0 scope=assignment';
const digest = issue => createHash('sha256').update(JSON.stringify([
  issue.id, issue.title, issue.description, issue.acceptanceCriteria ?? [], issue.checkoutRunId,
])).digest('hex');
const per = (issue, command, n) => `[PROOF] command="${command}" exit_code=0 assignment_sha256=${digest(issue)} criterion=${n} scope=assignment`;
const bundle = [per(multi, 'node compile-fixture.mjs', 1), per(multi, 'node check-archive.mjs', 2)].join('\n');
const direct = body => ({ id: 'synthetic-comment', body, authorAgentId: agent, authorUserId: null, createdByRunId: run, createdAt: posted });
const derived = body => ({ id: 'synthetic-derived', body, authorAgentId: null, authorUserId: null, createdByRunId: null,
  derivedAuthorAgentId: agent, derivedCreatedByRunId: run, createdAt: posted });
const blocked = issue => ({ ...issue, status: 'blocked' });
const released = issue => ({ ...blocked(issue), checkoutRunId: null, executionRunId: null, executionLockedAt: null });
const recognizedCheckout = { action: 'issue.checked_out', createdAt: lock, details: { checkoutRunId: run } };
const producerEventShape = { action: 'issue.checked_out', createdAt: '2026-01-01T00:01:01Z', runId: run, details: {} };

function fakeBoard(t, issue, seedComments = []) {
  let board = { ...issue };
  let commentRows = [...seedComments];
  const calls = [];
  const route = `/api/issues/${issue.id}`;
  const env = { PAPERCLIP_API_URL: 'http://fixture.invalid', PAPERCLIP_API_KEY: 'synthetic-only',
    PAPERCLIP_RUN_ID: run, PAPERCLIP_AGENT_ID: agent, PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_WAKE_REASON: '',
    PAPERCLIP_SKIP_APPROVAL_NOTIFY: '1' };
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => Object.entries(prior).forEach(([key, val]) => val === undefined ? delete process.env[key] : process.env[key] = val));
  const stub = (url, options, callback) => {
    assert.equal(url.hostname, 'fixture.invalid');
    const req = new EventEmitter();
    let payload;
    req.write = data => { payload = JSON.parse(data); };
    req.end = () => queueMicrotask(() => {
      const method = options.method, path = url.pathname, runHeader = options.headers['X-Paperclip-Run-Id'];
      calls.push({ method, path, payload, runHeader });
      let result;
      if (method === 'GET' && path === route) result = board;
      else if (method === 'GET' && ['/children', '/approvals', '/interactions', '/activity'].some(s => path === route + s)) result = [];
      else if (method === 'GET' && path === route + '/comments') result = commentRows;
      else if (method === 'GET' && path === `/api/companies/${issue.companyId}/issues` && url.searchParams.get('parentIds') === issue.id) result = [];
      else if (method === 'GET' && path === `/api/heartbeat-runs/${run}`) result = {};
      else if (method === 'POST' && path === route + '/comments') {
        assert.equal(runHeader, run);
        assert.deepEqual(Object.keys(payload), ['body']);
        result = direct(payload.body);
        commentRows = [result, ...commentRows];
      } else if (method === 'PATCH' && path === route) {
        assert.equal(runHeader, run);
        board = { ...board, status: payload.status, statusVersion: board.statusVersion + 1,
          ...(payload.status === 'done' && { executionRunId: null, checkoutRunId: null, executionLockedAt: null }) };
        result = board;
      } else assert.fail(`Unplanned fixture request: ${method} ${path}`);
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = () => {};
      callback(response);
      response.emit('data', JSON.stringify(result));
      response.emit('end');
    });
    return req;
  };
  t.mock.method(http, 'request', stub);
  t.mock.method(https, 'request', stub);
  return { calls, read: () => board, writes: () => calls.filter(call => call.method !== 'GET') };
}

test('routine positive: actual POST comment shape and run header round-trip through mock producer', async t => {
  const board = fakeBoard(t, routine);
  assert.equal((await postRunComment(routine.id, single)).ok, true);
  assert.equal(await reportRunResult(routine, 'Synthetic report.', 'done'), true);
  assert.equal(board.read().status, 'done');
  assert.deepEqual(board.writes().map(x => [x.method, x.runHeader]), [['POST', run], ['PATCH', run]]);
  assert.equal(board.calls.at(-1).method, 'GET');
});

test('multi-step positive: derived-only attribution, complete bundle, and released checkout control', async t => {
  const board = fakeBoard(t, multi, [derived(bundle)]);
  assert.equal(await reportRunResult(multi, 'Synthetic report.', 'done'), true);
  assert.equal(board.read().status, 'done');
  assert.equal(completionProof(board.writes().at(-1).payload.comment, multi), bundle);
  assert.equal(hasAssigneeProofSinceCheckout(released(multi), [recognizedCheckout], [derived(bundle)]), true);
});

test('routine and multi-step negatives: wrong/mixed author or run, deleted, human, old, newer status', () => {
  for (const [issue, body] of [[routine, single], [multi, bundle]]) {
    const valid = direct(body);
    assert.equal(hasAssigneeProofSinceCheckout(blocked(issue), [], [valid]), true);
    for (const bad of [ { authorAgentId: 'other' }, { authorUserId: 'human' }, { createdByRunId: 'other' },
      { derivedCreatedByRunId: 'other' }, { derivedAuthorAgentId: 'other' }, { createdByRunId: null },
      { deletedAt: posted }, { createdAt: '2026-01-01T00:00:10Z' } ]) {
      assert.equal(hasAssigneeProofSinceCheckout(blocked(issue), [], [{ ...valid, ...bad }]), false, JSON.stringify(bad));
    }
    assert.equal(hasAssigneeProofSinceCheckout(blocked(issue), [], [valid,
      { ...valid, createdAt: '2026-01-01T00:03:00Z', body: 'Status: pending' }]), false);
  }
});

test('multi-step negatives: partial, duplicate command, prior digest, stale timestamp, diagnostic', () => {
  for (const bad of [single, bundle.split('\n')[0], bundle.replace('check-archive', 'compile-fixture'),
    bundle.replaceAll(digest(multi), digest({ ...multi, checkoutRunId: 'old' })),
    bundle.replace('exit_code=0', 'exit_code=0 verified_at=2026-01-01T00:00:10Z'), `Status: pending\n${bundle}`]) {
    assert.equal(completionProof(bad, multi), undefined, bad);
    assert.equal(hasAssigneeProofSinceCheckout(blocked(multi), [], [direct(bad)]), false);
  }
});

test('OpenClaw producer compatibility: evaluated worker result followed by gateway transport marker', async t => {
  const board = fakeBoard(t, multi);
  const reply = `Done ${multi.id}.\n${bundle}`;
  const result = evaluateOpenClawOutput({ exitCode: 0, issueIdentifier: multi.id,
    stdout: JSON.stringify({ ok: true, status: 'done', reply }) });
  assert.equal(result.disposition, 'done');
  const body = `${result.summary}\n\n[PROOF] command=openclaw-gateway target=local exit_code=0 reply_sha256=0123456789abcdef verified_at=${posted}`;
  assert.equal(await reportRunResult(multi, body, result.disposition), true);
  assert.equal(board.read().status, 'done');
  assert.equal(completionProof(board.writes().at(-1).payload.comment, multi), bundle);
});

const reportCloud = (issue, reply, metadata = {}) => reportCloudResult({ issue, wakeReason: '' }, {
  res: { exitCode: 0, stdout: reply },
  receipt: { ok: true, status: 'completed', run_id: 'synthetic_cloud', plan_id: 'synthetic-plan', reply },
  useApi: true, acceptedRunId: 'synthetic_cloud', planId: 'synthetic-plan', ...metadata,
});

test('Hermes Cloud: native correlated multi-step reply closes only with its full bundle', async t => {
  const board = fakeBoard(t, multi);
  const result = await reportCloud(multi, bundle.split('\n')[0]);
  assert.match(result.note, /returned a diagnostic receipt .* for plan synthetic-plan/);
  assert.doesNotMatch(result.note, /\[PROOF\]/);
  assert.notEqual(board.read().status, 'done');
  assert.equal(board.writes().some(x => x.payload?.status === 'done'), false);
});

test('Hermes Cloud: complete native multi-step reply reaches the issue-aware done gate', async t => {
  const board = fakeBoard(t, multi);
  const result = await reportCloud(multi, `Status: done\n${bundle}`);
  assert.match(result.note, /returned work evidence via ssh-api-8642 for plan synthetic-plan/);
  assert.equal(board.read().status, 'done');
});

test('Hermes Cloud: incomplete and echoed example proof remain diagnostic', async t => {
  const board = fakeBoard(t, routine);
  for (const proof of [
    `[PROOF] verified_at=${posted} scope=assignment`,
    '[PROOF] command=... exit_code=0 scope=assignment',
    single.replace(' scope=assignment', ''),
  ]) {
    const result = await reportCloud(routine, `Verified.\n${proof}`);
    assert.match(result.note, /returned a diagnostic receipt .* for plan synthetic-plan/);
    assert.doesNotMatch(result.note, /\[PROOF\]/);
  }
  assert.equal(board.writes().some(x => x.payload?.status === 'done'), false);
});

test('Hermes Cloud: sensitive replies and unbound replies cannot carry assignment proof', async t => {
  const board = fakeBoard(t, routine);
  const sensitiveMarker = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const redacted = await reportCloud(routine, `${sensitiveMarker}\n${single}`);
  assert.match(redacted.note, /returned a diagnostic receipt/);
  assert.doesNotMatch(redacted.note, /\[PROOF\]/);
  assert.ok(board.writes().every(x => !JSON.stringify(x.payload).includes(sensitiveMarker)));
  assert.equal(board.writes().some(x => x.payload?.status === 'done'), false);

  const unbound = await reportCloud(undefined, single);
  assert.match(unbound.note, /returned a diagnostic receipt/);
  assert.doesNotMatch(unbound.note, /\[PROOF\]/);
});

test('Hermes Cloud: transport-only and fallback replies do not close an assignment', async t => {
  const board = fakeBoard(t, routine);
  await reportCloud(routine, '[PROOF] command=hermes-cloud-bridge exit_code=0');
  await reportCloud(routine, single, { useApi: false });
  assert.equal(board.writes().some(x => x.payload?.status === 'done'), false);
});

test('prior-run replay is rejected for multi-step even if given matching current digest', async t => {
  const board = fakeBoard(t, multi);
  assert.equal(await reportRunResult(multi, bundle, 'done', { evidenceSourceRunId: 'old', inlineProofOnly: true }), true);
  assert.equal(board.read().status, 'in_review');
});

test('REGRESSION: an explicitly prior-run routine receipt without checkout timestamp cannot attest currentness', async t => {
  const board = fakeBoard(t, routine);
  assert.equal(await reportRunResult(routine, single, 'done', { evidenceSourceRunId: 'old', inlineProofOnly: true }), true);
  assert.equal(board.read().status, 'in_review');
});

test('REGRESSION: ordinary unnumbered acceptance bullets cannot be satisfied by step 1 alone', async t => {
  const issue = { ...routine, description: '## Acceptance criteria\n- Compile the example index\n- Publish the archive' };
  const board = fakeBoard(t, issue);
  assert.equal(await reportRunResult(issue, single, 'done'), true);
  assert.equal(board.read().status, 'in_review');
});

test('REGRESSION: a routine title with “and” in the object accepts one issue-wide receipt', async t => {
  const issue = { ...routine, title: 'Open the Terms and Conditions page' };
  const board = fakeBoard(t, issue);
  assert.equal(await reportRunResult(issue, single, 'done'), true);
  assert.equal(board.read().status, 'done');
});

test('REGRESSION: released checkout recovers runId from activity envelope', () => {
  assert.equal(hasAssigneeProofSinceCheckout(released(multi), [producerEventShape], [direct(bundle)]), true);
});

test('REGRESSION: later activity emission without nested run ID does not erase a known current checkout', () => {
  assert.equal(hasAssigneeProofSinceCheckout(blocked(multi), [producerEventShape], [direct(bundle)]), true);
});

test('REGRESSION: content written to done still has its bundle outside fences', async t => {
  const board = fakeBoard(t, multi);
  assert.equal(await reportRunResult(multi, `${bundle}\n\n\u0060\u0060\u0060text\nUnclosed synthetic log excerpt`, 'done'), true);
  assert.equal(board.read().status, 'done');
  assert.equal(completionProof(board.writes().at(-1).payload.comment, multi), bundle);
});
