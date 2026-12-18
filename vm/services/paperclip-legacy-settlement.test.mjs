import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PaperclipPcWorker } from '../../pc/worker/paperclip-pc-worker.mjs';
import { createLeaseSidecarServer } from './paperclip-lease-sidecar.mjs';

const issuePath = '/api/issues/fixture';
const baseIssue = { id: 'fixture', status: 'todo', assigneeAgentId: 'codex', checkedOutBy: null,
  checkoutRunId: null, executionRunId: null, executionLockedAt: null };
async function listen(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (server.listening) return stop(server); });
  return server.address().port;
}
function stop(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

async function fixture(t, reply, intercept, { persisted = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'legacy-settlement-'));
  const stateFile = join(root, 'state.json');
  const writes = [];
  let issue = baseIssue;
  let now = Date.now();
  const upstream = createServer(async (req, res) => {
    const json = (value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'GET') return json(req.url === issuePath ? issue :
      req.url === '/api/issues?status=todo%2Cin_review' ? [issue] : []);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    writes.push([req.method, req.url, body]);
    if (req.url === `${issuePath}/checkout`) {
      issue = { ...issue, status: 'in_progress', checkedOutBy: body.leaseId };
      return json({ issue });
    }
    const status = req.method === 'PATCH' ? body.status : issue.status;
    const next = { ...issue, status, checkedOutBy: null };
    const result = reply?.({ issue, next, path: req.url, body });
    if (result === 'lost') { issue = next; return res.destroy(); }
    if (result === 'echo') return json({ issue: next });
    if (result) return json(result.body, result.status);
    issue = next;
    return json({ issue });
  });
  const opts = { host: '127.0.0.1', port: 0, paperclipHost: '127.0.0.1',
    paperclipPort: await listen(t, upstream), workerToken: 'fixture-worker', automationKey: 'fixture-upstream',
    estopFile: join(root, 'ESTOP'), stateFile: persisted ? stateFile : null, remoteRunsOnly: false, nowFn: () => now, ttlMs: 60_000 };
  let server = createLeaseSidecarServer(opts);
  let base = `http://127.0.0.1:${await listen(t, server)}`;
  const headers = { authorization: 'Bearer fixture-worker', 'content-type': 'application/json' };
  const call = async (url, body) => {
    const res = await fetch(base + url, { headers, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json() };
  };
  const poll = () => call('/worker-leases/poll?wait=0');
  const { json: { lease } } = await poll();
  assert.equal(lease.kind, 'todo');
  const settlementCalls = [];
  const worker = new PaperclipPcWorker({ sidecarUrl: base, workerToken: 'fixture-worker', freezeDir: root,
    worktreeBase: join(root, 'work'), activeRunsDir: join(root, 'active'), cloudIntakePath: join(root, 'unused.mjs'), logFn: () => {},
    fetchFn: async (url, init) => {
      assert.ok(url.startsWith(base + '/'));
      const response = await fetch(url, init);
      if (url.endsWith('/heartbeat')) return response;
      settlementCalls.push(new URL(url).pathname);
      return intercept ? intercept(response, lease) : response;
    } });
  let runs = 0;
  const action = (name, body = {}) => call(`/worker-leases/${lease.leaseId}/${name}`, body);
  const run = (exitCode = 0) => worker.executeLease(lease, { runnerOverride: ({ worktreePath }) => {
    runs++;
    writeFileSync(join(worktreePath, 'evidence.txt'), 'synthetic');
    return { exitCode, stdout: 'synthetic' };
  } });
  return { lease, writes, action, call, poll, run, settlementCalls, runs: () => runs,
    restart: async () => {
      await stop(server);
      server = createLeaseSidecarServer(opts);
      base = `http://127.0.0.1:${await listen(t, server)}`;
    },
    markEligible: () => { issue = { ...issue, status: 'todo' }; },
    advance: () => { now += 60_001; }, state: () => JSON.parse(readFileSync(stateFile, 'utf8')) };
}

function preserved(result) {
  assert.equal(result.closed, false);
  assert.equal(result.pushed, false);
  assert.equal(result.worktreePreserved, true);
  assert.equal(readFileSync(join(result.worktreePath, 'evidence.txt'), 'utf8'), 'synthetic');
}

for (const exitCode of [0, 37]) {
  test(`legacy PC exit ${exitCode} hands back once without completing or re-claiming`, async (t) => {
    const f = await fixture(t);
    const result = await f.run(exitCode);
    assert.equal(result.status, 'handed_back');
    assert.equal(result.exitCode, exitCode);
    preserved(result);
    assert.deepEqual(f.settlementCalls, [`/worker-leases/${f.lease.leaseId}/release`]);
    assert.deepEqual(f.writes.map(([, path]) => path), [`${issuePath}/checkout`, `${issuePath}/release`]);
    assert.equal((await f.action('heartbeat')).status, 410);
    f.markEligible();
    assert.equal((await f.poll()).json.lease, null);
    assert.equal(f.runs(), 1);
  });
}

for (const [label, reply] of [
  ['refusal', () => ({ status: 403, body: { error: 'refused' } })],
  ['empty 200', () => ({ status: 200, body: {} })],
  ['unchanged issue', ({ issue }) => ({ status: 200, body: { issue } })],
  ['wrong issue', ({ next }) => ({ status: 200, body: { issue: { ...next, id: 'other' } } })],
  ['wrong status', ({ next }) => ({ status: 200, body: { issue: { ...next, status: 'done' } } })],
  ['response says unlocked but readback is unchanged', () => 'echo'],
  ['lost response after mutation', () => 'lost'],
]) {
  test(`legacy handback ${label} retains ownership and does not replay`, async (t) => {
    const f = await fixture(t, reply);
    const result = await f.run();
    assert.equal(result.status, 'completion_unresolved');
    preserved(result);
    assert.equal((await f.action('heartbeat')).status, 200);
    assert.equal(f.state().activeLeases[f.lease.leaseId].issueId, 'fixture');
    assert.equal((await f.action('release')).status, 409);
    f.advance();
    f.markEligible();
    await f.restart();
    assert.equal((await f.poll()).json.lease, null);
    assert.equal(f.writes.length, 2);
    assert.equal(f.runs(), 1);
  });
}

test('legacy PC rejects a successful release receipt for another disposition', async (t) => {
  const f = await fixture(t, null, async (response) => {
    const receipt = await response.json();
    return Response.json({ ...receipt, disposition: { ...receipt.disposition, issueId: 'other' } }, { status: response.status });
  });
  const result = await f.run();
  assert.equal(result.status, 'completion_unresolved');
  preserved(result);
  assert.equal((await f.action('heartbeat')).status, 410);
  assert.equal((await f.poll()).json.lease, null);
  assert.equal(f.writes.length, 2);
});

test('legacy PC does not unlock if the replay hold cannot survive a restart', async (t) => {
  const f = await fixture(t, null, null, { persisted: false });
  const result = await f.run();
  assert.equal(result.status, 'completion_unresolved');
  preserved(result);
  assert.equal((await f.action('heartbeat')).status, 200);
  assert.equal(f.writes.length, 1);
});

test('explicit admin release refuses empty/unchanged replies, revokes only on verified unlock', async (t) => {
  let mode = 'empty';
  const f = await fixture(t, ({ issue }) => mode === 'empty' ? { status: 200, body: {} }
    : mode === 'unchanged' ? { status: 200, body: { issue } } : null);
  const release = () => f.call('/admin/force-release', { leaseId: f.lease.leaseId });
  assert.equal((await release()).status, 502);
  assert.equal((await f.action('heartbeat')).status, 200);
  mode = 'unchanged';
  assert.equal((await release()).status, 502);
  assert.equal((await f.action('heartbeat')).status, 200);
  mode = 'confirmed';
  const result = await release();
  assert.equal(result.status, 200);
  assert.equal(result.json.revokedLeaseId, f.lease.leaseId);
  assert.deepEqual(result.json.disposition, { issueId: 'fixture', status: 'in_progress', unlocked: true });
  assert.equal((await f.action('heartbeat')).status, 409);
  f.markEligible();
  assert.equal((await f.poll()).json.lease, null);
  assert.equal(f.writes.length, 4);
});

test('legacy complete requires explicit status and verifies that exact disposition', async (t) => {
  const f = await fixture(t, ({ issue }) => ({ status: 200, body: { issue } }));
  assert.equal((await f.action('complete', { exitCode: 0 })).status, 400);
  assert.equal((await f.action('complete', { status: 'in_progress' })).status, 502);
  assert.equal(f.writes.length, 1, 'no PATCH for unchanged requested status');
  assert.equal((await f.action('complete', { status: 'done' })).status, 502);
  assert.equal((await f.action('heartbeat')).status, 200);
  const g = await fixture(t);
  const settled = await g.action('complete', { status: 'done' });
  assert.equal(settled.status, 200);
  assert.deepEqual(settled.json.disposition, { issueId: 'fixture', status: 'done', unlocked: true });
  assert.equal((await g.action('heartbeat')).status, 410);
});