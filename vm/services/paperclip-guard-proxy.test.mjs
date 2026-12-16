// The guard closure test needs the canonical ai-rules patient-filter.mjs and
// sensitive-patterns.json staged under vm/services/vendor/ (excluded from the deployment snapshot).
// Without them it is skipped. The validator test is portable.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { createServer } from 'node:http';
import {
  findStoredAssigneeProof, isCompletionProof, storedAssigneeProofRefusal, textHasValidProof,
} from './paperclip-ops-common.mjs';

const vendorStaged = existsSync(new URL('./vendor/patient-filter.mjs', import.meta.url));

test('export preserves the guard validator decisions', () => {
  const cases = [
    [null, false, false, false],
    ['ACK', false, false, false],
    ['[PROOF] done', false, false, false],
    ['[PROOF] command=check exit_code=1', false, false, false],
    ['[PROOF] exit_code=0', false, false, false],
    ['[PROOF] command=check\nexit_code=0', false, false, false],
    ['[PROOF] command=check exit_code=0', false, true, false],
    ['[PROOF] command=check verified_at=2026-12-13', false, true, false],
    ['[PROOF] pr_merged_url=example', false, false, true],
    ['[PROOF] [github-webhook]', false, false, true],
    ['[PROOF] pr_merged_url=example', true, true, false],
    ['[PROOF] [github-webhook]\r\n[PROOF] command=check exit_code=0', false, true, false],
  ];
  for (const [body, allowWebhookProof, valid, forgedWebhookProof] of cases) {
    assert.deepEqual(textHasValidProof(body, { allowWebhookProof }), { valid, forgedWebhookProof }, String(body));
  }
});

test('automatic closure accepts only assignment-scoped proof in the JOSA-543 line format', () => {
  const cases = [
    ['[PROOF] command=node --test fixture.mjs exit_code=0 scope=assignment', true],
    ['[PROOF] command=check verified_at=2026-12-12T01:00:00Z scope=assignment', true],
    ['  [PROOF] command="npm test" exit_code=0 scope=assignment  ', true],
    ['[PROOF] command=check exit_code=0', false],
    ['[PROOF] command=check exit_code=0 scope=assignment trailing', false],
    ['[PROOF] command=check scope=assignment exit_code=0', false],
    ['[PROOF] command=check exit_code=0 scope=preflight scope=assignment', false],
    ['[PROOF] command=check exit_code=1 scope=assignment', false],
    ['[PROOF] command=check verified_at=2026-12-13 scope=assignment', false],
    ['[PROOF] command=ask-cloud.ps1 exit_code=0 scope=assignment', false],
    ['[PROOF] command=... exit_code=0 scope=assignment', false],
    ['[PROOF] pr_merged_url=example command=check exit_code=0 scope=assignment', false],
    ['[PROOF] command=check exit_code=0 [PROOF] scope=assignment', false],
    ['note [PROOF] command=check exit_code=0 scope=assignment', false],
    [null, false],
  ];
  for (const [line, expected] of cases) assert.equal(isCompletionProof(line), expected, String(line));

  const issue = { status: 'blocked', assigneeAgentId: 'agent', unblockDescriptor: null, blockedByIssueIds: [] };
  const said = (body) => [{ authorAgentId: 'agent', body }];
  const scoped = '[PROOF] command=check exit_code=0 scope=assignment';
  assert.equal(findStoredAssigneeProof(issue, said(`ACK\n${scoped}`)), scoped);
  assert.equal(findStoredAssigneeProof(issue, said(`[agent] ACK\n[agent] ${scoped}`)), `[agent] ${scoped}`);
  assert.equal(findStoredAssigneeProof(issue, said('ACK\n[PROOF] command=check exit_code=0')), null);
  assert.equal(findStoredAssigneeProof(issue, said(scoped)), null);
  assert.equal(findStoredAssigneeProof(issue, said(`ACK\n\`\`\`\n${scoped}\n\`\`\``)), null);
  assert.equal(findStoredAssigneeProof({ ...issue, status: 'in_progress' }, said(`ACK\n${scoped}`)), null);

  assert.equal(storedAssigneeProofRefusal(issue, said(`ACK\n${scoped}`)), null);
  assert.equal(storedAssigneeProofRefusal(issue, said('ACK\n[PROOF] command=check exit_code=0')), 'unscoped_assignee_proof');
  assert.equal(storedAssigneeProofRefusal(issue, [], said(`ACK\n${scoped}`)), 'stale_assignee_proof');
  assert.equal(storedAssigneeProofRefusal(issue, said('ACK')), 'missing_stored_assignee_proof');
});

test('guard accepts status-only automation closure only with stored assignment-scoped evidence since the latest checkout', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const issue = {
    id: 'issue', companyId: 'company', status: 'blocked', assigneeAgentId: 'agent', unblockDescriptor: null, blockedByIssueIds: [], createdAt: '2026-12-12T01:00:00Z',
  };
  let issueReads = [];
  const evidence = {
    authorAgentId: 'agent', createdAt: '2026-12-12T05:00:00Z', body: 'ACK\n[PROOF] command=check exit_code=0 scope=assignment',
  };
  const recovery = { authorType: 'system', createdAt: evidence.createdAt, metadata: { recovery: {
    kind: 'disposition_repair_escalated', reason: 'unchanged_source_state_exhausted', assigneeAgentId: 'agent',
  } } };
  let system = [recovery];
  let comments = [evidence];
  let activity = [];
  let children = [];
  const writes = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body;
    if (req.method === 'PATCH') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push(JSON.parse(Buffer.concat(chunks)));
      body = { status: 'done' };
    } else if (url.pathname.endsWith('/comments')) {
      body = [...system, ...comments];
    } else if (url.pathname.endsWith('/activity')) {
      if (activity === null) res.statusCode = 503;
      body = activity ?? {};
    } else if (url.searchParams.get('parentIds') === issue.id) {
      body = children;
    } else if (url.pathname === '/api/issues/issue') {
      body = issueReads.shift() ?? issue;
    } else {
      res.statusCode = 404;
      body = {};
    }
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port, automationKey: 'fixture-key', estopFile: null,
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());

  const close = (body = { status: 'done' }) => fetch(
    `http://127.0.0.1:${proxy.address().port}/api/issues/issue`, {
      method: 'PATCH', headers: { authorization: 'Bearer fixture-key', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  for (system of [[], [{ ...recovery, authorAgentId: 'agent' }]]) {
    comments = [{ ...evidence, body: evidence.body + '\nClose refused: missing_issue_wide_proof' }];
    assert.equal((await (await close()).json()).error, 'missing_system_recovery');
  }
  comments = [evidence];
  system = [recovery];
  assert.equal((await close()).status, 200);
  assert.equal((await close({ status: 'done', assigneeAgentId: 'other' })).status, 422);
  children = [{ id: 'child', status: 'todo' }];
  assert.equal((await close()).status, 422);
  children = [];
  for (const rejected of [
    { ...evidence, authorAgentId: 'other' },
    { ...evidence, body: 'ACK\n[PROOF] command=check exit_code=1 scope=assignment' },
    { ...evidence, body: '[PROOF] command=check exit_code=0 scope=assignment' },
    { ...evidence, body: 'ACK\n[PROOF] command=check exit_code=0 scope=preflight' },
    { ...evidence, body: 'ACK\n```\n[PROOF] command=check exit_code=0 scope=assignment\n```' },
    { ...evidence, deletedAt: '2026-12-12' },
    { ...evidence, body: 'ACK\n[PROOF] pr_merged_url=example' },
  ]) {
    comments = [rejected];
    assert.equal((await close()).status, 422);
  }
  // Unscoped proof since the latest checkout is refused with its reason.
  comments = [{ ...evidence, body: 'ACK\n[PROOF] command=check exit_code=0' }];
  const unscoped = await close();
  assert.equal(unscoped.status, 422);
  assert.deepEqual(await unscoped.json(), {
    error: 'missing_stored_assignee_proof', reason: 'unscoped_assignee_proof',
    message: 'Automation requires a status-only close of a blocked issue with a stored assignee ACK and a [PROOF] line ending in scope=assignment, both posted since the latest checkout or reassignment',
  });
  comments = [evidence];
  const notStatusOnly = await close({ status: 'done', assigneeAgentId: 'agent' });
  assert.equal(notStatusOnly.status, 422);
  assert.equal((await notStatusOnly.json()).reason, 'status_only_close_required');
  // ACK and proof from before the latest checkout or reassignment belong to an earlier assignment.
  for (const later of [
    [{ action: 'issue.checked_out', createdAt: '2026-12-12T05:30:00Z' }],
    [{ action: 'issue.updated', createdAt: '2026-12-12T05:30:00Z',
      details: { changes: { assigneeAgentId: { from: 'previous', to: 'agent' } } } }],
    [{ action: 'issue.updated', createdAt: '2026-12-12T05:30:00Z', details: { _previous: { assigneeAgentId: 'previous' } } }],
  ]) {
    activity = later;
    const stale = await close();
    assert.equal(stale.status, 422);
    assert.equal((await stale.json()).reason, 'stale_assignee_proof');
  }
  // Scoped proof posted after the latest checkout closes.
  activity = [{ action: 'issue.checked_out', createdAt: '2026-12-12T04:30:00Z' }];
  comments = [
    { ...evidence, createdAt: '2026-12-12T04:00:00Z', body: 'ACK\n[PROOF] command=check exit_code=0' },
    { ...evidence, body: '[agent] ACK\n[agent] [PROOF] command=check verified_at=2026-12-12T05:00:00Z scope=assignment' },
  ];
  issueReads = [issue, issue];
  assert.equal((await close()).status, 200);
  comments = [evidence];
  activity = null;
  const unavailable = await close();
  assert.equal(unavailable.status, 422);
  assert.equal((await unavailable.json()).error, 'issue_activity_unavailable');
  activity = [{ action: 'issue.checked_out', createdAt: '2026-12-12T04:30:00Z' }];
  issueReads = [issue, issue];
  assert.equal((await close()).status, 200);
  activity = [];
  for (const change of [
    { unblockDescriptor: { owner: 'board' } }, { unblockDescriptor: { owner: { agentId: 'agent' } } },
    { blockedByIssueIds: ['another'] }, { blockedByIssueIds: undefined }, { unblockDescriptor: undefined },
  ]) {
    issueReads = [{ ...issue, ...change }];
    assert.equal((await close()).status, 422);
    issueReads = [issue, { ...issue, ...change }];
    assert.equal((await close()).status, 409);
  }
  for (const changed of [
    { ...issue, status: 'in_progress' },
    { ...issue, assigneeAgentId: 'other' },
    { ...issue, executionLockedAt: '2026-12-15T00:00:00Z' },
  ]) {
    issueReads = [issue, changed];
    assert.equal((await close()).status, 409);
  }
  assert.deepEqual(writes, [{ status: 'done' }, { status: 'done' }, { status: 'done' }]);
});

test('guard restricts policy changes and retains authenticated assignee monitors', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async t => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'guard-test-'));
  const estopFile = join(dir, 'stop');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policy = { stages: [{ reviewer: 'independent' }] };
  const issue = { id: 'item', status: 'in_progress', assigneeAgentId: 'worker', executionPolicy: policy };
  const writes = [];
  const upstream = createServer((req, res) => {
    if (req.method !== 'GET') {
      writes.push(req.url);
      res.end('{}');
    } else if (req.url === '/api/me') {
      const role = req.headers.cookie;
      res.end(JSON.stringify(role ? { actorType: 'user', userId: role } : { actorType: 'agent', agentId: 'worker' }));
    } else if (req.url === '/api/issues/item') {
      res.end(JSON.stringify(issue));
    } else {
      res.writeHead(404).end('{}');
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ upstreamPort: upstream.address().port, estopFile, boardUserId: 'owner',
    automationKey: '', boardKey: '', githubWebhookSecret: '' });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const { request } = await import('node:http');
  const upgradeStatus = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: proxy.address().port,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(upgradeStatus, 403);
  const send = async (body, headers = { authorization: 'Bearer synthetic' }, path = '/api/issues/item') => {
    const result = await fetch('http://127.0.0.1:' + proxy.address().port + path, {
      method: path === '/mcp' ? 'POST' : 'PATCH',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    await result.text();
    return result.status;
  };
  const monitor = { scheduledBy: 'assignee', nextCheckAt: new Date(Date.now() + 60_000).toISOString() };
  const update = { executionPolicy: { ...policy, monitor } };
  assert.equal(await send(update), 200);
  assert.equal(await send({ executionPolicy: { stages: [], monitor } }), 422);
  assert.equal(await send(update, { 'x-paperclip-agent-id': 'worker' }), 422);
  assert.equal(await send(update, { cookie: 'other' }), 422);
  assert.equal(await send({ executionPolicy: null }, { cookie: 'owner' }), 200);
  assert.equal(await send({ projectId: 'unknown' }), 503);
  assert.equal(await send({}, { 'content-type': 'text/plain' }), 415);
  assert.equal(await send([], {}, '/mcp'), 400);
  assert.equal(await send({ method: 'tools/call', params: { name: 'paperclipApiRequest',
    arguments: { method: 'PATCH', path: '/api/issues/item', body: { executionPolicy: {} } } } }, undefined, '/mcp'), 422);
  writeFileSync(estopFile, 'synthetic stop');
  assert.equal(await send({ title: 'edit' }, { cookie: 'owner' }), 423);
  assert.deepEqual(writes, ['/api/issues/item', '/api/issues/item']);
});
