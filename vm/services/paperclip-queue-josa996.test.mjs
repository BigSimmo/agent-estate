// JOSA-996 (b) and (c): cloud-to-cloud runs do not wait for the PC slots, and a long queue wait raises
// exactly one task and stops retrying.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLeaseSidecarServer } from './paperclip-lease-sidecar.mjs';

const SEATS = ['codex', 'claude-cli', 'hermes-cloud', 'openclaw-cloud'];
const keys = { 'pc-key': { ok: true, keyId: 'pc-1', agent: null, profile: 'pc' },
  'cloud-key': { ok: true, keyId: 'cloud-1', agent: null, profile: 'cloud' } };
const workerKeys = { hasKeys: () => true, match: (t) => keys[t] || { ok: false, reason: 'unknown_key' } };

async function harness(options, fn) {
  const runs = new Map(); // runId -> { slug, taskId }
  const posted = [];
  const paperclip = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = null;
    if (req.method === 'POST' && url.pathname.endsWith('/issues')) {
      let raw = ''; for await (const c of req) raw += c;
      posted.push(JSON.parse(raw));
      body = { id: `alert-${posted.length}` };
      res.writeHead(201, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(body));
    }
    if (url.pathname.endsWith('/agents')) body = SEATS.map((s) => ({ id: s, name: s, status: 'idle' }));
    const id = decodeURIComponent(url.pathname.split('/').pop());
    for (const [runId, { slug, taskId }] of runs) {
      if (url.pathname === `/api/heartbeat-runs/${encodeURIComponent(runId)}`) {
        body = { id: runId, agentId: slug, status: 'running', contextSnapshot: { issueId: taskId } };
      } else if (url.pathname.startsWith('/api/issues/') && id === taskId) {
        body = { id: taskId, identifier: taskId, projectId: `project-${taskId}`, status: 'in_progress',
          assigneeAgentId: slug, executionRunId: runId };
      }
    }
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((r) => paperclip.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'josa996-'));
  const clock = { now: 1_000_000 };
  const sidecar = createLeaseSidecarServer({
    host: '127.0.0.1', port: 0, workerKeys, verifyRunToken: async (t) => ({ agentId: t }),
    remoteRunsOnly: true, estopFile: '/nonexistent/josa996-ESTOP', stateFile: join(dir, 'leases.json'),
    paperclipPort: paperclip.address().port, companyId: 'co', nowFn: () => clock.now, ...options,
  });
  await new Promise((r) => sidecar.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${sidecar.address().port}`;
  const call = async (method, path, token, body) => {
    const res = await fetch(base + path, { method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const register = (slug, runId, taskId = `task-${runId}`) => {
    runs.set(runId, { slug, taskId });
    return call('POST', '/remote-runs', slug, { runId, env: { PAPERCLIP_TASK_ID: taskId } });
  };
  const poll = (token, lane = '') => call('GET', `/worker-leases/poll?wait=0&workerId=t${lane ? `&lane=${lane}` : ''}`, token);
  const status = (slug, runId) => call('GET', `/remote-runs/${runId}`, slug);
  try {
    await fn({ register, poll, status, clock, posted });
  } finally {
    await new Promise((r) => sidecar.close(r));
    await new Promise((r) => paperclip.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
}

test('dedicated PC slots never pick up either cloud seat, even when idle', async () => {
  await harness({}, async ({ register, poll }) => {
    await register('hermes-cloud', 'hc-idle');
    await register('openclaw-cloud', 'oc-idle');
    assert.equal((await poll('pc-key', 'pc')).json.lease, null);
    assert.equal((await poll('pc-key', 'cloud')).json.lease.agentSlug, 'hermes-cloud');
    assert.equal((await poll('pc-key', 'cloud')).json.lease.agentSlug, 'openclaw-cloud');
  });
});

test('(b) an OpenClaw Cloud run starts while all 4 PC slots are busy', async () => {
  await harness({ maxPcGlobalWip: 4 }, async ({ register, poll }) => {
    for (let i = 1; i <= 5; i++) assert.equal((await register('codex', `pc-${i}`)).status, 202);
    for (let i = 1; i <= 4; i++) assert.equal((await poll('pc-key')).json.lease.agentSlug, 'codex');
    assert.equal((await poll('pc-key')).json.lease, null, 'the fifth PC run waits for a PC slot');
    assert.equal((await register('openclaw-cloud', 'oc-1')).status, 202);
    // The cloud lane takes only cloud seats, so the queued codex run is not picked up there.
    const lane = await poll('pc-key', 'cloud');
    assert.equal(lane.json.lease.agentSlug, 'openclaw-cloud');
    assert.equal(lane.json.lease.kind, 'remote_run');
  });
});

test('the cloud lane never takes PC work, and has its own cap', async () => {
  await harness({ maxPcGlobalWip: 4, maxCloudLaneWip: 1 }, async ({ register, poll }) => {
    await register('codex', 'pc-only');
    assert.equal((await poll('pc-key', 'cloud')).json.lease, null);
    await register('hermes-cloud', 'h-1');
    await register('openclaw-cloud', 'oc-2');
    assert.ok((await poll('pc-key', 'cloud')).json.lease);
    assert.equal((await poll('pc-key', 'cloud')).json.lease, null, 'cloud lane cap of 1 holds the second');
    assert.equal((await poll('pc-key')).json.lease.agentSlug, 'codex', 'a cloud lease does not use a PC slot');
  });
});

test('with PCs no longer claiming cloud seats (after the JOSA-925 cutover) the lane stays empty', async () => {
  await harness({ pcClaimsCloudAgents: false }, async ({ register, poll }) => {
    await register('openclaw-cloud', 'oc-3');
    assert.equal((await poll('pc-key', 'cloud')).json.lease, null);
    assert.equal((await poll('cloud-key')).json.lease.agentSlug, 'openclaw-cloud');
  });
});

test('(c) a queue wait over 10 minutes raises exactly one task and stops retrying', async () => {
  await harness({}, async ({ register, poll, status, clock, posted }) => {
    // No worker serves codex here (only the cloud worker polls), so every attempt waits in the queue.
    let attempt = 0;
    let last;
    while (clock.now - 1_000_000 < 12 * 60_000) {
      const runId = `retry-${++attempt}`;
      const reg = await register('codex', runId, 'task-stuck');
      assert.ok([200, 202].includes(reg.status));
      clock.now += 121_000; // past the per-registration queue TTL
      await poll('cloud-key'); // any poll expires stale queued runs
      last = (await status('codex', runId)).json;
      if (last.reason === 'queue_wait_exceeded') break;
      assert.equal(last.reason, 'queue_unclaimed');
    }
    assert.equal(last.reason, 'queue_wait_exceeded');
    assert.equal(last.status, 'failed');
    await new Promise((r) => setTimeout(r, 50)); // the alert post is fire-and-forget
    assert.equal(posted.length, 1);
    assert.match(posted[0].title, /Run queue wait over 10 min: codex on task-stuck/);
    // Retries during the hold fail at once, without queueing and without a second task.
    for (let i = 0; i < 3; i++) {
      clock.now += 60_000;
      const reg = await register('codex', `after-${i}`, 'task-stuck');
      assert.equal(reg.status, 200);
      assert.equal((await status('codex', `after-${i}`)).json.reason, 'queue_wait_exceeded');
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(posted.length, 1);
    // Another task is unaffected.
    assert.equal((await register('codex', 'other', 'task-other')).status, 202);
  });
});

test('a granted lease clears the wait, so a later short wait raises nothing', async () => {
  await harness({ maxPcGlobalWip: 4 }, async ({ register, poll, status, clock, posted }) => {
    await register('codex', 'w-1', 'task-ok');
    clock.now += 100_000;
    assert.ok((await poll('pc-key')).json.lease); // granted after 100 s: the wait is cleared
    clock.now += 8 * 60_000;
    await register('codex', 'w-2', 'task-ok'); // waits (same project is still leased)
    clock.now += 121_000; // 11+ min since the first registration, but only 2 since this one
    await poll('cloud-key');
    assert.equal((await status('codex', 'w-2')).json.reason, 'queue_unclaimed');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(posted.length, 0);
  });
});
