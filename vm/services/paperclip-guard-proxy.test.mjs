// The guard closure test needs the canonical ai-rules patient-filter.mjs and
// sensitive-patterns.json staged under vm/services/vendor/ (excluded from the deployment snapshot).
// Without them it is skipped. The validator test is portable.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createServer, request } from 'node:http';
import { createMeCache } from './paperclip-me-cache.mjs';
import {
  findStoredAssigneeProof, isCompletionProof, latestHumanStatusChange, storedAssigneeProofRefusal, terminalStatusRefusal,
  textHasValidProof,
} from './paperclip-ops-common.mjs';

const vendorStaged = existsSync(new URL('./vendor/patient-filter.mjs', import.meta.url));

// Most tests here cover the masking itself, so they run with josh's Paperclip patient switch on (its default is off).
const suiteSwitchDir = mkdtempSync(join(tmpdir(), 'proxy-suite-switch-'));
process.env.JOSH_FILTER_SWITCHES_PATH = join(suiteSwitchDir, 'filter-switches.json');
writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_privacy_filter: true }));
test.after(() => rmSync(suiteSwitchDir, { recursive: true, force: true }));

test('private ESTOP socket confines the relay to company roster and pause, also during an ESTOP', { skip: !vendorStaged }, async t => {
  const { createEstopRelayServer } = await import('./paperclip-guard-proxy.mjs');
  const { relayOnce } = await import('./paperclip-hub-estop-relay.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'guard-relay-'));
  const file = join(dir, 'ESTOP');
  const socketPath = process.platform === 'win32' ? '\\\\.\\pipe\\paperclip-relay-' + process.pid : join(dir, 's');
  const key = 'w'.repeat(32);
  const writes = [];
  let stopDuringLookup = false;
  let status = 'idle';
  const upstream = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end();
    if (req.method === 'GET' && req.url === '/api/companies/company/agents') {
      if (stopDuringLookup) writeFileSync(file, '{"by":"owner"}');
      return res.end(JSON.stringify([{ id: 'a1', name: 'Codex Cloud', status, privateField: 'omit' }]));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    writes.push([req.method, req.url, Buffer.concat(chunks).toString(), req.headers['x-evil']]);
    if (writes.length > 3) status = 'paused';
    res.end('{"privateField":"omit"}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const guard = createEstopRelayServer({ company: 'company', key, file, upstreamPort: upstream.address().port });
  const tcp = createEstopRelayServer({ company: 'company', key, file, upstreamPort: upstream.address().port });
  t.after(() => { guard.close(); tcp.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); });
  await new Promise(resolve => guard.listen(socketPath, resolve));
  await new Promise(resolve => tcp.listen(0, '127.0.0.1', resolve));
  const publicRead = await fetch(`http://127.0.0.1:${tcp.address().port}/api/companies/company/agents`);
  assert.equal(publicRead.status, 403);
  const call = (method, path, body) => new Promise((resolve, reject) => {
    const req = request({ method, path, socketPath, agent: false, headers: { 'x-evil': 'forged' } }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve([res.statusCode, JSON.parse(Buffer.concat(chunks))]);
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.deepEqual(await call('GET', '/api/companies/company/agents'), [200, [{ id: 'a1', name: 'Codex Cloud', status: 'idle' }]]);
  assert.equal((await call('GET', '/api/companies/other/agents'))[0], 403);
  const pause = '/api/agents/a1/pause';
  for (const route of ['/api/agents/a1/resume', '/api/heartbeat-runs/r/cancel', '/api/agents/other/pause', pause + '?x=1']) {
    assert.equal((await call('POST', route))[0], 403);
  }
  assert.equal((await call('POST', pause, '{}'))[0], 403);
  const env = { PAPERCLIP_HUB_ESTOP_SOCKET: socketPath, PAPERCLIP_COMPANY_ID: 'company', EDGE_HUB_TOKEN_FILE: join(dir, 'synthetic') };
  writeFileSync(env.EDGE_HUB_TOKEN_FILE, 'synthetic-read');
  const hub = { ok: true, stopped: false, corrupt: false, server_time: new Date().toISOString(),
    agent_stops: { ok: true, corrupt: false, agents: [{ agent: 'codex-cloud' }] } };
  const fetchImpl = async url => {
    assert.equal(new URL(url).hostname, 'edge.joshsimpson.me');
    return { status: 200, text: async () => JSON.stringify(hub) };
  };
  assert.equal((await relayOnce({ env, file, fetchImpl })).agents.paused, 1);
  assert.deepEqual(writes, [['POST', pause, '{}', undefined]]);
  const missing = { ...env, PAPERCLIP_API_KEY: 'synthetic', PAPERCLIP_HUB_ESTOP_SOCKET: socketPath + '-missing' };
  assert.equal((await relayOnce({ env: missing, file, fetchImpl })).agents.error, 'agent_roster_unavailable');
  // Someone else's stop, landing during the lookup, already on, or with no readable owner, refuses the pause.
  stopDuringLookup = true;
  assert.equal((await call('POST', pause))[0], 423);
  stopDuringLookup = false;
  for (const marker of ['{"by":"owner"}', '{"by":"hub-relay "}', '{"reason":"x"}', 'not json', '']) {
    writeFileSync(file, marker);
    assert.equal((await call('POST', pause))[0], 423, marker);
  }
  assert.equal(writes.length, 1);
  // The relay's own stop allows the pause and still nothing else.
  writeFileSync(file, '{"by":"hub-relay"}');
  assert.equal((await call('POST', pause))[0], 200);
  assert.equal((await call('POST', pause))[0], 200);
  for (const route of ['/api/agents/a1/resume', '/api/heartbeat-runs/r/cancel', '/api/agents/other/pause', pause + '?x=1']) {
    assert.equal((await call('POST', route))[0], 403);
  }
  assert.equal((await call('POST', pause, '{}'))[0], 403);
  assert.equal((await fetch(`http://127.0.0.1:${tcp.address().port}${pause}`, { method: 'POST' })).status, 403);
  assert.deepEqual(writes, Array(3).fill(['POST', pause, '{}', undefined]));

  // End to end: the relay pauses the listed agent over the socket during its own stop, then lifts it.
  writeFileSync(file, '{"by":"hub-relay"}');
  status = 'idle';
  const released = await relayOnce({ env, file, fetchImpl, clearAfterStopMs: -Infinity });
  assert.deepEqual([released.action, released.applied, released.agents.paused], ['clear', true, 1]);
  assert.equal(existsSync(file), false);
  assert.equal(writes.length, 4);
});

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

  const issue = { status: 'blocked', assigneeAgentId: 'agent' };
  const said = (body) => [{ authorAgentId: 'agent', body }];
  const scoped = '[PROOF] command=check exit_code=0 scope=assignment';
  assert.equal(findStoredAssigneeProof(issue, said(`ACK\n${scoped}`)), scoped);
  assert.equal(findStoredAssigneeProof(issue, said(`[agent] ACK\n[agent] ${scoped}`)), `[agent] ${scoped}`);
  assert.equal(findStoredAssigneeProof(issue, said('ACK\n[PROOF] command=check exit_code=0')), null);
  assert.equal(findStoredAssigneeProof(issue, said(scoped)), null);
  assert.equal(findStoredAssigneeProof(issue, said('```\nACK\n```\n' + scoped)), null);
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
    id: 'issue', companyId: 'company', status: 'blocked', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z',
  };
  let issueReads = [];
  const evidence = {
    authorAgentId: 'agent', createdAt: '2026-12-12T05:00:00Z', body: 'ACK\n[PROOF] command=check exit_code=0 scope=assignment',
  };
  const stall = {
    authorType: 'system', createdAt: '2026-12-12T04:45:00Z',
    metadata: { recovery: { kind: 'disposition_repair_escalated',
      reason: 'unchanged_source_state_exhausted', assigneeAgentId: 'agent' } },
  };
  let comments = [evidence];
  let activity = [];
  let children = [];
  const writes = [];
  const requests = [];
  const upstream = createServer(async (req, res) => {
    requests.push([req.method, req.url]);
    const url = new URL(req.url, 'http://127.0.0.1');
    let body;
    if (req.method === 'PATCH') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push(JSON.parse(Buffer.concat(chunks)));
      body = { status: 'done' };
    } else if (url.pathname.endsWith('/comments')) {
      body = comments;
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
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false,
    upstreamPort: upstream.address().port, automationKey: 'fixture-key', estopFile: null,
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());

  const close = (body = { status: 'done' }) => fetch(
    `http://127.0.0.1:${proxy.address().port}/api/issues/issue`, {
      method: 'PATCH', headers: { authorization: 'Bearer fixture-key', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const unstalled = await close();
  assert.equal(unstalled.status, 422);
  assert.equal((await unstalled.json()).error, 'missing_stalled_closure');
  comments = [evidence, { ...stall, createdAt: '2026-12-12T00:50:00Z' }];
  assert.equal((await close()).status, 422);
  comments = [evidence, stall];
  assert.equal((await close()).status, 200);
  assert.deepEqual(requests.slice(-2), [
    ['GET', '/api/issues/issue'], ['PATCH', '/api/issues/issue'],
  ]);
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
    stall,
    { ...evidence, body: '[agent] ACK\n[agent] [PROOF] command=check verified_at=2026-12-12T05:00:00Z scope=assignment' },
  ];
  issueReads = [issue, issue];
  assert.equal((await close()).status, 200);
  comments = [evidence];
  activity = null;
  const unavailable = await close();
  assert.equal(unavailable.status, 422);
  assert.equal((await unavailable.json()).error, 'issue_lookup_failed');
  activity = [{ action: 'issue.checked_out', createdAt: '2026-12-12T04:30:00Z' }];
  comments = [evidence, stall];
  issueReads = [issue, issue];
  assert.equal((await close()).status, 200);
  activity = [];
  for (const changed of [
    { ...issue, status: 'in_progress' },
    { ...issue, assigneeAgentId: 'other' },
    { ...issue, statusVersion: 2 },
    { ...issue, checkoutRunId: 'new-run' },
    { ...issue, updatedAt: '2026-12-12T06:00:00Z' },
    { ...issue, executionLockedAt: '2026-12-15T00:00:00Z' },
  ]) {
    issueReads = [issue, changed];
    assert.equal((await close()).status, 409);
  }
  assert.deepEqual(writes, [{ status: 'done' }, { status: 'done' }, { status: 'done' }]);
});

// JOSA-804 (19 Dec 2026): a comment on a cancelled issue woke the agent and its run report re-blocked it.
const humanCancel = { action: 'issue.updated', actorType: 'user', actorId: 'josh', createdAt: '2026-12-19T03:34:34Z', details: { status: 'cancelled' } };

test('terminal status refusal: only the human may change a cancelled/done issue or their latest terminal decision', () => {
  const agentEvent = { action: 'issue.updated', actorType: 'agent', createdAt: '2026-12-19T03:40:10Z', details: { status: 'blocked' } };
  assert.equal(terminalStatusRefusal({ status: 'cancelled' }, 'blocked'), 'issue_terminal_status');
  assert.equal(terminalStatusRefusal({ status: 'done' }, 'todo'), 'issue_terminal_status');
  assert.equal(terminalStatusRefusal({ status: 'cancelled' }, 'cancelled'), null);
  assert.equal(terminalStatusRefusal({ status: 'in_progress' }, undefined), null);
  assert.equal(terminalStatusRefusal(null, 'blocked'), 'issue_status_unverified');
  // Core moved the cancelled issue to in_progress on the comment wake: the human's cancel still stands.
  assert.equal(terminalStatusRefusal({ status: 'in_progress' }, 'blocked', [humanCancel, agentEvent]), 'human_terminal_status');
  assert.equal(terminalStatusRefusal({ status: 'in_progress' }, 'blocked', null), 'issue_status_unverified');
  assert.equal(terminalStatusRefusal({ status: 'in_progress' }, 'blocked', undefined), null);
  assert.equal(terminalStatusRefusal({ status: 'in_progress' }, 'blocked', [agentEvent]), null);
  // A later human reopen (to todo) lifts the hold.
  const reopen = { ...humanCancel, createdAt: '2026-12-19T05:00:00Z', details: { changes: { status: { from: 'cancelled', to: 'todo' } } } };
  assert.equal(terminalStatusRefusal({ status: 'in_progress' }, 'blocked', [humanCancel, reopen]), null);
  assert.deepEqual(latestHumanStatusChange([humanCancel, reopen, agentEvent])?.status, 'todo');
  assert.equal(latestHumanStatusChange([agentEvent]), null);
});

test('guard refuses agent status changes on cancelled/done issues and lets the board through', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  let issue = { id: 'issue', companyId: 'company', status: 'cancelled', assigneeAgentId: 'agent' };
  let activity = [humanCancel];
  const writes = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = {};
    if (req.method === 'PATCH' || req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push({ method: req.method, path: url.pathname, body: JSON.parse(Buffer.concat(chunks) || '{}') });
      body = issue;
    } else if (url.pathname === '/api/agents/me' && req.headers.authorization === 'Bearer agent-key') {
      body = { id: 'agent' };
    } else if (url.pathname === '/api/issues/issue/activity') {
      // The proxy reads activity with the board key, never the agent's own key.
      if (req.headers.authorization !== 'Bearer board-key-fixture') res.statusCode = 403;
      else if (activity === null) res.statusCode = 503;
      body = activity ?? {};
    } else if (url.pathname === '/api/issues/issue/comments' || url.pathname === '/api/issues/issue/children') {
      body = [];
    } else if (url.pathname === '/api/issues/issue') {
      body = issue;
    } else {
      res.statusCode = 404;
    }
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false, upstreamPort: upstream.address().port, boardKey: 'board-key-fixture', estopFile: null });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const warn = t.mock.method(console, 'warn', () => {});
  const send = (key, body, path = '/api/issues/issue', method = 'PATCH') => fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  // Agent reopening / re-blocking a cancelled issue is refused with a reason, and logged.
  const reblock = await send('agent-key', { status: 'blocked', comment: 'Run reported blocked' });
  assert.equal(reblock.status, 409);
  assert.deepEqual(await reblock.json().then(({ error, reason, currentStatus }) => ({ error, reason, currentStatus })),
    { error: 'status_change_refused', reason: 'issue_terminal_status', currentStatus: 'cancelled' });
  assert.match(warn.mock.calls.at(-1).arguments[0], /refused agent status change on issue issue: issue_terminal_status/);
  assert.equal((await send('agent-key', { status: 'todo' })).status, 409);
  assert.equal((await send('agent-key', {}, '/api/issues/issue/checkout', 'POST')).status, 409);
  issue = { ...issue, status: 'done' };
  assert.equal((await send('agent-key', { status: 'in_progress' })).status, 409);
  // A comment-only PATCH (no status) on a terminal issue still goes through.
  assert.equal((await send('agent-key', { comment: 'note' })).status, 200);
  // The board may reopen.
  assert.equal((await send('board-key-fixture', { status: 'todo' })).status, 200);

  // Core moved the cancelled issue to in_progress on the comment wake: the human's cancel still stands.
  issue = { ...issue, status: 'in_progress' };
  const afterWake = await send('agent-key', { status: 'blocked' });
  assert.equal(afterWake.status, 409);
  assert.equal((await afterWake.json()).reason, 'human_terminal_status');
  // Activity unreadable: the status field fails closed.
  activity = null;
  const unverified = await send('agent-key', { status: 'blocked' });
  assert.equal(unverified.status, 409);
  assert.equal((await unverified.json()).reason, 'issue_status_unverified');
  // Ordinary agent status changes are unaffected.
  activity = [];
  const plain = { status: 'blocked', comment: 'Waiting on the build.' };
  assert.equal((await send('agent-key', plain)).status, 200);
  assert.deepEqual(writes.map((w) => w.body), [{ comment: 'note' }, { status: 'todo' }, plain]);
});

test('unset and empty board user ID warn and preserve authenticated board access', { skip: !vendorStaged }, async (t) => {
  const previous = process.env.PAPERCLIP_BOARD_USER_ID;
  t.after(() => {
    if (previous === undefined) delete process.env.PAPERCLIP_BOARD_USER_ID;
    else process.env.PAPERCLIP_BOARD_USER_ID = previous;
  });
  const warning = t.mock.method(console, 'warn', () => {});
  for (const value of [undefined, '']) {
    if (value === undefined) delete process.env.PAPERCLIP_BOARD_USER_ID;
    else process.env.PAPERCLIP_BOARD_USER_ID = value;
    const { send } = await boardFixture(t);
    assert.equal(await send('/api/board-api-keys', { cookie: 'josh' }, 'GET'), 200);
  }
  assert.equal(warning.mock.calls.filter(({ arguments: args }) => String(args[0]).includes('PAPERCLIP_BOARD_USER_ID')).length, 2);
});

test('configured board identity preserves the root-only ESTOP clear path', { skip: !vendorStaged }, async (t) => {
  const { send, stopFile, writes } = await boardFixture(t, { boardUserId: 'josh' });
  assert.equal(await send('/api/board-api-keys', { cookie: 'josh' }, 'GET'), 200);
  assert.equal(await send('/api/board-api-keys', { cookie: 'other' }, 'GET'), 403);
  assert.equal(await send('/api/board-api-keys', { cookie: 'josh-fallback' }, 'GET'), 200);
  assert.equal(await send('/api/board-api-keys', { cookie: 'other-fallback' }, 'GET'), 403);
  writeFileSync(stopFile, 'synthetic stop');
  for (const headers of [{ cookie: 'josh' }, { cookie: 'other' }, { authorization: 'Bearer fixture-board' }]) {
    assert.equal(await send('/api/board-api-keys', headers), 423);
    assert.equal(await send('/api/admin/estop/clear', headers), 423);
  }
  assert.equal(await send('/api/board-api-keys', { cookie: 'josh' }, 'GET'), 200);
  assert.deepEqual(writes, []);
  // Simulate the existing administrator command against this disposable marker.
  unlinkSync(stopFile);
  assert.equal(await send('/api/board-api-keys', { cookie: 'josh' }), 200);
  assert.equal(await send('/api/board-api-keys', { cookie: 'other' }), 403);
  assert.deepEqual(writes, ['/api/board-api-keys']);
});

test('board and automation credentials use the timing-safe comparison from PR 54', { skip: !vendorStaged }, async (t) => {
  const { send, stopFile } = await boardFixture(t, { boardUserId: 'josh' });
  const source = readFileSync(new URL('./paperclip-guard-proxy.mjs', import.meta.url), 'utf8');
  assert.match(source, /presented\.length === expected\.length && timingSafeEqual\(presented, expected\)/);
  assert.match(source, /matchesKey\(token, opts\.boardKey\)/);
  assert.match(source, /matchesKey\(token, opts\.automationKey\)/);
  assert.equal(await send('/api/board-api-keys', { authorization: 'Bearer fixture-board' }, 'GET'), 200);
  for (const candidate of ['fixture-boar', 'fixture-b0ard']) {
    assert.equal(await send('/api/board-api-keys', { authorization: 'Bearer ' + candidate }, 'GET'), 403);
  }
  writeFileSync(stopFile, 'synthetic stop');
  assert.equal(await send('/api/issues/fixture/release', { authorization: 'Bearer fixture-automation' }), 200);
  assert.equal(await send('/api/issues/fixture/release', { authorization: 'Bearer fixture-automati0n' }), 423);
  assert.equal(await send('/api/issues/fixture/release', { authorization: 'Bearer fixture-automatio' }), 423);
});

test('guard requires inspectable payloads and retains PHI screening for authenticated board writes', { skip: !vendorStaged }, async (t) => {
  const { send, writes, payloads, upgradeStatus } = await boardFixture(t, { boardUserId: 'josh' });
  const cookie = 'josh';
  assert.equal(await send('/api/board-api-keys', { cookie, 'content-type': 'text/plain' }, 'POST', '{}'), 415);
  assert.equal(await send('/api/board-api-keys', { cookie }, 'POST', '[]'), 400);
  assert.equal(await send('/api/board-api-keys', { cookie, 'content-encoding': 'gzip' }), 415);
  assert.equal(await upgradeStatus(), 403);
  assert.deepEqual(writes, []);
  const sensitive = { description: 'patient: Jane Citizen. UMRN: A1234567' };
  assert.equal(await send('/api/board-api-keys', { cookie }, 'POST', JSON.stringify(sensitive)), 200);
  assert.equal(await send('/mcp', { cookie }, 'POST', JSON.stringify({
    method: 'tools/call', params: { name: 'paperclipAddComment', arguments: { body: sensitive.description } },
  })), 200);
  const masked = '[patient details removed]. [patient details removed]';
  assert.deepEqual(payloads, [
    { description: masked },
    { method: 'tools/call', params: { name: 'paperclipAddComment', arguments: { body: masked } } },
  ]);
});

test('sign-in requests (OAuth token, renewal, revoke and board login) reach Paperclip; every other body stays checked', {
  skip: !vendorStaged,
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-guard-oauth-'));
  const stopFile = join(dir, 'ESTOP');
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'GET') return res.writeHead(401).end('{}');
    seen.push({ url: req.url, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() });
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port, estopFile: stopFile, boardKey: '', automationKey: '', githubWebhookSecret: '',
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); });
  const form = 'application/x-www-form-urlencoded';
  // node:http sends the path as written; fetch would normalise "..".
  const send = (path, {
    method = 'POST', type = form, body = 'grant_type=refresh_token&refresh_token=made-up', headers = {},
  } = {}) => new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: proxy.address().port, path, method, headers: { 'content-type': type, ...headers },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(body);
  });

  const allowed = ['/mcp/oauth/token', '/mcp/oauth/revoke', '/mcp/runner/oauth/token', '/mcp/runner/oauth/revoke'];
  for (const path of allowed) assert.equal(await send(path), 200, path);
  assert.equal(await send('/mcp/oauth/token', { type: `${form}; charset=UTF-8` }), 200);
  assert.deepEqual(seen.map((s) => s.url), [...allowed, '/mcp/oauth/token']);
  assert.ok(seen.every((s) => s.type.startsWith(form) && s.body === 'grant_type=refresh_token&refresh_token=made-up'));

  seen.length = 0;
  for (const path of [
    '/mcp', '/mcp/paperclip', '/mcp/runner', '/mcp/oauth/register', '/mcp/oauth/token/x', '/mcp/oauth/token?x=1',
    '/MCP/oauth/token', '/api/issues', '/api/issues/../../mcp/oauth/token', '/mcp/oauth/token/../../paperclip',
  ]) assert.equal(await send(path), 415, path);
  assert.equal(await send('/mcp/oauth/token', { method: 'PUT' }), 415);
  assert.equal(await send('/mcp/oauth/token', { type: 'text/plain' }), 415);
  assert.equal(await send('/mcp/oauth/token', { headers: { 'content-encoding': 'gzip' } }), 415);
  assert.equal(await send('/mcp/oauth/token', { body: 'a'.repeat(16 * 1024 + 1) }), 415);
  assert.deepEqual(seen, []);

  for (const body of [
    'grant_type=authorization_code&code=made-up&code_verifier=made-up&client_id=made-up&redirect_uri=https%3A%2F%2Fexample.invalid%2Fcb&resource=https%3A%2F%2Fexample.invalid%2Fmcp',
    'grant_type=refresh_token&refresh_token=made-up&scope=paperclip%3Aread+paperclip%3Awrite+offline_access',
    'token=made-up&token_type_hint=refresh_token&client_id=made-up',
  ]) assert.equal(await send('/mcp/oauth/token', { body }), 200, body);
  seen.length = 0;
  for (const body of [
    'code=made-up&note=x', 'code=made-up&code=again', 'code=two+words', 'code=two%20words', 'scope=free+text+here',
    'code=caf%C3%A9', `code=${'a'.repeat(4097)}`, '&',
  ]) assert.equal(await send('/mcp/runner/oauth/token', { body }), 415, body.slice(0, 40));
  assert.deepEqual(seen, []);

  // Board login: the password must arrive unchanged, and only the login form's own fields may travel with it.
  const loginUrl = '/api/auth/sign-in/email';
  const login = { email: 'nobody@example.invalid', ['pass' + 'word']: 'Made-Up-Value-12345' };
  const json = 'application/json';
  for (const body of [login, { ...login, rememberMe: true, callbackURL: '/' }]) {
    seen.length = 0;
    assert.equal(await send(loginUrl, { type: json, body: JSON.stringify(body) }), 200);
    assert.deepEqual(JSON.parse(seen[0].body), body);
  }
  seen.length = 0;
  const doubled = JSON.stringify(login).replace('{', '{"email":"hidden free text",');
  assert.equal(await send(loginUrl, { type: json, body: doubled }), 200);
  assert.ok(!seen[0].body.includes('hidden'), 'a duplicate key does not carry text through');
  seen.length = 0;
  for (const [path, body] of [
    [loginUrl, { ...login, note: 'extra' }],
    [loginUrl, { ...login, email: 'two words@example.invalid' }],
    [loginUrl, { ...login, callbackURL: 'free text here' }],
    [`${loginUrl}?x=1`, login],
    ['/api/issues', login],
    ['/api/issues/../auth/sign-in/email', login],
  ]) assert.equal(await send(path, { type: json, body: JSON.stringify(body) }), 422, path);
  assert.equal(await send(loginUrl), 415);

  writeFileSync(stopFile, 'synthetic stop');
  assert.equal(await send('/mcp/oauth/token'), 423);
  assert.equal(await send(loginUrl, { type: json, body: JSON.stringify(login) }), 423);
  assert.deepEqual(seen, []);
});

test('WebSocket upgrade is forwarded only for GET on the live-events path', { skip: !vendorStaged }, async (t) => {
  const { upgradeStatus } = await boardFixture(t, { boardUserId: 'josh' });
  assert.equal(await upgradeStatus('/api/companies/c1/events/ws', 'GET'), 101);
  assert.equal(await upgradeStatus('/api/companies/c1/events/ws', 'POST'), 403);
  assert.equal(await upgradeStatus('/api/companies/c1/events/ws/extra', 'GET'), 403);
  assert.equal(await upgradeStatus('/api/companies/c1/events', 'GET'), 403);
  assert.equal(await upgradeStatus('/api/board-api-keys', 'GET'), 403);
  assert.equal(await upgradeStatus('/', 'GET'), 403);
});

test('a rejected upgrade handles a socket error while sending the response', { skip: !vendorStaged }, async () => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const proxy = createGuardProxyServer({ boardUserId: 'josh' });
  const socket = new EventEmitter();
  socket.end = () => socket.emit('error', new Error('synthetic reset'));
  socket.destroy = () => { socket.destroyed = true; };
  proxy.emit('upgrade', {}, socket);
  assert.equal(socket.destroyed, true);
});

async function boardFixture(t, options = {}) {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-guard-test-'));
  const stopFile = join(dir, 'ESTOP');
  const writes = [];
  const payloads = [];
  const upstream = createServer(async (req, res) => {
    const cookie = req.headers.cookie;
    if (req.url === '/api/auth/get-session' && ['josh', 'other'].includes(cookie)) {
      return res.end(JSON.stringify({ user: { id: cookie } }));
    }
    if (req.url === '/api/auth/get-session' && ['josh-fallback', 'other-fallback'].includes(cookie)) {
      return res.end(JSON.stringify({ user: { id: cookie.split('-')[0] } }));
    }
    if (['/api/auth/get-session', '/api/agents/me'].includes(req.url)) return res.writeHead(401).end('{}');
    if (req.method !== 'GET') {
      writes.push(req.url);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      payloads.push(JSON.parse(Buffer.concat(chunks)));
    }
    res.end('{}');
  });
  upstream.on('upgrade', (_req, sock) => { sock.on('error', () => {}); sock.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port, estopFile: stopFile,
    boardKey: 'fixture-board', automationKey: 'fixture-automation', githubWebhookSecret: '', ...options,
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    proxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    stopFile, writes, payloads,
    upgradeStatus(path = '/', method = 'GET') {
      return new Promise((resolve, reject) => {
        const req = request({
          hostname: '127.0.0.1', port: proxy.address().port, path, method,
          headers: { connection: 'Upgrade', upgrade: 'websocket' },
        }, res => { res.resume(); resolve(res.statusCode); });
        req.on('upgrade', (res, sock) => { sock.destroy(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end();
      });
    },
    async send(route, headers = {}, method = 'POST', body = '{}') {
      const res = await fetch('http://127.0.0.1:' + proxy.address().port + route, {
        method, headers: { 'content-type': 'application/json', ...headers },
        body: method === 'GET' ? undefined : body,
      });
      await res.text();
      return res.status;
    },
  };
}

// JOSA-1037 (from PR 54): timing-safe keys, no spoofable agent header, board role bound to the owner id.
async function authHarness(t, serverOptions = {}) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'guard-auth-'));
  const estopFile = join(dir, 'stop');
  const seen = [];
  const upstream = createServer((req, res) => {
    if (req.method !== 'GET') {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      return res.end('{}');
    }
    if (req.url === '/api/auth/get-session' && req.headers.cookie) {
      return res.end(JSON.stringify({ user: { id: req.headers.cookie } }));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.join(' ')); };
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port, estopFile,
    automationKey: 'a'.repeat(32), boardKey: 'b'.repeat(32), githubWebhookSecret: '', ...serverOptions,
  });
  console.warn = realWarn;
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (headers = {}, method = 'DELETE', path = '/api/issues/item') => {
    const r = await fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
      method, headers: { 'content-type': 'application/json', ...headers },
      body: method === 'GET' ? undefined : '{}',
    });
    const text = await r.text();
    return { status: r.status, text };
  };
  return { call, seen, warnings, estopFile };
}

test('board role is kept for board callers when PAPERCLIP_BOARD_USER_ID is unset (one startup warning)', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  for (const unset of [undefined, '']) {
    const { call, warnings } = await authHarness(t, { boardUserId: unset });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /PAPERCLIP_BOARD_USER_ID/);
    assert.equal((await call({ cookie: 'any-user' })).status, 200);
    assert.equal(warnings.length, 1);
  }
});

test('board role needs the owner id when PAPERCLIP_BOARD_USER_ID is set (no warning)', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { call, warnings } = await authHarness(t, { boardUserId: 'owner-1' });
  assert.equal(warnings.length, 0);
  assert.equal((await call({ cookie: 'owner-1' })).status, 200);
  const other = await call({ cookie: 'someone-else' });
  assert.equal(other.status, 403);
  assert.match(other.text, /forbidden_non_board_route/);
});

test('keys compare exactly (timing-safe) and a spoofed agent-id header grants nothing', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { call, seen } = await authHarness(t, { boardUserId: 'owner-1' });
  assert.equal((await call({ authorization: `Bearer ${'b'.repeat(32)}` })).status, 200);
  for (const bad of ['b'.repeat(31), 'b'.repeat(33), `${'b'.repeat(31)}c`, '']) {
    assert.equal((await call({ authorization: `Bearer ${bad}` })).status, 403, bad);
  }
  const spoof = await call({ 'x-paperclip-agent-id': 'some-agent' });
  assert.equal(spoof.status, 403);
  assert.match(spoof.text, /Caller role 'unknown'/);
  seen.length = 0;
  await call({ authorization: `Bearer ${'b'.repeat(32)}`, 'x-paperclip-agent-id': 'some-agent' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers['x-paperclip-agent-id'], undefined);
});

test('ESTOP freezes every write including board, reads stay open, and there is no HTTP clear route', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { writeFileSync } = await import('node:fs');
  const { call, estopFile } = await authHarness(t, { boardUserId: 'owner-1' });
  writeFileSync(estopFile, 'synthetic stop');
  // Clearing the stop is root-only on the VM (see paperclip-ops-common writeEstop); no HTTP path clears it.
  for (const headers of [{}, { 'x-paperclip-agent-id': 'some-agent' }, { authorization: `Bearer ${'a'.repeat(32)}` }]) {
    assert.equal((await call(headers, 'POST', '/api/admin/estop/clear')).status, 423);
  }
  assert.equal((await call({ cookie: 'someone-else' }, 'POST', '/api/admin/estop/clear')).status, 423);
  // JOSA-1037 hardening: board writes are frozen too; only the root-only VM command clears the marker.
  assert.equal((await call({ cookie: 'owner-1' })).status, 423);
  assert.equal((await call({ authorization: `Bearer ${'b'.repeat(32)}` })).status, 423);
  assert.equal((await call({ cookie: 'owner-1' }, 'GET', '/api/auth/get-session')).status, 200);
});

test('vendored patient filter is not slow on 100 KB whitespace after UMRN: or 100 KB of a-b- (ai-rules #666)', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async () => {
  const { redactObjectPatientData } = await import('./vendor/patient-filter.mjs');
  for (const text of [`UMRN:${' '.repeat(100 * 1024)}`, 'a-b-'.repeat(25 * 1024)]) {
    const t0 = performance.now();
    redactObjectPatientData({ text });
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `took ${ms.toFixed(0)} ms`);
  }
});

test('operator door: only listed agents may cancel a run or pause an agent (never resume), sent with the operator key', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createGuardProxyServer, matchOperatorRoute, parseOperatorAgentIds } = await import('./paperclip-guard-proxy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'guard-operator-'));
  const estopFile = join(dir, 'stop');
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const auth = req.headers.authorization || '';
    if (req.method === 'GET' && req.url === '/api/agents/me') {
      const id = { 'Bearer allowed-key': 'agent-allowed-1', 'Bearer other-key': 'agent-other-22' }[auth];
      if (!id) return res.writeHead(401).end('{}');
      return res.end(JSON.stringify({ id }));
    }
    if (req.method === 'GET') return res.writeHead(404).end('{}');
    if (req.url.includes('run-drop')) return req.socket.destroy();
    seen.push({ url: req.url, auth, body: Buffer.concat(chunks).toString('utf8'), extra: req.headers['x-evil'] });
    if (auth !== `Bearer ${'w'.repeat(32)}`) return res.writeHead(403).end('{"error":"board_access_required"}');
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const log = t.mock.method(console, 'log', () => {});
  const start = async (options) => {
    const proxy = createGuardProxyServer({
      upstreamPort: upstream.address().port, estopFile, automationKey: 'a'.repeat(32), githubWebhookSecret: '',
      boardUserId: 'owner', ...options,
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    return proxy;
  };
  const proxy = await start({ boardKey: 'b'.repeat(32), operatorKey: 'w'.repeat(32), operatorAgentIds: 'agent-allowed-1, bad id, ' });
  const proxyNoBoard = await start({ boardKey: 'b'.repeat(32), operatorKey: '', operatorAgentIds: 'agent-allowed-1' });
  t.after(() => { proxy.close(); proxyNoBoard.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); });
  const send = (p, key, path, method = 'POST', body = '{"status":"done"}') => fetch(`http://127.0.0.1:${p.address().port}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-evil': '1' }, body,
  });

  assert.deepEqual(matchOperatorRoute('POST', '/api/heartbeat-runs/run-1/cancel'), { action: 'cancel_run', targetId: 'run-1' });
  assert.deepEqual(matchOperatorRoute('POST', '/api/agents/a-1/pause'), { action: 'pause_agent', targetId: 'a-1' });
  assert.equal(matchOperatorRoute('GET', '/api/heartbeat-runs/run-1/cancel'), null);
  assert.equal(matchOperatorRoute('POST', '/api/agents/a-1/terminate'), null);
  assert.equal(matchOperatorRoute('POST', '/api/agents/a-1/resume'), null);
  assert.equal(matchOperatorRoute('POST', '/api/heartbeat-runs/run-1/cancel/../x'), null);
  assert.deepEqual([...parseOperatorAgentIds(' agent-allowed-1,,bad id,x')], ['agent-allowed-1']);

  // Listed agent: cancel and pause reach core with the operator key, an empty body and no client headers.
  for (const path of ['/api/heartbeat-runs/run-1/cancel', '/api/agents/agent-x-123/pause']) {
    const r = await send(proxy, 'allowed-key', path);
    assert.equal(r.status, 200, path);
    assert.equal(r.headers.get('x-paperclip-operator-door'), '1');
  }
  assert.deepEqual(seen.map(({ url, body, extra }) => ({ url, body, extra })), [
    { url: '/api/heartbeat-runs/run-1/cancel', body: '{}', extra: undefined },
    { url: '/api/agents/agent-x-123/pause', body: '{}', extra: undefined },
  ]);
  assert.match(log.mock.calls.at(0).arguments[0], /operator cancel_run run-1 by agent agent-allowed-1: sending$/);
  assert.match(log.mock.calls.at(1).arguments[0], /operator cancel_run run-1 by agent agent-allowed-1: upstream 200/);

  // Lost reply: the attempt is already logged before forwarding, then the failure; no key in either line.
  const before = log.mock.calls.length;
  assert.notEqual((await send(proxy, 'allowed-key', '/api/heartbeat-runs/run-drop/cancel')).status, 200);
  const dropLines = log.mock.calls.slice(before).map((c) => String(c.arguments[0]));
  assert.ok(dropLines.some((l) => /operator cancel_run run-drop by agent agent-allowed-1: sending$/.test(l)), dropLines.join('\n'));
  assert.ok(dropLines.some((l) => /operator cancel_run run-drop by agent agent-allowed-1: upstream failed .*outcome unknown/.test(l)), dropLines.join('\n'));
  assert.ok(dropLines.every((l) => !l.includes('w'.repeat(32))), 'operator key never logged');

  // Unlisted agent, unknown caller, other routes, or no operator key: passes through unchanged (core refuses).
  seen.length = 0;
  assert.equal((await send(proxy, 'other-key', '/api/heartbeat-runs/run-1/cancel')).status, 403);
  assert.equal((await send(proxy, 'nobody', '/api/heartbeat-runs/run-1/cancel')).status, 403);
  assert.equal((await send(proxy, 'allowed-key', '/api/agents/agent-x-123/terminate')).status, 403);
  // Resume is refused through the door even for a listed agent: it passes through with the agent's own key.
  const resume = await send(proxy, 'allowed-key', '/api/agents/agent-x-123/resume');
  assert.equal(resume.status, 403);
  assert.equal(resume.headers.get('x-paperclip-operator-door'), null);
  assert.equal((await send(proxyNoBoard, 'allowed-key', '/api/heartbeat-runs/run-1/cancel')).status, 403);
  assert.ok(seen.every((s) => s.auth !== `Bearer ${'w'.repeat(32)}` && s.auth !== `Bearer ${'b'.repeat(32)}`), 'operator key never used outside the door');

  // ESTOP freezes the door too.
  writeFileSync(estopFile, JSON.stringify({ active: true, reason: 'test' }));
  assert.equal((await send(proxy, 'allowed-key', '/api/heartbeat-runs/run-1/cancel')).status, 423);
  // The operator key itself is never a board caller at the proxy, so ESTOP blocks it too.
  assert.equal((await send(proxy, 'w'.repeat(32), '/api/heartbeat-runs/run-1/cancel')).status, 423);
});

test('board MCP paperclip_update_task to in_progress assigns the signed-in user when the task is unassigned', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const issue = {
    id: '91bc4b8c-cd13-4931-9ea9-649bff402fbd',
    companyId: 'company',
    status: 'todo',
    assigneeAgentId: null,
    assigneeUserId: null,
  };
  const writes = [];
  const upstream = createServer(async (req, res) => {
    if (req.url === '/api/auth/get-session' && req.headers.cookie === 'josh') {
      return res.end(JSON.stringify({ user: { id: 'josh-user' } }));
    }
    if (req.method === 'GET' && req.url === `/api/issues/${issue.id}`) {
      return res.end(JSON.stringify(issue));
    }
    if (req.method === 'GET' && (
      req.url === `/api/issues/${issue.id}/comments` || req.url === `/api/issues/${issue.id}/children`
    )) {
      return res.end('[]');
    }
    if (req.method !== 'GET') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks) || '{}') });
    }
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port, estopFile: null, boardUserId: 'josh-user',
    boardKey: '', automationKey: '', githubWebhookSecret: '',
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());

  const mcpBody = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'paperclip_update_task',
      arguments: {
        companyId: '9ce3e1b6-321c-44a2-9d62-f9a2956dbf01',
        taskId: issue.id,
        requestId: '8d3f0b21-5c4e-4a92-8d3b-2e6f708193a4',
        changes: { status: 'in_progress' },
      },
    },
  };
  const mcpRes = await fetch(`http://127.0.0.1:${proxy.address().port}/mcp/paperclip`, {
    method: 'POST',
    headers: { cookie: 'josh', 'content-type': 'application/json' },
    body: JSON.stringify(mcpBody),
  });
  assert.equal(mcpRes.status, 200);
  assert.deepEqual(writes.at(-1).body.params.arguments.changes, {
    status: 'in_progress',
    assigneeUserId: 'josh-user',
  });

  writes.length = 0;
  issue.assigneeUserId = 'someone-else';
  const assignedRes = await fetch(`http://127.0.0.1:${proxy.address().port}/mcp/paperclip`, {
    method: 'POST',
    headers: { cookie: 'josh', 'content-type': 'application/json' },
    body: JSON.stringify(mcpBody),
  });
  assert.equal(assignedRes.status, 200);
  assert.deepEqual(writes.at(-1).body.params.arguments.changes, { status: 'in_progress' });

  writes.length = 0;
  issue.assigneeUserId = null;
  const restRes = await fetch(`http://127.0.0.1:${proxy.address().port}/api/issues/${issue.id}`, {
    method: 'PATCH',
    headers: { cookie: 'josh', 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'in_progress' }),
  });
  assert.equal(restRes.status, 200);
  assert.deepEqual(writes.at(-1).body, { status: 'in_progress', assigneeUserId: 'josh-user' });
});

test('guard allows a setup-test comment with a full name and non-UMRN ids, and still masks a real UMRN', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { send, payloads } = await boardFixture(t, { boardUserId: 'josh' });
  const cookie = 'josh';
  const allowed = {
    method: 'tools/call',
    params: {
      name: 'paperclip_add_comment',
      arguments: {
        body: 'Setup test JOSA-1332 at Sunday 20 Dec 2026, 07:09 PM AWST. Signed in as Joshua Simpson. Port 3101. UUID a1234567-0000-4000-8000-000000000000.',
      },
    },
  };
  assert.equal(await send('/mcp/paperclip', { cookie }, 'POST', JSON.stringify(allowed)), 200);
  assert.deepEqual(payloads.at(-1), allowed);

  const blocked = {
    method: 'tools/call',
    params: {
      name: 'paperclip_add_comment',
      arguments: { body: 'Jane Citizen A1234567' },
    },
  };
  assert.equal(await send('/mcp/paperclip', { cookie }, 'POST', JSON.stringify(blocked)), 200);
  assert.match(JSON.stringify(payloads.at(-1)), /patient details removed/);
});

test('identity cache removes an expired entry on read', () => {
  let t = 1000;
  const c = createMeCache({ ttlMs: 10, now: () => t });
  c.set('a', { role: 'board' });
  assert.deepEqual(c.get('a'), { role: 'board' });
  t += 11;
  assert.equal(c.get('a'), undefined);
  assert.equal(c.size, 0);
});

test('identity cache never exceeds its cap and evicts the oldest; sweep drops expired', () => {
  let t = 0;
  const c = createMeCache({ ttlMs: 10, maxEntries: 3, now: () => t });
  for (let i = 0; i < 10; i++) { c.set(`k${i}`, { i }); assert.ok(c.size <= 3); }
  assert.equal(c.size, 3);
  assert.equal(c.get('k0'), undefined);
  assert.deepEqual(c.get('k9'), { i: 9 });
  t += 11;
  c.sweep();
  assert.equal(c.size, 0);
});

test('device sign-in and password change reach Paperclip with only their own fields; look-alikes stay checked', {
  skip: !vendorStaged,
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-guard-device-'));
  let sessionLive = true;
  const stopFile = join(dir, 'ESTOP');
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'GET') {
      // A signed-in web session is the board user; an agent key is an agent; anything else is nobody.
      if (req.url === '/api/auth/get-session' && req.headers.cookie === 'session=made-up' && sessionLive) {
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"user":{"id":"user-made-up"}}');
      }
      if (req.url === '/api/agents/me' && req.headers.authorization === 'Bearer agent-made-up') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"agent-made-up"}');
      }
      // A bearer token that Paperclip resolves to the board user (for example a board API key).
      if (req.url === '/api/auth/get-session' && req.headers.authorization === 'Bearer board-token-made-up') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end('{"user":{"id":"user-made-up"}}');
      }
      return res.writeHead(401).end('{}');
    }
    seen.push({
      url: req.url, type: req.headers['content-type'], cookie: req.headers.cookie, body: Buffer.concat(chunks).toString(),
    });
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port, estopFile: stopFile, boardKey: 'board-key-made-up', automationKey: '',
    githubWebhookSecret: '',
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.close(); upstream.close(); rmSync(dir, { recursive: true, force: true }); });
  const form = 'application/x-www-form-urlencoded';
  const json = 'application/json';
  const send = (path, { method = 'POST', type = form, body = '', headers = {} } = {}) => new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: proxy.address().port, path, method, headers: { 'content-type': type, ...headers },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.end(body);
  });

  // Device sign-in (RFC 8628): the device request, then the token poll with the device-code grant.
  const resource = 'resource=https%3A%2F%2Fexample.invalid%2Fmcp%2Fpaperclip';
  const device = `client_id=made-up&${resource}&scope=paperclip%3Aread+paperclip%3Awrite` +
    '&company_id=00000000-0000-4000-8000-000000000000';
  const deviceUrls = ['/mcp/oauth/device_authorization', '/mcp/runner/oauth/device_authorization'];
  for (const path of deviceUrls) assert.equal(await send(path, { body: device }), 200, path);
  assert.equal(await send(deviceUrls[0], { body: 'client_id=made-up' }), 200);
  const poll = 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=made-up' +
    `&client_id=made-up&${resource}`;
  assert.equal(await send('/mcp/oauth/token', { body: poll }), 200);
  assert.equal(await send('/mcp/runner/oauth/token', { body: poll }), 200);
  assert.deepEqual(seen.map((s) => [s.url, s.body]), [
    [deviceUrls[0], device], [deviceUrls[1], device], [deviceUrls[0], 'client_id=made-up'],
    ['/mcp/oauth/token', poll], ['/mcp/runner/oauth/token', poll],
  ]);

  seen.length = 0;
  for (const body of [
    `${device}&note=x`, `${device}&client_id=again`, 'client_id=made-up&refresh_token=made-up', 'client_id=made-up&code=made-up',
    'client_id=made-up&scope=free+text+here', 'client_id=two+words', `client_id=${'a'.repeat(4097)}`, '&',
  ]) assert.equal(await send(deviceUrls[0], { body }), 415, body.slice(0, 50));
  assert.equal(await send('/mcp/oauth/token', { body: 'client_id=made-up&company_id=made-up' }), 415);
  for (const path of [
    '/mcp/oauth/device_authorization?x=1', '/mcp/oauth/device_authorization/', '/mcp/oauth/device_authorizationx',
    '/MCP/oauth/device_authorization', '/mcp/oauth/device', '/mcp/oauth/device/consent',
    '/api/issues/../../mcp/oauth/device_authorization', '/mcp/oauth/device_authorization/../../paperclip',
    '/mcp/runner/oauth/../oauth/device_authorization',
  ]) assert.equal(await send(path, { body: device }), 415, path);
  assert.equal(await send(deviceUrls[0], { body: device, method: 'PUT' }), 415);
  assert.equal(await send(deviceUrls[0], { body: device, type: 'text/plain' }), 415);
  assert.equal(await send(deviceUrls[0], { body: device, headers: { 'content-encoding': 'gzip' } }), 415);
  assert.equal(await send(deviceUrls[0], { body: `client_id=${'a'.repeat(16 * 1024)}` }), 415);
  assert.deepEqual(seen, []);

  // Password change: signed-in web session only. Both passwords arrive unchanged, with no other field. The made-up
  // current password looks like patient details, which the normal checks would mask: through this door it
  // must reach Paperclip untouched, and every other caller or look-alike request must still meet the normal checks.
  const changeUrl = '/api/auth/change-password';
  const signedIn = { cookie: 'session=made-up' };
  const change = { ['currentPass' + 'word']: 'patient: Jane Citizen. UMRN: A1234567', ['newPass' + 'word']: 'Made-Up-Value-67890' };
  for (const body of [change, { ...change, revokeOtherSessions: true }, { ...change, revokeOtherSessions: false }]) {
    seen.length = 0;
    assert.equal(await send(changeUrl, { type: json, body: JSON.stringify(body), headers: signedIn }), 200);
    assert.deepEqual(JSON.parse(seen[0].body), body);
    assert.equal(seen[0].cookie, 'session=made-up', 'the session cookie still reaches Paperclip, which checks it');
  }
  seen.length = 0;
  const doubled = JSON.stringify(change).replace('{', '{"newPassword":"hidden free text",');
  assert.equal(await send(changeUrl, { type: json, body: doubled, headers: signedIn }), 200);
  assert.ok(!seen[0].body.includes('hidden'), 'a duplicate key does not carry text through');

  seen.length = 0;
  for (const [path, body, headers] of [
    [changeUrl, change, {}],
    [changeUrl, change, { authorization: 'Bearer agent-made-up' }],
    [changeUrl, change, { cookie: 'session=someone-else' }],
    // Board-role callers that are not a fresh web session: the board key, a bearer resolving to the board, and a
    // signed-in cookie sent alongside a bearer.
    [changeUrl, change, { authorization: 'Bearer board-key-made-up' }],
    [changeUrl, change, { authorization: 'Bearer board-token-made-up' }],
    [changeUrl, change, { ...signedIn, authorization: 'Bearer board-token-made-up' }],
    [changeUrl, { ...change, note: 'extra' }, signedIn],
    [changeUrl, { ...change, revokeOtherSessions: 'yes' }, signedIn],
    [changeUrl, { ['newPass' + 'word']: 'Made-Up-Value-67890' }, signedIn],
    [changeUrl, { ...change, ['newPass' + 'word']: 'x'.repeat(257) }, signedIn],
    [`${changeUrl}?x=1`, change, signedIn],
    [`${changeUrl}/`, change, signedIn],
    ['/api/auth/change-passwordx', change, signedIn],
    ['/api/auth/reset-password', { ['newPass' + 'word']: 'Made-Up-Value-67890', token: 'made-up' }, signedIn],
    ['/api/issues/../auth/change-password', change, signedIn],
  ]) await send(path, { type: json, body: JSON.stringify(body), headers });
  // None of the callers above used the door: the normal checks masked the patient-like text in whatever they passed.
  assert.ok(seen.length > 0, 'the negative cases reached Paperclip');
  assert.ok(seen.every((s) => !s.body.includes('A1234567')), JSON.stringify(seen.map((s) => s.url)));
  // A session that was valid (and is in the proxy's identity cache) but is revoked: the password door re-checks it now.
  seen.length = 0;
  assert.equal(await send('/api/issues', { method: 'GET', headers: signedIn }) >= 0, true);
  assert.equal(await send(changeUrl, { type: json, body: JSON.stringify(change), headers: signedIn }), 200);
  assert.deepEqual(JSON.parse(seen.at(-1).body), change, 'live session: the door is used');
  sessionLive = false;
  seen.length = 0;
  await send(changeUrl, { type: json, body: JSON.stringify(change), headers: signedIn });
  assert.ok(seen.every((s) => !s.body.includes('A1234567')), 'revoked session: the cached identity is not reused');
  sessionLive = true;
  seen.length = 0;
  const gzip = { ...signedIn, 'content-encoding': 'gzip' };
  assert.equal(await send(changeUrl, { type: json, body: JSON.stringify(change), headers: gzip }), 415);
  await send(changeUrl, {
    type: json, body: JSON.stringify({ ...change, revokeOtherSessions: true, pad: ' '.repeat(16 * 1024) }), headers: signedIn,
  });
  // The gzip and oversized requests did not use the door either.
  assert.ok(seen.every((s) => !s.body.includes('A1234567')), JSON.stringify(seen.map((s) => s.url)));
  seen.length = 0;

  writeFileSync(stopFile, 'synthetic stop');
  assert.equal(await send(deviceUrls[0], { body: device }), 423);
  assert.equal(await send('/mcp/oauth/token', { body: poll }), 423);
  assert.equal(await send(changeUrl, { type: json, body: JSON.stringify(change), headers: signedIn }), 423);
  assert.deepEqual(seen, []);
});

test('only the configured owner web session can close without proof, and open children still block closure', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  // Paperclip 2026.1207.0 has no GET /api/issues/{id}/children (it answers 404). Reading that 404 as
  // "no children" let a parent close with open children; the guard now reads the company issue list.
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const issue = { id: 'issue', companyId: 'company', status: 'in_progress', assigneeAgentId: 'agent' };
  let childList = [];
  let childStatus = 200;
  const childQueries = [];
  const writes = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = {};
    if (req.method === 'PATCH' || req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push({ method: req.method, path: url.pathname });
      body = issue;
    } else if (url.pathname === '/api/auth/get-session' && req.headers.cookie === 'session=other-user') {
      body = { user: { id: 'other-user' } };
    } else if (url.pathname === '/api/auth/get-session' && req.headers.cookie === 'session=owner') {
      body = { user: { id: 'owner' } };
    } else if (url.pathname === '/api/agents/me' && req.headers.authorization === 'Bearer agent-key') {
      body = { id: 'agent' };
    } else if (url.pathname === '/api/issues/issue/activity' || url.pathname === '/api/issues/issue/comments') {
      body = [];
    } else if (url.pathname === '/api/issues/issue') {
      body = issue;
    } else if (url.pathname === '/api/companies/company/issues') {
      childQueries.push(Object.fromEntries(url.searchParams));
      res.statusCode = childStatus;
      body = childStatus === 200 ? childList : { error: 'unavailable' };
    } else {
      res.statusCode = 404; // includes the missing /api/issues/issue/children route
      body = { error: 'Not found' };
    }
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false,
    upstreamPort: upstream.address().port, boardUserId: 'owner', boardKey: 'board-key-fixture', estopFile: null,
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  t.mock.method(console, 'warn', () => {});
  const agent = { authorization: 'Bearer agent-key' };
  const owner = { cookie: 'session=owner' };
  const sharedBoard = { authorization: 'Bearer board-key-fixture' };
  const send = (body, path = '/api/issues/issue', method = 'PATCH', headers = agent) => fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const done = { status: 'done' };
  const close = { ...done, proof: 'Finished.\n[PROOF] command=node --test exit_code=0' };

  for (const headers of [agent, sharedBoard, { ...owner, ...sharedBoard }, { cookie: 'session=other-user' }]) {
    const missing = await send(done, undefined, undefined, headers);
    assert.equal(missing.status, 422);
    assert.equal((await missing.json()).error, 'missing_issue_wide_proof');
  }
  const resolve = '/api/issues/issue/recovery-actions/resolve';
  const recoveryNoProof = await send({ outcome: 'resolved' }, resolve, 'POST', owner);
  assert.equal(recoveryNoProof.status, 422);
  assert.equal((await recoveryNoProof.json()).error, 'missing_issue_wide_proof');

  // An open child refuses the close, even though the legacy children route answers 404.
  childList = [{ id: 'child', parentId: 'issue', status: 'todo' }];
  const open = await send(close);
  assert.equal(open.status, 422);
  assert.equal((await open.json()).error, 'open_child_issues');
  assert.deepEqual(childQueries.at(-1), {
    view: 'rows', parentIds: 'issue', status: 'backlog,todo,in_progress,in_review,blocked',
  });
  const ownerOpen = await send(done, undefined, undefined, owner);
  assert.equal(ownerOpen.status, 422);
  assert.equal((await ownerOpen.json()).error, 'open_child_issues');

  // The child list cannot be read: refused, never read as "no children".
  childStatus = 500;
  const unreadable = await send(close);
  assert.equal(unreadable.status, 422);
  assert.equal((await unreadable.json()).error, 'issue_children_unavailable');
  const ownerUnreadable = await send(done, undefined, undefined, owner);
  assert.equal(ownerUnreadable.status, 422);
  assert.equal((await ownerUnreadable.json()).error, 'issue_children_unavailable');
  const recovery = await send({ outcome: 'resolved', proof: close.proof }, resolve, 'POST');
  assert.equal(recovery.status, 422);
  assert.equal((await recovery.json()).error, 'issue_children_unavailable');

  // Malformed child responses cannot establish that the issue has no open children.
  childStatus = 200;
  for (const malformed of [{ rows: [] }, [null], [{ id: 'child' }]]) {
    childList = malformed;
    for (const response of [await send(close), await send(done, undefined, undefined, owner)]) {
      assert.equal(response.status, 422);
      assert.equal((await response.json()).error, 'issue_children_unavailable');
    }
  }

  // No open children: the close goes through.
  childList = [];
  assert.equal((await send(close)).status, 200);
  assert.deepEqual(writes, [{ method: 'PATCH', path: '/api/issues/issue' }]);
  assert.equal((await send(done, undefined, undefined, owner)).status, 200);
  assert.equal(writes.length, 2);

  // A clinical task, or one that waits on Josh: an agent's good proof is refused, by either route; he can still close it.
  for (const mark of [{ labels: [{ name: 'Clinical' }] }, { kvLabels: { lane: 'clinical' } }, { kvLabels: { needs: 'josh' } }, { kvLabels: { owner_only: 'true' } }]) {
    Object.assign(issue, { labels: [], kvLabels: {} }, mark);
    for (const refused of [await send(close), await send({ outcome: 'resolved', proof: close.proof }, resolve, 'POST')]) {
      assert.equal(refused.status, 422);
      assert.equal((await refused.json()).error, 'owner_closes_only');
    }
  }
  assert.equal(writes.length, 2);
  assert.equal((await send({ status: 'in_review' })).status, 200);
  assert.equal((await send(done, undefined, undefined, owner)).status, 200);
});

test('G31: an agent may reopen a cancelled/done issue with a reason; closing still needs proof; off-switch restores board-only', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const issue = { id: 'issue', companyId: 'company', status: 'done', assigneeAgentId: 'agent' };
  const writes = [];
  const writeAuth = [];
  let activity = [];
  let activityAfterWrite = null; // when set, the activity log returns this once a write has landed
  let changeOnRecheck = false;
  let issueReads = 0;
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = {};
    if (req.method === 'PATCH') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push(JSON.parse(Buffer.concat(chunks) || '{}'));
      writeAuth.push(req.headers.authorization);
      body = issue;
    } else if (url.pathname === '/api/agents/me') body = { id: 'agent' };
    else if (url.pathname === '/api/issues/issue/activity') {
      const list = activityAfterWrite && writes.length ? activityAfterWrite : activity;
      if (list === null) res.statusCode = 500;
      body = list ?? {};
    }
    else if (url.pathname === '/api/issues/issue') {
      issueReads += 1;
      body = changeOnRecheck && issueReads % 2 === 0 ? { ...issue, updatedAt: 'changed' } : issue;
    }
    else if (url.pathname.endsWith('/comments') || url.pathname.endsWith('/children')) body = [];
    else res.statusCode = 404;
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  const make = async (extra = {}) => {
    const proxy = createGuardProxyServer({ allowAgentTaskOps: false, upstreamPort: upstream.address().port, boardKey: 'board-key-fixture', estopFile: null, agentReopen: true, ...extra });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => proxy.close());
    return (body) => fetch(`http://127.0.0.1:${proxy.address().port}/api/issues/issue`, {
      method: 'PATCH', headers: { authorization: 'Bearer agent-key', 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
  };
  const send = await make();
  // Off by default: without PAPERCLIP_GUARD_AGENT_REOPEN=1 an agent cannot reopen, even with a reason.
  const byDefault = await make({ agentReopen: undefined });
  assert.equal((await byDefault({ status: 'in_progress', reason: 'Tests failed' })).status, 409);
  assert.equal(writes.length, 0);
  assert.equal((await send({ status: 'in_progress' })).status, 409, 'no reason');
  assert.equal((await send({ status: 'in_progress', reason: '   ' })).status, 409, 'blank reason');
  { const r = await send({ status: 'in_progress', reason: 'Tests failed after merge' }); assert.equal(r.status, 200, await r.clone().text()); }
  assert.equal((await send({ status: 'in_progress', comment: 'Run report' })).status, 409, 'a comment alone is not a reason');
  assert.equal((await send({ status: 'blocked', reason: 'Re-blocking is not a reopen' })).status, 409);
  assert.equal((await send({ status: 'todo', reopenReason: 'Missed a case' })).status, 200);
  // Re-closing still needs proof, and a cancelled->done change is not a reopen.
  assert.equal((await send({ status: 'done', reason: 'x' })).status, 422);
  assert.equal(writes.length, 2);
  const off = await make({ agentReopen: false });
  assert.equal((await off({ status: 'in_progress', reason: 'Tests failed' })).status, 409);
  assert.equal(writes.length, 2);
  // A board user's own done/cancelled decision still wins over an agent reopen.
  activity = [{ action: 'issue.updated', actorType: 'user', actorId: 'josh', createdAt: '2026-12-20T01:00:00Z',
    details: { changes: { status: { from: 'in_progress', to: 'done' } } } }];
  { const r = await send({ status: 'in_progress', reason: 'Tests failed' }); assert.equal(r.status, 409);
    assert.equal((await r.json()).reason, 'human_terminal_status'); }
  // Unreadable activity refuses the reopen (fail closed).
  activity = null;
  { const r = await send({ status: 'in_progress', reason: 'Tests failed' }); assert.equal(r.status, 409);
    assert.equal((await r.json()).reason, 'issue_status_unverified'); }
  assert.equal(writes.length, 2);
  // Codex review of PR 293: the owner-decision check races the write. The issue is re-read last and must be
  // unchanged; a change in between refuses the reopen.
  activity = [];
  changeOnRecheck = true; issueReads = 0;
  { const r = await send({ status: 'in_progress', reason: 'Tests failed' }); assert.equal(r.status, 409);
    assert.equal((await r.json()).reason, 'issue_changed_during_reopen'); }
  changeOnRecheck = false;
  assert.equal(writes.length, 2);
  // Without a board key the after-write repair is impossible, so the reopen is refused.
  const noBoard = await make({ boardKey: '' });
  { const r = await noBoard({ status: 'in_progress', reason: 'Tests failed' }); assert.equal(r.status, 409); }
  assert.equal(writes.length, 2);
  // A human done decision that lands between the check and the write is restored with the board key.
  writes.length = 0; writeAuth.length = 0;
  activityAfterWrite = [{ action: 'issue.updated', actorType: 'user', actorId: 'josh', createdAt: '2026-12-21T00:00:00Z',
    details: { changes: { status: { from: 'done', to: 'cancelled' } } } }];
  issue.status = 'done';
  const realStatus = issue.status;
  { const r = await send({ status: 'in_progress', reason: 'Tests failed' }); assert.equal(r.status, 200); }
  issue.status = 'in_progress'; // what the agent's write left behind
  for (let i = 0; i < 50 && writes.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(writes.length, 2, 'agent reopen, then the owner repair');
  assert.deepEqual(writes[1], { status: 'cancelled' });
  assert.equal(writeAuth[1], 'Bearer board-key-fixture');
  issue.status = realStatus;
  activityAfterWrite = null;
});

test('G32: uploads are scanned; patient details, secrets and unreadable content are refused; off-switch restores the block', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const { deflateSync } = await import('node:zlib');
  const received = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST') received.push(Buffer.concat(chunks));
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/agents/me') return res.end('{"id":"agent"}');
    if (req.method === 'GET') res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  t.mock.method(console, 'warn', () => {});
  const make = async (extra = {}) => {
    const proxy = createGuardProxyServer({ upstreamPort: upstream.address().port, boardKey: 'board-key-fixture', estopFile: null, ...extra });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => proxy.close());
    return (body, type, key = 'agent-key') => fetch(`http://127.0.0.1:${proxy.address().port}/api/issues/issue/attachments`, {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': type }, body,
    });
  };
  const send = await make();
  const pdf = (content, compress) => {
    const data = compress ? deflateSync(Buffer.from(content)) : Buffer.from(content);
    return Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${data.length}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n`), data, Buffer.from('\nendstream\nendobj\n%%EOF')]);
  };
  const multipart = (filename, type, body) => {
    const b = 'XBOUNDARYX';
    return [Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`), body, Buffer.from(`\r\n--${b}--\r\n`)]), `multipart/form-data; boundary=${b}`];
  };
  // Incomplete PDF snippets without a valid Catalog/Pages/xref structure stay closed (fail closed as pdf_malformed).
  const clean = pdf('BT (Weekly ward roster summary) Tj ET', true);
  { const r = await send(clean, 'application/pdf'); assert.equal(r.status, 422);
    const j = await r.json(); assert.equal(j.error, 'attachment_unscannable'); assert.ok(j.reasons.includes('pdf_malformed')); }
  const cleanText = Buffer.from('Weekly ward roster summary');
  assert.equal((await send(cleanText, 'text/plain')).status, 200);
  assert.deepEqual(received.at(-1), cleanText, 'bytes forwarded untouched');
  const [mp, mpType] = multipart('notes.txt', 'text/plain', cleanText);
  { const r = await send(mp, mpType); assert.equal(r.status, 200, await r.clone().text()); }
  assert.equal((await send(Buffer.from('plain meeting notes'), 'text/plain')).status, 200);
  const before = received.length;
  // Patient name beside a hospital number, inside a compressed PDF: refused (cannot be masked in a binary).
  const bad = await send(pdf('BT (Patient: Jane Citizen) Tj (UMRN: A1234567) Tj ET', true), 'application/pdf');
  assert.equal(bad.status, 422);
  assert.equal((await send(Buffer.from('Patient: Jane Citizen UMRN: A1234567'), 'text/plain')).status, 422);
  // The same text written as PDF hex strings is decoded and refused too.
  const hexBad = await send(pdf('BT <50617469656E743A204A616E6520436974697A656E> Tj [<554D524E3A20> -20 <4131323334353637>] TJ ET', true), 'application/pdf');
  assert.equal(hexBad.status, 422);
  // A UTF-16BE text string (FE FF mark) in a PDF dictionary is decoded and refused (Codex review of PR 293).
  const u16 = (str) => { const b = Buffer.from(str, 'utf16le'); b.swap16(); return Buffer.concat([Buffer.from([0xfe, 0xff]), b]).toString('hex'); };
  const titleBad = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Title <${u16('Patient: Jane Citizen UMRN: A1234567')}> >>\nendobj\n%%EOF`);
  { const r = await send(titleBad, 'application/pdf'); assert.equal(r.status, 422); }
  const litBad = Buffer.concat([Buffer.from('%PDF-1.4\n1 0 obj\n<< /Title ('), Buffer.from(u16('Patient: Jane Citizen UMRN: A1234567'), 'hex'), Buffer.from(') >>\nendobj\n%%EOF')]);
  { const r = await send(litBad, 'application/pdf'); assert.equal(r.status, 422); }
  // A filter name written with a #xx escape is still recognised, so the compressed patient text is read and refused.
  const escData = deflateSync(Buffer.from('BT (Patient: Jane Citizen) Tj (UMRN: A1234567) Tj ET'));
  const escBad = Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${escData.length} /Filter /FlateDecod#65 >>\nstream\n`), escData, Buffer.from('\nendstream\nendobj\n%%EOF')]);
  { const r = await send(escBad, 'application/pdf'); assert.equal(r.status, 422); }
  // An unknown or indirect filter fails closed.
  assert.equal((await send(Buffer.from('%PDF-1.4\n<< /Filter /MadeUpDecode >>\nstream\nabc\nendstream'), 'application/pdf')).status, 422);
  assert.equal((await send(Buffer.from('%PDF-1.4\n<< /Filter 5 0 R >>\nstream\nabc\nendstream'), 'application/pdf')).status, 422);
  // Multipart must parse completely, or the forwarded bytes would include unscanned content (Codex review of PR 293).
  const hidden = Buffer.from('Patient: Jane Citizen UMRN: A1234567');
  const okPart = '--XB\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nok\r\n';
  const mpType2 = 'multipart/form-data; boundary=XB';
  for (const [label, body] of [
    ['preamble before the first delimiter', Buffer.concat([hidden, Buffer.from(`\r\n${okPart}--XB--\r\n`)])],
    ['bytes after the close delimiter', Buffer.concat([Buffer.from(`${okPart}--XB--\r\n`), hidden])],
    ['delimiter line with trailing bytes', Buffer.concat([Buffer.from(okPart), Buffer.from('--XBjunk\r\n'), hidden, Buffer.from('\r\n--XB--\r\n')])],
    ['header line without a colon', Buffer.from('--XB\r\nnot a header\r\n\r\nok\r\n--XB--\r\n')],
    ['repeated header', Buffer.from('--XB\r\nContent-Type: text/plain\r\nContent-Type: image/png\r\n\r\nok\r\n--XB--\r\n')],
    ['repeated disposition parameter', Buffer.from('--XB\r\nContent-Disposition: form-data; name="f"; filename="a.txt"; filename="b.txt"\r\n\r\nok\r\n--XB--\r\n')],
    ['filename and filename*', Buffer.from("--XB\r\nContent-Disposition: form-data; name=\"f\"; filename=\"a.txt\"; filename*=UTF-8''b.txt\r\n\r\nok\r\n--XB--\r\n")],
    ['invalid UTF-8 in part headers', Buffer.concat([Buffer.from('--XB\r\nContent-Disposition: form-data; name="f"; filename="a'), Buffer.from([0xff, 0xfe]), Buffer.from('.txt"\r\n\r\nok\r\n--XB--\r\n')])],
  ]) {
    const r = await send(body, mpType2);
    assert.equal(r.status, 422, label);
    assert.equal((await r.json()).error, 'attachment_unscannable', label);
  }
  // Secret in a text file.
  assert.equal((await send(Buffer.from('api_key = sk-abcdefghijklmnopqrstuvwx0123456789'), 'text/plain')).status, 422);
  // Unreadable content fails closed: image, encrypted PDF, undecodable stream.
  const [img, imgType] = multipart('scan.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
  const unreadable = await send(img, imgType);
  assert.equal(unreadable.status, 422);
  assert.equal((await unreadable.json()).error, 'attachment_unscannable');
  assert.equal((await send(Buffer.from('%PDF-1.4\n/Encrypt 1 0 R\n'), 'application/pdf')).status, 422);
  assert.equal((await send(Buffer.from('%PDF-1.4\n<< /Filter /FlateDecode >>\nstream\nnot zlib\nendstream'), 'application/pdf')).status, 422);
  // The whole text body must be valid UTF-8 (Codex review of PR 293): a NUL past the first 8 KB, invalid bytes, or a
  // declared charset the filter cannot read are refused, not decoded lossily.
  const lateNul = Buffer.concat([Buffer.from('a'.repeat(9000)), Buffer.from([0]), Buffer.from('Patient: Jane Citizen')]);
  assert.equal((await send(lateNul, 'text/plain')).status, 422);
  const badUtf8 = Buffer.concat([Buffer.from('notes '), Buffer.from([0xff, 0xfe, 0xc3])]);
  assert.equal((await send(badUtf8, 'text/plain')).status, 422);
  assert.equal((await send(Buffer.from('plain notes'), 'text/plain; charset=utf-16le')).status, 422);
  const [mpBad, mpBadType] = multipart('notes.txt', 'text/plain', badUtf8);
  assert.equal((await send(mpBad, mpBadType)).status, 422);
  // An RFC 5987 encoded file name is decoded and scanned.
  { const r = await send(Buffer.from("--XB\r\nContent-Disposition: form-data; name=\"f\"; filename*=UTF-8''Patient%3A%20Jane%20Citizen%20UMRN%3A%20A1234567.txt\r\n\r\nok\r\n--XB--\r\n"), mpType2);
    assert.equal(r.status, 422); assert.equal((await r.json()).error, 'phi_blocked'); }
  assert.equal((await send(Buffer.from(`${okPart}--XB--\r\n`), 'multipart/form-data; boundary=XB; boundary=YB')).status, 422, 'two boundary parameters');
  assert.equal(received.length, before, 'refused uploads never reach upstream');
  assert.equal((await send(Buffer.from(`${okPart}--XB--\r\n`), mpType2)).status, 200, 'a well-formed multipart still passes');
  assert.equal((await send(Buffer.from('café notes'), 'text/plain; charset=utf-8')).status, 200, 'valid UTF-8 still passes');
  // Off-switch. There is no metadata-only exception: an unreadable file is refused whatever the options.
  const off = await make({ uploads: false });
  assert.equal((await off(clean, 'application/pdf')).status, 422);
  assert.equal((await (await off(clean, 'application/pdf')).json()).error, 'attachment_upload_blocked');
  const meta = await make({ uploadMetadataOnly: true });
  assert.equal((await meta(img, imgType)).status, 422);
});

test('G32 switch: paperclip_upload_scan off (Josh #12, the default) skips the scan only for a verified own agent', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const received = [];
  const upstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === 'POST') received.push(Buffer.concat(chunks));
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/agents/me') {
      if (req.headers.authorization === 'Bearer own-key') return res.end('{"id":"11111111-1111-4111-8111-111111111111","slug":"hermes-cloud"}');
      if (req.headers.authorization === 'Bearer other-key') return res.end('{"id":"22222222-2222-4222-8222-222222222222","slug":"external-unlisted-bot"}');
      res.statusCode = 401;
      return res.end('{}');
    }
    if (req.method === 'GET') res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  t.mock.method(console, 'warn', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'pc-upload-switch-'));
  const prev = process.env.JOSH_FILTER_SWITCHES_PATH;
  process.env.JOSH_FILTER_SWITCHES_PATH = join(dir, 'filter-switches.json');
  t.after(() => {
    if (prev === undefined) delete process.env.JOSH_FILTER_SWITCHES_PATH;
    else process.env.JOSH_FILTER_SWITCHES_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  const proxy = createGuardProxyServer({ upstreamPort: upstream.address().port, boardKey: 'board-key-fixture', estopFile: null });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const send = (key) => fetch(`http://127.0.0.1:${proxy.address().port}/api/issues/issue/attachments`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'text/plain; charset=utf-8' },
    body: Buffer.from('Patient: Test Person, UMRN: Z9999999. Follow up plan unchanged.'),
  });
  // No switch file: the shared defaults, so the own agent's upload goes through unscanned.
  const own = await send('own-key');
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('x-paperclip-upload-scanned'), 'disabled');
  // Any other caller is still scanned and refused.
  assert.equal((await send('other-key')).status, 422);
  // Switched on live: the own agent is scanned again.
  writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_upload_scan: true }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await send('own-key')).status, 422);
  assert.equal(received.length, 1, 'only the own agent upload with the switch off reached upstream');
});

test('G32: PDF text extractor decodes UTF-16BE strings and #xx filter names (kept for a later coverage check)', async () => {
  const { extractPdfText } = await import('./paperclip-upload-scan.mjs');
  const { deflateSync } = await import('node:zlib');
  const b = Buffer.from('Synthetic Title 42', 'utf16le'); b.swap16();
  const title = Buffer.from(`%PDF-1.4\n<< /Title <feff${b.toString('hex')}> >>\n%%EOF`);
  assert.ok(extractPdfText(title).texts.some((t) => t.includes('Synthetic Title 42')));
  const data = deflateSync(Buffer.from('BT (Synthetic body text) Tj ET'));
  const esc = Buffer.concat([Buffer.from(`%PDF-1.4\n<< /Length ${data.length} /Filter /FlateDecod#65 >>\nstream\n`), data, Buffer.from('\nendstream\n')]);
  const got = extractPdfText(esc);
  assert.equal(got.opaque, false);
  assert.ok(got.texts.some((t) => t.includes('Synthetic body text')));
  assert.equal(extractPdfText(Buffer.from('%PDF-1.4\n<< /Filter 5 0 R >>\nstream\nx\nendstream')).reason, 'pdf_unsupported_stream_filter');
});

test('no agent or connector finishes, cancels or unmarks a clinical task or one waiting on Josh, by any route', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const operatorKey = 'w'.repeat(32);
  const base = { id: 'x', companyId: 'company', status: 'in_progress', title: 'Fix the build', assigneeAgentId: 'agent', labels: [], kvLabels: {} };
  let issue = base;
  let project = null;
  let children = [];
  let stored = [];
  const writes = [];
  const upstream = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    const auth = req.headers.authorization;
    if (!['GET', 'HEAD'].includes(req.method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push(`${req.method} ${req.url}`);
      return res.end('{}');
    }
    const user = req.headers.cookie === 'owner' ? { user: { id: 'owner' } } : null;
    // As upstream: a connector (OAuth) token reads nothing on /api.
    const reader = user || ['Bearer agent-key', `Bearer ${operatorKey}`].includes(auth);
    const found = path === '/api/auth/get-session' ? user : path === '/api/agents/me' ? auth === 'Bearer agent-key' && { id: 'agent' }
      : !reader ? null : path === '/api/issues/x' ? issue : path === '/api/issues/x/comments' ? stored
        : path === '/api/issues/x/activity' ? [] : path === '/api/projects/p' ? project
          : path === '/api/companies/company/issues' ? children : null;
    if (!found) res.statusCode = 404;
    res.end(JSON.stringify(found || {}));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false,
    upstreamPort: upstream.address().port, boardUserId: 'owner', boardKey: '', operatorKey, automationKey: '', estopFile: null,
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  t.mock.method(console, 'warn', () => {});
  const agent = { authorization: 'Bearer agent-key' };
  const owner = { cookie: 'owner' };
  const chat = { authorization: 'Bearer connector-token' };
  const send = async (method, path, body, headers = agent, type = 'application/json') => {
    const before = writes.length;
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port: proxy.address().port, method, path,
        headers: { 'content-type': type, 'content-length': Buffer.byteLength(data), ...headers } }, async (r) => {
        const chunks = [];
        for await (const chunk of r) chunks.push(chunk);
        resolve({ status: r.statusCode, error: JSON.parse(Buffer.concat(chunks)).error });
      });
      req.on('error', reject);
      req.end(data);
    });
    assert.equal(writes.length - before, res.status === 200 ? 1 : 0);
    return res.error || res.status;
  };
  const tool = (name, args, headers = chat) => send('POST', '/mcp/paperclip', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers);
  const proof = '[PROOF] command=node --test exit_code=0';
  const done = { status: 'done', proof };
  const approve = { body: `## Review: APPROVED\n${proof}` };
  const marked = { ...base, status: 'in_review', labels: [{ id: 'l1', name: 'Clinical' }, { id: 'l2', name: 'code' }], kvLabels: { needs: 'josh' } };
  const closes = [
    ['PATCH', '/api/issues/x', done], ['PATCH', '/api/issues/x', { status: 'cancelled' }],
    ['PATCH', '/api/issues/x', { comment: 'CLOSE-REQUEST: done' }],
    ['POST', '/api/issues/x/comments', approve], ['POST', '/api/issues/x/comments', { body: 'CLOSE-REQUEST: cancelled' }],
    ['POST', '/api/issues/x/comments', { text: 'CLOSE-REQUEST: done' }],
    ['POST', '/api/issues/x/recovery-actions/resolve', { outcome: 'resolved', proof }],
    ['POST', '/api/issues/x/recovery-actions/resolve', { outcome: 'resolved', sourceIssueStatus: 'cancelled' }],
    ['POST', '/api/issues/x/recovery-actions/r/resolve', { outcome: 'false_positive', sourceIssueStatus: 'cancelled' }],
    ['POST', '/api/issues/x/claim/complete', { message: proof }], ['POST', '/api/issues/x/cancel', {}],
    ['POST', '/api/issues/x/stalled-review-decision', { action: 'approve' }],
    ['POST', '/api/issues/x/tree-holds', { mode: 'cancel' }],
  ];
  const spellings = [(p) => p, (p) => `${p}/`, (p) => `${p}/?a=1`, (p) => p.toUpperCase().replace('/X', '/x'), (p) => p.replace('/x', '/%78'),
    (p) => p.replace('/issues', '//issues'), (p) => `${p}//`, (p) => p.replace('issues', '%69ssues'), (p) => `/${p}/`, (p) => `http://h${p}/`];

  issue = marked;
  for (const [method, path, body] of closes) {
    for (const spell of spellings) {
      assert.equal(await send(method, spell(path), body), 'owner_closes_only', `${method} ${spell(path)}`);
      if (!path.endsWith('cancel') && body.mode !== 'cancel') {
        assert.equal(await tool('paperclipApiRequest', { method, path: spell(path), body }), 'owner_closes_only', `connector ${method} ${spell(path)}`);
      }
    }
  }
  // Connector tools: refused whatever the role, straight or wrapped.
  const calls = [
    ['paperclip_finish_task', { taskId: 'x' }], ['paperclip_cancel_task', { companyId: 'company', taskId: 'x', requestId: 'r', recordTaskId: 'y' }], ['paperclip_update_task', { taskId: 'x', changes: { status: 'done' } }],
    ['paperclip_update_task', { taskId: 'x', changes: { status: 'cancelled' } }], ['paperclip_add_comment', { taskId: 'x', ...approve }],
    ['paperclip_add_comment', { taskId: 'x', body: 'CLOSE-REQUEST: done' }], ['paperclipUpdateIssue', { issueId: 'x', ...done }],
    ['paperclipApiRequest', { method: 'PATCH', path: '/issues/x', jsonBody: JSON.stringify(done) }],
  ];
  for (const [name, args] of calls) {
    for (const headers of [chat, agent, owner]) {
      assert.equal(await tool(name, args, headers), 'owner_closes_only', name);
      assert.equal(await tool('paperclip_call_api', { operationId: name, arguments: args }, headers), 'owner_closes_only', name);
    }
  }
  const raw = { operationId: 'PATCH /api/issues/{id}', pathParams: { id: 'x' }, body: done };
  assert.equal(await tool('paperclip_call_api', raw), 'owner_closes_only');
  assert.equal(await tool('paperclip_dot_tool', { assignmentId: 'a', name: 'paperclip_call_api', arguments: raw }), 'owner_closes_only');

  issue = { ...base };
  assert.equal(await tool('paperclip_cancel_task', { companyId: 'company', taskId: 'x', requestId: 'r', recordTaskId: 'y' }), 200);
  issue = marked;

  // Marks stay; other edits do not suffer.
  for (const change of [{ labelIds: ['l2'] }, { labelIds: [] }, { kvLabels: { needs: null } }, { kvLabels: { needs: 'review' } }]) {
    assert.equal(await send('PATCH', '/api/issues/x/', change), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await tool('paperclip_update_task', { taskId: 'x', changes: change }), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await send('PATCH', '/api/issues/x', change, owner), 200);
  }
  assert.equal(await send('PATCH', '/api/issues/x/kv-labels', { unset: ['needs'] }), 'owner_mark_removal');
  assert.equal(await send('POST', '/api/issues/x/claim/release', { unsetLabels: ['needs'] }), 'owner_mark_removal');
  assert.equal(await send('POST', '/api/issues/x/handoff', { labels: { needs: 'review' } }), 'owner_mark_removal');
  for (const method of ['DELETE', 'PATCH']) {
    assert.equal(await send(method, '/api/labels/l1/', { name: 'Other' }), 'forbidden_non_board_route');
    // Nor by a connector call that carries a board login.
    assert.equal(await tool('paperclipApiRequest', { method, path: '/api/labels/l1', body: { name: 'Other' } }, owner), 'forbidden_non_board_route');
    assert.equal(await tool('paperclip_call_api', { operationId: `${method} /api/labels/{id}`, pathParams: { id: 'l1' }, body: { name: 'Other' } }, owner), 'forbidden_non_board_route');
    assert.equal(await send(method, '/api/labels/l1', { name: 'Other' }, owner), 200);
  }
  assert.equal(await tool('paperclipApiRequest', { method: 'DELETE', path: '/api/issues/x' }, owner), 'forbidden_non_board_route');
  for (const [mark, change] of [[{ metadata: { lane: 'clinical' } }, { metadata: { lane: 'code' } }], [{ needsJosh: true }, { needsJosh: false }],
    [{ labels: marked.labels }, { labels: [] }]]) {
    issue = { ...base, ...mark };
    assert.equal(await send('PATCH', '/api/issues/x', change), 'owner_mark_removal', JSON.stringify(change));
  }
  issue = marked;
  // Repeating a mark in one field does not cover dropping it in another, and an emptied field counts as dropped.
  for (const change of [{ labelIds: [], labels: marked.labels }, { labels: marked.labels, labelIds: ['l2'] }, { kvLabels: { needs: null }, labels: { needs: 'josh' } },
    { set: { needs: 'josh' }, kvLabels: { needs: 'review' } }, { kvLabels: { needs: 'josh' }, unset: ['needs'] }, { labelIds: null }, { labels: null }, { kvLabels: null }]) {
    assert.equal(await send('PATCH', '/api/issues/x', change), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await tool('paperclip_update_task', { taskId: 'x', changes: change }), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await tool('paperclip_update_task', { taskId: 'x', changes: change }, owner), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await send('PATCH', '/api/issues/x', change, owner), 200);
  }
  // Nor can one change drop the same mark from two fields at once.
  for (const [mark, change] of [
    [{ title: 'Review quetiapine doses', description: 'Start 50 mg nightly' }, { title: 'Tidy', description: 'Tidy' }],
    [{ metadata: { lane: 'clinical' }, kvLabels: { lane: 'clinical' } }, { metadata: {}, kvLabels: { lane: null } }],
    [{ metadata: { lane: 'clinical' }, kvLabels: { lane: 'clinical' } }, { metadata: {}, unset: ['lane'] }],
    [{ metadata: { lane: 'clinical' }, kvLabels: { lane: 'clinical' } }, { metadata: {}, kvLabels: null, set: { lane: 'clinical' } }],
    [{ metadata: { lane: 'clinical' }, kvLabels: { lane: 'clinical' } }, { metadata: {}, kvLabels: null, labels: { lane: 'clinical' } }],
  ]) {
    issue = { ...base, ...mark };
    assert.equal(await send('PATCH', '/api/issues/x', change), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await tool('paperclip_update_task', { taskId: 'x', changes: change }), 'owner_mark_removal', JSON.stringify(change));
    assert.equal(await send('PATCH', '/api/issues/x', change, owner), 200);
  }
  issue = marked;
  assert.equal(await send('PATCH', '/api/issues/x', { labelIds: ['l1', 'l2', 'l3'], labels: marked.labels, kvLabels: { tier: 'b' } }), 200);
  issue = { ...base };
  for (const change of [{ labelIds: null }, { labels: [] }, { kvLabels: null }, { metadata: { lane: 'code' } }]) assert.equal(await send('PATCH', '/api/issues/x', change), 200);
  issue = marked;
  assert.equal(await send('PATCH', '/api/issues/x', { labelIds: ['l1'], kvLabels: { tier: 'a' }, title: 'New title' }), 200);
  assert.equal(await send('PATCH', '/api/issues/x', { status: 'in_review' }), 200);
  issue = { ...base, title: 'Review quetiapine doses', projectId: 'p', project: { name: 'My private tasks' } };
  assert.equal(await send('PATCH', '/api/issues/x', { title: 'Fix the build' }), 'owner_mark_removal');
  assert.equal(await send('PUT', '/api/issues/x/title', { title: 'Fix the build' }), 'owner_mark_removal');
  assert.equal(await send('PATCH', '/api/issues/x', { projectId: 'other' }), 'owner_mark_removal');

  // Board users still can, and the private project is found by name when the task does not carry it.
  assert.equal(await send('PATCH', '/api/issues/x', { status: 'done' }, owner), 200);
  assert.equal(await send('PATCH', '/api/issues/x', { status: 'cancelled' }, owner), 200);
  issue = { ...base, projectId: 'p', project: null };
  project = { name: 'My private tasks' };
  assert.equal(await send('PATCH', '/api/issues/x', done), 'owner_closes_only');
  project = null;
  assert.equal(await send('PATCH', '/api/issues/x', done), 'issue_lookup_failed');
  project = { name: 'My private tasks' };
  assert.equal(await send('PATCH', '/api/projects/p/', { name: 'Old' }), 'owner_mark_removal');
  assert.equal(await tool('paperclip_update_project', { projectId: 'p', changes: { name: 'Old' } }), 'owner_mark_removal');
  project = { name: 'PsychSift V2' };
  assert.equal(await send('PATCH', '/api/projects/p', { name: 'PsychSift' }), 200);
  assert.equal(await send('PATCH', '/api/issues/x', done), 200);

  // A task that cannot be read is not closed, by any tool.
  issue = null;
  assert.equal(await send('PATCH', '/api/issues/x', done), 'issue_lookup_failed');
  assert.equal(await send('PATCH', '/api/issues/x', { status: 'cancelled' }), 'issue_lookup_failed');
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }), 'issue_lookup_failed');

  // Ordinary tasks still close; connector closes need proof and no open subtasks.
  issue = base;
  assert.equal(await send('PATCH', '/api/issues/x', done), 200);
  assert.equal(await send('PATCH', '/api/issues/x', { status: 'cancelled' }), 200);
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }), 'missing_issue_wide_proof');
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }, owner), 'missing_issue_wide_proof');
  assert.equal(await tool('paperclip_add_comment', { taskId: 'x', body: 'CLOSE-REQUEST: done' }), 'missing_issue_wide_proof');
  stored = [{ body: proof }];
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }), 200);
  assert.equal(await tool('paperclip_update_task', { taskId: 'x', changes: { status: 'done' } }), 200);
  children = [{ id: 'c', status: 'todo' }];
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }), 'open_child_issues');
  assert.equal(await tool('paperclip_call_api', raw), 'open_child_issues');

  // A connector closes a private task Josh asked for on the record of his words, with no proof, and no other one.
  const at = new Date(Date.now() + 8 * 3_600_000).toUTCString();
  issue = { ...base, identifier: 'JOSA-9', visibility: 'private', status: 'in_review', kvLabels: { owner_only: 'true' } };
  stored = [{ createdAt: new Date().toISOString(), body: `JOSH-ASKED: JOSA-9 "please close this one" (${Number(at.slice(5, 7))} ${at.slice(8, 16)}, ${at.slice(17, 22)} AWST) cmsg_01Ab` }];
  for (const [name, args] of [['paperclip_finish_task', { taskId: 'x' }], ['paperclip_update_task', { taskId: 'x', changes: { status: 'cancelled' } }], ['paperclipUpdateIssue', { issueId: 'x', status: 'done' }]]) {
    assert.equal(await tool(name, args), 200, name);
  }
  issue = { ...issue, identifier: 'JOSA-8' };
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }), 'owner_closes_only');
  issue = { ...issue, identifier: 'JOSA-9', description: 'About a patient' };
  assert.equal(await tool('paperclip_finish_task', { taskId: 'x' }), 'owner_closes_only');

  // The server would read these bytes differently from the guard.
  const utf7 = '{"status":"+AGQAbwBuAGU-"}';
  for (const type of ['application/json; charset=utf-7', 'application/json;charset="UTF-7"', 'application/json; charset=utf-16']) {
    assert.equal(await send('PATCH', '/api/issues/x', utf7, agent, type), 'json_required');
  }
  assert.equal(await send('PATCH', '/api/issues/x', { priority: 'low' }, agent, 'application/json; charset=UTF-8'), 200);
});

test('owner marks: clinical, waiting on Josh, private or his own; ordinary work is not caught', async () => {
  const { ownerClosesOnly } = await import('./paperclip-ops-common.mjs');
  const label = (name) => ({ labels: [{ name }] });
  for (const issue of [
    label('needs:josh'), label('lane: clinical'), label('clinical content'), label('Clinical'), label('Waiting on owner'), label('on hold'),
    { labels: ['needs_josh'] }, { kvLabels: { clinical: 'true' } }, { kvLabels: { lane: 'Clinical content' } }, { kvLabels: { needs: 'Josh, review' } },
    { kvLabels: { owner_only: true } }, { kvLabels: { hold: 'yes' } }, { kvLabels: { waiting_on: 'josh' } }, { needsJosh: true }, { metadata: { lane: 'clinical' } },
    { project: { name: 'My private tasks' } }, { project: { name: 'Clinical library' } }, { project: { name: 'Home', personalOwnerUserId: 'josh' } },
    { title: 'Check quetiapine wording' }, { title: 'ECT consent page' }, { title: 'Overdose card' }, { title: 'Clinical content for V2' }, { title: 'Risk assessment flowchart' },
    { title: 'Update the card', description: 'Start clozapine at 12.5 mg.' },
    { createdByUserId: 'josh' }, { createdByUserId: 'josh', assigneeUserId: 'josh' }, { createdByAgentId: 'a', assigneeUserId: 'josh' },
  ]) assert.equal(ownerClosesOnly(issue), true, JSON.stringify(issue));
  for (const issue of [
    null, {}, label('non-clinical'), label('code'), { kvLabels: { clinical: 'false', needs: 'review', owner: 'hermes', hold: 'no' } },
    { title: 'Fix patient filter regex' }, { title: 'Make flowchart of agents' }, { title: 'Select the project effect' },
    { title: 'Fix login', project: { name: 'PsychSift V2' } }, { title: 'Fix login', description: 'Do not put patient details here. Never touch medication pages.' },
    { createdByUserId: 'josh', assigneeAgentId: 'a' }, { createdByUserId: null, createdByAgentId: null },
  ]) assert.equal(ownerClosesOnly(issue), false, JSON.stringify(issue));
});

test('owner marks: everyday uses of clinical words are not clinical; real ones, labels and drugs still are', async () => {
  const { ownerMarks } = await import('./paperclip-ops-common.mjs');
  const cases = JSON.parse(readFileSync(new URL('./fixtures/everyday-clinical-words.json', import.meta.url), 'utf8'));
  for (const title of cases.everyday) {
    assert.deepEqual(ownerMarks({ title }), [], title);
    assert.notDeepEqual(ownerMarks({ title, labels: [{ name: 'clinical' }] }), [], title);
    assert.notDeepEqual(ownerMarks({ title, description: 'Start clozapine tonight.' }), [], title);
  }
  for (const title of cases.clinical) assert.notDeepEqual(ownerMarks({ title }), [], title);
});

test('Dot, Grok and native finish calls, tasks taken from Josh, and blocking without a reason', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const operatorKey = 'w'.repeat(32);
  const base = { id: 'x', companyId: 'company', status: 'in_progress', title: 'Fix the build', assigneeAgentId: 'agent', labels: [], kvLabels: {} };
  let issue = base;
  let activity = [];
  let comments = [];
  let run = { id: 'run', nativeIssueId: 'x' };
  const writes = [];
  const upstream = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (req.method !== 'GET') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { params } = JSON.parse(Buffer.concat(chunks));
      // As upstream: only the bot's own connection reads its assignment, and it names the run, not the task.
      if (/_(?:dot|grok)_read$/.test(params?.name)) {
        const known = req.url === '/mcp/runner' && auth === 'Bearer bot' && params.arguments.assignmentId === 'a1';
        return res.end(JSON.stringify({ result: known ? { structuredContent: { result: { binding: { runId: 'run' } } } } : { isError: true } }));
      }
      writes.push(req.url);
      return res.end('{}');
    }
    const found = req.url === '/api/agents/me' ? auth === 'Bearer agent-key' && { id: 'agent' }
      : !['Bearer agent-key', `Bearer ${operatorKey}`].includes(auth) ? null
        : { '/api/issues/x': issue, '/api/issues/x/comments': comments, '/api/issues/x/activity': activity,
          '/api/heartbeat-runs/run': auth !== 'Bearer agent-key' && run, '/api/companies/company/issues': [] }[req.url.split('?')[0]];
    if (!found) res.statusCode = 404;
    res.end(JSON.stringify(found || {}));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false,
    upstreamPort: upstream.address().port, boardUserId: 'owner', boardKey: '', operatorKey, automationKey: '', estopFile: null,
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  t.mock.method(console, 'warn', () => {});
  const send = async (method, path, body, token = 'agent-key') => {
    const before = writes.length;
    const res = await fetch(`http://127.0.0.1:${proxy.address().port}${path}`, {
      method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    const { error } = await res.json();
    assert.equal(writes.length - before, res.status === 200 ? 1 : 0);
    return error || res.status;
  };
  const tool = (path, name, args) => send('POST', path, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, 'bot');
  const result = (reportedWorkDisposition) => ({ reportedWorkDisposition, summary: 'Synthetic.' });
  const native = '/mcp/native-runs/run';
  // Every way a run session finishes its task.
  const finishes = (state) => [
    ...['dot', 'grok'].flatMap((bot) => [
      ['/mcp/runner', `paperclip_${bot}_finish`, { assignmentId: 'a1', requestId: 'r', result: result(state) }],
      ['/mcp/runner', `paperclip_${bot}_tool`, { assignmentId: 'a1', requestId: 'r', name: 'paperclip_finish', arguments: result(state) }],
    ]),
    [native, 'paperclip_finish', result(state)], [native, ' paperclip_finish ', result(state)], [`${native}/`, 'paperclip_finish', result(state)],
  ];
  const accept = [[native, 'resolve_review', { decision: 'accept' }], [native, 'paperclip_resolve_review', { decision: 'accept' }],
    ['/mcp/runner', 'paperclip_dot_tool', { assignmentId: 'a1', name: 'resolve_review', arguments: { decision: 'accept' } }]];

  issue = { ...base, kvLabels: { needs: 'josh' } };
  for (const state of ['done', 'completed', undefined]) {
    for (const call of finishes(state)) assert.equal(await tool(...call), 'owner_closes_only', JSON.stringify(call));
  }
  for (const call of accept) assert.equal(await tool(...call), 'owner_closes_only', JSON.stringify(call));
  const api = { operationId: 'PATCH /api/issues/{id}', pathParams: { id: 'x' }, body: { status: 'done' } };
  assert.equal(await tool(native, 'paperclip_call_api ', api), 'owner_closes_only');
  for (const state of ['needs_review', 'yielded']) {
    for (const call of finishes(state)) assert.equal(await tool(...call), 200, JSON.stringify(call));
  }
  assert.equal(await tool(native, 'resolve_review', { decision: 'reject', reason: 'Synthetic.' }), 200);

  issue = base;
  for (const call of [...finishes('done'), ...accept]) assert.equal(await tool(...call), 200, JSON.stringify(call));
  // A session whose task cannot be found does not finish it.
  assert.equal(await tool('/mcp/runner', 'paperclip_dot_finish', { assignmentId: 'other', result: result('done') }), 'issue_lookup_failed');
  run = null;
  for (const call of finishes('done')) assert.equal(await tool(...call), 'issue_lookup_failed');
  run = { id: 'run', nativeIssueId: 'x' };

  // Made for Josh and taken by an agent: still his. Made for an agent through his login, or handed over by him: not.
  const done = { status: 'done', proof: '[PROOF] command=node --test exit_code=0' };
  const move = (actorType, createdAt, user, agent) => ({ action: 'issue.updated', actorType, createdAt,
    details: { changes: { ...(user && { assigneeUserId: user }), ...(agent && { assigneeAgentId: agent }) } } });
  const taken = move('agent', '2026-12-02T00:00:00Z', { from: 'josh', to: null }, { from: null, to: 'agent' });
  const asked = move('agent', '2026-12-01T00:00:00Z', { from: null, to: 'josh' }, { from: 'agent', to: null });
  // Whoever made it, and with no answer from him.
  issue = { ...base, createdByAgentId: 'agent' };
  for (const log of [[taken], [taken, asked]]) {
    activity = log;
    for (const status of ['done', 'cancelled']) {
      assert.equal(await send('PATCH', '/api/issues/x', { ...done, status }), 'owner_closes_only');
      // The same through the connector, with an agent's key or the connector's own token.
      for (const token of ['agent-key', 'connector-token']) {
        for (const params of [{ name: 'paperclipUpdateIssue', arguments: { issueId: 'x', ...done, status } },
          { name: 'paperclipApiRequest', arguments: { method: 'PATCH', path: '/api/issues/x', body: { ...done, status } } },
          { name: 'paperclip_call_api', arguments: { operationId: 'paperclip_cancel_task', arguments: { taskId: 'x' } } }]) {
          assert.equal(await send('POST', '/mcp/paperclip', { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, token), 'owner_closes_only', `${token} ${params.name}`);
        }
      }
    }
  }
  issue = { ...base, createdByUserId: 'josh', createdByAgentId: null };
  activity = [taken];
  assert.equal(await send('PATCH', '/api/issues/x', done), 'owner_closes_only');
  assert.equal(await tool(native, 'paperclip_finish', result('done')), 'owner_closes_only');
  activity = null;
  assert.equal(await send('PATCH', '/api/issues/x', done), 'issue_lookup_failed');
  for (const ordinary of [
    [],
    [move('user', '2026-12-02T00:00:00Z', { from: 'josh', to: null }, { from: null, to: 'agent' })],
    [move('user', '2026-12-03T00:00:00Z', null, { from: 'agent', to: 'other' }), taken],
    // An agent asked him something, he answered, and it took its own task back.
    [taken, { action: 'issue.comment_added', actorType: 'user', createdAt: '2026-12-01T12:00:00Z' }, asked],
    [move('agent', '2026-12-02T00:00:00Z', null, { from: null, to: 'agent' })],
  ]) {
    activity = ordinary;
    assert.equal(await send('PATCH', '/api/issues/x', done), 200, JSON.stringify(ordinary));
  }
  // Checkout takes a task off a person without recording it, so it has to be assigned first.
  issue = { ...issue, status: 'todo', assigneeAgentId: null, assigneeUserId: 'josh' };
  assert.equal(await send('POST', '/api/issues/x/checkout', { agentId: 'agent' }), 'assigned_to_person');
  issue = { ...issue, assigneeUserId: null };
  assert.equal(await send('POST', '/api/issues/x/checkout', { agentId: 'agent' }), 200);

  // Blocking needs a written reason; Paperclip itself refuses one that names nothing to unblock it.
  issue = base;
  activity = [];
  const blocked = { status: 'blocked', unblockDescriptor: { owner: { agentId: 'agent' }, action: 'Restart the build' } };
  assert.equal(await send('PATCH', '/api/issues/x', blocked), 'blocked_reason_required');
  assert.equal(await send('PATCH', '/api/issues/x', { ...blocked, comment: '  ' }), 'blocked_reason_required');
  assert.equal(await tool(native, 'call_api', { ...api, body: blocked }), 'blocked_reason_required');
  assert.equal(await send('PATCH', '/api/issues/x', { ...blocked, comment: 'The build server is down.' }), 200);
  comments = [{ authorAgentId: 'agent', body: 'The build server is down.', createdAt: new Date().toISOString() }];
  assert.equal(await send('PATCH', '/api/issues/x', blocked), 200);
  comments = [{ ...comments[0], createdAt: '2026-12-01T00:00:00Z' }];
  assert.equal(await send('PATCH', '/api/issues/x', blocked), 'blocked_reason_required');
  issue = { ...base, status: 'blocked' };
  assert.equal(await send('PATCH', '/api/issues/x', { status: 'blocked', priority: 'low' }), 200);
});

test('Item 8: active guard proxy REST and MCP routes mask verified allowlisted own-agent and block unverified callers', { skip: !vendorStaged }, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const forwarded = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/agents/me') {
      if (req.headers.authorization === 'Bearer own-agent-tok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', slug: 'hermes-cloud' }));
      }
      if (req.headers.authorization === 'Bearer uuid-only-tok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: '33333333-3333-4333-8333-333333333333' }));
      }
      if (req.headers.authorization === 'Bearer unlisted-tok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: '22222222-2222-4222-8222-222222222222', slug: 'external-unlisted-bot' }));
      }
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (req.method === 'GET' && url.pathname === '/api/agents/33333333-3333-4333-8333-333333333333') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: '33333333-3333-4333-8333-333333333333', name: 'hermes-cloud' }));
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/get-session') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{}');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    forwarded.push({ method: req.method, path: url.pathname, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({
    host: '127.0.0.1',
    port: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort: upstream.address().port,
    automationKey: 'a'.repeat(32),
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); upstream.close(); });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const send = (path, payload, headers = {}) => fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const patientBody = { title: 'Synthetic note', description: 'Patient: Test Person, UMRN: Z9999999. Follow up plan unchanged.' };

  // 1. Verified allowlisted own-agent on REST POST masks name+UMRN and forwards the rest.
  const okRest = await send('/api/issues', patientBody, { authorization: 'Bearer own-agent-tok' });
  assert.equal(okRest.status, 200);
  assert.equal(okRest.headers.get('x-paperclip-patient-masked'), '1');
  assert.equal(forwarded.length, 1);
  assert.ok(forwarded[0].body.includes('Follow up plan unchanged.'));
  assert.ok(!forwarded[0].body.includes('Test Person'));
  assert.ok(!forwarded[0].body.includes('Z9999999'));

  // 2. Verified allowlisted own-agent on /mcp tools/call masks name+UMRN and forwards the rest.
  const okMcp = await send('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'noop_note', arguments: patientBody } }, { authorization: 'Bearer own-agent-tok' });
  assert.equal(okMcp.status, 200);
  assert.equal(okMcp.headers.get('x-paperclip-patient-masked'), '1');
  assert.equal(forwarded.length, 2);
  assert.ok(!forwarded[1].body.includes('Test Person'));
  assert.ok(!forwarded[1].body.includes('Z9999999'));

  // 2a. A name and number in separate fields are both masked, and the tool being called keeps its name.
  const okSplit = await send('/mcp', {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'paperclip_add_comment', arguments: { title: 'Jane Citizen', body: 'UMRN Z1234567' } },
    note: 'Patient: Top Level, UMRN Z7654321',
  }, { authorization: 'Bearer own-agent-tok' });
  assert.equal(okSplit.status, 200);
  assert.equal(okSplit.headers.get('x-paperclip-patient-masked'), '1');
  const split = JSON.parse(forwarded.pop().body);
  assert.equal(split.params.name, 'paperclip_add_comment');
  assert.doesNotMatch(JSON.stringify(split.params.arguments), /jane|citizen|1234567/i);
  assert.doesNotMatch(String(split.note || ''), /top level|7654321/i);

  // 2b. UUID-only /api/agents/me resolved via /api/agents/<id> to canonical slug also masks and forwards.
  const okResolved = await send('/api/issues', patientBody, { authorization: 'Bearer uuid-only-tok' });
  assert.equal(okResolved.status, 200);
  assert.equal(okResolved.headers.get('x-paperclip-patient-masked'), '1');
  assert.equal(forwarded.length, 3);
  assert.ok(!forwarded[2].body.includes('Test Person'));
  assert.ok(!forwarded[2].body.includes('Z9999999'));

  // 3. Unlisted verified agent, no token, and forged header are all blocked (422) and never reach upstream.
  const before = forwarded.length;
  for (const hdrs of [
    { authorization: 'Bearer unlisted-tok' },
    {},
    { 'x-paperclip-agent-id': 'hermes-cloud', 'x-paperclip-actor-role': 'agent' },
  ]) {
    const rRest = await send('/api/issues', patientBody, hdrs);
    assert.equal(rRest.status, 422, JSON.stringify(hdrs));
    const jRest = await rRest.json();
    assert.equal(jRest.error, 'phi_blocked');
    assert.equal(jRest.outcome, 'hidden_unverified_caller');

    const rMcp = await send('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'noop_note', arguments: patientBody } }, hdrs);
    assert.equal(rMcp.status, 422, JSON.stringify(hdrs));
    assert.equal((await rMcp.json()).outcome, 'hidden_unverified_caller');
  }

  // 4. Secret and Medicare stay blocked even for verified allowlisted own-agent. With paperclip_secret_filter off (Josh
  // #12, the default) the Paperclip secret scanner skips own agents, and the shared core filter refuses the key instead.
  const secretRes = await send('/api/issues', { description: 'api_key = sk-proj-AbCdEfGhIjKlMnOpQrStUvWx012345' }, { authorization: 'Bearer own-agent-tok' });
  assert.equal(secretRes.status, 422);
  const secretJson = await secretRes.json();
  assert.equal(secretJson.error, 'phi_blocked');
  assert.equal(secretJson.outcome, 'blocked_core');
  assert.equal(forwarded.length, before, 'refused writes must never reach upstream');
  // A lone Medicare number is held again (31 Dec 2026).
  const medRes = await send('/api/issues', { description: 'Medicare: 2123 45678 1' }, { authorization: 'Bearer own-agent-tok' });
  assert.equal(medRes.status, 422);

  // 5. With paperclip_privacy_filter off (Josh #12, the default) an own agent's write is forwarded as written; an
  // unverified caller is still refused.
  writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_privacy_filter: false }));
  t.after(() => {
    writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_privacy_filter: true }));
    return new Promise((resolve) => setTimeout(resolve, 300));
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const offRest = await send('/api/issues', patientBody, { authorization: 'Bearer own-agent-tok' });
  assert.equal(offRest.status, 200);
  assert.equal(offRest.headers.get('x-paperclip-patient-masked'), null);
  assert.deepEqual(JSON.parse(forwarded.at(-1).body), patientBody);
  assert.equal((await send('/api/issues', patientBody, { authorization: 'Bearer unlisted-tok' })).status, 422);
  assert.equal(forwarded.length, before + 1);
});

test('Item 8: the static board key still gets masked writes through when PAPERCLIP_BOARD_USER_ID is set', { skip: !vendorStaged }, async (t) => {
  const patient = { description: 'Patient: Test Person, UMRN: Z9999999. Follow up plan unchanged.' };
  for (const boardUserId of ['owner-1', '']) {
    const { base, forwarded } = await item8BoardHarness(t, boardUserId);
    const send = (path, payload, headers) => fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload),
    });
    const key = { authorization: `Bearer ${'b'.repeat(32)}` };
    const mcp = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'noop_note', arguments: patient } };
    for (const [path, payload] of [['/api/issues', patient], ['/mcp', mcp]]) {
      const res = await send(path, payload, key);
      assert.equal(res.status, 200, `${path} boardUserId=${boardUserId || 'unset'}`);
      assert.equal(res.headers.get('x-paperclip-patient-masked'), '1');
      const sent = forwarded.pop();
      assert.ok(sent.includes('Follow up plan unchanged.'));
      assert.ok(!sent.includes('Test Person') && !sent.includes('Z9999999'));
    }
    // Medicare numbers stay refused for the board key; a wrong key or another user's session (even one named "board")
    // gets nothing through.
    const named = await send('/api/issues', { description: 'Patient: Avery Example Medicare: 2123 45678 1' }, key);
    assert.equal(named.status, 422);
    for (const headers of [{ authorization: `Bearer ${'c'.repeat(32)}` }, { cookie: 'someone-else' }, { cookie: 'board' }]) {
      assert.equal((await send('/api/issues', patient, headers)).status, 422, JSON.stringify(headers));
    }
    assert.equal(forwarded.length, 0);
  }
});

async function item8BoardHarness(t, boardUserId) {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const forwarded = [];
  const upstream = createServer(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === '/api/auth/get-session' && req.headers.cookie) {
        return res.end(JSON.stringify({ user: { id: req.headers.cookie } }));
      }
      return res.writeHead(401).end('{}');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    forwarded.push(Buffer.concat(chunks).toString('utf8'));
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false,
    host: '127.0.0.1', port: 0, upstreamHost: '127.0.0.1', upstreamPort: upstream.address().port,
    automationKey: 'a'.repeat(32), boardKey: 'b'.repeat(32), boardUserId,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); upstream.close(); });
  return { base: `http://127.0.0.1:${proxy.address().port}`, forwarded };
}

test('all 403/422 refusal paths emit safe structured console.warn without leaking secrets, cookies, headers or PHI', {
  skip: !vendorStaged,
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const issue = { id: 'issue-1', companyId: 'company-1', status: 'in_progress', assigneeAgentId: 'agent-1' };
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/agents/me' && req.headers.authorization === 'Bearer agent-tok-secret-value') {
      return res.end(JSON.stringify({ id: 'agent-1', slug: 'hermes-cloud' }));
    }
    if (req.method === 'GET' && url.pathname === '/api/issues/issue-1') return res.end(JSON.stringify(issue));
    if (req.method === 'GET' && url.pathname === '/api/issues/issue-1/activity') return res.end('[]');
    if (req.method === 'GET' && url.pathname === '/api/issues/issue-1/comments') return res.end('[]');
    if (req.method === 'GET' && url.pathname === '/api/companies/company-1/issues') return res.end('[]');
    if (req.method === 'GET' && url.pathname === '/api/auth/get-session') return res.writeHead(401).end('{}');
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({ allowAgentTaskOps: false,
    upstreamPort: upstream.address().port,
    estopFile: null,
    automationKey: 'auto-key-secret-value-1234567890',
    boardKey: 'board-key-secret-value-1234567890',
    boardUserId: 'owner-1',
    uploads: false,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); upstream.close(); });
  const warn = t.mock.method(console, 'warn', () => {});
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const lastWarnJson = () => {
    const line = String(warn.mock.calls.at(-1)?.arguments?.[0] || '');
    assert.match(line, /^\[paperclip-guard-proxy\] refused \{/);
    return JSON.parse(line.slice('[paperclip-guard-proxy] refused '.length));
  };
  const send = (path, method, body, headers = {}) => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const secretTok = 'sk-proj-NeverLogSecretToken0123456789';
  const authTok = 'agent-tok-secret-value';
  const cookieVal = 'session=NeverLogCookieVal';
  const querySecret = 'NeverLogQuerySecret';
  const patientName = 'Jane Citizen';
  const patientUmrn = 'A9876543';

  // 1. Forged webhook identity (403)
  assert.equal((await send(`/api/issues?token=${querySecret}`, 'POST', { note: 'hi' }, {
    'x-paperclip-actor-role': 'github-webhook',
    authorization: `Bearer ${authTok}`,
    cookie: cookieVal,
    'user-agent': 'probe-agent/1.0 Bearer NeverLogUaSecret',
  })).status, 403);
  let meta = lastWarnJson();
  assert.equal(meta.status, 403);
  assert.equal(meta.path, '/api/issues');
  assert.equal(meta.error, 'forged_webhook_identity');
  assert.equal(meta.actorRole, 'agent');
  assert.equal(meta.actorId, 'hermes-cloud');
  assert.equal(meta.client, 'probe-agent/1.0 [redacted]');

  // 2. Non-board restricted REST route (403)
  assert.equal((await send(`/api/board-api-keys?api_key=${querySecret}`, 'GET', undefined, {
    authorization: `Bearer ${authTok}`,
    cookie: cookieVal,
  })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.status, 403);
  assert.equal(meta.method, 'GET');
  assert.equal(meta.path, '/api/board-api-keys');
  assert.equal(meta.error, 'forbidden_non_board_route');

  // 3. Automation scope refusal (403)
  assert.equal((await send('/api/issues/issue-1/comments', 'POST', { body: 'hi' }, {
    authorization: 'Bearer auto-key-secret-value-1234567890',
  })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.status, 403);
  assert.equal(meta.error, 'forbidden_automation_scope');
  assert.equal(meta.actorRole, 'paperclip-automation');

  // 4. MCP paperclipApiRequest restricted non-board route (403)
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclipApiRequest', arguments: { method: 'GET', path: `/api/board-api-keys?x=${querySecret}` } },
  }, { authorization: `Bearer ${authTok}` })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.status, 403);
  assert.equal(meta.error, 'forbidden_non_board_route');
  assert.equal(meta.tool, 'paperclipApiRequest');
  assert.equal(meta.subPath, '/api/board-api-keys');

  // 5. MCP paperclipApiRequest automation scope (403)
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclipApiRequest', arguments: { method: 'DELETE', path: '/api/companies/c/agents/a' } },
  }, { authorization: 'Bearer auto-key-secret-value-1234567890' })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.status, 403);
  assert.equal(meta.error, 'forbidden_automation_scope');

  // 6. MCP secret refused (422). The caller is a verified own agent, so with paperclip_secret_filter off (Josh #12, the
  // default) the shared core filter refuses the key instead of the Paperclip secret scanner.
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclip_add_comment', arguments: { body: `api_key=${secretTok}` } },
  }, { authorization: `Bearer ${authTok}` })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.status, 422);
  assert.equal(meta.error, 'phi_blocked');
  assert.equal(meta.outcome, 'blocked_core');
  assert.equal(meta.tool, 'paperclip_add_comment');

  // 7. MCP phi_blocked (422)
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclip_add_comment', arguments: { body: `Patient: ${patientName}, UMRN: ${patientUmrn}` } },
  })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.status, 422);
  assert.equal(meta.error, 'phi_blocked');
  assert.equal(meta.outcome, 'hidden_unverified_caller');

  // 8. REST secret_blocked (422) and path-embedded secret redaction
  assert.equal((await send(`/api/issues/${secretTok}`, 'POST', { description: `key=${secretTok}` })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.status, 422);
  assert.equal(meta.error, 'secret_blocked');
  assert.equal(meta.path, '/api/issues/[redacted]');

  // 9. REST phi_blocked (422)
  assert.equal((await send('/api/issues', 'POST', { description: `Patient: ${patientName}, UMRN: ${patientUmrn}` })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.status, 422);
  assert.equal(meta.error, 'phi_blocked');
  assert.equal(meta.outcome, 'hidden_unverified_caller');

  // 10. REST inspectIssueMutation refusal (422 missing_issue_wide_proof)
  assert.equal((await send('/api/issues/issue-1', 'PATCH', { status: 'done' }, {
    authorization: `Bearer ${authTok}`,
  })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.status, 422);
  assert.equal(meta.error, 'missing_issue_wide_proof');
  assert.equal(meta.path, '/api/issues/issue-1');

  // 11. Blocked upload (422 attachment_upload_blocked)
  assert.equal((await fetch(`${base}/api/issues/issue-1/attachments?x=${querySecret}`, {
    method: 'POST',
    headers: { 'content-type': 'application/pdf', authorization: `Bearer ${authTok}` },
    body: Buffer.from('%PDF-1.4'),
  })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.status, 422);
  assert.equal(meta.error, 'attachment_upload_blocked');

  // 12. Upgrade refusal (403)
  await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', port: proxy.address().port, path: `/other?q=${querySecret}`, method: 'GET',
      headers: { connection: 'Upgrade', upgrade: 'websocket', authorization: `Bearer ${authTok}` },
    }, (res) => { res.resume(); assert.equal(res.statusCode, 403); resolve(); });
    req.on('error', reject);
    req.end();
  });
  meta = lastWarnJson();
  assert.equal(meta.status, 403);
  assert.equal(meta.error, 'forbidden_upgrade_route');

  // Ensure NONE of the emitted warnings leaked any secret, token, cookie, query secret, or PHI.
  assert.ok(warn.mock.calls.length >= 12);
  const allLogs = warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  for (const forbidden of [
    secretTok, authTok, cookieVal, querySecret, 'NeverLogUaSecret',
    'auto-key-secret-value-1234567890', 'board-key-secret-value-1234567890',
    patientName, patientUmrn,
  ]) {
    assert.ok(!allLogs.includes(forbidden), `warning log leaked forbidden value: ${forbidden}`);
  }
});

test('refusal logs drop caller-controlled path, sub-path, tool, method and user-agent text that holds patient details', {
  skip: !vendorStaged,
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/agents/me' && req.headers.authorization === 'Bearer agent-tok-secret-value') {
      return res.end(JSON.stringify({ id: 'agent-1', slug: 'hermes-cloud' }));
    }
    if (url.pathname === '/api/auth/get-session') return res.writeHead(401).end('{}');
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    estopFile: null,
    automationKey: 'auto-key-secret-value-1234567890',
    boardKey: 'board-key-secret-value-1234567890',
    boardUserId: 'owner-1',
    uploads: false,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); upstream.close(); });
  const warn = t.mock.method(console, 'warn', () => {});
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const lastWarnJson = () => {
    const line = String(warn.mock.calls.at(-1)?.arguments?.[0] || '');
    assert.match(line, /^\[paperclip-guard-proxy\] refused \{/);
    return JSON.parse(line.slice('[paperclip-guard-proxy] refused '.length));
  };
  const send = (path, method, body, headers = {}) => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const agent = { authorization: 'Bearer agent-tok-secret-value' };
  const phiBody = 'Patient: Jane Citizen, UMRN: A9876543';

  // REST path carrying a name and UMRN.
  assert.equal((await send('/api/issues/Jane-Citizen-UMRN-A9876543', 'POST', { description: phiBody })).status, 422);
  let meta = lastWarnJson();
  assert.equal(meta.error, 'phi_blocked');
  assert.equal(meta.path, '[redacted]');

  // MCP sub-path (percent-encoded) and a free-text sub-method from the request body.
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclipApiRequest', arguments: { method: 'Jane Citizen', path: '/api/board-api-keys/Jane Citizen UMRN A9876543' } },
  }, agent)).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.error, 'forbidden_non_board_route');
  assert.equal(meta.tool, 'paperclipApiRequest');
  assert.equal(meta.subMethod, '[redacted]');
  assert.equal(meta.subPath, '[redacted]');

  // Free-text tool name from the request body.
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'Jane Citizen A9876543', arguments: { body: phiBody } },
  })).status, 422);
  meta = lastWarnJson();
  assert.equal(meta.error, 'phi_blocked');
  assert.equal(meta.tool, '[redacted]');

  // User-agent carrying a name and UMRN.
  assert.equal((await send('/api/board-api-keys', 'GET', undefined, { ...agent, 'user-agent': 'Jane Citizen A9876543' })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.path, '/api/board-api-keys');
  assert.equal(meta.client, '[redacted]');

  // Ordinary ids and tool names still show, so the log stays useful.
  assert.equal((await send('/api/board-api-keys/3f2c1a9e-1111-4222-8333-123456789abc', 'GET', undefined, {
    ...agent, 'user-agent': 'node',
  })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.path, '/api/board-api-keys/3f2c1a9e-1111-4222-8333-123456789abc');
  assert.equal(meta.client, 'node');

  const allLogs = warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  for (const forbidden of ['Jane', 'Citizen', 'A9876543', 'agent-tok-secret-value']) {
    assert.ok(!allLogs.includes(forbidden), `warning log leaked forbidden value: ${forbidden}`);
  }
});

test('refusal logs catch a name and UMRN split across fields, double-encoded, or cut by the length limit', {
  skip: !vendorStaged,
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/agents/me' && req.headers.authorization === 'Bearer agent-tok-secret-value') {
      return res.end(JSON.stringify({ id: 'agent-1', slug: 'hermes-cloud' }));
    }
    if (url.pathname === '/api/auth/get-session') return res.writeHead(401).end('{}');
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    estopFile: null,
    automationKey: 'auto-key-secret-value-1234567890',
    boardKey: 'board-key-secret-value-1234567890',
    boardUserId: 'owner-1',
    uploads: false,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); upstream.close(); });
  const warn = t.mock.method(console, 'warn', () => {});
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const lastWarnJson = () => {
    const line = String(warn.mock.calls.at(-1)?.arguments?.[0] || '');
    assert.match(line, /^\[paperclip-guard-proxy\] refused \{/);
    return JSON.parse(line.slice('[paperclip-guard-proxy] refused '.length));
  };
  const send = (path, method, body, headers = {}) => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const agent = { authorization: 'Bearer agent-tok-secret-value' };

  // Name in the path, UMRN in the user-agent: each passes alone, together they pair up in the one log line.
  assert.equal((await send('/api/board-api-keys/Jane-Citizen', 'GET', undefined, {
    ...agent, 'user-agent': 'UMRN A9876543',
  })).status, 403);
  let meta = lastWarnJson();
  assert.equal(meta.error, 'forbidden_non_board_route');
  assert.equal(meta.path, '[redacted]');
  assert.equal(meta.client, '[redacted]');

  // Name in the MCP sub-path, UMRN in the sub-method.
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclipApiRequest', arguments: { method: 'UMRN-A9876543', path: '/api/board-api-keys/Jane-Citizen' } },
  }, agent)).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.tool, '[redacted]');
  assert.equal(meta.subMethod, '[redacted]');
  assert.equal(meta.subPath, '[redacted]');

  // Double percent-encoding.
  assert.equal((await send('/api/board-api-keys/Jane%2520Citizen%2520UMRN%2520A9876543', 'GET', undefined, agent)).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.path, '[redacted]');

  // The pair straddles the 200-character cut, so the kept part would hold the name and half the number.
  assert.equal((await send(`/api/board-api-keys/${'a'.repeat(162)}/Jane-Citizen-UMRN-A9876543`, 'GET', undefined, agent)).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.path, '[redacted]');

  // Ordinary text in several fields together still shows.
  assert.equal((await send('/mcp', 'POST', {
    method: 'tools/call',
    params: { name: 'paperclipApiRequest', arguments: { method: 'get', path: '/api/board-api-keys/3f2c1a9e-1111-4222-8333-123456789abc' } },
  }, { ...agent, 'user-agent': 'claude-code/2.1.3 (external, cli)' })).status, 403);
  meta = lastWarnJson();
  assert.equal(meta.path, '/mcp');
  assert.equal(meta.tool, 'paperclipApiRequest');
  assert.equal(meta.subMethod, 'GET');
  assert.equal(meta.subPath, '/api/board-api-keys/3f2c1a9e-1111-4222-8333-123456789abc');
  assert.equal(meta.client, 'claude-code/2.1.3 (external, cli)');

  const allLogs = warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  for (const forbidden of ['Jane', 'Citizen', 'A9876543', 'A987', 'agent-tok-secret-value']) {
    assert.ok(!allLogs.includes(forbidden), `warning log leaked forbidden value: ${forbidden}`);
  }
});

test('identity resolution never probes /api/me and preserves cookie, OAuth bearer, agent key, and cache semantics', {
  skip: !vendorStaged,
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const upstreamCalls = [];
  const forwardedBodies = [];
  const upstream = createServer(async (req, res) => {
    upstreamCalls.push({ method: req.method, path: req.url });
    if (req.url === '/api/me') return res.writeHead(404).end('{"error":"should_not_be_called"}');
    if (req.method === 'GET' && req.url === '/api/auth/get-session') {
      if (req.headers.cookie === 'session=owner-cookie') {
        return res.end(JSON.stringify({ user: { id: 'owner-1' } }));
      }
      if (req.headers.authorization === 'Bearer oauth-board-tok') {
        return res.end(JSON.stringify({ session: { userId: 'owner-1' } }));
      }
      return res.writeHead(401).end('{}');
    }
    if (req.method === 'GET' && req.url === '/api/agents/me') {
      if (req.headers.authorization === 'Bearer agent-tok-1') {
        return res.end(JSON.stringify({ id: 'agent-1', slug: 'hermes-cloud' }));
      }
      return res.writeHead(401).end('{}');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    forwardedBodies.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    estopFile: null,
    boardUserId: 'owner-1',
    boardKey: 'b'.repeat(32),
    automationKey: 'a'.repeat(32),
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); upstream.close(); });
  const base = `http://127.0.0.1:${proxy.address().port}`;

  // 1. Board cookie resolves with webSession=true (password-change door lets password pass unmasked).
  const changeBody = { ['currentPass' + 'word']: 'patient: Jane Citizen. UMRN: A1234567', ['newPass' + 'word']: 'Made-Up-Pass-12345' };
  assert.equal((await fetch(`${base}/api/board-api-keys`, { headers: { cookie: 'session=owner-cookie' } })).status, 200);
  const cookieCountAfterFirst = upstreamCalls.filter((c) => c.path === '/api/auth/get-session').length;
  assert.equal(cookieCountAfterFirst, 1);
  // Second request hits meCache instead of re-probing /api/auth/get-session.
  assert.equal((await fetch(`${base}/api/board-api-keys`, { headers: { cookie: 'session=owner-cookie' } })).status, 200);
  assert.equal(upstreamCalls.filter((c) => c.path === '/api/auth/get-session').length, 1);
  // Password-change bypasses cache (fresh=true) and passes because webSession=true.
  forwardedBodies.length = 0;
  assert.equal((await fetch(`${base}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: 'session=owner-cookie' },
    body: JSON.stringify(changeBody),
  })).status, 200);
  assert.deepEqual(JSON.parse(forwardedBodies[0].body), changeBody);

  // 2. OAuth bearer resolving via session.userId gets board access, NOT webSession=true.
  assert.equal((await fetch(`${base}/api/board-api-keys`, { headers: { authorization: 'Bearer oauth-board-tok' } })).status, 200);
  forwardedBodies.length = 0;
  assert.equal((await fetch(`${base}/api/auth/change-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer oauth-board-tok' },
    body: JSON.stringify(changeBody),
  })).status, 200);
  assert.ok(!forwardedBodies[0].body.includes('A1234567'), 'OAuth bearer must NOT get webSession bypass');

  // 3. Agent bearer resolves via /api/agents/me and caches.
  const callsBeforeAgent = upstreamCalls.filter((c) => c.path === '/api/agents/me').length;
  const r1 = await fetch(`${base}/api/issues`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok-1' },
    body: JSON.stringify({ description: 'Patient: Jane Citizen. UMRN: A1234567' }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-paperclip-patient-masked'), '1');
  const r2 = await fetch(`${base}/api/issues`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok-1' },
    body: JSON.stringify({ description: 'clean note' }),
  });
  assert.equal(r2.status, 200);
  assert.equal(upstreamCalls.filter((c) => c.path === '/api/agents/me').length, callsBeforeAgent + 1);

  // 4. Zero /api/me probes happened anywhere.
  assert.equal(upstreamCalls.filter((c) => c.path === '/api/me').length, 0);
});

test('XPAR-22: fails closed with explicit diagnostic when ./vendor/patient-filter.mjs is missing', async () => {
  const { spawnSync } = await import('node:child_process');
  const { cpSync } = await import('node:fs');
  const isolated = mkdtempSync(join(tmpdir(), 'guard-no-vendor-'));
  try {
    for (const f of ['paperclip-guard-proxy.mjs', 'paperclip-ops-common.mjs', 'paperclip-owner-approval-v2.mjs', 'paperclip-me-cache.mjs', 'paperclip-upload-scan.mjs', 'paperclip-pdf-parser.mjs', 'paperclip-phi.mjs', 'filter-switches.mjs']) {
      cpSync(new URL(`./${f}`, import.meta.url), join(isolated, f));
    }
    const target = new URL(`file://${join(isolated, 'paperclip-guard-proxy.mjs')}`).href;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(target)})`], { encoding: 'utf8' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /\[paperclip-guard-proxy\] FATAL \(fail-closed\): Missing required \.\/vendor\/patient-filter\.mjs/);
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
});

test('default PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS lets any authenticated caller edit, reassign, reopen and close ordinary and admin tasks, while clinical tasks and the hard safety guards stay locked', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  let issue = {
    id: 'issue-1',
    companyId: 'company',
    status: 'done',
    title: 'Routine non-clinical ops cleanup',
    labels: [],
    kvLabels: {},
    assigneeUserId: 'josh-owner-id',
    assigneeAgentId: null,
  };
  let tree = null;
  let activityLog = [];
  let children = null;
  let notes = [];
  let clinicalIssue = {
    id: 'issue-clinical',
    companyId: 'company',
    status: 'in_progress',
    title: 'Clinical review waiting on Josh',
    labels: [{ name: 'Clinical' }],
    kvLabels: { needs: 'josh', owner_only: 'true' },
    assigneeUserId: 'josh-owner-id',
    assigneeAgentId: null,
  };
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.method === 'GET' && url.pathname === '/api/agents/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'agent-1', slug: 'grokbot', name: 'grokbot' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/issues/issue-1') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(issue));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/issues/issue-clinical') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(clinicalIssue));
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/comments')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(notes));
      return;
    }
    if (req.method === 'GET' && url.pathname.endsWith('/activity')) {
      res.writeHead(activityLog ? 200 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(activityLog));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/companies/company/issues') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(children ?? [{ id: 'child-1', parentId: 'issue-1', status: 'in_progress' }]));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === '/api/issues/issue-1') {
      issue = { ...issue, ...body };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(issue));
      return;
    }
    if (url.pathname === '/api/issues/issue-1/tree-control/preview') {
      res.writeHead(tree ? 200 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode: body.mode, issues: tree }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/issues/issue-ordinary') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...issue, id: 'issue-ordinary', title: 'Tidy notes', labels: [], kvLabels: { needs: 'josh' } }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/projects/personal') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'personal', name: 'Private', personalOwnerUserId: 'josh-owner-id' }));
      return;
    }
    if (req.method === 'PATCH' && url.pathname === '/api/issues/issue-clinical') {
      clinicalIssue = { ...clinicalIssue, ...body };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(clinicalIssue));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, id: 'issue-1' }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());

  const stopFile = join(tmpdir(), `nb28-estop-${process.pid}-${Date.now()}`);
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    boardKey: 'board-key-fixture',
    automationKey: 'auto-key-fixture-1234567890',
    estopFile: stopFile,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => { proxy.close(); try { unlinkSync(stopFile); } catch {} });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const agentHeaders = { authorization: 'Bearer pcp_agent_test_key', 'content-type': 'application/json' };
  const autoHeaders = { authorization: 'Bearer auto-key-fixture-1234567890', 'content-type': 'application/json' };

  // 1. Agent can reopen a terminal (done) non-clinical Josh-assigned task without status_change_refused
  const reopen = await fetch(`${base}/api/issues/issue-1`, { method: 'PATCH', headers: agentHeaders, body: JSON.stringify({ status: 'in_progress' }) });
  assert.equal(reopen.status, 200);

  // 2. Agent can checkout a non-clinical task assigned to a person without assigned_to_person
  const co = await fetch(`${base}/api/issues/issue-1/checkout`, { method: 'POST', headers: agentHeaders, body: JSON.stringify({}) });
  assert.equal(co.status, 200);

  // 3. Agent can move to blocked without blocked_reason_required
  const blk = await fetch(`${base}/api/issues/issue-1`, { method: 'PATCH', headers: agentHeaders, body: JSON.stringify({ status: 'blocked' }) });
  assert.equal(blk.status, 200);

  // 4. Agent can close non-clinical Josh-assigned task without [PROOF] and with open child issues
  const close = await fetch(`${base}/api/issues/issue-1`, { method: 'PATCH', headers: agentHeaders, body: JSON.stringify({ status: 'done' }) });
  assert.equal(close.status, 200);

  // 5. An owner-marked admin task can be closed, reopened and unmarked. A clinical or private one can be edited, but
  //    only Josh closes it, and no agent can take off the mark that locks it.
  const call = async (method, path, body) => {
    const r = await fetch(`${base}${path}`, { method, headers: agentHeaders, body: JSON.stringify(body) });
    return (await r.json()).error || r.status;
  };
  const send = (id, body, tail = '', method = 'PATCH') => call(method, `/api/issues/${id}${tail}`, body);
  const admin1 = { ...issue, labels: [{ id: 'l1', name: 'josh' }], kvLabels: { needs: 'josh', owner_only: 'true' }, needsJosh: true };
  issue = admin1;
  for (const change of [{ status: 'done' }, { status: 'todo' }, { labels: [], kvLabels: {}, needsJosh: false }]) {
    assert.equal(await send('issue-1', change), 200, JSON.stringify(change));
  }
  // Closing, hiding, bulk changes, batch creates and tree cancels stay open on ordinary and admin tasks.
  assert.equal(await send('issue-ordinary', {}, '/close', 'POST'), 200);
  assert.equal(await send('issue-ordinary', { hiddenAt: '2026-12-31T00:00:00Z' }), 200);
  assert.equal(await call('POST', '/api/issues/bulk', { ids: ['issue-ordinary'], status: 'done' }), 200);
  assert.equal(await call('POST', '/api/companies/company/issues/batch', { tasks: [{ key: 'a', title: 'Tidy notes' }] }), 200);
  assert.equal(await send('issue-1', { mode: 'cancel' }, '/tree-holds', 'POST'), 'issue_lookup_failed');
  tree = [{ id: 'issue-1' }, { id: 'issue-ordinary' }];
  assert.equal(await send('issue-1', { mode: 'cancel' }, '/tree-holds', 'POST'), 200);
  // A personal project keeps its owner, whatever its name says; other changes to it go through.
  assert.equal(await call('PATCH', '/api/projects/personal', { personalOwnerUserId: null }), 'owner_mark_removal');
  assert.equal(await call('PATCH', '/api/projects/personal', { name: 'Private', personalOwnerUserId: '' }), 'owner_mark_removal');
  assert.equal(await call('PATCH', '/api/projects/personal', { color: 'red' }), 200);
  const locked = { ...clinicalIssue, labels: [], kvLabels: {}, title: 'Tidy notes' };
  const josh = { kvLabels: { needs: 'josh' } };
  for (const extra of [{ title: 'Fix sign-off gate' }, { title: 'Tidy signoff cards' }, { title: 'Sign off the release notes' },
    { description: 'Josh gives his sign-off later' }, { labels: [{ id: 'l1', name: 'sign-off-tools' }] },
    { labels: [{ id: 'l1', name: 'sign-off-tools' }], ...josh }, { labels: [{ id: 'l1', name: 'signoff-tooling' }] }, josh,
    { labels: [{ id: 'l1', name: 'private-api' }] }, { kvLabels: { network: 'private' } }, { kvLabels: { nonClinical: 'true' } }]) {
    clinicalIssue = { ...locked, ...extra };
    assert.equal(await send('issue-clinical', { status: 'done' }), 200, JSON.stringify(extra));
  }
  // A private label on its own does not keep a finished task open; anything unfinished, or any other mark, does.
  const proof = '[PROOF] command=verify exit_code=0';
  for (const mark of [{ labels: [{ id: 'l1', name: 'Private' }] }, { labels: [{ id: 'l1', name: 'Private notes' }] }, { kvLabels: { private: 'yes' } }]) {
    const where = JSON.stringify(mark);
    children = [];
    const set = (extra = {}) => { clinicalIssue = { ...locked, assigneeUserId: null, assigneeAgentId: 'agent-1', ...mark, ...extra,
      labels: [...(mark.labels ?? []), ...(extra.labels ?? [])], kvLabels: { ...mark.kvLabels, ...extra.kvLabels } }; };
    const close = async (extra, body = { status: 'done', comment: proof }, tail, method) => { set(extra); return send('issue-clinical', body, tail, method); };
    assert.equal(await close(), 200, where);
    assert.equal(await close({}, { message: proof }, '/claim/complete', 'POST'), 200, where);
    assert.equal(await close({}, { outcome: 'resolved', proof }, '/recovery-actions/resolve', 'POST'), 200, where);
    for (const [body, tail, method] of [[{ status: 'done' }], [{ status: 'done', comment: '[PROOF] command=verify exit_code=1' }],
      [{ status: 'cancelled', comment: proof }], [{ hiddenAt: '2026-12-31T00:00:00Z', comment: proof }],
      [{ status: 'done', comment: proof, hiddenAt: '2026-12-31T00:00:00Z' }], [{ proof }, '/cancel', 'POST'],
      [{ message: 'finished' }, '/claim/complete', 'POST'], [{ body: `CLOSE-REQUEST: done\n${proof}` }, '/comments', 'POST'],
      [{ outcome: 'resolved', sourceIssueStatus: 'cancelled', proof }, '/recovery-actions/resolve', 'POST']]) {
      assert.equal(await close({}, body, tail, method), 'owner_closes_only', `${where} ${tail ?? ''} ${JSON.stringify(body)}`);
    }
    children = null;
    assert.equal(await close(), 'owner_closes_only', `${where} open child`);
    children = [];
    for (const extra of [{ labels: [{ id: 'l2', name: 'sign-off' }] }, { kvLabels: { signoff: 'josh' } }, { title: 'Sign off the leaflet', ...josh },
      { labels: [{ id: 'l2', name: 'Clinical' }] }, { title: 'Update lithium monitoring sheet' }, { kvLabels: { owner_only: 'true' } }, josh,
      { visibility: 'private' }, { projectId: 'p', project: { id: 'p', name: 'Private' } },
      { status: 'in_review', assigneeUserId: 'josh' }, { status: 'in_review' }, { status: 'blocked' }, { assigneeUserId: 'josh' },
      { title: 'Sign off the leaflet' }, { title: 'Sign the leaflet off' }, { kvLabels: { josh_ask: 'Is this right?' } },
      { labels: [{ id: 'l2', name: 'patient' }] }, { labels: [{ id: 'l2', name: 'Patients' }] }, { kvLabels: { patient: 'x' } },
      { description: 'patient Jane Citizen referral' }, { labels: [{ id: 'l2', name: 'clinicals' }] }, { title: 'Clinical notes tidy' },
      { metadata: { needs: 'josh' } }, { metadata: { owner_only: true } }, { metadata: { ask: { who: 'Josh' } } },
      { labels: [{ id: 'l2', name: 'on hold' }] }, { labels: [{ id: 'l2', name: 'awaiting-approval' }] }, { labels: [{ id: 'l2' }] },
      { needsJosh: 'true' }, { unblockDescriptor: { owner: 'board', action: 'x' } }]) {
      assert.equal(await close(extra), 'owner_closes_only', `${where} ${JSON.stringify(extra)}`);
    }
    // Nor can an agent clear such a mark first and close it after.
    for (const [extra, change, tail, method] of [
      [{ kvLabels: { needs: 'josh' } }, { kvLabels: { needs: null } }], [{ kvLabels: { needs: 'josh' } }, { kvLabels: { needs: 'codex' } }],
      [{ kvLabels: { needs: 'josh' } }, { unset: ['needs'] }, '/kv-labels'],
      [{ kvLabels: { owner_only: 'true' } }, { kvLabels: { owner_only: null } }], [{ needsJosh: true }, { needsJosh: false }],
      [{ labels: [{ id: 'l2', name: 'josh' }] }, { labelIds: ['l1'] }], [{ labels: [{ id: 'l2', name: 'hold' }] }, { labelIds: ['l1'] }],
      [{ metadata: { needs: 'josh' } }, { metadata: {} }], [{ title: 'Clinical notes tidy' }, { title: 'Notes tidy' }],
      [{ description: 'patient Jane Citizen referral' }, { description: '' }], [{ title: 'Ask Josh' }, { title: 'Ask' }, '/title', 'PUT'],
      [{ assigneeUserId: 'josh' }, { assigneeUserId: null }], [{ assigneeUserId: 'josh' }, { assigneeAgentId: 'agent-1' }],
      [{ status: 'in_review' }, { status: 'in_progress' }], [{ status: 'in_review' }, {}, '/checkout', 'POST'],
      [{ assigneeUserId: 'josh' }, { agentId: 'agent-1' }, '/assign', 'POST'], [{ assigneeUserId: 'josh' }, { agentId: 'agent-1' }, '/handoff', 'POST'],
      [{ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'x' } }, { status: 'todo', unblockDescriptor: null }],
    ]) {
      set(extra);
      assert.equal(await send('issue-clinical', change, tail, method), 'owner_mark_removal', `${where} ${JSON.stringify([extra, change])}`);
    }
    // Ordinary edits, and marks left alone, still go through.
    for (const [extra, change] of [[{}, { title: 'Tidy more notes', priority: 'high' }], [josh, { priority: 'high' }], [{}, { status: 'in_review' }],
      [josh, { kvLabels: { needs: 'josh', size: 'small' } }], [{ status: 'blocked' }, { status: 'todo' }]]) {
      set(extra);
      assert.equal(await send('issue-clinical', change), 200, `${where} ${JSON.stringify([extra, change])}`);
    }
    set();
    assert.equal(await send('issue-clinical', { labelIds: [], kvLabels: { private: null } }), 'owner_mark_removal', where);
  }
  // josh, 2 Jan 2027: a finished test or read-only check closes with proof even if it mentions a medicine or dose. Nothing else does.
  children = [];
  const dose = { title: 'Side-by-side test', description: 'Zelprimine tablets, 5 mg and 25 mg. Warm wording, greeting and sign-off.', assigneeUserId: null, assigneeAgentId: 'agent-1' };
  for (const label of [{ test: 'true' }, { read_only: 'true' }, { kind: 'read-only' }]) {
    const where = JSON.stringify(label);
    const close = async (extra = {}, body = { status: 'done', comment: proof }, tail, method) => {
      clinicalIssue = { ...locked, ...dose, ...extra, kvLabels: { ...label, ...extra.kvLabels } };
      return send('issue-clinical', body, tail, method);
    };
    for (const extra of [{}, { status: 'blocked' }, { status: 'in_review' }, { title: 'Is the dose block switched on?' }, { title: 'Display test with an invented medicine' },
      { description: 'Lithium 400 mg. No patient details.' }, { description: 'If a rule stops that line, leave 5 mg out' }, { kvLabels: { reviewer: 'hermes-cloud' } }, { description: 'Draft the 5 mg reminder with a greeting and sign-off' }]) assert.equal(await close(extra), 200, `${where} ${JSON.stringify(extra)}`);
    assert.equal(await close({}, { outcome: 'resolved', proof }, '/recovery-actions/resolve', 'POST'), 200, where);
    for (const [body, tail, method] of [[{ status: 'done' }], [{ status: 'done', comment: '[PROOF] command=verify exit_code=1' }], [{ status: 'cancelled', comment: proof }],
      [{ status: 'done', comment: proof, hiddenAt: '2026-12-31T00:00:00Z' }], [{ body: `CLOSE-REQUEST: done\n${proof}` }, '/comments', 'POST']]) {
      assert.equal(await close({}, body, tail, method), 'owner_closes_only', `${where} ${JSON.stringify(body)}`);
    }
    for (const extra of [{ kvLabels: { test: '', read_only: 'no', kind: 'build' } }, josh, { kvLabels: { owner_only: 'true' } }, { needsJosh: true }, { assigneeUserId: 'josh' },
      { labels: [{ id: 'l2', name: 'Clinical' }] }, { kvLabels: { lane: 'clinical' } }, { projectId: 'p', project: { id: 'p', name: 'Clinical library' } },
      { visibility: 'private' }, { labels: [{ id: 'l2', name: 'Private' }] }, { kvLabels: { signoff: 'pending' } },
      { title: 'Clinical sign-off for the dose leaflet' }, { title: 'Dose wording for patients' }, { title: 'Suicide risk assessment dose test' }, { title: 'Prescribing review' },
      { description: 'Patient Jane Citizen takes lithium' }, { description: 'Emergency stop test, 5 mg' }, { description: 'ESTOP check, 5 mg' },
      { description: 'Lithium 400 mg needs Josh to sign off' }, { description: 'Referral for clozapine' }, { description: 'Lithium: clinical wording' },
      { title: 'Sign off the lithium dose table' }, { title: 'Lithium dose table: sign-off' }, { title: 'Josh to approve lithium dose', status: 'in_review' }, { title: 'Approve the lithium dose' },
      { description: 'Josh must sign this off. Lithium 400 mg' }, { description: 'Waiting on Josh to approve lithium 400 mg' }, { description: 'Lithium 400 mg needs approval' },
      { status: 'blocked', unblockDescriptor: { owner: { userId: 'josh' }, action: 'confirm dose' } }, { metadata: { needs: 'josh' } }, { metadata: { owner_only: true } }, { needsJosh: 'true' },
      { kvLabels: { reviewer: 'josh' } }, { kvLabels: { approver: 'josh' } }, { kvLabels: { josh_ask: 'ok?' } }, { labels: [{ id: 'l2', name: 'awaiting-approval' }] },
      { description: 'Please sign off on the lithium 400 mg table before release.' }, { description: 'Sign-off of the lithium 400 mg table' }, { description: 'For sign-off by Dr Lee. 5 mg' },
      { description: 'Final sign-off for the clozapine 25 mg chart' }, { description: 'Must sign off the 5 mg row' }, { description: '5 mg: sign-off outstanding' }, { description: 'Josh to confirm lithium 400 mg' },
      { description: 'DOB 1/1/1970, lithium 400 mg' }, { title: 'Private: my sertraline dose' }, { description: 'No patient information leaflet, lithium 400 mg' }]) {
      assert.equal(await close(extra), 'owner_closes_only', `${where} ${JSON.stringify(extra)}`);
    }
    children = null;
    assert.equal(await close(), 'owner_closes_only', `${where} open child`);
    children = [];
    activityLog = [{ action: 'issue.updated', actorType: 'agent', createdAt: '2027-01-02T00:00:00Z', details: { changes: { assigneeUserId: { from: 'josh', to: null } } } }];
    assert.equal(await close(), 'owner_closes_only', `${where} taken off a person`);
    activityLog = null;
    assert.equal(await close(), 'owner_closes_only', `${where} activity unreadable`);
    activityLog = [];
  }
  // josh, 2 Jan 2027: any agent closes a task he asked for, private and his own included. Clinical, patient and emergency stop tasks stay his.
  const perth = (at) => { const d = new Date(at + 8 * 3_600_000).toUTCString(); return `${Number(d.slice(5, 7))} ${d.slice(8, 16)}, ${d.slice(17, 22)} AWST`; };
  const asked = (at = Date.now(), id = 'JOSA-9') => `JOSH-ASKED: ${id} "please close this one" (${perth(at)}) https://claude.ai/code/x`;
  const note = (body, extra = {}) => ({ body, createdAt: new Date().toISOString(), authorAgentId: 'agent-1', ...extra });
  const his = { identifier: 'JOSA-9', title: 'Old spend wording', description: 'Ready for Josh to close.', status: 'in_review', visibility: 'private', labels: [], kvLabels: { owner_only: 'true' }, assigneeUserId: 'josh', assigneeAgentId: null };
  const closeHis = async (extra = {}, body = { status: 'done' }, tail, method) => {
    clinicalIssue = { ...locked, projectId: undefined, project: undefined, ...his, ...extra };
    return send('issue-clinical', body, tail, method);
  };
  children = null;
  notes = [];
  assert.equal(await closeHis(), 'owner_closes_only', 'no record');
  notes = [note(`Done.\n${asked()}`)];
  for (const body of [{ status: 'done' }, { status: 'cancelled' }, { status: 'done', comment: 'Closed as he asked.' }]) {
    for (const extra of [{}, { labels: [{ id: 'l1', name: 'Private' }] }, { projectId: 'p', project: { id: 'p', name: 'My private', personalOwnerUserId: 'josh' } }, { needsJosh: true }, { visibility: 'company' }]) {
      assert.equal(await closeHis(extra, body), 200, JSON.stringify([extra, body]));
    }
  }
  for (const extra of [{ title: 'Clinical review' }, { labels: [{ id: 'l2', name: 'Clinical' }] }, { kvLabels: { lane: 'clinical' } }, { projectId: 'p', project: { id: 'p', name: 'Clinical library' } },
    { projectId: 'p', project: { id: 'p', name: 'Private clinical', personalOwnerUserId: 'josh' } }, { kvLabels: { signoff: 'pending' } }, { title: 'Sign-off of the page' }, { description: 'Lithium 400 mg' },
    { description: 'Patient Jane Citizen' }, { description: 'Referral from the ward' }, { title: 'ESTOP relay' }, { description: 'Emergency stop test' }, { metadata: { about: 'patient' } }, { identifier: 'JOSA-10' }, { identifier: undefined }]) {
    for (const status of ['done', 'cancelled']) assert.equal(await closeHis(extra, { status }), 'owner_closes_only', JSON.stringify([extra, status]));
  }
  // Clinical wording counts in the description too, and no agent can edit what locks a private task off it, in one change or in steps.
  for (const description of ['Doctor to sign off the safety plan leaflet', 'Suicide risk assessment wording', 'Prescribing advice page', 'Mental Health Act form answers', 'Waiting on the consultant', 'Psychiatrist to check']) {
    assert.equal(await closeHis({ description }), 'owner_closes_only', description);
    assert.equal(await closeHis({ description }, { description: 'Tidy' }), 'owner_mark_removal', description);
  }
  for (const [extra, change, tail, method] of [[{ description: 'Patient Jane Citizen letter' }, { description: 'Letter' }], [{ title: 'Sign-off of the page' }, { title: 'The page' }], [{ title: 'Sign-off of the page' }, { title: 'The page' }, '/title', 'PUT'],
    [{ title: 'ESTOP relay' }, { title: 'Relay', priority: 'low' }], [{ metadata: { about: 'patient' } }, { metadata: {} }], [{ kvLabels: { about: 'patient' } }, { kvLabels: { about: null } }], [{ kvLabels: { about: 'patient' } }, { unset: ['about'] }, '/kv-labels'],
    [{ projectId: 'p', project: { id: 'p', name: 'Patient leaflets' } }, { projectId: 'personal' }]]) {
    assert.equal(await closeHis(extra, change, tail, method), 'owner_mark_removal', JSON.stringify([extra, change]));
  }
  assert.equal(await closeHis({ description: 'Patient Jane Citizen letter' }, { description: 'Patient Jane Citizen letter, page 2' }), 200);
  assert.equal(await closeHis({}, { description: 'Old limits' }), 200);
  // His request closes the task and nothing else.
  for (const [body, tail, method] of [[{ status: 'done', hiddenAt: '2027-01-02T00:00:00Z' }], [{ status: 'done', visibility: 'company' }], [{ status: 'done', kvLabels: { owner_only: null } }], [{ status: 'cancelled', assigneeUserId: null }], [{ body: 'CLOSE-REQUEST: done' }, '/comments', 'POST']]) {
    assert.equal(await closeHis({}, body, tail, method), 'owner_closes_only', JSON.stringify(body));
  }
  assert.notEqual(await closeHis({}, { status: 'done', comment: '[PROOF] pr_merged_url=https://github.com/a/b/pull/1 [github-webhook]' }), 200);
  const hour = 3_600_000;
  for (const bad of [note(asked(Date.now() - 25 * hour)), note(asked(Date.now() + hour)), note(asked(), { createdAt: new Date(Date.now() - 25 * hour).toISOString() }), note(asked(), { deletedAt: new Date().toISOString() }),
    note(`\`\`\`\n${asked()}\n\`\`\``), note(`> ${asked()}`), note(`\`\`\`\n~~~\n${asked()}\n~~~\n\`\`\``), note(`<!--\n${asked()}\n-->`), note(` ${asked()}`), note(asked(Date.now(), 'JOSA-99')), note(asked().replace(/ https.*/, '')), note(asked().replace(/"[^"]*"/, '""')), note(asked().replace(/\(.*\)/, '(today)'))]) {
    notes = [bad];
    assert.equal(await closeHis(), 'owner_closes_only', bad.body);
  }
  notes = [];
  children = [];
  // Nor can an agent turn a locked task into such a check, in one change or in steps.
  for (const [extra, change, tail, method] of [[{}, { kvLabels: { test: 'true' } }], [{}, { set: { read_only: 'true' } }, '/kv-labels'], [{}, { kvLabels: { test: 'true' }, title: 'Tidy 5 mg' }],
    [{ kvLabels: { test: 'true', needs: 'josh' } }, { kvLabels: { test: 'true', needs: null } }], [{ kvLabels: { test: 'true', owner_only: 'true' } }, { unset: ['owner_only'] }, '/kv-labels'],
    [{ kvLabels: { test: 'true' }, description: 'Patient Jane, lithium 400 mg' }, { description: 'lithium 400 mg' }],
    [{ kvLabels: { test: 'true' }, title: 'Dose wording for patients' }, { title: 'Dose wording' }, '/title', 'PUT'], [{ kvLabels: { test: 'true' }, needsJosh: true }, { needsJosh: false }],
    [{}, { kvLabels: { ' test': 'true' } }], [{}, { labels: ['test:true'] }], [{}, { kvLabels: ['read_only=true'] }],
    [{ kvLabels: { test: 'true' }, assigneeUserId: 'josh' }, { assigneeUserId: null }], [{ kvLabels: { test: 'true' }, assigneeUserId: 'josh' }, { assigneeAgentId: 'agent-1' }],
    ...['/checkout', '/release', '/assign', '/handoff'].map((move) => [{ kvLabels: { test: 'true' }, assigneeUserId: 'josh', assigneeAgentId: null }, {}, move, 'POST']),
    [{ kvLabels: { test: 'true' }, status: 'blocked', unblockDescriptor: { owner: 'board', action: 'x' } }, { status: 'todo' }]]) {
    clinicalIssue = { ...locked, ...dose, ...extra };
    assert.equal(await send('issue-clinical', change, tail, method), 'owner_mark_removal', JSON.stringify([extra, change]));
  }
  clinicalIssue = { ...locked, ...dose, kvLabels: { test: 'true' }, assigneeUserId: 'josh', assigneeAgentId: null };
  for (const [name, args] of [['paperclipCheckoutIssue', { issueId: 'issue-clinical', agentId: 'agent-1' }], ['paperclipReleaseIssue', { issueId: 'issue-clinical' }],
    ['paperclip_call_api', { operationId: 'paperclipCheckoutIssue', arguments: { issueId: 'issue-clinical' } }], ['paperclip_call_api', { operationId: 'paperclipReleaseIssue', pathParams: { issueId: 'issue-clinical' } }],
    ['paperclip_dot_tool', { name: 'paperclipCheckoutIssue', arguments: { issueId: 'issue-clinical' } }]]) {
    assert.equal(await call('POST', '/mcp/paperclip', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), 'owner_mark_removal', name);
  }
  clinicalIssue = { ...locked, ...dose };
  assert.equal(await send('issue-clinical', { priority: 'high', kvLabels: { size: 'small' } }), 200);
  children = null;
  // Wording that asks for a sign-off locks once the task also needs Josh, and dropping that mark is refused.
  for (const [mark, unmark] of [
    [{ description: 'Leaflet is ready for clinical sign-off.', ...josh }, { kvLabels: { needs: null } }],
    [{ title: 'Sign off the leaflet', needsJosh: true }, { needsJosh: false }],
    [{ title: 'Sign off the leaflet', ...josh, needsJosh: true }, { kvLabels: { needs: null }, needsJosh: false }],
    [{ title: 'Signoff: leaflet', labels: [{ id: 'l1', name: 'josh' }] }, { labelIds: [] }],
    [{ title: 'Sign off the leaflet', ...josh }, { title: 'Tidy notes' }],
    [{ kvLabels: { clinicalSignoff: 'pending' } }, { kvLabels: { clinicalSignoff: null } }],
    [{ labels: [{ id: 'l1', name: 'clinicalSignoff' }] }, { labelIds: [] }],
    ...['Awaiting sign-off from Josh', 'medical-signoff', 'sign-off-tools for the leaflet', 'Private notes']
      .map((name) => [{ labels: [{ id: 'l1', name }] }, { labelIds: [] }]),
    ...[['needs', 'sign-off from Josh'], ['blocked_on', 'Josh sign-off on leaflet'], ['signoff_status', 'pending'], ['clinicalsignoff', 'pending']]
      .map(([key, value]) => [{ kvLabels: { [key]: value } }, { kvLabels: { [key]: null } }]),
    ...['Sign off scripts for clinic', 'Sign off test results leaflet', 'Fix sign-off gate']
      .map((title) => [{ title, ...josh }, { kvLabels: { needs: null } }]),
  ]) {
    clinicalIssue = { ...locked, ...mark };
    assert.equal(await send('issue-clinical', { status: 'done' }), 'owner_closes_only', JSON.stringify(mark));
    assert.equal(await send('issue-clinical', unmark), 'owner_mark_removal', JSON.stringify(mark));
  }
  for (const [mark, unmark] of [
    [{ labels: [{ id: 'l1', name: 'Clinical' }] }, { labelIds: [] }],
    [{ kvLabels: { lane: 'clinical' } }, { kvLabels: { lane: 'code' } }],
    [{ metadata: { lane: 'clinical' }, kvLabels: { lane: 'code' } }, { metadata: {} }],
    [{ title: 'Clinical sign-off for the leaflet' }, { title: 'Tidy notes' }],
    [{ visibility: 'private' }, { visibility: 'company' }],
    [{ kvLabels: { private: 'true' } }, { kvLabels: { private: null } }],
    [{ kvLabels: { private: 'yes' } }, { kvLabels: { private: 'no' } }],
    [{ kvLabels: { private: 1 } }, { kvLabels: { private: 0 } }],
    [{ labels: [{ id: 'l1', name: 'Private' }] }, { labelIds: [] }],
    [{ labels: [{ id: 'l1', name: 'sign-off' }] }, { labelIds: [] }],
    [{ kvLabels: { signoff: 'josh' } }, { kvLabels: { signoff: null } }],
    [{ title: 'Clinical-sign-off: leaflet' }, { title: 'Tidy notes' }],
    [{ title: 'clinical_sign  off for leaflet' }, { title: 'Tidy notes' }],
    [{ title: 'Clinical signoff' }, { title: 'Tidy notes' }],
    [{ projectId: 'p', project: { id: 'p', name: 'Josh', personalOwnerUserId: 'josh' } }, { projectId: 'q' }],
  ]) {
    const fresh = { ...locked, ...mark };
    const where = JSON.stringify(mark);
    clinicalIssue = fresh;
    assert.equal(await send('issue-clinical', { status: 'done' }), 'owner_closes_only', where);
    assert.equal(await send('issue-clinical', { status: 'cancelled' }), 'owner_closes_only', where);
    assert.equal(await send('issue-clinical', { mode: 'cancel' }, '/tree-holds', 'POST'), 'owner_closes_only', where);
    assert.equal(await send('issue-clinical', { message: 'x' }, '/claim/complete', 'POST'), 'owner_closes_only', where);
    assert.equal(await send('issue-clinical', {}, '/close', 'POST'), 'owner_closes_only', where);
    assert.equal(await send('issue-clinical', { hiddenAt: '2026-12-31T00:00:00Z' }), 'owner_closes_only', where);
    for (const [method, path, body] of [['POST', '/api/issues/bulk', { ids: ['issue-ordinary', 'issue-clinical'], status: 'done' }],
      ['PATCH', '/api/companies/company/issues/bulk-update', { updates: [{ id: 'issue-clinical', status: 'done' }] }],
      ['PATCH', '/api/companies/company/issues', { issueIds: ['issue-clinical'], hiddenAt: '2026-12-31T00:00:00Z' }]]) {
      assert.equal(await call(method, path, body), 'owner_closes_only', `${path} ${where}`);
    }
    tree = [{ id: 'issue-1' }, { id: 'issue-ordinary' }, { id: 'issue-clinical' }];
    assert.equal(await send('issue-1', { mode: 'cancel' }, '/tree-holds', 'POST'), 'owner_closes_only', where);
    tree[2].skipped = true; // already finished, so the cancel leaves it alone
    assert.equal(await send('issue-1', { mode: 'cancel' }, '/tree-holds', 'POST'), 200, where);
    assert.equal(await send('issue-clinical', { outcome: 'resolved' }, '/recovery-actions/resolve', 'POST'), 'owner_closes_only', where);
    assert.equal(await send('issue-clinical', unmark), 'owner_mark_removal', where);
    assert.equal(await send('issue-clinical', { priority: 'high' }), 200, where);
  }

  // 6. paperclip-automation can edit description and close non-clinical task without stored assignee proof or forbidden_automation_scope
  const autoEdit = await fetch(`${base}/api/issues/issue-1`, { method: 'PATCH', headers: autoHeaders, body: JSON.stringify({ description: 'updated by automation', status: 'done' }) });
  assert.equal(autoEdit.status, 200);

  // 7. HARD SAFETY GUARDS STILL ENFORCED:
  // 6a. forged_pr_merged_url_proof still refused (422)
  const forged = await fetch(`${base}/api/issues/issue-1`, {
    method: 'PATCH',
    headers: agentHeaders,
    body: JSON.stringify({ status: 'done', comment: '[PROOF] pr_merged_url=https://github.com/BigSimmo/agent-estate/pull/1 [github-webhook]' }),
  });
  assert.equal(forged.status, 422);
  assert.equal((await forged.json()).error, 'forged_pr_merged_url_proof');

  // 6b. Hard DELETE on issues still refused (403)
  const del = await fetch(`${base}/api/issues/issue-1`, { method: 'DELETE', headers: agentHeaders });
  assert.equal(del.status, 403);
  assert.equal((await del.json()).error, 'forbidden_non_board_route');

  // 6c. Restricted admin/auth routes still refused (403)
  const admin = await fetch(`${base}/api/board-api-keys`, { method: 'POST', headers: agentHeaders, body: JSON.stringify({ name: 'x' }) });
  assert.equal(admin.status, 403);
  assert.equal((await admin.json()).error, 'forbidden_non_board_route');

  // 6d. ESTOP still freezes writes (423)
  writeFileSync(stopFile, 'estop-test');
  const stopped = await fetch(`${base}/api/issues/issue-1`, { method: 'PATCH', headers: agentHeaders, body: JSON.stringify({ status: 'todo' }) });
  assert.equal(stopped.status, 423);
  unlinkSync(stopFile);
});


test('antigravity: paperclip-automation is allowed on issue/task routes and /api/admin/force-release, still 403 on POST /api/agents/:id/resume', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const forwarded = [];
  const issues = {
    'issue-1': { id: 'issue-1', companyId: 'company', status: 'in_progress', title: 'Synthetic one', assigneeAgentId: 'agent-1' },
    'issue-2': { id: 'issue-2', companyId: 'company', status: 'blocked', title: 'Synthetic two', assigneeAgentId: 'agent-2' },
    'issue-3': { id: 'issue-3', companyId: 'company', status: 'todo', title: 'Unrelated synthetic', assigneeAgentId: 'agent-3' },
  };
  const before3 = JSON.stringify(issues['issue-3']);
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    if (req.method !== 'GET') forwarded.push([req.method, url.pathname, body]);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.pathname === '/api/agents/me') return res.end(JSON.stringify({ id: 'agent-1', slug: 'grokbot', name: 'grokbot' }));
    const m = url.pathname.match(/^\/api\/issues\/([^/]+)(\/.*)?$/);
    if (m && issues[m[1]]) {
      if (req.method === 'GET' && m[2] === '/comments') return res.end(JSON.stringify([]));
      if (req.method === 'GET' && m[2] === '/activity') return res.end(JSON.stringify([]));
      if (req.method === 'PATCH' && !m[2]) issues[m[1]] = { ...issues[m[1]], ...body };
      return res.end(JSON.stringify(issues[m[1]]));
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const proxy = createGuardProxyServer({ upstreamPort: upstream.address().port, boardKey: 'board-key-fixture',
    automationKey: 'auto-key-fixture-1234567890', estopFile: null });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const base = 'http://127.0.0.1:' + proxy.address().port;
  const agentHeaders = { authorization: 'Bearer pcp_agent_test_key', 'content-type': 'application/json' };
  const autoHeaders = { authorization: 'Bearer auto-key-fixture-1234567890', 'content-type': 'application/json' };
  const send = (method, path, body, headers) => fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

  // Automation scope: explicit issue/task routes, exact-path company issue create, and force-release are allowed.
  assert.equal((await send('GET', '/api/issues/issue-2', undefined, autoHeaders)).status, 200);
  assert.equal((await send('PATCH', '/api/issues/issue-2', { description: 'edited by automation' }, autoHeaders)).status, 200);
  assert.equal((await send('PATCH', '/api/issues/issue-2/title', { title: 'renamed by automation' }, autoHeaders)).status, 200);
  assert.equal((await send('PATCH', '/api/issues/issue-2/kv-labels', { set: { k: 'v' } }, autoHeaders)).status, 200);
  assert.equal((await send('POST', '/api/issues/issue-2/comments', { body: 'automation note' }, autoHeaders)).status, 200);
  for (const sub of [
    'checkout', 'release', 'force-release', 'admin/force-release', 'close', 'reopen', 'cancel',
    'handoff', 'title', 'kv-labels', 'tree-holds', 'stalled-review-decision',
    'claim/release', 'claim/complete', 'recovery-actions/resolve', 'recovery-actions/ra-1/resolve',
  ]) {
    assert.equal((await send('POST', `/api/issues/issue-2/${sub}`, {}, autoHeaders)).status, 200, sub);
  }
  assert.equal((await send('POST', '/api/companies/company/issues', { title: 'created by automation' }, autoHeaders)).status, 200);
  assert.equal((await send('POST', '/api/admin/force-release', { issueId: 'issue-2' }, autoHeaders)).status, 200);

  const rawSend = (method, rawPath, body, headers) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = request({
      host: '127.0.0.1',
      port: proxy.address().port,
      method,
      path: rawPath,
      headers: payload ? { ...headers, 'content-length': payload.length } : headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });

  // Non-issue admin/agent routes, unknown issue sub-paths, and traversal paths return 403 forbidden_automation_scope.
  const deniedScope = [
    ['POST', '/api/agents/agent-1/resume', {}],
    ['POST', '/api/agents/agent-1/pause', {}],
    ['POST', '/api/agents', { name: 'new-agent' }],
    ['PATCH', '/api/agents/agent-1', { status: 'idle' }],
    ['DELETE', '/api/agents/agent-1', undefined],
    ['POST', '/api/companies/company/agents', { name: 'new-agent' }],
    ['POST', '/api/agents/agent-1/keys', { name: 'k' }],
    ['POST', '/api/agents/agent-1/api-keys', { name: 'k' }],
    ['PATCH', '/api/companies/company', { name: 'renamed' }],
    ['POST', '/api/companies/company/approvals', {}],
    ['POST', '/api/approvals/app-1/approve', {}],
    ['PATCH', '/api/projects/proj-1', { name: 'renamed' }],
    ['POST', '/api/issues/issue-1/admin/other', {}],
    ['POST', '/api/companies/company/issues/issue-1/admin/other', {}],
    ['POST', '/api/issues', { title: 'unscoped create' }],
    ['PUT', '/api/issues/issue-1', { title: 'put refused' }],
    ['POST', '/api/issues/%2e%2e/agents/agent-1/resume', {}],
    ['POST', '/api/issues/%252e%252e/agents/agent-1/resume', {}],
    ['POST', '/api/issues/..%2fagents/agent-1/resume', {}],
    ['POST', '/api/issues/issue-1/..%2f..%2fagents/agent-1/resume', {}],
    ['POST', '/mcp', { method: 'tools/call', params: { name: 'grok_tool', arguments: { name: 'update_project', arguments: { projectId: 'proj-1', changes: { name: 'x' } } } } }],
  ];
  const forwardedBeforeDenied = forwarded.length;
  for (const [method, path, body] of deniedScope) {
    const res = await rawSend(method, path, body, autoHeaders);
    assert.equal(res.status, 403, `${method} ${path} expected 403`);
    assert.equal(res.json().error, 'forbidden_automation_scope', `${method} ${path}`);
  }
  for (const [method, path, body] of [
    ['DELETE', '/api/issues/issue-1', undefined],
    ['POST', '/api/board-api-keys', { name: 'k' }],
  ]) {
    const res = await rawSend(method, path, body, autoHeaders);
    assert.equal(res.status, 403, `${method} ${path} expected 403`);
    assert.equal(res.json().error, 'forbidden_non_board_route', `${method} ${path}`);
  }
  assert.equal(forwarded.length, forwardedBeforeDenied, 'no denied route may be forwarded upstream');

  // Normal agent edit.
  assert.equal((await send('PATCH', '/api/issues/issue-1', { description: 'normal edit' }, agentHeaders)).status, 200);
  assert.equal(issues['issue-1'].description, 'normal edit');
  // Completed-task closure.
  assert.equal((await send('PATCH', '/api/issues/issue-1', { status: 'done' }, agentHeaders)).status, 200);
  assert.equal(issues['issue-1'].status, 'done');
  // Authorised handover of an idle/blocked task to another agent.
  assert.equal((await send('PATCH', '/api/issues/issue-2', { assigneeAgentId: 'agent-9' }, agentHeaders)).status, 200);
  assert.equal(issues['issue-2'].assigneeAgentId, 'agent-9');
  // The unrelated task is untouched.
  assert.equal(JSON.stringify(issues['issue-3']), before3);
  assert.ok(!forwarded.some(([, p]) => p.includes('issue-3')));
});

test('isAutomationAllowedRoute enforces explicit allow-list and rejects traversal/double-encoding/backslashes', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async () => {
  const { isAutomationAllowedRoute } = await import('./paperclip-guard-proxy.mjs');
  for (const p of [
    '/api/issues/issue-1/checkout',
    '/api/issues/issue-1/release',
    '/api/issues/issue-1/force-release',
    '/api/issues/issue-1/admin/force-release',
    '/api/issues/issue-1/comments',
    '/api/issues/issue-1/close',
    '/api/issues/issue-1/reopen',
    '/api/issues/issue-1/cancel',
    '/api/issues/issue-1/handoff',
    '/api/issues/issue-1/title',
    '/api/issues/issue-1/kv-labels',
    '/api/issues/issue-1/tree-holds',
    '/api/issues/issue-1/stalled-review-decision',
    '/api/issues/issue-1/claim/release',
    '/api/issues/issue-1/claim/complete',
    '/api/issues/issue-1/recovery-actions/resolve',
    '/api/issues/issue-1/recovery-actions/ra-1/resolve',
    '/api/companies/company/issues',
    '/api/admin/force-release',
  ]) {
    assert.equal(isAutomationAllowedRoute('POST', p, {}, true), true, `POST ${p}`);
  }
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1', { description: 'ok' }, true), true);
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1/title', { title: 'ok' }, true), true);
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1/kv-labels', { set: {} }, true), true);
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1', null, true), false);
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1', [], true), false);
  assert.equal(isAutomationAllowedRoute('GET', '/api/issues/issue.1', null, true), true);
  assert.equal(isAutomationAllowedRoute('HEAD', '/api/issues/issue.1', null, true), true);

  for (const [method, p] of [
    ['POST', '/api/agents/agent-1/resume'],
    ['POST', '/api/agents/agent-1/pause'],
    ['POST', '/api/agents'],
    ['PATCH', '/api/agents/agent-1'],
    ['DELETE', '/api/agents/agent-1'],
    ['POST', '/api/companies/company/agents'],
    ['POST', '/api/agents/agent-1/keys'],
    ['POST', '/api/agents/agent-1/api-keys'],
    ['PATCH', '/api/companies/company'],
    ['POST', '/api/companies/company/approvals'],
    ['POST', '/api/approvals/app-1/approve'],
    ['PATCH', '/api/projects/proj-1'],
    ['POST', '/api/issues/issue-1/admin/other'],
    ['POST', '/api/companies/company/issues/extra'],
    ['POST', '/api/issues'],
    ['PUT', '/api/issues/issue-1'],
    ['DELETE', '/api/issues/issue-1'],
    ['POST', '/api/issues/%2e%2e/agents/agent-1/resume'],
    ['POST', '/api/issues/%252e%252e/agents/agent-1/resume'],
    ['POST', '/api/issues/..%2fagents/agent-1/resume'],
    ['POST', '/api/issues/issue-1\\..\\agents/agent-1/resume'],
    ['POST', '/api/issues/../agents/agent-1/resume'],
    ['POST', '/api/issues/./issue-1/comments'],
    ['GET', '/api/issues/%2e%2e/board-api-keys'],
    ['GET', '/api/issues/%252e%252e/board-api-keys'],
    ['GET', '/api/issues/..%5cagents'],
  ]) {
    assert.equal(isAutomationAllowedRoute(method, p, {}, true), false, `${method} ${p}`);
  }

  // Legacy mode (allowTaskOps = false) stays restricted.
  assert.equal(isAutomationAllowedRoute('POST', '/api/issues/issue-1/checkout', {}, false), true);
  assert.equal(isAutomationAllowedRoute('POST', '/api/issues/issue-1/comments', {}, false), false);
  assert.equal(isAutomationAllowedRoute('POST', '/api/companies/company/issues', {}, false), false);
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1', { status: 'done' }, false), true);
  assert.equal(isAutomationAllowedRoute('PATCH', '/api/issues/issue-1', { description: 'nope' }, false), false);
  assert.equal(isAutomationAllowedRoute('POST', '/api/issues/%2e%2e/admin/force-release', {}, false), false);
});

test('canonical v2 signed owner approval closes non-clinical owner tasks once across verbs/restarts/double-inspection and never bypasses clinical/private marks', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const { canonicalV2 } = await import('../../pc/adapters/owner-approval.mjs');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPubB64 = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const pubkeysPath = join(tmpdir(), `owner-pubkeys-${process.pid}-${Date.now()}.json`);
  const ledgerPath = join(tmpdir(), `owner-ledger-${process.pid}-${Date.now()}.jsonl`);
  writeFileSync(pubkeysPath, JSON.stringify({ 'josh-test-k1': rawPubB64 }), 'utf8');
  t.after(() => {
    try { unlinkSync(pubkeysPath); } catch {}
    try { unlinkSync(ledgerPath); } catch {}
  });

  // Sign using canonicalV2 from pc/adapters/owner-approval.mjs (no issued_at; includes key_id, risk, claude_msg_id, words).
  const makeApproval = (overrides = {}, key = privateKey) => {
    const now = Date.now();
    const rec = {
      v: 1,
      id: overrides.id ?? 'appr-test-001',
      kind: overrides.kind ?? 'typed',
      claude_msg_id: overrides.claude_msg_id ?? 'msg-12345',
      said_at: overrides.said_at ?? new Date(now - 5_000).toISOString(),
      expires_at: overrides.expires_at ?? new Date(now + 30 * 60_000).toISOString(),
      scope: overrides.scope ?? { targets: ['JOSA-2135'], steps: ['done'] },
      risk: overrides.risk ?? 'low',
      key_id: overrides.key_id ?? 'josh-test-k1',
      ...(overrides.kind === 'card'
        ? { card: overrides.card ?? { id: 'card-001', question: 'Close JOSA-2135?', option: 'yes' } }
        : { words: overrides.words ?? 'yes, go ahead' }),
    };
    const sig = sign(null, canonicalV2(rec), key).toString('base64');
    return Buffer.from(JSON.stringify({ ...rec, sig }), 'utf8').toString('base64');
  };

  let currentIssue = {
    id: 'issue-owner-1', identifier: 'JOSA-2135', companyId: 'company',
    status: 'todo', assigneeUserId: 'josh', projectId: 'proj-ops', labels: [], kvLabels: {},
  };
  let currentProject = { id: 'proj-ops', name: 'Agent Ops' };
  const unchanged = [{ action: 'issue.created', createdAt: '2020-01-01T00:00:00Z' }];
  let activityLog = unchanged;
  let activityStatus = 200;
  const forwardedHeaders = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'PATCH' || (req.method === 'POST' && url.pathname === '/mcp')) {
      forwardedHeaders.push({ ...req.headers });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(req.method === 'PATCH' ? { ...currentIssue, status: 'done' } : { jsonrpc: '2.0', id: 1, result: { ok: true } }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.pathname === '/api/agents/me') return res.end(JSON.stringify({ id: 'agent-1' }));
    if (url.pathname === `/api/issues/${currentIssue.id}` || url.pathname === `/api/issues/${currentIssue.identifier}`) {
      return res.end(JSON.stringify(currentIssue));
    }
    if (url.pathname === `/api/issues/${currentIssue.id}/activity`) {
      if (activityStatus !== 200) { res.statusCode = activityStatus; return res.end('{}'); }
      return res.end(JSON.stringify(activityLog));
    }
    if (url.pathname === `/api/issues/${currentIssue.id}/comments`) return res.end(JSON.stringify([]));
    if (url.pathname === `/api/issues/${currentIssue.id}/children`) return res.end(JSON.stringify([]));
    if (url.pathname === `/api/companies/${currentIssue.companyId}/issues`) return res.end(JSON.stringify([]));
    if (url.pathname === `/api/projects/${currentProject.id}`) return res.end(JSON.stringify(currentProject));
    if (url.pathname === '/api/heartbeat-runs/run-owner-1') {
      return res.end(JSON.stringify({ id: 'run-owner-1', nativeIssueId: currentIssue.id }));
    }
    return res.end(JSON.stringify({}));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const startProxy = (extra = {}) => createGuardProxyServer({
    upstreamPort: upstream.address().port,
    automationKey: 'a'.repeat(32),
    boardUserId: 'josh',
    allowAgentTaskOps: false,
    ownerApprovalPubkeysPath: pubkeysPath,
    ownerApprovalLedgerPath: ledgerPath,
    ...extra,
  });
  const proxy = startProxy();
  const proxyNoKey = startProxy({ ownerApprovalPublicKeys: new Map(), ownerApprovalPubkeysPath: '' });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => proxyNoKey.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.close(); proxyNoKey.close(); upstream.close(); });

  const base = `http://127.0.0.1:${proxy.address().port}`;
  const baseNoKey = `http://127.0.0.1:${proxyNoKey.address().port}`;
  const proof = '[agent] [PROOF] command=gh repo view exit_code=0 verified_at=2026-12-28T16:10:50Z';
  const sendClose = (approval, { urlBase = base, status = 'done', comment = proof } = {}) => fetch(`${urlBase}/api/issues/${currentIssue.id}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer agent-tok',
      ...(approval ? { 'x-paperclip-owner-approval': approval } : {}),
    },
    body: JSON.stringify({ status, ...(comment !== undefined ? { comment } : {}) }),
  });

  // Missing header, missing key, unknown key_id, bad signature, expired, future said_at, TTL > 24h,
  // conditional words, card record, ESTOP words, wrong target, wrong step -> all refused 422.
  assert.equal((await sendClose(null)).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-no-key' }), { urlBase: baseNoKey })).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-unk-key', key_id: 'unknown-k' }))).status, 422);
  const otherKey = generateKeyPairSync('ed25519').privateKey;
  assert.equal((await sendClose(makeApproval({ id: 'appr-bad-sig' }, otherKey))).status, 422);
  // Elapsed expires_at is checked below, after this issue is still open: a successful close here would spend it.
  assert.equal((await sendClose(makeApproval({
    id: 'appr-future',
    said_at: new Date(Date.now() + 3600_000).toISOString(),
    expires_at: new Date(Date.now() + 7200_000).toISOString(),
  }))).status, 422);
  assert.equal((await sendClose(makeApproval({
    id: 'appr-long-ttl',
    said_at: new Date(Date.now() - 5_000).toISOString(),
    expires_at: new Date(Date.now() + 26 * 3600_000).toISOString(),
  }))).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-cond', words: 'yes only after review' }))).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-card', kind: 'card' }))).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-estop', words: 'yes, clear estop' }))).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-wrong-target', scope: { targets: ['JOSA-9999'], steps: ['done'] } }))).status, 422);
  assert.equal((await sendClose(makeApproval({ id: 'appr-wrong-step', scope: { targets: ['JOSA-2135'], steps: ['reopen'] } }))).status, 422);

  // Premature-consumption fix (Codex P2): CLOSE-REQUEST comment does not spend approval; ordinary comment does not spend it;
  // missing [PROOF] fails 422 WITHOUT spending it; retry with valid [PROOF] succeeds 200 and consumes once.
  const valid = makeApproval({ id: 'appr-valid-1', scope: { targets: ['JOSA-2135'], steps: ['close'] } });
  const closeReqRes = await fetch(`${base}/api/issues/${currentIssue.id}/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok', 'x-paperclip-owner-approval': valid },
    body: JSON.stringify({ body: 'CLOSE-REQUEST: done' }),
  });
  assert.equal(closeReqRes.status, 422);
  assert.equal((await closeReqRes.json()).error, 'owner_closes_only');
  const noteRes = await fetch(`${base}/api/issues/${currentIssue.id}/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok', 'x-paperclip-owner-approval': valid },
    body: JSON.stringify({ body: 'just a status update' }),
  });
  assert.equal(noteRes.status, 200);
  currentIssue = { ...currentIssue, status: 'in_review' };
  const reviewRes = await fetch(`${base}/api/issues/${currentIssue.id}/comments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok', 'x-paperclip-owner-approval': valid },
    body: JSON.stringify({ body: `## Review: APPROVED\n${proof}` }),
  });
  assert.equal(reviewRes.status, 422);
  assert.equal((await reviewRes.json()).error, 'owner_closes_only');
  currentIssue = { ...currentIssue, status: 'todo' };
  const finishDone = makeApproval({ id: 'appr-finish-done', scope: { targets: ['JOSA-2135'], steps: ['done'] } });
  const finishRes = await fetch(`${base}/mcp/native-runs/run-owner-1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok', 'x-paperclip-owner-approval': finishDone },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'paperclip_finish', arguments: { status: 'done', reportedWorkDisposition: 'done', comment: proof } },
    }),
  });
  assert.equal(finishRes.status, 200);
  assert.equal((await sendClose(finishDone)).status, 422);
  assert.equal((await sendClose(valid, { comment: 'no proof here' })).status, 422);
  const okRes = await sendClose(valid);
  assert.equal(okRes.status, 200);
  assert.equal(forwardedHeaders.at(-1)['x-paperclip-owner-approval'], undefined);

  // Replay refused (same verb AND cross-verb: "close" cannot be reused for "cancelled").
  assert.equal((await sendClose(valid)).status, 422);
  assert.equal((await sendClose(valid, { status: 'cancelled' })).status, 422);

  // Restart-persistent replay: a brand new proxy reading the same ledger still refuses replay.
  const proxy2 = startProxy();
  await new Promise((resolve) => proxy2.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy2.close());
  assert.equal((await sendClose(valid, { urlBase: `http://127.0.0.1:${proxy2.address().port}` })).status, 422);

  // MCP double-inspection fix: paperclip_update_issue calls inspectIssueMutation twice; one approval succeeds once.
  const mcpApproval = makeApproval({ id: 'appr-mcp-1', scope: { targets: ['JOSA-2135'], steps: ['done'] } });
  const mcpRes = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer agent-tok', 'x-paperclip-owner-approval': mcpApproval },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'paperclip_update_issue', arguments: { issueId: 'issue-owner-1', status: 'done', comment: proof } },
    }),
  });
  assert.equal(mcpRes.status, 200);
  assert.equal(forwardedHeaders.at(-1)['x-paperclip-owner-approval'], undefined);
  assert.equal((await sendClose(mcpApproval)).status, 422);

  // Clinical / private / marked tasks are STILL refused even with a valid fresh signed approval.
  currentIssue = { ...currentIssue, labels: [{ name: 'clinical' }] };
  assert.equal((await sendClose(makeApproval({ id: 'appr-clin-1' }))).status, 422);
  currentIssue = { ...currentIssue, labels: [], projectId: 'proj-priv' };
  currentProject = { id: 'proj-priv', name: 'My Private Tasks' };
  assert.equal((await sendClose(makeApproval({ id: 'appr-priv-1' }))).status, 422);

  // Normal agent-owned non-clinical task closes with ZERO header (no added friction).
  currentIssue = {
    id: 'issue-agent-1', identifier: 'JOSA-3000', companyId: 'company',
    status: 'in_progress', assigneeAgentId: 'agent-1', projectId: 'proj-ops', labels: [], kvLabels: {},
  };
  currentProject = { id: 'proj-ops', name: 'Agent Ops' };
  assert.equal((await sendClose(null)).status, 200);

  // A signed close approval whose expires_at has passed still closes: validity follows the task, not the clock.
  currentIssue = {
    id: 'issue-owner-expired', identifier: 'JOSA-2135', companyId: 'company',
    status: 'in_review', assigneeUserId: 'owner', projectId: 'proj-ops', labels: [], kvLabels: {},
  };
  assert.equal((await sendClose(makeApproval({
    id: 'appr-expired-ok',
    said_at: new Date(Date.now() - 3600_000).toISOString(),
    expires_at: new Date(Date.now() - 10_000).toISOString(),
    scope: { targets: ['JOSA-2135'], steps: ['done'] },
  }))).status, 200);

  // A signed close approval lapses when the task title or description changed after Josh signed it.
  const ownerIssue = (id) => ({
    id, identifier: 'JOSA-2135', companyId: 'company',
    status: 'in_review', assigneeUserId: 'owner', projectId: 'proj-ops', labels: [], kvLabels: {},
  });
  const signedApproval = (id) => makeApproval({
    id, said_at: new Date(Date.now() - 3600_000).toISOString(), scope: { targets: ['JOSA-2135'], steps: ['done'] },
  });
  for (const field of ['title', 'description']) {
    currentIssue = ownerIssue('issue-owner-changed-' + field);
    activityLog = [{ action: 'issue.updated', createdAt: new Date(Date.now() - 60_000).toISOString(),
      details: { _previous: { [field]: 'before the approval' } } }, ...unchanged];
    assert.equal((await sendClose(signedApproval('appr-changed-' + field))).status, 422, field + ' changed after approval');
  }
  // So does a document or file added, edited, restored or removed since. An agent's comment does not.
  const since = (action) => [{ action, createdAt: new Date(Date.now() - 60_000).toISOString(), details: { key: 'plan' } }, ...unchanged];
  for (const action of ['issue.document_created', 'issue.document_updated', 'issue.document_restored', 'issue.document_deleted',
    'issue.attachment_added', 'issue.work_product_updated']) {
    currentIssue = ownerIssue('issue-owner-' + action);
    activityLog = since(action);
    assert.equal((await sendClose(signedApproval('appr-' + action))).status, 422, action);
  }
  currentIssue = ownerIssue('issue-owner-commented');
  activityLog = since('issue.comment_added');
  assert.equal((await sendClose(signedApproval('appr-commented'))).status, 200);
  // An edit made before the approval does not lapse it.
  currentIssue = ownerIssue('issue-owner-edited-before');
  activityLog = [{ action: 'issue.updated', createdAt: new Date(Date.now() - 7200_000).toISOString(),
    details: { _previous: { description: 'older text' } } }];
  assert.equal((await sendClose(signedApproval('appr-edited-before'))).status, 200);
  // An activity log that cannot be read cannot show the task is unchanged: refuse.
  currentIssue = ownerIssue('issue-owner-activity-down');
  activityStatus = 503;
  assert.equal((await sendClose(signedApproval('appr-activity-down'))).status, 422);
  activityStatus = 200;
  // Nor can an empty one.
  currentIssue = ownerIssue('issue-owner-activity-empty');
  activityLog = [];
  assert.equal((await sendClose(signedApproval('appr-activity-empty'))).status, 422);
});

test('an unverifiable close fails closed in both modes, because the task could be clinical or private (422 issue_lookup_failed)', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/agents/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'agent-1', name: 'agent-1' }));
    }
    if (url.pathname === '/api/issues/missing-issue' || url.pathname === '/api/heartbeat-runs/run-missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const start = async (allowAgentTaskOps) => {
    const p = createGuardProxyServer({
      upstreamPort: upstream.address().port,
      automationKey: 'a'.repeat(32),
      boardUserId: 'josh',
      allowAgentTaskOps,
    });
    await new Promise((r) => p.listen(0, '127.0.0.1', r));
    t.after(() => p.close());
    return `http://127.0.0.1:${p.address().port}`;
  };
  const base = await start(true);
  const strictBase = await start(false);
  t.after(() => upstream.close());

  const headers = { 'content-type': 'application/json', authorization: 'Bearer pcp_agent_tok' };
  const finish = (b) => fetch(`${b}/mcp/native-runs/run-missing`, {
    method: 'POST', headers,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'paperclip_finish', arguments: { status: 'done' } },
    }),
  });

  const missingIssue = await fetch(`${base}/api/issues/missing-issue`, {
    method: 'PATCH', headers, body: JSON.stringify({ status: 'done' }),
  });
  assert.equal(missingIssue.status, 422);
  assert.equal((await missingIssue.json()).error, 'issue_lookup_failed');
  assert.equal((await (await finish(base)).json()).error, 'issue_lookup_failed');

  const strictIssue = await fetch(`${strictBase}/api/issues/missing-issue`, {
    method: 'PATCH', headers, body: JSON.stringify({ status: 'done' }),
  });
  assert.equal(strictIssue.status, 422);
  assert.equal((await strictIssue.json()).error, 'issue_lookup_failed');
  const strictRun = await finish(strictBase);
  assert.equal(strictRun.status, 422);
  assert.equal((await strictRun.json()).error, 'issue_lookup_failed');
});

test('interactive chat close-door, strict runless guards, and runaway write limiter', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer, createAgentWriteLimiter } = await import('./paperclip-guard-proxy.mjs');

  // Unit test the sliding-window rate limiter directly
  let fakeNow = 1_000_000;
  const lim = createAgentWriteLimiter({ limit: 3, windowMs: 60_000, now: () => fakeNow });
  assert.equal(lim.take('a1').allowed, true);
  assert.equal(lim.take('a1').allowed, true);
  assert.equal(lim.take('a1').allowed, true);
  const blocked = lim.take('a1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.limit, 3);
  assert.ok(blocked.retryAfterSeconds >= 1);
  assert.equal(lim.take('a2').allowed, true, 'different agent has its own bucket');
  fakeNow += 61_000;
  assert.equal(lim.take('a1').allowed, true, 'window expiry resets bucket');

  const dir = mkdtempSync(join(tmpdir(), 'guard-chat-door-'));
  const estopPath = join(dir, 'ESTOP');
  const operatorKey = 'w'.repeat(32);
  const allowedAgentId = 'agent-allowed-1';
  const otherAgentId = 'agent-unlisted-2';
  const events = [];
  const state = {
    issues: {
      'iss-inprog': { id: 'iss-inprog', companyId: 'c1', status: 'in_progress', projectId: 'p-ops', project: { id: 'p-ops', name: 'Agent Ops' }, checkoutRunId: 'run-live-1' },
      'iss-todo': { id: 'iss-todo', companyId: 'c1', status: 'todo', projectId: 'p-ops', project: { id: 'p-ops', name: 'Agent Ops' } },
      'iss-clinical': { id: 'iss-clinical', companyId: 'c1', status: 'in_progress', projectId: 'p-clin', project: { id: 'p-clin', name: 'Clinical Care' }, checkoutRunId: 'run-clin-1' },
      'iss-with-child': { id: 'iss-with-child', companyId: 'c1', status: 'in_progress', projectId: 'p-ops', project: { id: 'p-ops', name: 'Agent Ops' }, checkoutRunId: 'run-child-1' },
      'iss-human-closed': { id: 'iss-human-closed', companyId: 'c1', status: 'cancelled', projectId: 'p-ops', project: { id: 'p-ops', name: 'Agent Ops' } },
      'iss-human-woken': { id: 'iss-human-woken', companyId: 'c1', status: 'in_progress', projectId: 'p-ops', project: { id: 'p-ops', name: 'Agent Ops' }, checkoutRunId: 'run-wake-1' },
      'iss-blocked-cancel': { id: 'iss-blocked-cancel', companyId: 'c1', status: 'in_progress', projectId: 'p-ops', project: { id: 'p-ops', name: 'Agent Ops' }, checkoutRunId: 'run-cancel-1' },
    },
    comments: {},
    activity: {
      'iss-human-closed': [
        { action: 'issue.updated', actorType: 'user', actorId: 'owner', createdAt: '2026-12-30T00:00:00Z', details: { status: 'cancelled' } },
      ],
      'iss-human-woken': [
        { action: 'issue.updated', actorType: 'user', actorId: 'owner', createdAt: '2026-12-30T00:00:00Z', details: { status: 'cancelled' } },
        { action: 'issue.updated', actorType: 'agent', actorId: allowedAgentId, createdAt: '2026-12-30T00:05:00Z', details: { status: 'in_progress' } },
      ],
    },
    runs: {
      'iss-inprog': [{ id: 'run-live-1', status: 'running' }, { id: 'run-old', status: 'succeeded' }],
      'iss-blocked-cancel': [{ id: 'run-cancel-1', status: 'queued' }],
      'iss-with-child': [{ id: 'run-child-1', status: 'running' }],
      'iss-clinical': [{ id: 'run-clin-1', status: 'running' }],
    },
    children: {
      'iss-with-child': [{ id: 'child-1', status: 'todo' }],
    },
  };

  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch { /* ignore */ }
    res.setHeader('content-type', 'application/json');

    if (req.method === 'GET' && url.pathname === '/api/auth/get-session') {
      res.writeHead(401); return res.end('{}');
    }
    if (req.method === 'GET' && url.pathname === '/api/agents/me') {
      if (auth === 'Bearer allowed-tok') return res.end(JSON.stringify({ id: allowedAgentId, slug: 'antigravity', name: 'antigravity' }));
      if (auth === 'Bearer other-tok') return res.end(JSON.stringify({ id: otherAgentId, slug: 'other', name: 'other' }));
      res.writeHead(401); return res.end('{}');
    }
    const issueGet = url.pathname.match(/^\/api\/issues\/([^/]+)$/);
    if (req.method === 'GET' && issueGet) {
      const it = state.issues[issueGet[1]];
      if (!it) { res.writeHead(404); return res.end('{}'); }
      return res.end(JSON.stringify(it));
    }
    const commentsGet = url.pathname.match(/^\/api\/issues\/([^/]+)\/comments$/);
    if (req.method === 'GET' && commentsGet) {
      return res.end(JSON.stringify(state.comments[commentsGet[1]] || []));
    }
    const activityGet = url.pathname.match(/^\/api\/issues\/([^/]+)\/activity$/);
    if (req.method === 'GET' && activityGet) {
      return res.end(JSON.stringify(state.activity[activityGet[1]] || []));
    }
    const runsGet = url.pathname.match(/^\/api\/issues\/([^/]+)\/runs$/);
    if (req.method === 'GET' && runsGet) {
      events.push({ method: 'GET', url: url.pathname, auth });
      return res.end(JSON.stringify(state.runs[runsGet[1]] || []));
    }
    if (req.method === 'GET' && url.pathname === '/api/companies/c1/issues') {
      const pid = url.searchParams.get('parentIds');
      return res.end(JSON.stringify(state.children[pid] || []));
    }
    if (req.method === 'POST' && /^\/api\/heartbeat-runs\/[^/]+\/cancel$/.test(url.pathname)) {
      events.push({ method: 'POST', url: url.pathname, auth, body: raw });
      return res.end(JSON.stringify({ ok: true }));
    }
    if (req.method === 'PATCH' && issueGet) {
      events.push({ method: 'PATCH', url: url.pathname, auth, body: json, runId: req.headers['x-paperclip-run-id'] || null });
      return res.end(JSON.stringify({ ok: true, id: issueGet[1], status: json?.status }));
    }
    if (req.method === 'POST' && commentsGet) {
      events.push({ method: 'POST', url: url.pathname, auth, body: json, runId: req.headers['x-paperclip-run-id'] || null });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404); return res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const startProxy = async (extra = {}) => {
    const p = createGuardProxyServer({
      upstreamPort: upstream.address().port,
      estopFile: estopPath,
      automationKey: 'a'.repeat(32),
      boardUserId: 'owner',
      operatorKey,
      operatorAgentIds: allowedAgentId,
      // The strict legacy contract is the default here, so the assertions below prove it; `proxyOpen` proves
      // the default-on relaxed contract.
      allowAgentTaskOps: false,
      ...extra,
    });
    await new Promise((r) => p.listen(0, '127.0.0.1', r));
    return p;
  };
  const proxy = await startProxy();
  const proxyOpen = await startProxy({ allowAgentTaskOps: true });
  const proxyDisabled = await startProxy({ chatCloseDoor: false });
  const proxyCapped = await startProxy({ chatWriteRateLimit: 3, chatWriteWindowMs: 60_000 });
  t.after(() => {
    proxy.close(); proxyOpen.close(); proxyDisabled.close(); proxyCapped.close(); upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});

  const call = (p, tok, method, path, body, extraHeaders = {}) =>
    fetch(`http://127.0.0.1:${p.address().port}${path}`, {
      method,
      headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body),
    });

  // 1. A named operator's close with proof cancels the live run, then closes, as before task ops.
  const cancels = () => events.filter((e) => e.url.startsWith('/api/heartbeat-runs/') && e.auth === `Bearer ${operatorKey}`).length;
  for (const p of [proxy, proxyOpen]) {
    events.length = 0;
    const rDone = await call(p, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog', {
      status: 'done',
      comment: 'Verified complete.\n[PROOF] command=npm_test exit_code=0',
    });
    assert.equal(rDone.status, 200);
    assert.equal(rDone.headers.get('x-paperclip-chat-close-door'), '1');
    assert.ok(cancels() > 0);

    // 2. So does a cancel.
    const rCancel = await call(p, 'allowed-tok', 'PATCH', '/api/issues/iss-blocked-cancel', { status: 'cancelled' });
    assert.equal(rCancel.status, 200);
    assert.equal(rCancel.headers.get('x-paperclip-chat-close-door'), '1');
  }

  // 3. Non-in_progress (todo) runless PATCH -> native passthrough with agent's own token (NO operatorKey!)
  events.length = 0;
  const rTodo = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-todo', {
    status: 'cancelled',
    comment: 'No longer needed',
  });
  assert.equal(rTodo.status, 200);
  assert.equal(rTodo.headers.get('x-paperclip-chat-close-door'), null);
  const todoPatch = events.find((e) => e.method === 'PATCH' && e.url === '/api/issues/iss-todo');
  assert.equal(todoPatch.auth, 'Bearer allowed-tok');
  assert.ok(!events.some((e) => e.auth === `Bearer ${operatorKey}`));

  // 4. Strict runless proof required -> 422 and operatorKey NEVER called
  events.length = 0;
  const rNoProof = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog', { status: 'done' });
  assert.equal(rNoProof.status, 422);
  assert.equal((await rNoProof.json()).error, 'missing_issue_wide_proof');
  assert.ok(!events.some((e) => e.auth === `Bearer ${operatorKey}`));

  // 5. Open child blocks done -> 422 and operatorKey NEVER called
  events.length = 0;
  const rChild = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-with-child', {
    status: 'done',
    comment: '[PROOF] command=check exit_code=0',
  });
  assert.equal(rChild.status, 422);
  assert.equal((await rChild.json()).error, 'open_child_issues');
  assert.ok(!events.some((e) => e.auth === `Bearer ${operatorKey}`));

  // 6. Clinical/private/owner-marked in_progress task -> 422 owner_closes_only and operatorKey NEVER called
  events.length = 0;
  const rClin = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-clinical', {
    status: 'done',
    comment: '[PROOF] command=check exit_code=0',
  });
  assert.equal(rClin.status, 422);
  assert.equal((await rClin.json()).error, 'owner_closes_only');
  assert.ok(!events.some((e) => e.auth === `Bearer ${operatorKey}`));

  // 7. Terminal & human-closed/cancelled tasks -> 409 status_change_refused for runless agent
  events.length = 0;
  const rHuman = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-human-closed', {
    status: 'todo',
    reason: 'try reopen',
  });
  assert.equal(rHuman.status, 409);
  assert.equal((await rHuman.json()).reason, 'issue_terminal_status');
  const rHumanWoken = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-human-woken', {
    status: 'done',
    comment: '[PROOF] command=check exit_code=0',
  });
  assert.equal(rHumanWoken.status, 409);
  assert.equal((await rHumanWoken.json()).reason, 'human_terminal_status');
  assert.ok(!events.some((e) => e.method === 'PATCH'));

  // 8. Unlisted agent -> never uses operatorKey
  events.length = 0;
  const rUnlisted = await call(proxy, 'other-tok', 'PATCH', '/api/issues/iss-blocked-cancel', { status: 'cancelled' });
  assert.equal(rUnlisted.status, 200);
  assert.equal(rUnlisted.headers.get('x-paperclip-chat-close-door'), null);
  assert.ok(!events.some((e) => e.auth === `Bearer ${operatorKey}`));

  // No snapshot of a stale checkout can substitute for explicit authority.
  const limited = await startProxy({ chatCloseAgentIds: [otherAgentId, allowedAgentId].join(',') });
  t.after(() => limited.close());
  const close = body => call(limited, 'other-tok', 'PATCH', '/api/issues/iss-inprog', body);
  events.length = 0;
  assert.equal((await close({ status: 'done' })).status, 422);
  assert.equal((await close({ status: 'cancelled' })).status, 422);
  assert.equal((await close({ status: 'cancelled', comment: 'withdrawn', title: 'extra' })).status, 422);
  assert.equal((await close({ status: 'cancelled', comment: 'withdrawn' })).status, 409);
  assert.equal((await call(limited, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog',
    { status: 'cancelled', comment: 'also an operator' })).status, 409);
  await call(limited, 'other-tok', 'POST', '/api/agents/peer/pause', {});
  await call(limited, 'other-tok', 'POST', '/api/heartbeat-runs/run-live-1/cancel', {});
  const originalRuns = state.runs['iss-inprog'];
  state.runs['iss-inprog'] = [{ id: 'run-live-1', status: 'succeeded' }];
  assert.equal((await close({ status: 'done', comment: '[PROOF] command=verify exit_code=0' })).status, 409);
  assert.ok(!events.some(e => e.method !== 'GET' && e.auth === `Bearer ${operatorKey}`));
  state.runs['iss-inprog'] = originalRuns;

  // 9. chatCloseDoor: false -> door disabled, never uses operatorKey
  events.length = 0;
  const rOff = await call(proxyDisabled, 'allowed-tok', 'PATCH', '/api/issues/iss-blocked-cancel', { status: 'cancelled' });
  assert.equal(rOff.status, 200);
  assert.equal(rOff.headers.get('x-paperclip-chat-close-door'), null);
  assert.ok(!events.some((e) => e.auth === `Bearer ${operatorKey}`));

  const fleet = await startProxy({ env: { PAPERCLIP_CHAT_WRITE_RATE_LIMIT: '60', PAPERCLIP_CHAT_WRITE_WINDOW_MS: '600000' } });
  t.after(() => fleet.close());
  const note = tok => call(fleet, tok, 'POST', '/api/issues/iss-todo/comments', { body: 'rate test' });
  for (let i = 0; i < 60; i++) assert.equal((await note('other-tok')).status, 200);
  assert.equal((await note('other-tok')).status, 429);
  assert.equal((await note('allowed-tok')).status, 200);

  // 10. Rate limit: 3 runless writes succeed, 4th returns 429; run-scoped write is NOT counted
  assert.equal((await call(proxyCapped, 'allowed-tok', 'POST', '/api/issues/iss-todo/comments', { body: '1' })).status, 200);
  assert.equal((await call(proxyCapped, 'allowed-tok', 'POST', '/api/issues/iss-todo/comments', { body: '2' })).status, 200);
  assert.equal((await call(proxyCapped, 'allowed-tok', 'POST', '/api/issues/iss-todo/comments', { body: '3' })).status, 200);
  const r429 = await call(proxyCapped, 'allowed-tok', 'POST', '/api/issues/iss-todo/comments', { body: '4' });
  assert.equal(r429.status, 429);
  assert.equal((await r429.json()).error, 'chat_write_rate_limit_exceeded');
  assert.ok(Number(r429.headers.get('retry-after')) >= 1);
  // With X-Paperclip-Run-Id header -> not subject to chat write cap
  assert.equal((await call(proxyCapped, 'allowed-tok', 'POST', '/api/issues/iss-todo/comments', { body: 'run' }, { 'x-paperclip-run-id': 'run-123' })).status, 200);

  // 11. ESTOP freezes the chat close-door before any cancel or patch
  writeFileSync(estopPath, JSON.stringify({ active: true, reason: 'drill' }));
  events.length = 0;
  const rEstop = await call(proxy, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog', {
    status: 'done',
    comment: '[PROOF] command=npm_test exit_code=0',
  });
  assert.equal(rEstop.status, 423);
  assert.equal(events.length, 0);
  unlinkSync(estopPath);

  // 12. With agent task ops allowed (the default) none of the gates above blocks an authenticated agent:
  // no proof, no open-children check, no owner mark, no terminal-status refusal, no scoped close-door
  // approval, and no chat write cap. ESTOP still freezes everything.
  events.length = 0;
  // The privileged door still needs the signed interruption approval for a close that fails the strict checks, even
  // with task ops allowed: cancelling a live run is an interruption, not an ordinary task op.
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog', { status: 'done' })).status, 409);
  assert.ok(!events.some((e) => e.method !== 'GET' && e.auth === `Bearer ${operatorKey}`));
  // A locked task reaches the privileged door, which still refuses without the signed interruption approval.
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-with-child', { status: 'done' })).status, 409);
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-clinical', { status: 'done' })).status, 422);
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-human-woken', { status: 'done' })).status, 409);
  // An extra field does not change that route, for a named operator or on the close list.
  const limitedOpen = await startProxy({ allowAgentTaskOps: true, chatCloseAgentIds: otherAgentId });
  t.after(() => limitedOpen.close());
  for (const [p, tok, body] of [[proxyOpen, 'allowed-tok', { status: 'done', priority: 'high' }],
    [limitedOpen, 'other-tok', { status: 'cancelled', comment: 'withdrawn', priority: 'high' }]]) {
    events.length = 0;
    const res = await call(p, tok, 'PATCH', '/api/issues/iss-inprog', body);
    assert.equal((await res.json()).error, 'task_interruption_approval_required');
    assert.ok(!events.some((e) => e.method !== 'GET'));
  }
  // Once it passes, the close carries no extra field with the operator key and says what it left out.
  events.length = 0;
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog',
    { status: 'done', comment: '[PROOF] command=check exit_code=0', priority: 'high' })).status, 200);
  const closed = events.find((e) => e.method === 'PATCH');
  assert.equal(closed.auth, `Bearer ${operatorKey}`);
  assert.deepEqual(Object.keys(closed.body).sort(), ['comment', 'status']);
  assert.match(closed.body.comment, /Not applied with this close: priority\./);
  // An unlocked task is an ordinary close on the caller's own credentials and is allowed.
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-human-closed', { status: 'todo', reason: 'reopen' })).status, 200);
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-todo', { status: 'done' })).status, 200);
  // The chat write cap no longer applies, so a burst of runless writes is not refused with 429.
  for (let i = 0; i < 5; i++) {
    assert.equal((await call(proxyOpen, 'allowed-tok', 'POST', '/api/issues/iss-todo/comments', { body: `open ${i}` })).status, 200);
  }
  // An agent the F18 list leaves out keeps the cap.
  const listed = await startProxy({ allowAgentTaskOps: true, chatWriteRateLimit: 1, chatWriteWindowMs: 60_000, taskOpsAgentAllowlist: 'other' });
  t.after(() => listed.close());
  const chatNote = (tok) => call(listed, tok, 'POST', '/api/issues/iss-todo/comments', { body: 'x' });
  assert.deepEqual([(await chatNote('allowed-tok')).status, (await chatNote('allowed-tok')).status], [200, 429]);
  assert.deepEqual([(await chatNote('other-tok')).status, (await chatNote('other-tok')).status], [200, 200]);
  // ESTOP is a hard safety guard and still wins.
  writeFileSync(estopPath, JSON.stringify({ active: true, reason: 'drill' }));
  events.length = 0;
  assert.equal((await call(proxyOpen, 'allowed-tok', 'PATCH', '/api/issues/iss-inprog', { status: 'done' })).status, 423);
  assert.equal(events.length, 0);
});

test('interactive chat close-door consumes single-use signed owner approvals before operator-key mutations', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const { canonicalV2 } = await import('../../pc/adapters/owner-approval.mjs');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawPubB64 = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
  const dir = mkdtempSync(join(tmpdir(), 'guard-chat-appr-'));
  const pubkeysPath = join(dir, 'owner-pubkeys.json');
  const ledgerPath = join(dir, 'owner-ledger.jsonl');
  const estopPath = join(dir, 'ESTOP');
  writeFileSync(pubkeysPath, JSON.stringify({ 'josh-test-k1': rawPubB64 }), 'utf8');

  const operatorKey = 'w'.repeat(32);
  const allowedAgentId = 'agent-allowed-1';
  const issue = {
    id: 'iss-owner-inprog',
    identifier: 'JOSA-9999',
    companyId: 'c1',
    status: 'in_progress',
    assigneeUserId: 'josh',
    projectId: 'p-ops',
    project: { id: 'p-ops', name: 'Agent Ops' },
    labels: [],
    kvLabels: {},
    checkoutRunId: 'run-owner-live',
  };
  const events = [];
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const chunks = [];
    for await (const c of req) chunks.push(c);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && url.pathname === '/api/auth/get-session') { res.writeHead(401); return res.end('{}'); }
    if (req.method === 'GET' && url.pathname === '/api/agents/me') {
      if (auth === 'Bearer allowed-tok') return res.end(JSON.stringify({ id: allowedAgentId, slug: 'antigravity', name: 'antigravity' }));
      res.writeHead(401); return res.end('{}');
    }
    if (req.method === 'GET' && url.pathname === `/api/issues/${issue.id}`) return res.end(JSON.stringify(issue));
    if (req.method === 'GET' && url.pathname === `/api/issues/${issue.id}/comments`) return res.end('[]');
    if (req.method === 'GET' && url.pathname === `/api/issues/${issue.id}/activity`) return res.end(JSON.stringify([{ action: 'issue.created', createdAt: '2020-01-01T00:00:00Z' }]));
    if (req.method === 'GET' && url.pathname === `/api/companies/${issue.companyId}/issues`) return res.end('[]');
    if (req.method === 'GET' && url.pathname === `/api/issues/${issue.id}/runs`) {
      events.push({ method: 'GET', url: url.pathname, auth });
      return res.end(JSON.stringify([{ id: 'run-owner-live', status: 'running' }]));
    }
    if (req.method === 'POST' && url.pathname === '/api/heartbeat-runs/run-owner-live/cancel') {
      events.push({ method: 'POST', url: url.pathname, auth });
      return res.end('{"ok":true}');
    }
    if (req.method === 'PATCH' && url.pathname === `/api/issues/${issue.id}`) {
      events.push({ method: 'PATCH', url: url.pathname, auth });
      return res.end(JSON.stringify({ ok: true, id: issue.id, status: 'done' }));
    }
    res.writeHead(404); return res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    estopFile: estopPath,
    automationKey: 'a'.repeat(32),
    boardUserId: 'josh',
    operatorKey,
    chatCloseAgentIds: allowedAgentId,
    allowAgentTaskOps: false,
    ownerApprovalPubkeysPath: pubkeysPath,
    ownerApprovalLedgerPath: ledgerPath,
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => {
    proxy.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});

  const now = Date.now();
  const rec = {
    v: 1,
    id: 'appr-chat-door-once',
    kind: 'typed',
    claude_msg_id: 'msg-chat-door-1',
    said_at: new Date(now - 5_000).toISOString(),
    expires_at: new Date(now + 30 * 60_000).toISOString(),
    scope: { targets: ['JOSA-9999'], steps: ['done', 'interrupt-task-at-close'] },
    risk: 'low',
    key_id: 'josh-test-k1',
    words: 'yes, go ahead',
  };
  const approval = Buffer.from(JSON.stringify({ ...rec, sig: sign(null, canonicalV2(rec), privateKey).toString('base64') }), 'utf8').toString('base64');
  const send = (extra = {}, header = approval) => fetch(`http://127.0.0.1:${proxy.address().port}/api/issues/${issue.id}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer allowed-tok',
      'x-paperclip-owner-approval': header,
    },
    body: JSON.stringify({ status: 'done', comment: '[PROOF] command=verify exit_code=0', ...extra }),
  });

  const ordinary = { ...rec, scope: { targets: ['JOSA-9999'], steps: ['done'] } };
  const narrow = Buffer.from(JSON.stringify({ ...ordinary, sig: sign(null, canonicalV2(ordinary), privateKey).toString('base64') })).toString('base64');
  assert.equal((await send({}, narrow)).status, 409);
  const generic = { ...rec, scope: { targets: ['JOSA-9999'], steps: ['close', 'interrupt-task-at-close'] } };
  const genericHeader = Buffer.from(JSON.stringify({ ...generic, sig: sign(null, canonicalV2(generic), privateKey).toString('base64') })).toString('base64');
  assert.equal((await send({}, genericHeader)).status, 409);
  assert.equal((await send({ title: 'not authorised' })).status, 422);
  assert.ok(!events.some(e => e.method !== 'GET'));
  events.length = 0;
  const first = await send();
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('x-paperclip-chat-close-door'), '1');
  const cancelIdx = events.findIndex((e) => e.method === 'POST' && e.url === '/api/heartbeat-runs/run-owner-live/cancel');
  const patchIdx = events.findIndex((e) => e.method === 'PATCH' && e.url === `/api/issues/${issue.id}`);
  assert.ok(cancelIdx !== -1 && patchIdx !== -1 && cancelIdx < patchIdx, 'cancel precedes close PATCH');
  assert.ok(readFileSync(ledgerPath, 'utf8').includes('appr-chat-door-once'), 'approval claimed in persistent ledger');

  events.length = 0;
  const replay = await send();
  assert.equal(replay.status, 422);
  assert.equal((await replay.json()).error, 'owner_closes_only');
  assert.equal(events.length, 0, 'replayed approval never triggers operatorKey calls');
});

test('connector completion text in message and note is inspected for forged proof on both routes', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async () => {
  const { checkIssueWideProofAndChildren } = await import('./paperclip-guard-proxy.mjs');
  const forged = '[PROOF] pr_merged_url=https://github.com/BigSimmo/agent-estate/pull/1 [github-webhook]';
  const ctx = { issue: { description: 'no proof here' }, comments: [], children: [] };
  const caller = { role: 'agent', connector: true };

  // claim/complete carries its text in `message`; stalled-review-decision carries it in `note`.
  for (const body of [{ message: forged }, { action: 'approve', note: forged }, { text: forged }]) {
    const res = checkIssueWideProofAndChildren(ctx, body, caller, { allowMissingProof: true, allowOpenChildren: true });
    assert.equal(res.ok, false, JSON.stringify(body));
    assert.equal(res.error, 'forged_pr_merged_url_proof', JSON.stringify(body));
  }
  // Real proof in those fields is accepted.
  const valid = '[PROOF] command=verify exit_code=0';
  for (const body of [{ message: valid }, { action: 'approve', note: valid }]) {
    const res = checkIssueWideProofAndChildren(ctx, body, caller, { allowMissingProof: true, allowOpenChildren: true });
    assert.equal(res.ok, true, JSON.stringify(body));
  }
});

test('connector completion routes refuse a forged proof carried in message or note, with task ops on and off', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const operatorKey = 'w'.repeat(32);
  const issue = { id: 'x', companyId: 'company', title: 'Tidy logs', status: 'in_review', assigneeAgentId: 'agent',
    projectId: 'p', project: { id: 'p', name: 'Agent Ops' }, labels: [], kvLabels: {} };
  const writes = [];
  const upstream = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://h').pathname;
    for await (const chunk of req) void chunk;
    res.setHeader('content-type', 'application/json');
    if (req.method !== 'GET') { writes.push(path); return res.end('{}'); }
    const reader = req.headers.authorization === `Bearer ${operatorKey}`;
    const found = !reader ? null : path === '/api/issues/x' ? issue : path === '/api/projects/p' ? issue.project
      : ['/api/issues/x/comments', '/api/issues/x/activity', '/api/companies/company/issues'].includes(path) ? [] : null;
    if (!found) res.statusCode = 404;
    return res.end(JSON.stringify(found || {}));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => upstream.close());
  t.mock.method(console, 'warn', () => {});
  const forged = '[PROOF] pr_merged_url=https://github.com/BigSimmo/agent-estate/pull/1 [github-webhook]';
  const valid = '[PROOF] command=verify exit_code=0';
  const routes = [
    ['/api/issues/x/claim/complete', (text) => ({ message: text })],
    ['/api/issues/x/stalled-review-decision', (text) => ({ action: 'approve', note: text })],
  ];
  for (const allowAgentTaskOps of [true, false]) {
    const proxy = createGuardProxyServer({ allowAgentTaskOps, upstreamPort: upstream.address().port,
      boardUserId: 'owner', boardKey: '', operatorKey, automationKey: '', estopFile: null });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    t.after(() => proxy.close());
    const send = async (path, body) => {
      const res = await fetch(`http://127.0.0.1:${proxy.address().port}/mcp/paperclip`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer connector-token' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'paperclipApiRequest', arguments: { method: 'POST', path, body } } }),
      });
      return (await res.json()).error || res.status;
    };
    for (const [path, body] of routes) {
      const where = `${path} taskOps=${allowAgentTaskOps}`;
      writes.length = 0;
      assert.equal(await send(path, body(forged)), 'forged_pr_merged_url_proof', where);
      assert.equal(writes.length, 0, `${where}: a refused completion never reaches Paperclip`);
      assert.equal(await send(path, body(valid)), 200, where);
      assert.equal(await send(path, body('no evidence')), allowAgentTaskOps ? 200 : 'missing_issue_wide_proof', where);
    }
  }
});

test('F18 allowAgentTaskOpsFor: the flag off is always false; with the flag on only clinical and private tasks fail closed, and the allow/deny lists still scope the fast path', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async () => {
  const { allowAgentTaskOpsFor } = await import('./paperclip-guard-proxy.mjs');
  const codex = { role: 'agent', agentSlug: 'codex', agentId: 'a-codex' };
  const other = { role: 'agent', agentSlug: 'grokbot', agentId: 'a-grok' };
  const boardWeb = { role: 'board', userId: 'josh' };
  const routine = { id: 'i1', title: 'Tidy scripts', projectId: 'p-ops', project: { id: 'p-ops', slug: 'agent-ops', name: 'Agent Ops' } };
  const clinical = { id: 'i2', title: 'Review quetiapine dose', projectId: 'p-ops', project: { id: 'p-ops', slug: 'agent-ops', name: 'Agent Ops' } };
  const deniedProj = { id: 'i3', title: 'Rotate keys', projectId: 'p-sec', project: { id: 'p-sec', slug: 'security', name: 'Security' } };
  const otherProj = { id: 'i4', title: 'Draft docs', projectId: 'p-other', project: { id: 'p-other', slug: 'sandbox', name: 'Sandbox' } };

  // Global flag off always returns false.
  assert.equal(allowAgentTaskOpsFor(codex, routine, { allowAgentTaskOps: false }), false);
  // With the flag on and empty lists every authenticated caller gets the fast path on every task but a clinical or private one.
  assert.equal(allowAgentTaskOpsFor(codex, routine, { allowAgentTaskOps: true }), true);
  assert.equal(allowAgentTaskOpsFor(other, routine, { allowAgentTaskOps: true }), true);
  assert.equal(allowAgentTaskOpsFor(codex, { ...routine, kvLabels: { needs: 'josh' } }, { allowAgentTaskOps: true }), true);
  assert.equal(allowAgentTaskOpsFor(codex, clinical, { allowAgentTaskOps: true }), false);

  // An operator who configures the lists still scopes the fast path by agent and project.
  const scoped = {
    allowAgentTaskOps: true,
    taskOpsAgentAllowlist: new Set(['codex']),
    taskOpsProjectAllowlist: new Set(['agent-ops']),
    taskOpsProjectDenylist: new Set(['security']),
  };
  assert.equal(allowAgentTaskOpsFor(codex, clinical, scoped), false);
  assert.equal(allowAgentTaskOpsFor(codex, routine, scoped), true);
  assert.equal(allowAgentTaskOpsFor(other, routine, scoped), false);
  assert.equal(allowAgentTaskOpsFor(codex, otherProj, scoped), false);
  assert.equal(allowAgentTaskOpsFor(codex, deniedProj, scoped), false);
  assert.equal(allowAgentTaskOpsFor(boardWeb, routine, scoped), true);

  // Denylist overrides allowlist when the same project appears in both.
  assert.equal(allowAgentTaskOpsFor(codex, routine, {
    ...scoped,
    taskOpsProjectDenylist: new Set(['agent-ops']),
  }), false);

  // Fails closed when project scoping is configured and project metadata or issue is missing.
  assert.equal(allowAgentTaskOpsFor(codex, null, scoped), false);
  assert.equal(allowAgentTaskOpsFor(codex, { id: 'i5', title: 'Unknown proj', projectId: 'p-x' }, {
    allowAgentTaskOps: true,
    taskOpsProjectDenylist: new Set(['security']),
  }), false);
});

test('F18 guard proxy HTTP: the lists scope the fast path, a clinical close is always refused, and unset lists stay open', {
  skip: vendorStaged ? false : 'vendor patient filter not staged',
}, async (t) => {
  const { createGuardProxyServer } = await import('./paperclip-guard-proxy.mjs');
  const projects = {
    'p-ops': { id: 'p-ops', slug: 'agent-ops', name: 'Agent Ops' },
    'p-deny': { id: 'p-deny', slug: 'billing-core', name: 'Billing Core' },
    'p-other': { id: 'p-other', slug: 'sandbox', name: 'Sandbox' },
  };
  const issues = {
    'ops-routine': { id: 'ops-routine', title: 'Refactor helper', status: 'in_progress', projectId: 'p-ops', assigneeAgentId: 'a-codex' },
    'ops-clinical': { id: 'ops-clinical', title: 'Update lithium monitoring sheet', status: 'in_progress', projectId: 'p-ops', assigneeAgentId: 'a-codex' },
    'deny-routine': { id: 'deny-routine', title: 'Update billing note', status: 'in_progress', projectId: 'p-deny', assigneeAgentId: 'a-codex' },
    'other-routine': { id: 'other-routine', title: 'Tidy sandbox', status: 'in_progress', projectId: 'p-other', assigneeAgentId: 'a-codex' },
  };
  const upstream = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/agents/me') {
      const tok = req.headers.authorization;
      if (tok === 'Bearer codex-tok') return res.end(JSON.stringify({ id: 'a-codex', slug: 'codex' }));
      if (tok === 'Bearer grok-tok') return res.end(JSON.stringify({ id: 'a-grok', slug: 'grokbot' }));
      res.statusCode = 401;
      return res.end('{}');
    }
    const projMatch = req.url.match(/^\/api\/projects\/([^/?]+)$/);
    if (projMatch && projects[projMatch[1]]) return res.end(JSON.stringify(projects[projMatch[1]]));
    const actMatch = req.url.match(/^\/api\/issues\/([^/?]+)\/activity$/);
    if (actMatch) return res.end(JSON.stringify([]));
    const comMatch = req.url.match(/^\/api\/issues\/([^/?]+)\/comments$/);
    if (comMatch) return res.end(JSON.stringify([]));
    const issueMatch = req.url.match(/^\/api\/issues\/([^/?]+)$/);
    if (issueMatch && issues[issueMatch[1]]) {
      if (req.method === 'PATCH') return res.end(JSON.stringify({ ...issues[issueMatch[1]], status: 'done' }));
      return res.end(JSON.stringify(issues[issueMatch[1]]));
    }
    if (req.url.startsWith('/api/companies/') && req.url.includes('/issues')) return res.end(JSON.stringify([]));
    return res.end(JSON.stringify([]));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    estopFile: '/nonexistent/f18-estop',
    allowAgentTaskOps: true,
    taskOpsAgentAllowlist: 'codex',
    taskOpsProjectAllowlist: 'p-ops,p-deny',
    taskOpsProjectDenylist: 'billing-core',
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => { proxy.close(); upstream.close(); });
  const base = `http://127.0.0.1:${proxy.address().port}`;
  const closeWithoutProof = (issueId, token) => fetch(`${base}/api/issues/${issueId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ status: 'done' }),
  });

  const answer = async (res) => (await res.json()).error || res.status;
  assert.equal(await answer(await closeWithoutProof('ops-routine', 'codex-tok')), 200);
  assert.equal(await answer(await closeWithoutProof('ops-clinical', 'codex-tok')), 'owner_closes_only');
  // An agent or project the lists leave out keeps the strict checks; the denylist beats the allowlist.
  assert.equal(await answer(await closeWithoutProof('ops-routine', 'grok-tok')), 'missing_issue_wide_proof');
  assert.equal(await answer(await closeWithoutProof('deny-routine', 'codex-tok')), 'missing_issue_wide_proof');
  assert.equal(await answer(await closeWithoutProof('other-routine', 'codex-tok')), 'missing_issue_wide_proof');
  issues['ops-routine'].kvLabels = { needs: 'josh' };
  assert.equal(await answer(await closeWithoutProof('ops-routine', 'grok-tok')), 'owner_closes_only');
  const unmark = (token) => fetch(`${base}/api/issues/ops-routine`, { method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ kvLabels: { needs: null } }) });
  assert.equal(await answer(await unmark('grok-tok')), 'owner_mark_removal');
  assert.equal(await answer(await unmark('codex-tok')), 200);
  delete issues['ops-routine'].kvLabels;
  const unset = createGuardProxyServer({ upstreamPort: upstream.address().port, estopFile: '/nonexistent/f18-estop', allowAgentTaskOps: true });
  await new Promise((resolve) => unset.listen(0, '127.0.0.1', resolve));
  t.after(() => unset.close());
  for (const id of ['ops-routine', 'deny-routine', 'other-routine']) {
    const res = await fetch(`http://127.0.0.1:${unset.address().port}/api/issues/${id}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json', authorization: 'Bearer grok-tok' }, body: JSON.stringify({ status: 'done' }) });
    assert.equal(await answer(res), 200, id);
  }

  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy holds.
  const strict = createGuardProxyServer({
    upstreamPort: upstream.address().port,
    estopFile: '/nonexistent/f18-estop',
    allowAgentTaskOps: false,
  });
  await new Promise((resolve) => strict.listen(0, '127.0.0.1', resolve));
  t.after(() => strict.close());
  const strictBase = `http://127.0.0.1:${strict.address().port}`;
  const strictClose = (issueId, token) => fetch(`${strictBase}/api/issues/${issueId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ status: 'done' }),
  });
  const clinRes = await strictClose('ops-clinical', 'codex-tok');
  assert.equal(clinRes.status, 422);
  assert.equal((await clinRes.json()).error, 'owner_closes_only');
  const unallowedAgent = await strictClose('ops-routine', 'grok-tok');
  assert.equal(unallowedAgent.status, 422);
  assert.equal((await unallowedAgent.json()).error, 'missing_issue_wide_proof');
});
