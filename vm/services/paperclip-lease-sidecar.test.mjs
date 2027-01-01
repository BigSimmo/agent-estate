import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { CLOUD_RUN_AGENTS, CODER_RUN_AGENTS, createLeaseSidecarServer, LeaseStore, NO_PROJECT_BUCKET } from './paperclip-lease-sidecar.mjs';
import { WorkerKeyStore } from './paperclip-ops-common.mjs';
import { spawn } from 'node:child_process';

test('saved lease state never treats corrupt, incomplete or unknown state as an empty startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w5-saved-state-'));
  const file = join(dir, 'leases.json');
  try {
    const fresh = new LeaseStore(file);
    assert.equal(fresh.hadExistingState, false);
    fresh.persist();
    const valid = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(new LeaseStore(file).hadExistingState, true);
    const lease = { leaseId: 'a', issueId: 'i', agentId: 'agent', agentSlug: 'codex', kind: 'reconciled',
      status: 'in_progress', claimedAt: 1, lastHeartbeatAt: 1, expiresAt: 2, heartbeatIntervalMs: 1 };
    fresh.addLease(lease);
    assert.deepEqual(new LeaseStore(file).getLease('a'), lease);
    for (const bad of ['{', '[]', '{}', JSON.stringify({ ...valid, activeLeases: [] }),
      JSON.stringify({ ...valid, activeLeases: { a: { ...lease, expiresAt: null } } }),
      JSON.stringify({ ...valid, activeLeases: { b: lease } }),
      JSON.stringify({ ...valid, remoteRunLedger: 'unknown-format' }),
      JSON.stringify({ ...valid, consumedWakeups: { w: null } })]) {
      writeFileSync(file, bad);
      assert.throws(() => new LeaseStore(file), /saved lease state/);
      assert.equal(readFileSync(file, 'utf8'), bad);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('saved lease timelines preserve valid legacy and bounded remote leases without inventing deadlines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w5-lease-timeline-'));
  const file = join(dir, 'leases.json');
  let store, loaded, reloaded;
  try {
    store = new LeaseStore(file);
    const legacy = { leaseId: 'legacy', issueId: 'old-issue', agentId: 'agent', agentSlug: 'codex', kind: 'wakeup',
      status: 'in_progress', claimedAt: 10, lastHeartbeatAt: 15, expiresAt: 20, heartbeatIntervalMs: 5 };
    const remote = { ...legacy, leaseId: 'remote', issueId: 'new-issue', kind: 'remote_run', runId: 'run',
      deadlineAt: 50, timeoutMs: 40 };
    store.addLease(legacy);
    store.addLease(remote); // A bounded historical writer did not require workerProfile.
    loaded = new LeaseStore(file);
    assert.deepEqual(loaded.getLease('legacy'), legacy);
    assert.deepEqual(loaded.getLease('remote'), remote);
    assert.equal(loaded.getActiveLeases(50).length, 0);
    assert.equal(loaded.getLease('remote').runId, 'run'); // Loading does not discard expired records.
    assert.deepEqual(loaded.touchLease('remote', 100, 12), remote);
    assert.equal(loaded.touchLease('remote', 100, 49).expiresAt, 50);
    reloaded = new LeaseStore(file);
    assert.equal(reloaded.getLease('remote').lastHeartbeatAt, 49);

    for (const invalid of [{ ...remote, deadlineAt: undefined }, { ...remote, timeoutMs: undefined },
      { ...remote, deadlineAt: 51 }, { ...remote, expiresAt: 51 },
      { ...remote, lastHeartbeatAt: 9 }, { ...remote, lastHeartbeatAt: 21 }, { ...legacy, expiresAt: 9 }]) {
      const bytes = JSON.stringify({ activeLeases: { [invalid.leaseId]: invalid }, revokedLeases: {}, consumedWakeups: {} });
      writeFileSync(file, bytes);
      assert.throws(() => new LeaseStore(file), /refusing to start/);
      assert.equal(readFileSync(file, 'utf8'), bytes);
    }
  } finally {
    for (const leaseStore of [reloaded, loaded, store]) leaseStore?.runLedger?.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Run-token verifier stub: the token IS the agent slug, so a test registers a run for any seat.
const verifyRunToken = async (token) => ({ agentId: token });

const keys = {
  'cloud-key': { ok: true, keyId: 'cloud-1', agent: null, profile: 'cloud' },
  'coder-key': { ok: true, keyId: 'coder-1', agent: null, profile: 'coder' },
  'pc-key': { ok: true, keyId: 'pc-1', agent: null, profile: 'pc' },
  'agent-key': { ok: true, keyId: 'codex-1', agent: 'codex', profile: 'pc' },
};
const workerKeys = {
  hasKeys: () => true,
  match: (token) => keys[token] || { ok: false, reason: 'unknown_key' },
};

// Synthetic Paperclip: a queued run is admitted only after the sidecar proves the current assignment
// (JOSA-543), so each registered run gets a running heartbeat run and an in-progress issue it owns.
// Agent ids are the slugs, so the roster maps each id to itself.
const SEATS = ['codex', 'claude-cli', 'claude-desktop', 'hermes-cloud', 'openclaw-cloud', 'openclaw-local'];
const registeredRuns = new Map();
// Optional per-run project and repo for the fake issue reads (default: a project of its own, no repo).
const runProjects = new Map();
let agentsMeDelayMs = 0;
let boardDelayMs = 0;
const agentStatus = new Map();
const boardHits = { agents: 0, runs: 0 };
// Optional per-run issue activity for the fake board (ownsResult reads it once the run lock is released).
const issueActivity = new Map();
// Optional per-run overrides for the fake heartbeat-run reads (orphan settlement reads the board's outcome).
const boardRuns = new Map();

async function withFakePaperclip(fn, beforeIssueReply) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = null;
    if (boardDelayMs && req.method === 'GET' && url.pathname !== '/api/agents/me') {
      await new Promise((r) => setTimeout(r, boardDelayMs));
    }
    if (req.method === 'GET' && url.pathname === '/api/agents/me') {
      await new Promise((r) => setTimeout(r, agentsMeDelayMs));
      const slug = String(req.headers.authorization || '').replace(/^Bearer\s+/, '');
      body = SEATS.includes(slug) ? { id: slug } : null;
    } else if (req.method === 'GET' && url.pathname.endsWith('/agents')) {
      boardHits.agents++;
      body = SEATS.map((slug) => ({ id: slug, name: slug, status: agentStatus.get(slug) || 'idle' }));
    } else if (req.method === 'GET' && url.pathname.startsWith('/api/projects/')) {
      const pid = decodeURIComponent(url.pathname.split('/').pop());
      for (const [runId] of registeredRuns) {
        const proj = runProjects.get(runId);
        if ((proj?.projectId ?? `project-${runId}`) !== pid || proj?.unreadable) continue;
        body = { id: pid, primaryWorkspace: { repoUrl: proj?.repoUrl, cwd: proj?.cwd, metadata: { pcCwd: proj?.pcCwd } },
          workspaces: proj?.workspaces ?? [] };
      }
    } else if (req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      for (const [runId, slug] of registeredRuns) {
        const issueId = `issue-${runId}`;
        if (url.pathname === `/api/heartbeat-runs/${encodeURIComponent(runId)}`) {
          boardHits.runs++;
          body = { id: runId, agentId: slug, status: 'running', contextSnapshot: { issueId }, ...boardRuns.get(runId) };
        } else if (url.pathname === `/api/issues/${issueId}/activity` && issueActivity.has(runId)) {
          body = issueActivity.get(runId);
        } else if (url.pathname.startsWith('/api/issues/') && id === issueId) {
          const proj = runProjects.get(runId);
          body = { id: issueId, identifier: issueId, projectId: proj && 'projectId' in proj ? proj.projectId : `project-${runId}`, status: 'in_progress',
            assigneeAgentId: slug, executionRunId: runId,
            ...(proj?.labels ? { labels: proj.labels } : {}), ...(proj?.description ? { description: proj.description } : {}),
            ...(proj?.repoUrl || proj?.cwd
              ? { project: { primaryWorkspace: { repoUrl: proj.repoUrl, cwd: proj.cwd, metadata: { pcCwd: proj.pcCwd } } } }
              : {}) };
          if (beforeIssueReply) body = await beforeIssueReply(body, runId);
        }
      }
    }
    res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withSidecar(options, fn) {
  registeredRuns.clear();
  runProjects.clear();
  issueActivity.clear();
  boardRuns.clear();
  return withFakePaperclip((paperclipPort) => runSidecar({ paperclipPort, ...options }, fn));
}

async function runSidecar(options, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-sidecar-'));
  const server = createLeaseSidecarServer({
    host: '127.0.0.1',
    port: 0,
    companyId: 'default',
    workerKeys,
    verifyRunToken,
    remoteRunsOnly: true,
    estopFile: '/nonexistent/paperclip-test-ESTOP',
    stateFile: join(dir, 'leases.json'),
    ...options,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { token, body } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, json, ...(path === '/worker-leases/drain-readiness' ? { headers: res.headers } : {}) };
  };
  try {
    await fn(call, server, base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

const register = (call, slug, runId) => {
  registeredRuns.set(runId, slug);
  return call('POST', '/remote-runs', { token: slug, body: { runId, env: { PAPERCLIP_TASK_ID: `issue-${runId}` } } });
};
const poll = (call, token) => call('GET', '/worker-leases/poll?wait=0&workerId=test', { token });
const runStatus = (call, id) => call('GET', `/remote-runs/${id}`, { token: 'codex' });

function availabilityFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-availability-'));
  const file = join(dir, 'availability.json');
  const env = {
    PAPERCLIP_AVAILABILITY: 'on',
    PAPERCLIP_AVAILABILITY_FILE: file,
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return (blocked, nextCheck) => writeFileSync(file, JSON.stringify({
    checkedAt: Date.now(),
    agents: SEATS.map(name => ({
      id: name, name, key: `agent:${name}`, availability: name === 'codex' && blocked
        ? { blocked: true, reason: 'plan_limit', nextCheck }
        : { blocked: false },
    })),
  }));
}

test('availability skips queued agents and preserves existing leases until the hold clears', async (t) => {
  const setBlocked = availabilityFixture(t);
  setBlocked(false);
  await withSidecar({}, async (call) => {
    await register(call, 'codex', 'active');
    const { leaseId } = (await poll(call, 'pc-key')).json.lease;
    setBlocked(true);
    await register(call, 'codex', 'held');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    assert.equal((await runStatus(call, 'held')).json.status, 'queued');
    assert.equal((await leaseAction(call, leaseId, 'heartbeat')).status, 200);
    assert.equal((await leaseAction(call, leaseId, 'complete', { exitCode: 0 })).status, 200);

    await register(call, 'claude-cli', 'available');
    assert.equal((await poll(call, 'pc-key')).json.lease.runId, 'available');
    setBlocked(false);
    assert.equal((await poll(call, 'pc-key')).json.lease.runId, 'held');
  });
});

test('availability changes during a remote board read prevent a new lease', async (t) => {
  const setBlocked = availabilityFixture(t);
  setBlocked(false);
  registeredRuns.clear();
  await withFakePaperclip(paperclipPort => runSidecar({ paperclipPort }, async (call) => {
    await register(call, 'codex', 'hold-during-read');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    assert.equal((await runStatus(call, 'hold-during-read')).json.status, 'queued');
  }), issue => {
    setBlocked(true);
    return issue;
  });
});

test('an agent due for an availability trial gets only one new lease', async (t) => {
  const setBlocked = availabilityFixture(t);
  const now = Date.now();
  setBlocked(true, now);
  await withSidecar({ nowFn: () => now, maxPcGlobalWip: 2 }, async (call) => {
    await register(call, 'codex', 'first-trial');
    await register(call, 'codex', 'second-trial');
    assert.equal((await poll(call, 'pc-key')).json.lease.runId, 'first-trial');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    assert.equal((await runStatus(call, 'second-trial')).json.status, 'queued');
  });
});

test('availability at queue expiry keeps the worker queue budget from charging a held attempt', async (t) => {
  const setBlocked = availabilityFixture(t);
  let now = Date.now();
  const queueTtlMs = 30_000;
  await withSidecar({ nowFn: () => now, queueTtlMs, maxQueueWaitMs: 2 * queueTtlMs }, async (call) => {
    const registerForTask = (runId) => call('POST', '/remote-runs', {
      token: 'codex', body: { runId, env: { PAPERCLIP_TASK_ID: 'same-task' } },
    });
    setBlocked(false);
    assert.equal((await registerForTask('worker-wait-1')).status, 202);
    now += queueTtlMs;
    assert.equal((await runStatus(call, 'worker-wait-1')).json.reason, 'queue_unclaimed');

    assert.equal((await registerForTask('availability-expiry')).status, 202);
    setBlocked(true);
    now += queueTtlMs - 1;
    assert.equal((await runStatus(call, 'availability-expiry')).json.status, 'queued');
    now++;
    const held = (await runStatus(call, 'availability-expiry')).json;
    assert.equal(held.status, 'failed');
    assert.equal(held.reason, 'availability_hold');
    assert.equal(held.exitCode, 69);
    assert.deepEqual((await runStatus(call, 'availability-expiry')).json, held);

    assert.equal((await registerForTask('worker-wait-2')).status, 202);
    setBlocked(false);
    now += queueTtlMs;
    assert.equal((await runStatus(call, 'worker-wait-2')).json.reason, 'queue_wait_exceeded');

    setBlocked(true);
    assert.equal((await registerForTask('hold-after-worker-budget')).status, 200);
    assert.equal((await runStatus(call, 'hold-after-worker-budget')).json.reason, 'availability_hold');
  });
});

// Simulates a run leased by a sidecar that wrote no adoptable record (the version before adopt-on-boot), so the
// restart genuinely loses the live record and the fence-and-settle path still applies.
const forgetAdoptable = (stateFile) => {
  const db = new DatabaseSync(`${stateFile}.runs.sqlite`);
  try { db.exec('DELETE FROM adoptable_runs'); } finally { db.close(); }
};

test('remote registration requires durable state even when using the server factory', async () => {
  await withSidecar({ stateFile: null }, async (call) => {
    const registration = await register(call, 'codex', 'unconfigured');
    assert.equal(registration.status, 503);
    assert.equal(registration.json.error, 'remote_run_state_unavailable');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
  });
});

test('CLI refuses startup without PAPERCLIP_SIDECAR_STATE_FILE', () => {
  const env = { PATH: process.env.PATH, PAPERCLIP_AUTOMATION_KEY: 'synthetic-fixture-only-automation',
    PAPERCLIP_WORKER_TOKEN: 'synthetic-fixture-only-worker', PAPERCLIP_SIDECAR_PORT: '0' };
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./paperclip-lease-sidecar.mjs', import.meta.url))],
    // Bound a hung child while allowing Node to start under concurrent CI load.
    { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(cli.status, 78, cli.stdout || cli.stderr);
  assert.match(cli.stderr, /\[paperclip-lease-sidecar\] FATAL: .*PAPERCLIP_SIDECAR_STATE_FILE/);
  assert.doesNotMatch(cli.stdout, /listening/);
});

async function withStalledIssue(fn) {
  const { promise: hit, resolve } = Promise.withResolvers();
  const upstream = createServer((req, res) => {
    if (req.url.startsWith('/api/issues/')) {
      res.writeHead(200, { 'content-type': 'application/json' }).write('{');
      resolve(res);
    } else if (req.url.endsWith('/agents')) res.end(JSON.stringify([{id:'codex', name:'codex',status:'idle'}]));
    else if (req.url.includes('/heartbeat-runs/')) res.end(JSON.stringify({id:'stall',agentId:'codex',status:'running',issueId:'issue-stall'}));
    else res.end('[]');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  try { await fn({ paperclipPort: upstream.address().port }, hit); }
  finally { upstream.closeAllConnections(); await new Promise((resolve) => upstream.close(resolve)); }
}

test('queue expiry during a stalled issue lookup cannot mint a stale lease', async () => {
  let now = 1000;
  await withStalledIssue((options, hit) => withSidecar({ ...options, nowFn: () => now, queueTtlMs: 1000 }, async (call) => {
    await register(call, 'codex', 'stall');
    const pending = poll(call, 'pc-key');
    const res = await hit;
    now += 1000;
    const status = await runStatus(call, 'stall');
    if (!res.destroyed) res.end('}');
    const result = await pending;
    assert.equal(status.json.status, 'failed');
    assert.equal(result.json.lease, null);
  }));
});

for (const stop of ['cancel', 'estop', 'shutdown']) {
  test(`${stop} fences a claim while its issue lookup is stalled`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
    try {
      await withStalledIssue((options, hit) => withSidecar({ ...options, estopFile: join(dir, 'ESTOP') }, async (call, server) => {
        await register(call, 'codex', 'stall');
        const pending = poll(call, 'pc-key');
        const res = await hit;
        const action = stop === 'cancel' ? call('POST', '/remote-runs/stall/cancel', { token: 'codex' })
          : stop === 'estop' ? call('POST', '/admin/estop', { token: 'pc-key', body: { reason: 'synthetic' } })
          : new Promise((resolve) => server.close(resolve));
        // Observe the response even on the old code, where cancellation waits for the poll lock.
        const result = await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 250))]);
        if (!res.destroyed) res.end('}');
        await action;
        assert.equal((result ?? await pending).json?.lease, stop === 'cancel' ? null : undefined);
        if (stop !== 'cancel') assert.equal((result ?? await pending).status, 503);
        if (stop === 'cancel') assert.equal((await runStatus(call, 'stall')).json.status, 'cancelled');
      }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('upstream I/O times out even after headers and a partial response', async () => {
  await withStalledIssue((options, hit) => withSidecar({ ...options, requestTimeoutMs: 35, boardReadTimeoutMs: 35 }, async (call) => {
    await register(call, 'codex', 'stall');
    const pending = poll(call, 'pc-key');
    const res = await hit;
    const result = await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 250))]);
    if (!res.destroyed) res.end('}');
    await pending;
    assert.equal(result?.json.lease, null); // Cannot verify assignment.
  }));
});

test('a stalled poll scan does not block an unrelated heartbeat or completion', async () => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const scanned = [];
  registeredRuns.clear();
  await withFakePaperclip(paperclipPort => runSidecar({ paperclipPort }, async (call) => {
    await register(call, 'hermes-cloud', 'healthy');
    const { leaseId } = (await poll(call, 'cloud-key')).json.lease;
    for (const id of ['slow-1', 'slow-2', 'slow-3']) await register(call, 'hermes-cloud', id);
    const scanning = poll(call, 'cloud-key');
    // The scan stays stalled until `finally`, so any finite deadline proves the mutation did not wait for it.
    // 750 ms was too tight for slow Windows CI runners; 5 s keeps the proof and stops the false failure.
    const mutate = (action, body) => Promise.race([
      call('POST', `/worker-leases/${leaseId}/${action}`, { token: 'cloud-key', body }),
      delay(5000, null, { ref: false }),
    ]);
    try {
      await entered.promise;
      assert.equal((await mutate('heartbeat'))?.status, 200, 'heartbeat waited for the scan');
      assert.equal((await mutate('complete', { exitCode: 0 }))?.status, 200, 'completion waited for the scan');
    } finally {
      resume.resolve();
      assert.equal((await scanning).json.lease, null);
    }
    assert.deepEqual(scanned, ['slow-1', 'slow-2', 'slow-3']);
  }), async (issue, id) => {
    if (!id.startsWith('slow-')) return issue;
    scanned.push(id);
    entered.resolve();
    await resume.promise;
    return { ...issue, status: 'todo' };
  });
});

test('inbound body I/O times out before a partial registration can enter the queue', async () => {
  await withSidecar({ requestTimeoutMs: 35 }, async (call, server, base) => {
    const result = await new Promise((resolve, reject) => {
      const req = request(`${base}/remote-runs`, { method: 'POST', headers: { authorization: 'Bearer codex' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.setTimeout(250, () => req.destroy(new Error('test deadline')));
      req.write('{"runId":"partial"');
    });
    assert.equal(result, 408);
    assert.equal((await runStatus(call, 'partial')).status, 404);
  });
});

test('expired lease cannot release before the next poll', async () => {
  let now = 1000;
  await withSidecar({ nowFn: () => now, ttlMs: 50 }, async (call) => {
    await register(call, 'codex', 'expired');
    const id = (await poll(call, 'pc-key')).json.lease.leaseId;
    now += 50;
    assert.equal((await call('POST', `/worker-leases/${id}/release`, {
      token: 'pc-key', body: { exitCode: 0 },
    })).status, 409);
    assert.equal((await runStatus(call, 'expired')).json.status, 'failed');
  });
});

test('expired lease still accepts a proven successful completion', async () => {
  let now = 1000;
  await withSidecar({ nowFn: () => now, ttlMs: 50 }, async (call) => {
    await register(call, 'codex', 'expired-ok');
    const id = (await poll(call, 'pc-key')).json.lease.leaseId;
    now += 50;
    assert.equal((await call('POST', `/worker-leases/${id}/complete`, {
      token: 'pc-key', body: { exitCode: 0 },
    })).status, 200);
    assert.equal((await runStatus(call, 'expired-ok')).json.status, 'done');
  });
});

test('expired lease still refuses a failed completion', async () => {
  let now = 1000;
  await withSidecar({ nowFn: () => now, ttlMs: 50 }, async (call) => {
    await register(call, 'codex', 'expired-fail');
    const id = (await poll(call, 'pc-key')).json.lease.leaseId;
    now += 50;
    assert.equal((await call('POST', `/worker-leases/${id}/complete`, {
      token: 'pc-key', body: { exitCode: 1 },
    })).status, 409);
    assert.equal((await runStatus(call, 'expired-fail')).json.status, 'failed');
  });
});

test('Windows and cloud completion codes settle leases without truncating failures', async () => {
  await withSidecar({}, async (call) => {
    for (const [slug, token] of [['codex', 'pc-key'], ['hermes-cloud', 'cloud-key']]) {
      for (const exitCode of [0, 1, 256, 3221225477, -1073741819]) {
        const id = `${slug}-${exitCode}`;
        await register(call, slug, id);
        const lease = (await poll(call, token)).json.lease;
        const result = await call('POST', `/worker-leases/${lease.leaseId}/complete`, { token, body: { exitCode, summary: 'fixture' } });
        assert.equal(result.status, 200);
        const status = (await call('GET', `/remote-runs/${id}`, { token: slug })).json;
        assert.equal(status.status, exitCode === 0 ? 'done' : 'failed');
        assert.equal(status.exitCode, exitCode);
        assert.notEqual((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token })).status, 200);
      }
    }
  });
});

test('completion needs an explicit valid exit code and the correct worker seat', async () => {
  await withSidecar({}, async (call) => {
    await register(call, 'codex', 'exit');
    const id = (await poll(call, 'pc-key')).json.lease.leaseId;
    const complete = (token, body) => call('POST', `/worker-leases/${id}/complete`, { token, body });
    assert.equal((await complete('cloud-key', { exitCode: 0 })).status, 403);
    assert.equal((await complete('pc-key', {})).status, 400);
    assert.equal((await complete('pc-key', { exitCode: 4294967296 })).status, 400);
    assert.equal((await complete('pc-key', { exitCode: 0 })).status, 200);
    await call('POST', '/remote-runs/exit/cancel', { token: 'codex' });
    assert.equal((await runStatus(call, 'exit')).json.status, 'done');
  });
});

test('pending cancellation is not acknowledged before authenticated registration commits it', { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const stateFile = join(dir, 'leases.json');
  const started = Promise.withResolvers();
  const authorize = Promise.withResolvers();
  const cancel = (call, token = 'codex') => call('POST', '/remote-runs/verifying/cancel', { token });
  try {
    await withSidecar({ stateFile, verifyRunToken: async () => { started.resolve(); return authorize.promise; } }, async (call) => {
      const registration = register(call, 'codex', 'verifying');
      await started.promise;
      let early;
      try {
        assert.equal((await cancel(call, 'wrong')).status, 404);
        early = await cancel(call);
      } finally { authorize.resolve({ agentId: 'codex' }); }
      assert.equal((await registration).json.status, 'cancelled');
      assert.equal(early.status, 503);
      assert.equal(early.json.error, 'remote_run_state_unavailable');
      assert.deepEqual(await cancel(call), { status: 200, json: { ok: true, status: 'cancelled' } });
      assert.equal((await runStatus(call, 'verifying')).json.status, 'cancelled');
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
    });
    await withSidecar({ stateFile }, async (call) => {
      assert.equal((await runStatus(call, 'verifying')).json.status, 'cancelled');
      assert.equal((await cancel(call, 'wrong')).status, 403);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restart fences heartbeats for remote leases whose run record was lost', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  try {
    const opts = { stateFile: join(dir, 'leases.json') };
    let leaseId;
    await withSidecar(opts, async (call) => {
      await register(call, 'codex', 'restart');
      leaseId = (await poll(call, 'pc-key')).json.lease.leaseId;
    });
    forgetAdoptable(opts.stateFile);
    await withSidecar(opts, async (call) => {
      assert.equal((await runStatus(call, 'restart')).status, 404);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 409);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      })).status, 409);
      assert.equal((await register(call, 'codex', 'restart')).status, 409);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a late first terminal GET preserves the outcome for a retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  let now = 1000;
  const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1, nowFn: () => now };
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'late')).status, 202);
      const lease = (await poll(call, 'pc-key')).json.lease;
      assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0, summary: 'synthetic result' },
      })).status, 200);
      now += 60 * 60 * 1000;
      const result = await runStatus(call, 'late');
      assert.equal(result.json.summary, 'synthetic result');
      assert.deepEqual(await runStatus(call, 'late'), result);
      assert.equal((await register(call, 'codex', 'late')).json.status, 'done');
      assert.doesNotMatch(readFileSync(opts.stateFile, 'utf8'), /synthetic result/);
      assert.equal((await register(call, 'codex', 'restart-first-get')).status, 202);
      const { leaseId } = (await poll(call, 'pc-key')).json.lease;
      assert.equal((await call('POST', `/worker-leases/${leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0, summary: 'synthetic result' },
      })).status, 200);
    });
    await withSidecar(opts, async (call) => {
      assert.deepEqual(await runStatus(call, 'restart-first-get'), { status: 200,
        json: { ok: true, runId: 'restart-first-get', status: 'done', exitCode: 0, summary: '', outcomeKind: 'worker' } });
      assert.deepEqual(await runStatus(call, 'late'), { status: 200,
        json: { ok: true, runId: 'late', status: 'done', exitCode: 0, summary: '', outcomeKind: 'worker' } });
      assert.equal((await register(call, 'codex', 'late')).json.status, 'done');
      assert.equal((await register(call, 'hermes-cloud', 'late')).status, 403);
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unpolled queue expiry frees a slot without losing the outcome or replay fence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  try {
    const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1, maxRemoteRunFences: 3, queueTtlMs: 80 };
    const expired = {
      status: 200,
      json: { ok: true, runId: 'unpolled', status: 'failed', exitCode: 75,
        reason: 'queue_unclaimed', summary: 'queue_unclaimed: worker unavailable before claim', outcomeKind: 'queue_unclaimed' },
    };
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'unpolled')).status, 202);
      assert.equal((await register(call, 'codex', 'while-full')).status, 503);
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal((await register(call, 'codex', 'new-slot')).status, 202);
      assert.deepEqual(await runStatus(call, 'unpolled'), expired);
      assert.deepEqual(await register(call, 'codex', 'unpolled'), { status: 200, json: { ok: true, status: 'failed' } });
      assert.equal((await register(call, 'hermes-cloud', 'unpolled')).status, 403);
      assert.doesNotMatch(readFileSync(opts.stateFile, 'utf8'), /codex|issue-unpolled|"unpolled"|PAPERCLIP_API_KEY/);
    });
    await withSidecar(opts, async (call) => {
      assert.deepEqual(await runStatus(call, 'unpolled'), expired);
      assert.equal((await register(call, 'codex', 'unpolled')).json.status, 'failed');
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
      assert.equal((await register(call, 'codex', 'below-durable-cap')).status, 202);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('terminal turnover stops at the durable fence cap without losing old IDs or storing raw summaries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1, maxRemoteRunFences: 4 };
  const atCapacity = { status: 503, json: { error: 'remote_run_capacity' } };
  try {
    await withSidecar(opts, async (call) => {
      for (const [i, kind] of ['complete', 'release', 'cancel', 'complete'].entries()) {
        const id = `turnover-${i}`;
        assert.equal((await register(call, 'codex', id)).status, 202);
        if (kind === 'cancel') {
          assert.equal((await call('POST', `/remote-runs/${id}/cancel`, { token: 'codex' })).json.status, 'cancelled');
        } else {
          const { leaseId } = (await poll(call, 'pc-key')).json.lease;
          assert.equal((await call('POST', `/worker-leases/${leaseId}/${kind}`, {
            token: 'pc-key', body: { exitCode: i === 0 ? 3221225477 : 0, summary: 'synthetic-private-summary' },
          })).status, 200);
        }
      }
      assert.equal((await runStatus(call, 'turnover-0')).json.summary, '');
      assert.equal((await runStatus(call, 'turnover-3')).json.summary, 'synthetic-private-summary');
      assert.deepEqual(await register(call, 'codex', 'new-at-capacity'), atCapacity);
    });
    assert.doesNotMatch(readFileSync(opts.stateFile, 'utf8'), /synthetic-private-summary/);
    assert.doesNotMatch(readFileSync(`${opts.stateFile}.runs.sqlite`, 'latin1'), /synthetic-private-summary|turnover-|codex/);
    await withSidecar(opts, async (call) => {
      assert.deepEqual(await register(call, 'codex', 'new-after-restart'), atCapacity);
      assert.equal((await runStatus(call, 'new-at-capacity')).status, 404);
      for (const [i, status, code] of [[0, 'failed', 3221225477], [1, 'failed', 1], [2, 'cancelled', 143], [3, 'done', 0]]) {
        const id = `turnover-${i}`;
        const outcome = await runStatus(call, id);
        assert.equal(outcome.status, 200);
        assert.equal(outcome.json.status, status);
        assert.equal(outcome.json.exitCode, code);
        assert.equal((await register(call, 'codex', id)).json.status, status);
      }
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a locked ledger cannot acknowledge completion and the worker can retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1 };
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'retry-finish')).status, 202);
      const { leaseId } = (await poll(call, 'pc-key')).json.lease;
      const complete = () => call('POST', `/worker-leases/${leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      });
      const blocker = new DatabaseSync(`${opts.stateFile}.runs.sqlite`);
      try {
        blocker.exec('BEGIN IMMEDIATE');
        const failed = await complete();
        assert.equal(failed.status, 503);
        assert.equal(failed.json.error, 'remote_run_state_unavailable');
        assert.equal((await runStatus(call, 'retry-finish')).json.status, 'leased');
        assert.equal((await register(call, 'codex', 'no-room')).status, 503);
      } finally { blocker.close(); }
      assert.equal((await complete()).status, 200);
    });
    await withSidecar(opts, async (call) => {
      assert.equal((await runStatus(call, 'retry-finish')).json.status, 'done');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('admission reclaims an expired remote lease without waiting for GET or poll', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  let now = 1000;
  const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1, ttlMs: 100, nowFn: () => now };
  let expiredLease;
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'expired-lease')).status, 202);
      expiredLease = (await poll(call, 'pc-key')).json.lease;
      now += 100;
      assert.equal((await register(call, 'codex', 'replacement')).status, 202);
      assert.equal((await call('POST', `/worker-leases/${expiredLease.leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      })).status, 200);
    });
    await withSidecar(opts, async (call) => {
      const old = await runStatus(call, 'expired-lease');
      assert.equal(old.json.status, 'done');
      assert.equal(old.json.exitCode, 0);
      assert.equal((await register(call, 'codex', 'expired-lease')).json.status, 'done');
      assert.equal((await call('POST', `/worker-leases/${expiredLease.leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      })).status, 410);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('legacy hashed fences, queue outcomes, and lease IDs survive ledger migration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const opts = { stateFile: join(dir, 'leases.json') };
  const digest = (id) => createHash('sha256').update(id).digest('hex');
  try {
    const fences = Object.fromEntries(Array.from({ length: 16_384 }, (_, i) => [digest(`legacy-${i}`), true]));
    fences[digest('old-expired')] = { queueUnclaimed: digest('codex') };
    writeFileSync(opts.stateFile, JSON.stringify({ activeLeases: { old: { leaseId: 'old', issueId: 'old-issue',
      kind: 'remote_run', runId: 'old-lease', agentId: 'codex', agentSlug: 'codex', status: 'in_progress',
      claimedAt: 10, lastHeartbeatAt: 10, expiresAt: 20, timeoutMs: 40, deadlineAt: 50, heartbeatIntervalMs: 5 } },
    revokedLeases: {}, consumedWakeups: {}, remoteRunFences: fences }));
    for (let i = 0; i < 2; i++) await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'legacy-0')).status, 409);
      assert.equal((await register(call, 'codex', 'legacy-16383')).status, 409);
      assert.equal((await register(call, 'codex', 'old-lease')).status, 409);
      assert.equal((await runStatus(call, 'old-expired')).json.reason, 'queue_unclaimed');
      assert.equal((await register(call, 'codex', `after-migration-${i}`)).status, 202);
    });
    assert.doesNotMatch(readFileSync(opts.stateFile, 'utf8'), /remoteRunFences/);
    await withSidecar({ ...opts, maxRemoteRunFences: 2 }, async (call) => {
      assert.equal((await register(call, 'codex', 'after-migration-at-cap')).status, 503);
      assert.equal((await register(call, 'codex', 'legacy-16383')).status, 409);
      assert.equal((await runStatus(call, 'old-expired')).json.reason, 'queue_unclaimed');
    });
    renameSync(`${opts.stateFile}.runs.sqlite`, `${opts.stateFile}.moved`);
    assert.throws(() => createLeaseSidecarServer(opts), /refusing to discard remote run fences/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a cancelled queue timer cannot rewrite the result as queue_unclaimed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  try {
    const opts = { stateFile: join(dir, 'leases.json'), queueTtlMs: 80 };
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'cancelled-before-deadline')).status, 202);
      const cancel = await call('POST', '/remote-runs/cancelled-before-deadline/cancel', { token: 'codex' });
      assert.equal(cancel.json.status, 'cancelled');
      const before = readFileSync(opts.stateFile, 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(readFileSync(opts.stateFile, 'utf8'), before);
      assert.equal((await runStatus(call, 'cancelled-before-deadline')).json.status, 'cancelled');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('shutdown leaves the queued run fenced without a post-close timer write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  try {
    const opts = { stateFile: join(dir, 'leases.json'), queueTtlMs: 80 };
    let before, ledgerBefore;
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'closing')).status, 202);
      before = readFileSync(opts.stateFile, 'utf8');
      ledgerBefore = readFileSync(`${opts.stateFile}.runs.sqlite`);
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(readFileSync(opts.stateFile, 'utf8'), before);
    assert.deepEqual(readFileSync(`${opts.stateFile}.runs.sqlite`), ledgerBefore);
    await withSidecar(opts, async (call) => {
      assert.equal((await runStatus(call, 'closing')).status, 404);
      assert.equal((await register(call, 'codex', 'closing')).status, 409);
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('failed durable admission does not queue a run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const parent = join(dir, 'state');
  try {
    await withSidecar({ stateFile: join(parent, 'leases.json') }, async (call) => {
      writeFileSync(parent, 'synthetic file blocks state directory');
      assert.equal((await register(call, 'codex', 'write-failed')).json.error, 'remote_run_state_unavailable');
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
      rmSync(parent);
      assert.equal((await register(call, 'codex', 'write-failed')).status, 202);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('queue expiry is not acknowledged until the archive is durable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const parent = join(dir, 'state');
  try {
    mkdirSync(parent);
    const opts = { stateFile: join(parent, 'leases.json'), maxRemoteRuns: 1, queueTtlMs: 80 };
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'archive-failed')).status, 202);
      const blocker = new DatabaseSync(`${opts.stateFile}.runs.sqlite`);
      try {
        blocker.exec('BEGIN IMMEDIATE');
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal((await poll(call, 'pc-key')).json.lease, null);
        const result = await runStatus(call, 'archive-failed');
        assert.equal(result.status, 503);
        assert.equal(result.json.error, 'remote_run_state_unavailable');
        assert.equal((await register(call, 'codex', 'archive-failed')).status, 503);
        assert.equal((await call('POST', '/remote-runs/archive-failed/cancel', { token: 'codex' })).status, 503);
        assert.equal((await register(call, 'codex', 'still-full')).json.error, 'remote_run_capacity');
      } finally { blocker.close(); }
      assert.equal((await runStatus(call, 'archive-failed')).json.reason, 'queue_unclaimed');
      assert.equal((await register(call, 'codex', 'archive-failed')).json.status, 'failed');
      assert.equal((await register(call, 'codex', 'slot-recovered')).status, 202);
    });
    await withSidecar(opts, async (call) => {
      assert.equal((await runStatus(call, 'archive-failed')).json.reason, 'queue_unclaimed');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('force-release is not acknowledged until the archive is durable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const opts = { stateFile: join(dir, 'leases.json') };
  try {
    await withSidecar(opts, async (call) => {
      await register(call, 'codex', 'forced');
      const { leaseId } = (await poll(call, 'pc-key')).json.lease;
      const forceRelease = () => call('POST', '/admin/force-release', { token: 'pc-key', body: { leaseId } });
      const blocker = new DatabaseSync(`${opts.stateFile}.runs.sqlite`);
      try {
        blocker.exec('BEGIN IMMEDIATE');
        const result = await forceRelease();
        assert.equal(result.status, 503);
        assert.equal(result.json.error, 'remote_run_state_unavailable');
        assert.equal((await leaseAction(call, leaseId, 'heartbeat')).status, 409);
      } finally { blocker.close(); }
      assert.equal((await forceRelease()).status, 200);
    });
    await withSidecar(opts, async (call) => {
      const outcome = await runStatus(call, 'forced');
      assert.equal(outcome.status, 200);
      assert.equal(outcome.json.status, 'failed');
      assert.equal(outcome.json.exitCode, 1);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('force-release after restart durably settles the persisted lease', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const opts = { stateFile: join(dir, 'leases.json') };
  const runId = 'forced-after-restart';
  let leaseId;
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', runId)).status, 202);
      ({ leaseId } = (await poll(call, 'pc-key')).json.lease);
    });
    forgetAdoptable(opts.stateFile);
    await withSidecar(opts, async (call) => {
      assert.equal((await runStatus(call, runId)).status, 404);
      const forceRelease = () => call('POST', '/admin/force-release', { token: 'pc-key', body: { leaseId } });
      const blocker = new DatabaseSync(`${opts.stateFile}.runs.sqlite`);
      try {
        blocker.exec('BEGIN IMMEDIATE');
        const result = await forceRelease();
        assert.equal(result.status, 503);
        assert.equal(result.json.error, 'remote_run_state_unavailable');
        assert.deepEqual((await listLeases(call)).json.activeLeases.map((lease) => lease.leaseId), [leaseId]);
      } finally { blocker.close(); }
      const backup = `${opts.stateFile}.saved`;
      renameSync(opts.stateFile, backup);
      try {
        mkdirSync(opts.stateFile); // Block the atomic state-file replacement.
        const result = await forceRelease();
        assert.equal(result.status, 503);
        assert.equal(result.json.error, 'remote_run_state_unavailable');
        assert.deepEqual((await listLeases(call)).json.activeLeases.map((lease) => lease.leaseId), [leaseId]);
      } finally {
        rmSync(opts.stateFile, { recursive: true, force: true });
        renameSync(backup, opts.stateFile);
      }
      assert.deepEqual(await forceRelease(), { status: 200,
        json: { ok: true, revokedLeaseId: leaseId, issueId: `issue-${runId}` } });
      assert.deepEqual((await listLeases(call)).json.activeLeases, []);
    });
    await withSidecar(opts, async (call) => {
      assert.deepEqual((await listLeases(call)).json.activeLeases, []);
      assert.deepEqual(await register(call, 'codex', runId), { status: 409,
        json: { error: 'remote_run_reconciliation_required' } });
      const ledger = new DatabaseSync(`${opts.stateFile}.runs.sqlite`, { readOnly: true });
      try {
        const row = ledger.prepare('SELECT tokenHash, status, exitCode, outcomeKind FROM runs WHERE id = ?')
          .get(createHash('sha256').update(runId).digest('hex'));
        assert.deepEqual({ ...row }, { tokenHash: null, status: 'failed', exitCode: 1, outcomeKind: 'lease_lost' });
      } finally { ledger.close(); }
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('paired state survives restart and refuses old JSON, missing ledger, and foreign ledger without replacing evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'w5-paired-rollback-'));
  const file = join(dir, 'leases.json');
  try {
    const old = JSON.stringify({ activeLeases: {}, revokedLeases: {}, consumedWakeups: {} });
    writeFileSync(file, old);
    const upgraded = new LeaseStore(file);
    const id = 'a'.repeat(64);
    assert.equal(upgraded.admitRemoteRun(id), 'admitted');
    upgraded.runLedger.db.close();
    const pairedJson = readFileSync(file);
    const path = `${file}.runs.sqlite`;
    const pairedLedger = readFileSync(path);
    writeFileSync(file, old);
    assert.throws(() => new LeaseStore(file), /refusing to discard remote run fences/);
    assert.equal(readFileSync(file, 'utf8'), old);
    assert.deepEqual(readFileSync(path), pairedLedger);
    writeFileSync(file, pairedJson);
    renameSync(path, `${path}.saved`);
    assert.throws(() => new LeaseStore(file), /refusing to discard remote run fences/);
    const foreign = new LeaseStore(join(dir, 'foreign.json'));
    foreign.admitRemoteRun('b'.repeat(64));
    foreign.runLedger.db.close();
    const foreignBytes = readFileSync(`${foreign.runLedgerFile}`);
    writeFileSync(path, foreignBytes);
    assert.throws(() => new LeaseStore(file), /refusing to discard remote run fences/);
    assert.deepEqual(readFileSync(path), foreignBytes);
    assert.deepEqual(readFileSync(file), pairedJson);
    writeFileSync(path, pairedLedger);
    const recovered = new LeaseStore(file);
    assert.equal(recovered.admitRemoteRun(id), 'fenced');
    recovered.runLedger.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a heartbeat fence on a lost run leaves it settleable by a later force-release', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-lost-run-'));
  const stateFile = join(dir, 'leases.json');
  try {
    let leaseId;
    await withSidecar({ stateFile }, async (call) => {
      await register(call, 'codex', 'lost-run');
      leaseId = (await poll(call, 'pc-key')).json.lease.leaseId;
    });
    forgetAdoptable(stateFile);
    await withSidecar({ stateFile }, async (call) => {
      // The live run record is gone after the restart: the renewal is fenced.
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 409);
      // The fence must not strand the run: a force-release still settles it durably.
      const released = await call('POST', '/admin/force-release', {
        token: 'pc-key', body: { leaseId, runId: 'lost-run' },
      });
      assert.equal(released.status, 200);
      assert.equal((await runStatus(call, 'lost-run')).status, 404);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restart refuses to renew a saved remote lease without its live run and retains its fence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'w5-saved-remote-'));
  const stateFile = join(dir, 'leases.json');
  let now = 10_000, lease;
  const opts = { stateFile, nowFn: () => now };
  try {
    await withSidecar(opts, async call => {
      assert.equal((await register(call, 'codex', 'restart-hb')).status, 202);
      lease = (await poll(call, 'pc-key')).json.lease;
      now += 250;
      const renewed = await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'pc-key', body: {} });
      assert.equal(renewed.status, 200);
      now -= 100;
      const before = readFileSync(stateFile);
      const backwards = await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'pc-key', body: {} });
      assert.deepEqual(backwards.json.lease, renewed.json.lease);
      assert.deepEqual(readFileSync(stateFile), before);
    });
    forgetAdoptable(stateFile);
    await withSidecar(opts, async call => {
      assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'pc-key', body: {} })).status, 409);
      assert.equal((await register(call, 'codex', 'restart-hb')).status, 409);
      const snapshot = (await drain(call)).json;
      assert.ok(snapshot.unknownRuns > 0);
      assert.equal(snapshot.sidecarIdle, false);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('unreadable fence state fails closed on restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  try {
    const stateFile = join(dir, 'leases.json');
    for (const invalid of ['{"remoteRunFences":', '{"remoteRunFences":null}', '{"remoteRunFences":{"invalid":true}}']) {
      writeFileSync(stateFile, invalid);
      assert.throws(() => createLeaseSidecarServer({ stateFile, workerKeys }), /refusing to discard remote run fences/);
      assert.equal(readFileSync(stateFile, 'utf8'), invalid);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('queue timer aborts an in-flight lookup without waiting for a status call', async () => {
  await withStalledIssue(async (port, started) => {
    await withSidecar({ ...port, queueTtlMs: 250 }, async (call) => {
      await register(call, 'codex', 'stall');
      const polling = poll(call, 'pc-key');
      await started;
      const result = await Promise.race([polling, new Promise((resolve) => setTimeout(resolve, 1000).unref())]);
      assert.equal(result?.status, 200);
      assert.equal(result.json.lease, null);
      assert.equal((await runStatus(call, 'stall')).json.exitCode, 75);
    });
  });
});

test('two competing workers get exactly one claim in each of 20 fresh queues', async () => {
  for (let n = 0; n < 20; n++) {
    await withSidecar({}, async (call) => {
      const id = `race-${n}`;
      assert.equal((await register(call, 'codex', id)).status, 202);
      const replies = await Promise.all(['first', 'second'].map(worker =>
        call('GET', `/worker-leases/poll?wait=0&workerId=${worker}`, { token: 'pc-key' })));
      assert.ok(replies.every(r => r.status === 200 && r.json.ok === true));
      assert.equal(replies.filter(r => r.json.lease === null).length, 1);
      assert.deepEqual(replies.filter(r => r.json.lease).map(r => r.json.lease.runId), [id]);
      assert.equal((await runStatus(call, id)).json.status, 'leased');
    });
  }
});

test('a worker available after 61 seconds claims the original run only once', async () => {
  let now = 1000;
  await withSidecar({ nowFn: () => now }, async (call) => {
    await register(call, 'codex', 'busy');
    now += 61_000;
    assert.equal((await poll(call, 'pc-key')).json.lease?.runId, 'busy');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
  });
});

test('queue deadline is checked at status and claim, independently of execution timeout', async (t) => {
  // Exercise request-time expiry without the background queue timer racing the injected clock.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 1000;
  // TTL is long in real time too: the sidecar also arms a real setTimeout for the deadline, and a 30 ms TTL let
  // that timer expire the run on slow Windows runners before the injected-clock check ran.
  await withSidecar({ nowFn: () => now, queueTtlMs: 60_000 }, async (call) => {
    for (const runId of ['status-first', 'claim-first']) {
      registeredRuns.set(runId, 'codex');
      assert.equal((await call('POST', '/remote-runs', {
        token: 'codex', body: { runId, timeoutMs: 600_000 },
      })).status, 202);
    }
    now += 59_999;
    assert.equal((await runStatus(call, 'status-first')).json.status, 'queued');
    now++;
    const expired = (await runStatus(call, 'status-first')).json;
    assert.equal(expired.status, 'failed');
    assert.equal(expired.exitCode, 75);
    assert.equal(expired.reason, 'queue_unclaimed');
    assert.match(expired.summary, /queue_unclaimed/);
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    assert.equal((await runStatus(call, 'claim-first')).json.status, 'failed');
    assert.equal((await register(call, 'codex', 'claim-first')).json.status, 'failed');
  });
});

test('the cloud seats are exactly hermes-cloud and openclaw-cloud', () => {
  assert.deepEqual([...CLOUD_RUN_AGENTS].sort(), ['hermes-cloud', 'openclaw-cloud']);
});

test('cloud-profile worker claims only the cloud seats', async () => {
  await withSidecar({}, async (call) => {
    assert.equal((await register(call, 'codex', 'r-codex')).status, 202);
    assert.equal((await register(call, 'hermes-cloud', 'r-hermes')).status, 202);
    const first = await poll(call, 'cloud-key');
    assert.equal(first.status, 200);
    assert.equal(first.json.lease.agentSlug, 'hermes-cloud');
    assert.equal(first.json.lease.kind, 'remote_run');
    // codex is still queued, and the cloud worker never takes it.
    const second = await poll(call, 'cloud-key');
    assert.equal(second.json.lease, null);
    const pc = await poll(call, 'pc-key');
    assert.equal(pc.json.lease.agentSlug, 'codex');
  });
});

test('coder worker: one job at a time, only its two seats, and the PC takes the overflow', async () => {
  assert.deepEqual([...CODER_RUN_AGENTS].sort(), ['claude-cli', 'codex']);
  await withSidecar({}, async (call) => {
    assert.equal((await poll(call, 'coder-key')).json.lease, null); // alive
    await register(call, 'hermes-cloud', 'r-h');
    await register(call, 'openclaw-local', 'r-l');
    await register(call, 'codex', 'r-1');
    await register(call, 'claude-cli', 'r-2');
    const mine = await poll(call, 'coder-key');
    assert.equal(mine.json.lease.agentSlug, 'codex');
    assert.equal(mine.json.lease.workerProfile, 'coder');
    assert.equal((await poll(call, 'coder-key')).json.lease, null); // limit 1
    const pc = [];
    for (let r; (r = await poll(call, 'pc-key')).json.lease;) pc.push(r.json.lease.agentSlug);
    assert.ok(pc.includes('claude-cli')); // no head start while the coder worker is full
    assert.ok(!pc.includes('codex'));
    // A PC or cloud key cannot touch the coder worker's lease.
    for (const token of ['pc-key', 'cloud-key']) {
      const beat = await call('POST', `/worker-leases/${mine.json.lease.leaseId}/heartbeat`, { token, body: { workerId: 'x' } });
      assert.ok(beat.status >= 400, `${token} got ${beat.status}`);
    }
    assert.equal((await call('POST', `/worker-leases/${mine.json.lease.leaseId}/heartbeat`, { token: 'coder-key', body: { workerId: 'x' } })).status, 200);
  });
});

test('coder head start: the PC waits for a live coder worker, and not for a missing or late one', async () => {
  let now = Date.now();
  await withSidecar({ nowFn: () => now, maxPcGlobalWip: 4 }, async (call) => {
    await register(call, 'codex', 'r-none'); // no coder worker has ever polled
    assert.equal((await poll(call, 'pc-key')).json.lease.runId, 'r-none');
    await poll(call, 'coder-key');
    await register(call, 'claude-cli', 'r-wait');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    now += 20_001;
    assert.equal((await poll(call, 'pc-key')).json.lease.runId, 'r-wait');
    now += 60_000; // the coder worker has gone quiet
    await register(call, 'claude-cli', 'r-dead');
    assert.equal((await poll(call, 'pc-key')).json.lease.runId, 'r-dead');
  });
});

test('coder worker leaves PC jobs, repository jobs and unreadable projects to the PC at once', async () => {
  const cases = { 'r-pc': { labels: [{ name: 'needs-pc' }] }, 'r-repo': { repoUrl: 'https://github.com/x/y' }, 'r-unread': { unreadable: true },
    'r-folder': { pcCwd: 'D:\\Work' }, 'r-named': { projectId: null, description: 'Please push the fix to BigSimmo/some-repo.' } };
  for (const [runId, proj] of Object.entries(cases)) {
    await withSidecar({}, async (call) => {
      runProjects.set(runId, proj);
      await register(call, 'codex', runId);
      assert.equal((await poll(call, 'coder-key')).json.lease, null, runId);
      assert.equal((await poll(call, 'pc-key')).json.lease.runId, runId);
    });
  }
  await withSidecar({ coderRepoJobs: true }, async (call) => {
    runProjects.set('r-repo', cases['r-repo']);
    await register(call, 'codex', 'r-repo');
    assert.equal((await poll(call, 'coder-key')).json.lease.runId, 'r-repo');
  });
});

test('a coder key can set the emergency stop but cannot see or end anyone else\'s work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coder-stop-'));
  await withSidecar({ estopFile: join(dir, 'ESTOP') }, async (call) => {
    await register(call, 'openclaw-local', 'r-pc');
    const pc = (await poll(call, 'pc-key')).json.lease;
    const token = 'coder-key';
    for (const [method, path, body] of [
      ['POST', '/admin/force-release', { leaseId: pc.leaseId }], ['POST', '/admin/settle-orphan-run', { runId: 'r-pc' }],
      ['POST', '/admin/collect-lease-loss', { runId: 'r-pc' }], ['GET', '/worker-leases/status'], ['GET', '/worker-leases/drain-readiness'],
      ['POST', '/worker-leases/notify', {}], ['GET', '/ops/config'],
    ]) assert.equal((await call(method, path, { token, body })).status, 403, path);
    for (const action of ['heartbeat', 'complete', 'release']) {
      assert.ok((await call('POST', `/worker-leases/${pc.leaseId}/${action}`, { token, body: { workerId: 'x', exitCode: 0 } })).status >= 400, action);
    }
    assert.equal((await call('POST', `/worker-leases/${pc.leaseId}/heartbeat`, { token: 'pc-key', body: { workerId: 'test' } })).status, 200);
    assert.equal((await call('GET', '/estop', { token })).status, 200);
    assert.equal((await call('POST', '/admin/estop', { token, body: { reason: 'test' } })).status, 200);
  });
  rmSync(dir, { recursive: true, force: true });
});

test('worker key store: coder is its own profile and an unknown profile is still a PC key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coder-keys-'));
  const file = join(dir, 'keys.json');
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const key = (id, profile) => ({ id, agent: '*', profile, expiresAt, sha256: createHash('sha256').update(id).digest('hex') });
  writeFileSync(file, JSON.stringify({ keys: [key('a', 'coder'), key('b', 'cloud'), key('c', 'other')] }));
  const store = new WorkerKeyStore(file);
  assert.deepEqual(['a', 'b', 'c'].map((t) => store.match(t).profile), ['coder', 'cloud', 'pc']);
  rmSync(dir, { recursive: true, force: true });
});

test('with the default rollback switch on, a PC worker still claims the cloud seats', async () => {
  await withSidecar({}, async (call) => {
    await register(call, 'openclaw-cloud', 'r-oc');
    const pc = await poll(call, 'pc-key');
    assert.equal(pc.json.lease.agentSlug, 'openclaw-cloud');
  });
});

test('pcClaimsCloudAgents=false: the PC worker skips the cloud seats but keeps the rest', async () => {
  await withSidecar({ pcClaimsCloudAgents: false }, async (call) => {
    await register(call, 'hermes-cloud', 'r-h');
    await register(call, 'openclaw-cloud', 'r-o');
    // claude-desktop is interactive-only and is never claimed as a remote run (JOSA-543), so use another PC seat.
    await register(call, 'claude-cli', 'r-d');
    const pc = await poll(call, 'pc-key');
    assert.equal(pc.json.lease.agentSlug, 'claude-cli');
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    const cloud1 = await poll(call, 'cloud-key');
    const cloud2 = await poll(call, 'cloud-key');
    assert.deepEqual([cloud1.json.lease.agentSlug, cloud2.json.lease.agentSlug].sort(), ['hermes-cloud', 'openclaw-cloud']);
  });
});

test('a per-agent PC key and the legacy shared token keep their old behaviour', async () => {
  await withSidecar({ pcClaimsCloudAgents: true, workerToken: 'x'.repeat(32) }, async (call) => {
    await register(call, 'hermes-cloud', 'r-h');
    const legacy = await poll(call, 'x'.repeat(32));
    assert.equal(legacy.json.lease.agentSlug, 'hermes-cloud');
    await register(call, 'codex', 'r-c');
    assert.equal((await poll(call, 'agent-key')).json.lease.agentSlug, 'codex');
  });
});

test('cloud worker lease completes the run and the shim sees the result', async () => {
  await withSidecar({}, async (call) => {
    await register(call, 'hermes-cloud', 'r-done');
    const { json } = await poll(call, 'cloud-key');
    const id = json.lease.leaseId;
    assert.equal((await call('POST', `/worker-leases/${id}/heartbeat`, { token: 'cloud-key', body: {} })).status, 200);
    const done = await call('POST', `/worker-leases/${id}/complete`, {
      token: 'cloud-key',
      body: { exitCode: 0, summary: 'all good' },
    });
    assert.equal(done.status, 200);
    const state = await call('GET', '/remote-runs/r-done', { token: 'hermes-cloud' });
    assert.equal(state.json.status, 'done');
    assert.equal(state.json.summary, 'all good');
    // A second complete is fenced.
    assert.equal((await call('POST', `/worker-leases/${id}/complete`, { token: 'cloud-key', body: {} })).status, 410);
  });
});

test('status shows the rollback switch and who last polled', async () => {
  await withSidecar({ pcClaimsCloudAgents: false }, async (call) => {
    await poll(call, 'cloud-key');
    await poll(call, 'pc-key');
    const { json } = await call('GET', '/worker-leases/status', { token: 'pc-key' });
    assert.equal(json.pcClaimsCloudAgents, false);
    assert.ok(json.lastPoll.cloud.at > 0);
    assert.ok(json.lastPoll.pc.at > 0);
  });
});

test('new assignments and recovery share worker slots without starving either queue', async () => {
  await withSidecar({}, async (call) => {
    for (const runId of ['r1', 'r2', 'n1', 'n2']) {
      registeredRuns.set(runId, 'codex');
      const reason = runId.startsWith('r') ? 'issue_recovery_action_restored' : 'issue_assigned';
      const env = { PAPERCLIP_TASK_ID: `issue-${runId}`, PAPERCLIP_WAKE_REASON: reason };
      assert.equal((await call('POST', '/remote-runs', { token: 'codex', body: { runId, env } })).status, 202);
    }
    for (const id of ['n1', 'r1', 'n2', 'r2']) {
      const lease = (await poll(call, 'agent-key')).json.lease;
      assert.equal(lease.runId, id);
      assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/release`, {token:'agent-key',body:{}})).status,200);
    }
  });
});

const drain = (call) => call('GET', '/worker-leases/drain-readiness', { token: 'pc-key' });

test('drain distinguishes queued, leased and terminal results before the shim reads them', async () => {
  await withSidecar({}, async (call) => {
    const snapshot = async (expected) => {
      const { status, json } = await drain(call);
      assert.equal(status, 200);
      assert.deepEqual(json, {
        ok: true, admission: 'unknown', inFlightAdmissions: 0, bootReconciliationPending: false,
        queued: 0, running: 0, terminalUncollected: 0, activeLeases: 0, unknownRuns: 0, unadoptableRuns: 0, adoptedRuns: 0,
        sidecarIdle: false, lastSkipReasons: { at: null, counts: {} }, ...expected,
      });
    };
    await snapshot({ sidecarIdle: true });
    await register(call, 'hermes-cloud', 'r-drain');
    await snapshot({ queued: 1 });
    const { json: { lease } } = await poll(call, 'cloud-key');
    // Granted but not yet confirmed by a heartbeat: a restart would fence it (unadoptable).
    await snapshot({ running: 1, activeLeases: 1, unadoptableRuns: 1 });
    assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'cloud-key' })).status, 200);
    await snapshot({ running: 1, activeLeases: 1 });
    await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
      token: 'cloud-key', body: { exitCode: 0, summary: 'synthetic result' },
    });
    await snapshot({ terminalUncollected: 1 });
    assert.equal((await call('GET', '/remote-runs/r-drain', { token: 'codex' })).status, 403);
    await snapshot({ terminalUncollected: 1 });
    assert.equal((await call('GET', '/remote-runs/r-drain', { token: 'hermes-cloud' })).json.status, 'done');
    await snapshot({ sidecarIdle: true });
  });
});

test('drain blocks during an in-flight registration before the queue record exists', { timeout: 5000 }, async () => {
  let entered;
  let unblock;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const blocked = new Promise((resolve) => { unblock = resolve; });
  await withSidecar({ verifyRunToken: async (token) => {
    entered();
    await blocked;
    return verifyRunToken(token);
  } }, async (call) => {
    const pending = register(call, 'hermes-cloud', 'r-wait');
    try {
      await enteredPromise;
      const { status, json } = await drain(call);
      assert.equal(status, 200);
      assert.equal(json.queued, 0);
      assert.equal(json.inFlightAdmissions, 1);
      assert.equal(json.sidecarIdle, false);
    } finally {
      unblock();
      await pending;
    }
  });
});

test('a cancelled run without a served result blocks drain; duplicate cancellation does not uncollect it', async () => {
  await withSidecar({}, async (call) => {
    await register(call, 'hermes-cloud', 'r-cancel');
    const cancel = () => call('POST', '/remote-runs/r-cancel/cancel', { token: 'hermes-cloud' });
    assert.equal((await cancel()).json.status, 'cancelled');
    assert.equal((await drain(call)).json.terminalUncollected, 1);
    assert.equal((await drain(call)).json.sidecarIdle, false);
    assert.equal((await call('GET', '/remote-runs/r-cancel', { token: 'hermes-cloud' })).json.status, 'cancelled');
    assert.equal((await cancel()).json.status, 'cancelled');
    assert.equal((await drain(call)).json.terminalUncollected, 0);
  });
});

test('collecting tracked terminal results does not clear a drain accounting overflow', async () => {
  await withSidecar({ maxRemoteRuns: 1 }, async (call) => {
    for (const run of ['overflow-first', 'overflow-second']) {
      assert.equal((await register(call, 'hermes-cloud', run)).status, 202);
      assert.equal((await call('POST', `/remote-runs/${run}/cancel`, { token: 'hermes-cloud' })).json.status, 'cancelled');
    }
    assert.equal((await call('GET', '/remote-runs/overflow-first', { token: 'hermes-cloud' })).json.status, 'cancelled');
    const { json } = await drain(call);
    assert.equal(json.terminalUncollected, 0);
    assert.equal(json.unknownRuns, 1);
    assert.equal(json.sidecarIdle, false);
  });
});

test('readiness requires worker auth and makes no upstream requests or boot reconciliation', async () => {
  const { createServer } = await import('node:http');
  let requests = 0;
  const upstream = createServer((_req, res) => { requests++; res.end('[]'); });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  try {
    await withSidecar({ remoteRunsOnly: false, paperclipPort: upstream.address().port }, async (call) => {
      assert.equal((await call('GET', '/worker-leases/drain-readiness')).status, 401);
      for (let i = 0; i < 2; i++) {
        const { status, json, headers } = await drain(call);
        assert.equal(status, 200);
        assert.equal(headers.get('cache-control'), 'no-store');
        assert.equal(json.bootReconciliationPending, true);
        assert.equal(json.sidecarIdle, false);
      }
      assert.equal(requests, 0);
      // Legacy status retains its reconciliation behavior: the two paths aren't interchangeable.
      await call('GET', '/worker-leases/status', { token: 'pc-key' });
      assert.ok(requests > 0);
      assert.equal((await drain(call)).json.bootReconciliationPending, false);
    });
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
  }
});

for (const failure of ['503', 'malformed', 'partial', 'missing-scope-proof', 'bad-row', 'missing-agent']) {
  test(`legacy boot stays pending on ${failure} and recovers once after cooldown`, async () => {
    let now = Date.now();
    let healthy = false;
    let issueReads = 0;
    let rosterReads = 0;
    const issue = { id: 'legacy-issue', status: 'in_progress', assigneeAgentId: 'legacy-agent' };
    const upstream = createServer((req, res) => {
      if (req.url === '/api/companies/example/agents') {
        rosterReads++;
        return res.end(JSON.stringify(healthy ? [{ id: 'legacy-agent', name: 'codex' }] : []));
      }
      if (req.url !== '/api/companies/example/issues?status=in_progress') {
        // A healthy unscoped fallback must not mask an unverified company response.
        return res.end('[]');
      }
      issueReads++;
      if (healthy || failure !== 'missing-scope-proof') res.setHeader('X-Paperclip-Has-More', 'false');
      if (!healthy) {
        if (failure === '503') { res.statusCode = 503; return res.end('[]'); }
        if (failure === 'malformed') return res.end('{');
        if (failure === 'partial') { res.setHeader('X-Paperclip-Has-More', 'true'); return res.end('[]'); }
        if (failure === 'bad-row') return res.end(JSON.stringify([issue, { status: 'in_progress' }]));
      }
      return res.end(JSON.stringify([issue]));
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    try {
      await runSidecar({ remoteRunsOnly: false, companyId: 'example', nowFn: () => now,
        paperclipHost: '127.0.0.1', paperclipPort: upstream.address().port }, async (call) => {
        const status = () => call('GET', '/worker-leases/status', { token: 'pc-key' });
        const failed = await Promise.all([status(), status(), status()]);
        assert.ok(failed.every(({ status }) => status === 503));
        const before = (await drain(call)).json;
        assert.equal(before.bootReconciliationPending, true);
        assert.equal(before.sidecarIdle, false);
        assert.equal(before.activeLeases, 0);
        assert.equal(issueReads, 2);
        healthy = true;
        await status();
        assert.equal(issueReads, 2);
        now += 5_001;
        const recovered = await Promise.all([status(), status(), status()]);
        assert.equal(issueReads, 3);
        assert.equal(rosterReads, failure === 'missing-agent' ? 3 : 1);
        for (const { json } of recovered) {
          assert.equal(json.activeLeases.length, 1);
          assert.equal(json.activeLeases[0].issueId, issue.id);
        }
        const after = (await drain(call)).json;
        assert.equal(after.bootReconciliationPending, false);
        assert.equal(after.activeLeases, 1);
        assert.equal(after.sidecarIdle, false);
      });
    } finally {
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
}

test('readiness does not expire a queued run, but a real poll does and leaves a terminal receipt', async () => {
  let now = Date.now();
  // Advance the fixture clock without racing the automatic wall-clock expiry timer.
  const maxQueueMs = 60_000;
  await withSidecar({ nowFn: () => now, maxQueueMs }, async (call) => {
    assert.equal((await register(call, 'hermes-cloud', 'r-expire')).status, 202);
    now += maxQueueMs + 1;
    const before = (await drain(call)).json;
    assert.equal(before.queued, 1);
    assert.equal(before.terminalUncollected, 0);
    assert.deepEqual((await drain(call)).json, before);
    assert.equal((await poll(call, 'cloud-key')).json.lease ?? null, null);
    const after = (await drain(call)).json;
    assert.equal(after.queued, 0);
    assert.equal(after.terminalUncollected, 1);
    assert.equal(after.sidecarIdle, false);
    const result = await call('GET', '/remote-runs/r-expire', { token: 'hermes-cloud' });
    assert.equal(result.json.status, 'failed');
    assert.equal(result.json.reason, 'queue_unclaimed');
    assert.equal((await drain(call)).json.sidecarIdle, true);
  });
});

test('stale assignment rejects completion; no lease does not hide the unresolved run', async () => {
  await withSidecar({}, async (call) => {
    assert.equal((await register(call, 'hermes-cloud', 'r-stale')).status, 202);
    const { json: { lease } } = await poll(call, 'cloud-key');
    registeredRuns.delete('r-stale');
    const result = await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
      token: 'cloud-key', body: { exitCode: 0, summary: 'must not be credited' },
    });
    assert.equal(result.status, 409);
    assert.equal(result.json.error, 'lease_revoked');
    const snapshot = (await drain(call)).json;
    assert.equal(snapshot.activeLeases, 0);
    assert.equal(snapshot.terminalUncollected, 1);
    assert.equal(snapshot.sidecarIdle, false);
    const reconciled = await call('GET', '/remote-runs/r-stale', { token: 'hermes-cloud' });
    assert.equal(reconciled.json.status, 'failed');
    assert.equal(reconciled.json.exitCode, 1);
    assert.equal((await drain(call)).json.sidecarIdle, true);
  });
});

for (const code of [404, 409]) {
  test(`shim stops after ${code} and never re-registers`, { timeout: 5000 }, async () => {
    const calls = [];
    const fixture = createServer((req, res) => {
      calls.push(`${req.method} ${req.url}`);
      req.resume();
      res.writeHead(req.method === 'POST' ? 202 : code, { 'content-type': 'application/json' });
      res.end(req.method === 'POST' ? '{"ok":true}' : '{}');
    });
    await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve));
    try {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./paperclip-remote-run.mjs', import.meta.url))], {
          env: {
            PAPERCLIP_RUN_ID: 'r-shim', PAPERCLIP_API_KEY: 'synthetic', PAPERCLIP_REMOTE_RUN_POLL_MS: '1',
            PAPERCLIP_REMOTE_RUN_SIDECAR: `http://127.0.0.1:${fixture.address().port}`,
          },
          stdio: ['ignore', 'ignore', 'pipe'], timeout: 3000,
        });
        let stderr = '';
        child.stderr.on('data', (data) => { stderr += data; });
        child.once('error', reject);
        child.once('close', (exitCode) => resolve({ exitCode, stderr }));
      });
      assert.equal(result.exitCode, 4, result.stderr);
      assert.match(result.stderr, /reconciliation required; not resubmitting/);
      assert.deepEqual(calls, ['POST /remote-runs', 'GET /remote-runs/r-shim']);
    } finally {
      await new Promise((resolve) => fixture.close(resolve));
    }
  });
}

test('an unknown worker key is refused', async () => {
  await withSidecar({}, async (call) => {
    assert.equal((await poll(call, 'nope')).status, 401);
  });
});

const legacyIssue = { id: 'legacy-issue', status: 'todo', assigneeAgentId: 'codex' };
const legacyWakeup = { id: 'legacy-wakeup', issueId: legacyIssue.id, agentId: 'codex', status: 'queued' };
const issuePath = `/api/issues/${legacyIssue.id}`;
const consumePath = `/api/agent-wakeup-requests/${legacyWakeup.id}/consume`;
const listLeases = (call) => call('GET', '/worker-leases/status', { token: 'pc-key' });
const leaseAction = (call, id, action, body, token = 'pc-key') =>
  call('POST', `/worker-leases/${id}/${action}`, { token, body });

async function withLegacyUpstream({ wakeup = false, reply, afterIssueRead }, fn) {
  let current = legacyIssue;
  const writes = [];
  const dir = mkdtempSync(join(tmpdir(), 'legacy-'));
  const upstream = createServer(async (req, res) => {
    if (req.method === 'GET') {
      if (req.url === issuePath) {
        res.end(JSON.stringify(current));
        current = afterIssueRead?.(current) ?? current;
        return;
      }
      const data = req.url === '/api/issues?status=todo' ? [legacyIssue]
        : wakeup && req.url === '/api/agent-wakeup-requests?status=queued' ? [legacyWakeup] : [];
      return res.end(JSON.stringify(data));
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const write = { method: req.method, path: req.url, body: JSON.parse(Buffer.concat(chunks)) };
    writes.push(write);
    const response = reply?.(write);
    if (response === 'disconnect') return res.destroy();
    if (!response) current = write.path.endsWith('/checkout')
      ? { ...legacyIssue, status: 'in_progress', checkedOutBy: write.body.leaseId }
      : { ...current, status: write.body.status || current.status, checkedOutBy: null };
    const [status, json] = response ?? [200, { issue: current }];
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  try {
    await fn({ paperclipHost: '127.0.0.1', paperclipPort: upstream.address().port,
      automationKey: 'synthetic-automation', stateFile: join(dir, 'state.json'), remoteRunsOnly: false }, writes, () => current);
  } finally {
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

test('legacy release cannot clear a replacement checkout for the same agent', async () => {
  let replaceOnRead = false;
  await withLegacyUpstream({ afterIssueRead: (issue) => {
    if (!replaceOnRead) return;
    replaceOnRead = false;
    return { ...issue, checkedOutBy: 'replacement' };
  } }, (opts, writes, current) => withSidecar(opts, async (call) => {
    const { leaseId } = (await poll(call, 'pc-key')).json.lease;
    replaceOnRead = true;
    const result = await leaseAction(call, leaseId, 'release');
    assert.equal(result.status, 502);
    assert.equal(result.json.disposition, undefined);
    assert.deepEqual(writes.map(({ path }) => path), [`${issuePath}/checkout`]);
    assert.equal(current().checkedOutBy, 'replacement');
    assert.equal((await listLeases(call)).json.legacyClaimHolds[legacyIssue.id].stage, 'settlement');
  }));
});

test('interrupted legacy checkout is held instead of sending an unsafe release', async () => {
  let estopFile;
  await withLegacyUpstream({ reply: (write) => {
    if (write.path.endsWith('/checkout')) writeFileSync(estopFile, JSON.stringify({ active: true }));
  } }, (opts, writes, current) => {
    estopFile = `${opts.stateFile}.estop`;
    return withSidecar({ ...opts, estopFile }, async (call) => {
      assert.equal((await poll(call, 'pc-key')).status, 503);
      assert.deepEqual(writes.map(({ path }) => path), [`${issuePath}/checkout`]);
      assert.equal(current().checkedOutBy, writes[0].body.leaseId);
      const state = JSON.parse(readFileSync(opts.stateFile, 'utf8'));
      assert.equal(state.legacyClaimHolds[legacyIssue.id].stage, 'release');
      assert.deepEqual(state.activeLeases, {});
    });
  });
});

test('legacy complete requires an explicit disposition without losing ownership', async () => {
  await withLegacyUpstream({}, (opts, writes) => withSidecar(opts, async (call) => {
    const id = (await poll(call, 'pc-key')).json.lease.leaseId;
    assert.equal((await leaseAction(call, id, 'complete', { status: 'done' }, 'cloud-key')).status, 403);
    for (const body of [{}, { exitCode: 0 }, { status: '  ' }, { status: true }]) {
      assert.equal((await leaseAction(call, id, 'complete', body)).status, 400);
    }
    assert.equal(writes.length, 1);
    assert.equal((await leaseAction(call, id, 'heartbeat')).status, 200);
    assert.equal((await leaseAction(call, id, 'complete', { status: 'done' })).status, 409);
    assert.equal(writes.length, 1);
    assert.equal((await leaseAction(call, id, 'heartbeat')).status, 200);
  }));
});

for (const action of ['complete', 'release', 'force-release']) {
  test(`legacy ${action} refuses an unsafe write and retains the lease`, async () => {
    await withLegacyUpstream({ reply: (write) => {
      if (!write.path.endsWith('/checkout')) throw new Error('unexpected upstream write');
    } }, (opts, writes) => withSidecar(opts, async (call) => {
      const id = (await poll(call, 'pc-key')).json.lease.leaseId;
      const settle = () => action === 'force-release'
        ? call('POST', '/admin/force-release', { token: 'pc-key', body: { leaseId: id } })
        : leaseAction(call, id, action, { status: 'done' });
      const result = await settle();
      assert.equal(result.status, action === 'release' ? 502 : 409);
      if (action === 'release') {
        assert.equal(result.json.reason, 'legacy_release_requires_atomic_ownership');
        const retry = await settle();
        assert.equal(retry.status, 409);
        assert.equal(retry.json.error, 'legacy_settlement_held');
      }
      assert.equal(writes.length, 1);
      assert.equal((await leaseAction(call, id, 'heartbeat')).status, 200);
    }));
  });
}

test('legacy checkout conflict neither force releases nor consumes the wakeup', async () => {
  await withLegacyUpstream({ wakeup: true, reply: () => [409, {
    details: { status: 'todo', executionRunId: 'another-run', checkoutRunId: null },
  }] }, (opts, writes) => withSidecar(opts, async (call) => {
    const result = await poll(call, 'pc-key');
    assert.equal(result.json.lease, null);
    assert.deepEqual(writes.map(({ path }) => path), [`${issuePath}/checkout`]);
    assert.equal((await listLeases(call)).json.activeLeases.length, 0);
  }));
});

for (const [stage, response] of [
  ['checkout', 'disconnect'], ['checkout', 503], ['checkout', 202], ['checkout', 200],
  ['consume', 'disconnect'], ['consume', 409], ['consume', 202], ['consume', 200],
]) {
  test(`legacy ${stage} ${response} holds and reports without dispatch or replay`, async () => {
    const ambiguousPath = stage === 'checkout' ? `${issuePath}/checkout` : consumePath;
    await withLegacyUpstream({ wakeup: true, reply: (write) => {
      if (write.path === ambiguousPath) return response === 'disconnect' ? response
        : [response, stage === 'consume' && response === 200 ? { consumed: false } : {}];
    } }, (opts, writes) => withSidecar(opts, async (call) => {
      const result = await poll(call, 'pc-key');
      const status = (await listLeases(call)).json;
      const next = await poll(call, 'pc-key');
      assert.deepEqual(writes.map(({ path }) => path), stage === 'checkout'
        ? [`${issuePath}/checkout`] : [`${issuePath}/checkout`, consumePath]);
      assert.equal(result.status, 502);
      assert.equal(result.json.error, 'legacy_claim_held');
      assert.equal(result.json.stage, stage);
      assert.equal(result.json.upstreamStatus, response === 'disconnect' ? undefined : response);
      assert.deepEqual(status.activeLeases, []);
      assert.equal(next.json.lease, null);
      assert.equal(status.legacyClaimHolds[legacyIssue.id].stage, stage);
    }));
  });
}

for (const [name, stage, reply] of [
  ['unchanged todo checkout', 'checkout', write => write.path.endsWith('/checkout') ? [200, { issue: legacyIssue }] : undefined],
  ['empty 204 wakeup consume', 'consume', write => write.path === consumePath ? [204] : undefined],
]) {
  test(`legacy ${name} is held without dispatch or recorded consumption`, async () => {
    await withLegacyUpstream({ wakeup: true, reply }, (opts, writes) => withSidecar(opts, async (call) => {
      const result = await poll(call, 'pc-key');
      assert.equal(result.status, 502);
      assert.equal(result.json.stage, stage);
      assert.equal(result.json.lease, undefined);
      const state = JSON.parse(readFileSync(opts.stateFile, 'utf8'));
      assert.deepEqual(state.activeLeases, {});
      assert.deepEqual(state.consumedWakeups, {});
      assert.deepEqual(writes.map(({ path }) => path), stage === 'checkout'
        ? [`${issuePath}/checkout`] : [`${issuePath}/checkout`, consumePath]);
    }));
  });
}

test('legacy wakeup waits for availability and dispatches after confirmed checkout and consume', async (t) => {
  const setBlocked = availabilityFixture(t);
  setBlocked(true);
  await withLegacyUpstream({ wakeup: true, reply: (write) => {
    if (write.path === consumePath) return [200, { consumed: true }];
  } }, (opts, writes) => withSidecar(opts, async (call) => {
    assert.equal((await poll(call, 'pc-key')).json.lease, null);
    assert.deepEqual(writes, []);
    setBlocked(false);
    const result = await poll(call, 'pc-key');
    assert.equal(result.status, 200);
    assert.equal(result.json.lease.wakeupId, legacyWakeup.id);
    assert.deepEqual(writes.map(({ path }) => path), [`${issuePath}/checkout`, consumePath]);
    assert.equal(writes[1].body.leaseId, result.json.lease.leaseId);
    assert.ok(JSON.parse(readFileSync(opts.stateFile, 'utf8')).consumedWakeups[legacyWakeup.id]);
  }));
});

test('legacy consume hold survives a restart without recording consumption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const stateFile = join(dir, 'leases.json');
  try {
    await withLegacyUpstream({ wakeup: true, reply: (write) => {
      if (write.path === consumePath) return 'disconnect';
    } }, async (opts, writes) => {
      await withSidecar({ ...opts, stateFile }, async (call) => {
        assert.equal((await poll(call, 'pc-key')).json.stage, 'consume');
      });
      const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
      assert.deepEqual(saved.consumedWakeups, {});
      assert.deepEqual(saved.activeLeases, {});
      await withSidecar({ ...opts, stateFile }, async (call) => {
        assert.equal((await poll(call, 'pc-key')).json.lease, null);
        assert.equal((await listLeases(call)).json.legacyClaimHolds[legacyIssue.id].stage, 'consume');
      });
      assert.deepEqual(writes.map(({ path }) => path), [`${issuePath}/checkout`, consumePath]);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one project runs two PC jobs at once by default; the third waits on the project limit', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    for (const runId of ['p1', 'p2', 'p3']) {
      runProjects.set(runId, { projectId: 'agent-ops' });
      assert.equal((await register(call, 'codex', runId)).status, 202);
    }
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'p1');
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'p2');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('the repo limit still allows one job per repo, across projects too', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    runProjects.set('q1', { projectId: 'proj-a', repoUrl: 'https://github.com/example/one.git' });
    runProjects.set('q2', { projectId: 'proj-b', repoUrl: 'https://github.com/example/one' });
    runProjects.set('q3', { projectId: 'proj-c', repoUrl: 'https://github.com/example/two' });
    for (const runId of ['q1', 'q2', 'q3']) assert.equal((await register(call, 'codex', runId)).status, 202);
    const first = (await poll(call, 'agent-key')).json.lease;
    const second = (await poll(call, 'agent-key')).json.lease;
    assert.deepEqual([first.runId, second.runId], ['q1', 'q3']);
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('maxProjectWip 1 restores one job per project', async () => {
  await withSidecar({ maxPcGlobalWip: 5, maxProjectWip: 1 }, async (call) => {
    for (const runId of ['s1', 's2']) {
      runProjects.set(runId, { projectId: 'agent-ops' });
      assert.equal((await register(call, 'codex', runId)).status, 202);
    }
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 's1');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('a shared workspace folder without a repo URL does not serialise (two per project)', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    for (const runId of ['w1', 'w2']) {
      runProjects.set(runId, { projectId: 'agent-ops', cwd: '/srv/ws', pcCwd: 'C:\\Work\\Ops' });
      assert.equal((await register(call, 'codex', runId)).status, 202);
    }
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'w1');
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'w2');
  });
});

test('a repo in a non-primary workspace is shared across projects and serialises', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    runProjects.set('x1', { projectId: 'agent-ops', workspaces: [{ repoUrl: 'https://github.com/example/ops.git' }] });
    runProjects.set('x2', { projectId: 'other', repoUrl: 'https://GitHub.com/example/ops/' });
    for (const runId of ['x1', 'x2']) assert.equal((await register(call, 'codex', runId)).status, 202);
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'x1');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('an unreadable project runs only one job at a time', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    for (const runId of ['u1', 'u2']) {
      runProjects.set(runId, { projectId: 'agent-ops', unreadable: true });
      assert.equal((await register(call, 'codex', runId)).status, 202);
    }
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'u1');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('a queued task with projectId null is offered when slots are free', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    runProjects.set('np1', { projectId: null });
    assert.equal((await register(call, 'codex', 'np1')).status, 202);
    const lease = (await poll(call, 'agent-key')).json.lease;
    assert.equal(lease.runId, 'np1');
    assert.equal(lease.projectId, NO_PROJECT_BUCKET);
  });
});

test('the per-project cap still applies to the no-project bucket', async () => {
  await withSidecar({ maxPcGlobalWip: 5, maxProjectWip: 1 }, async (call) => {
    for (const runId of ['np2', 'np3']) {
      runProjects.set(runId, { projectId: null });
      assert.equal((await register(call, 'codex', runId)).status, 202);
    }
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'np2');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('the global PC cap still applies to no-project tasks', async () => {
  await withSidecar({ maxPcGlobalWip: 1 }, async (call) => {
    runProjects.set('np4', { projectId: null });
    runProjects.set('np5', { projectId: 'agent-ops' });
    for (const runId of ['np4', 'np5']) assert.equal((await register(call, 'codex', runId)).status, 202);
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'np4');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('a task whose issue has no projectId at all still fails closed', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    runProjects.set('np6', { projectId: undefined });
    assert.equal((await register(call, 'codex', 'np6')).status, 202);
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('a task whose project cannot be read still fails closed to one job at a time', async () => {
  await withSidecar({ maxPcGlobalWip: 5 }, async (call) => {
    for (const runId of ['pe1', 'pe2']) {
      runProjects.set(runId, { projectId: 'broken-project', unreadable: true });
      assert.equal((await register(call, 'codex', runId)).status, 202);
    }
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'pe1');
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
  });
});

test('a slow token check gets the longer upstream timeout; claim reads keep the short one', async () => {
  agentsMeDelayMs = 250;
  try {
    await withSidecar({ verifyRunToken: null, requestTimeoutMs: 100, upstreamTimeoutMs: 1000 }, async (call) => {
      registeredRuns.set('slow-me', 'codex');
      const r = await call('POST', '/remote-runs', { token: 'codex', body: { runId: 'slow-me', env: { PAPERCLIP_TASK_ID: 'issue-slow-me' } } });
      assert.equal(r.status, 202);
    });
    await withSidecar({ verifyRunToken: null, requestTimeoutMs: 100, upstreamTimeoutMs: 120 }, async (call) => {
      registeredRuns.set('too-slow', 'codex');
      const r = await call('POST', '/remote-runs', { token: 'codex', body: { runId: 'too-slow', env: { PAPERCLIP_TASK_ID: 'issue-too-slow' } } });
      assert.equal(r.status, 503);
      assert.equal(r.json.error, 'upstream_timeout');
    });
  } finally { agentsMeDelayMs = 0; }
});

test('token-check timeout on register returns 503 upstream_timeout', async () => {
  agentsMeDelayMs = 250;
  try {
    await withSidecar({ verifyRunToken: null, requestTimeoutMs: 100, upstreamTimeoutMs: 80 }, async (call) => {
      registeredRuns.set('reg-timeout', 'codex');
      const r = await call('POST', '/remote-runs', {
        token: 'codex', body: { runId: 'reg-timeout', env: { PAPERCLIP_TASK_ID: 'issue-reg-timeout' } },
      });
      assert.equal(r.status, 503);
      assert.equal(r.json.error, 'upstream_timeout');
      assert.equal((await runStatus(call, 'reg-timeout')).status, 404);
    });
  } finally { agentsMeDelayMs = 0; }
});

test('Paperclip 5xx on register token check returns 503 upstream_timeout', async () => {
  const upstream = createServer((req, res) => {
    if (req.url === '/api/agents/me') {
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end('{"error":"busy"}');
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  try {
    await runSidecar({
      paperclipPort: upstream.address().port, verifyRunToken: null, remoteRunsOnly: true,
    }, async (call) => {
      const r = await call('POST', '/remote-runs', {
        token: 'codex', body: { runId: 'reg-5xx', env: { PAPERCLIP_TASK_ID: 'issue-reg-5xx' } },
      });
      assert.equal(r.status, 503);
      assert.equal(r.json.error, 'upstream_timeout');
    });
  } finally {
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('a 5xx is logged with the route masked and secrets redacted', async () => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    await withSidecar({ verifyRunToken: async () => {
      throw new Error('timed out Bearer secret-xyz PAPERCLIP_API_KEY=abc123 tok_0123456789abcdef0123456789abcdef');
    } }, async (call) => {
      assert.equal((await register(call, 'codex', 'fail-1')).status, 500);
    });
  } finally { console.error = orig; }
  const line = logged.find((l) => l.includes('/remote-runs'));
  assert.ok(line && line.includes('-> 500') && line.includes('timed out'), String(line));
  for (const bad of ['secret-xyz', 'abc123', 'tok_0123456789abcdef']) assert.ok(!line.includes(bad), line);
});

test('one roster read per scan, and a not-ready run is not re-read within the recheck window', async () => {
  await withSidecar({}, async (call) => {
    for (const runId of ['c1', 'c2']) {
      registeredRuns.set(runId, 'codex');
      assert.equal((await call('POST', '/remote-runs', { token: 'codex', body: { runId, env: { PAPERCLIP_TASK_ID: 'issue-mismatch' } } })).status, 202);
    }
    assert.equal((await register(call, 'codex', 'c3')).status, 202);
    boardHits.agents = 0;
    assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'c3');
    assert.equal(boardHits.agents, 1);
  });
  await withSidecar({ candidateRecheckMs: 60_000 }, async (call) => {
    registeredRuns.set('nr', 'codex');
    assert.equal((await call('POST', '/remote-runs', { token: 'codex', body: { runId: 'nr', env: { PAPERCLIP_TASK_ID: 'issue-other' } } })).status, 202);
    boardHits.runs = 0;
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
    const afterFirst = boardHits.runs;
    assert.ok(afterFirst >= 1);
    assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
    assert.equal(boardHits.runs, afterFirst);
  });
});

test('an orphaned remote lease settles its ledger row after a restart, and stays fenced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  let now = 1000;
  const opts = { stateFile: join(dir, 'leases.json'), nowFn: () => now };
  try {
    let leaseId;
    await withSidecar(opts, async (call) => {
      await register(call, 'codex', 'orphan');
      leaseId = (await poll(call, 'pc-key')).json.lease.leaseId;
    });
    forgetAdoptable(opts.stateFile);
    await withSidecar(opts, async (call) => {
      assert.ok((await drain(call)).json.unknownRuns > 0, 'the restart leaves an unsettled run');
      now += 24 * 60 * 60 * 1000; // past the lease TTL
      await poll(call, 'pc-key'); // any claim scan expires the lease
      const snapshot = (await drain(call)).json;
      assert.equal(snapshot.unknownRuns, 0);
      assert.equal(snapshot.activeLeases, 0);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 409);
      assert.equal((await register(call, 'codex', 'orphan')).status, 409, 'the run id stays fenced');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('PAPERCLIP_PC_GLOBAL_WIP raises the PC job limit; bad values keep the default of 2', async () => {
  const prev = process.env.PAPERCLIP_PC_GLOBAL_WIP;
  try {
    for (const [value, expected] of [['3', 3], ['0', 2], ['abc', 2], ['2.5', 2]]) {
      process.env.PAPERCLIP_PC_GLOBAL_WIP = value;
      await withSidecar({ maxProjectWip: 10, maxRepoWip: 10 }, async (call) => {
        const ids = ['g1', 'g2', 'g3', 'g4'].map((id) => `${id}-${value}`);
        ids.forEach((runId, i) => runProjects.set(runId, { projectId: `proj-${value}-${i}` }));
        for (const runId of ids) assert.equal((await register(call, 'codex', runId)).status, 202);
        let claimed = 0;
        for (let i = 0; i < 4; i++) if ((await poll(call, 'agent-key')).json.lease) claimed++;
        assert.equal(claimed, expected, `PAPERCLIP_PC_GLOBAL_WIP=${value}`);
      });
    }
  } finally {
    if (prev === undefined) delete process.env.PAPERCLIP_PC_GLOBAL_WIP; else process.env.PAPERCLIP_PC_GLOBAL_WIP = prev;
  }
});

test('an agent marked error after a failed run is still claimed; a paused agent is not', async () => {
  try {
    await withSidecar({}, async (call) => {
      agentStatus.set('codex', 'error');
      runProjects.set('err-1', { projectId: 'proj-err-1' });
      assert.equal((await register(call, 'codex', 'err-1')).status, 202);
      assert.equal((await poll(call, 'agent-key')).json.lease.runId, 'err-1');
    });
    await withSidecar({}, async (call) => {
      agentStatus.set('codex', 'paused');
      runProjects.set('pause-1', { projectId: 'proj-pause-1' });
      assert.equal((await register(call, 'codex', 'pause-1')).status, 202);
      assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
    });
  } finally { agentStatus.clear(); }
});

test('PAPERCLIP_OPENCLAW_LOCAL_WIP raises the openclaw-local limit; bad values keep 1', async () => {
  const prev = process.env.PAPERCLIP_OPENCLAW_LOCAL_WIP;
  try {
    for (const [value, expected] of [['3', 3], ['0', 1], ['x', 1]]) {
      process.env.PAPERCLIP_OPENCLAW_LOCAL_WIP = value;
      await withSidecar({ maxPcGlobalWip: 10, maxProjectWip: 10, maxRepoWip: 10 }, async (call) => {
        const ids = ['o1', 'o2', 'o3', 'o4'].map((id) => `${id}-${value}`);
        ids.forEach((runId, i) => runProjects.set(runId, { projectId: `oc-${value}-${i}` }));
        for (const runId of ids) assert.equal((await register(call, 'openclaw-local', runId)).status, 202);
        let claimed = 0;
        for (let i = 0; i < 4; i++) if ((await poll(call, 'pc-key')).json.lease) claimed++;
        assert.equal(claimed, expected, `PAPERCLIP_OPENCLAW_LOCAL_WIP=${value}`);
      });
    }
  } finally {
    if (prev === undefined) delete process.env.PAPERCLIP_OPENCLAW_LOCAL_WIP; else process.env.PAPERCLIP_OPENCLAW_LOCAL_WIP = prev;
  }
});

// Adopt on boot: a sidecar restart keeps a live leased run instead of failing it as lease_lost.
const adoptableRows = (stateFile) => {
  const db = new DatabaseSync(`${stateFile}.runs.sqlite`, { readOnly: true });
  try { return db.prepare('SELECT * FROM adoptable_runs').all().map((row) => ({ ...row })); } finally { db.close(); }
};
const runKey = (runId) => createHash('sha256').update(runId).digest('hex');
const RAW_RUN_TOKEN = 'synthetic-run-token-adopt-7f3a9c';
const tokenAgent = async (token) => ({ agentId: token === RAW_RUN_TOKEN ? 'codex' : token });

test('restart adopts a fresh leased run: heartbeat and completion succeed, the record is removed and the run is not re-claimed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-'));
  const stateFile = join(dir, 'leases.json');
  const runId = 'adopt-fresh';
  let now = 50_000;
  const opts = { stateFile, nowFn: () => now, verifyRunToken: tokenAgent };
  const registerRaw = (call) => {
    registeredRuns.set(runId, 'codex');
    return call('POST', '/remote-runs', { token: RAW_RUN_TOKEN, body: { runId, env: { PAPERCLIP_TASK_ID: `issue-${runId}` } } });
  };
  try {
    let leaseId;
    await withSidecar(opts, async (call) => {
      assert.equal((await registerRaw(call)).status, 202);
      ({ leaseId } = (await poll(call, 'pc-key')).json.lease);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 200);
      const rows = adoptableRows(stateFile);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, runKey(runId));
      assert.equal(rows[0].leaseId, leaseId);
      assert.equal(rows[0].tokenHash, runKey(RAW_RUN_TOKEN));
    });
    // Persisted state never holds the raw run token or the run's env.
    assert.doesNotMatch(readFileSync(stateFile, 'utf8'), new RegExp(RAW_RUN_TOKEN));
    assert.doesNotMatch(readFileSync(`${stateFile}.runs.sqlite`, 'latin1'), new RegExp(`${RAW_RUN_TOKEN}|PAPERCLIP_|codex`));
    now += 60_000;
    await withSidecar(opts, async (call) => {
      registeredRuns.set(runId, 'codex');
      const readiness = (await drain(call)).json;
      assert.equal(readiness.adoptedRuns, 1);
      assert.equal(readiness.running, 1);
      assert.equal(readiness.unknownRuns, 0);
      assert.equal(readiness.sidecarIdle, false);
      const status = await call('GET', `/remote-runs/${runId}`, { token: RAW_RUN_TOKEN });
      assert.equal(status.status, 200);
      assert.equal(status.json.status, 'leased');
      assert.equal((await call('GET', `/remote-runs/${runId}`, { token: 'codex' })).status, 403);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 200);
      // No double execution: the adopted run is neither offered to a worker nor admitted again.
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
      assert.equal((await registerRaw(call)).json.status, 'leased');
      const done = await call('POST', `/worker-leases/${leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0, summary: 'synthetic adopted result' },
      });
      assert.equal(done.status, 200);
      assert.deepEqual(adoptableRows(stateFile), []);
      const outcome = await call('GET', `/remote-runs/${runId}`, { token: RAW_RUN_TOKEN });
      assert.equal(outcome.json.status, 'done');
      assert.equal(outcome.json.exitCode, 0);
    });
    await withSidecar(opts, async (call) => {
      assert.equal((await drain(call)).json.adoptedRuns, 0, 'a completed run is never resurrected');
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 410);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restart past the lease expiry does not adopt; the run is refused and fenced as before', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-'));
  const stateFile = join(dir, 'leases.json');
  let now = 50_000;
  const opts = { stateFile, nowFn: () => now, ttlMs: 60_000 };
  try {
    let leaseId;
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'adopt-expired')).status, 202);
      ({ leaseId } = (await poll(call, 'pc-key')).json.lease);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 200);
    });
    now += 60_001;
    await withSidecar(opts, async (call) => {
      assert.equal((await drain(call)).json.adoptedRuns, 0);
      assert.deepEqual(adoptableRows(stateFile), []);
      assert.equal((await runStatus(call, 'adopt-expired')).status, 404);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 409);
      assert.equal((await register(call, 'codex', 'adopt-expired')).status, 409);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a saved record that no longer matches its lease is not adopted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-'));
  const stateFile = join(dir, 'leases.json');
  let now = 50_000;
  const opts = { stateFile, nowFn: () => now };
  try {
    let leaseId;
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'adopt-deadline')).status, 202);
      ({ leaseId } = (await poll(call, 'pc-key')).json.lease);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 200);
    });
    // Corrupt only the saved deadline record so it no longer matches the lease: refused.
    const db = new DatabaseSync(`${stateFile}.runs.sqlite`);
    try { db.prepare('UPDATE adoptable_runs SET deadlineAt = deadlineAt + 1').run(); } finally { db.close(); }
    await withSidecar(opts, async (call) => {
      assert.equal((await drain(call)).json.adoptedRuns, 0);
      assert.deepEqual(adoptableRows(stateFile), []);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 409);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a queued run is not adopted and stays fenced after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-'));
  const stateFile = join(dir, 'leases.json');
  try {
    await withSidecar({ stateFile }, async (call) => {
      assert.equal((await register(call, 'codex', 'adopt-queued')).status, 202);
      assert.deepEqual(adoptableRows(stateFile), []);
    });
    await withSidecar({ stateFile }, async (call) => {
      const readiness = (await drain(call)).json;
      assert.equal(readiness.adoptedRuns, 0);
      assert.equal(readiness.queued, 0);
      assert.ok(readiness.unknownRuns > 0);
      assert.equal((await runStatus(call, 'adopt-queued')).status, 404);
      assert.equal((await register(call, 'codex', 'adopt-queued')).status, 409);
      assert.equal((await poll(call, 'pc-key')).json.lease, null);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a run already terminal in the ledger is not adopted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-'));
  const stateFile = join(dir, 'leases.json');
  const runId = 'adopt-terminal';
  try {
    let leaseId;
    await withSidecar({ stateFile }, async (call) => {
      assert.equal((await register(call, 'codex', runId)).status, 202);
      ({ leaseId } = (await poll(call, 'pc-key')).json.lease);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 200);
    });
    // The ledger shows a terminal outcome while the lease and the adoptable row survived (an interrupted settle).
    const db = new DatabaseSync(`${stateFile}.runs.sqlite`);
    try {
      db.prepare("UPDATE runs SET tokenHash = NULL, status = 'failed', exitCode = 1, outcomeKind = 'lease_lost' WHERE id = ?")
        .run(runKey(runId));
    } finally { db.close(); }
    assert.equal(adoptableRows(stateFile).length, 1);
    await withSidecar({ stateFile }, async (call) => {
      assert.equal((await drain(call)).json.adoptedRuns, 0);
      assert.deepEqual(adoptableRows(stateFile), []);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 409);
      assert.equal((await call('POST', `/worker-leases/${leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      })).status, 409);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('cancel, force-release and lease loss remove the adoptable record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-'));
  const stateFile = join(dir, 'leases.json');
  let now = 50_000;
  try {
    await withSidecar({ stateFile, nowFn: () => now, maxPcGlobalWip: 5, maxProjectWip: 5, maxRepoWip: 5 }, async (call) => {
      const leases = {};
      for (const id of ['rm-cancel', 'rm-force', 'rm-expire']) {
        assert.equal((await register(call, 'codex', id)).status, 202);
        leases[id] = (await poll(call, 'pc-key')).json.lease.leaseId;
        assert.equal((await call('POST', `/worker-leases/${leases[id]}/heartbeat`, { token: 'pc-key' })).status, 200);
      }
      assert.equal(adoptableRows(stateFile).length, 3);
      assert.equal((await call('POST', '/remote-runs/rm-cancel/cancel', { token: 'codex' })).json.status, 'cancelled');
      assert.equal((await call('POST', '/admin/force-release', { token: 'pc-key', body: { leaseId: leases['rm-force'] } })).status, 200);
      assert.deepEqual(adoptableRows(stateFile).map((row) => row.id), [runKey('rm-expire')]);
      now += 24 * 60 * 60 * 1000;
      await poll(call, 'pc-key'); // the claim scan revokes the expired lease
      assert.deepEqual(adoptableRows(stateFile), []);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a leased run whose adoptable record could not be saved is reported in unadoptableRuns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-unsaved-'));
  const stateFile = join(dir, 'leases.json');
  const runId = 'adopt-unsaved';
  const opts = { stateFile, verifyRunToken: tokenAgent };
  await withSidecar(opts, async (call) => {
    registeredRuns.set(runId, 'codex');
    assert.equal((await call('POST', '/remote-runs', { token: RAW_RUN_TOKEN, body: { runId, env: { PAPERCLIP_TASK_ID: `issue-${runId}` } } })).status, 202);
    const breaker = new DatabaseSync(`${stateFile}.runs.sqlite`);
    try { breaker.exec('DROP TABLE adoptable_runs'); } finally { breaker.close(); }
    const { leaseId } = (await poll(call, 'pc-key')).json.lease;
    assert.equal((await call('POST', `/worker-leases/${leaseId}/heartbeat`, { token: 'pc-key' })).status, 200);
    const readiness = (await drain(call)).json;
    assert.equal(readiness.running, 1);
    assert.equal(readiness.unadoptableRuns, 1, 'a run a restart would fence blocks the relaxed restart check');
    assert.equal(readiness.sidecarIdle, false);
  });
});

test('a run whose worker never heartbeated is not saved for adoption: counted in unadoptableRuns and fenced on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-adopt-handoff-'));
  const stateFile = join(dir, 'leases.json');
  let now = 50_000;
  const opts = { stateFile, nowFn: () => now };
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'adopt-no-handoff')).status, 202);
      assert.ok((await poll(call, 'pc-key')).json.lease);
      // Granted but never confirmed by a heartbeat (e.g. the sidecar died before the worker got the lease).
      assert.deepEqual(adoptableRows(stateFile), []);
      assert.equal((await drain(call)).json.unadoptableRuns, 1);
    });
    now += 1_000;
    await withSidecar(opts, async (call) => {
      assert.equal((await drain(call)).json.adoptedRuns, 0, 'nothing to adopt: no slot is held by a run nobody holds');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 21 Dec 2026 (JOSA-1620/1621/1624): the openclaw-cloud adapter marks its own task done, Paperclip then cancels the
// run's heartbeat, the shim cancels the remote run and the sidecar revokes the lease, all before the worker's
// completion lands. That completion must still be acknowledged, and only when the run's own write closed the task.
async function withSelfClosedRun(fn, { activityRunId, status = 'done', estopFile, timeoutMs } = {}) {
  const logs = [];
  let now = Date.now();
  const options = { log: (line) => logs.push(line), nowFn: () => now, ...(estopFile ? { estopFile } : {}) };
  let closed = false;
  let onIssueRead = null;
  await withFakePaperclip(async (paperclipPort) => {
    await runSidecar({ paperclipPort, ...options }, async (call) => {
      registeredRuns.set('oc-late', 'openclaw-cloud');
      await call('POST', '/remote-runs', { token: 'openclaw-cloud', body: { runId: 'oc-late',
        env: { PAPERCLIP_TASK_ID: 'issue-oc-late' }, ...(timeoutMs ? { timeoutMs } : {}) } });
      const lease = (await poll(call, 'cloud-key')).json.lease;
      assert.equal(lease.agentSlug, 'openclaw-cloud');
      assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'cloud-key' })).status, 200);
      const closeTask = () => {
        closed = true;
        issueActivity.set('oc-late', [{ action: 'issue.updated', runId: activityRunId ?? 'oc-late',
          details: { status }, createdAt: new Date(now + 1000).toISOString() }]);
      };
      await fn({ call, lease, logs, closeTask, advance: (ms) => { now += ms; }, setOnIssueRead: (f) => { onIssueRead = f; } });
    });
  }, async (body) => {
    if (onIssueRead) { const f = onIssueRead; onIssueRead = null; await f(); }
    return closed ? { ...body, status, executionRunId: null, checkoutRunId: null } : body;
  });
}

const completeLease = (call, leaseId, body = { exitCode: 0, summary: 'fixture' }, token = 'cloud-key') =>
  call('POST', `/worker-leases/${leaseId}/complete`, { token, body });

test('a successful completion after Paperclip cancels a self-closed run is acknowledged once', async () => {
  registeredRuns.clear(); runProjects.clear(); issueActivity.clear();
  await withSelfClosedRun(async ({ call, lease, logs, closeTask }) => {
    closeTask();
    assert.equal((await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' })).json.status, 'cancelled');
    assert.equal((await drain(call)).json.terminalUncollected, 1);
    const late = await completeLease(call, lease.leaseId);
    assert.equal(late.status, 200);
    assert.equal(late.json.ok, true);
    assert.equal(late.json.action, 'complete');
    assert.equal(late.json.lateAfterCancel, true);
    assert.equal(late.json.lease.leaseId, lease.leaseId);
    assert.equal(late.json.lease.runId, 'oc-late');
    // The run stays cancelled, the fence stays, nothing is left uncollected.
    const readiness = (await drain(call)).json;
    assert.equal(readiness.terminalUncollected, 0);
    assert.equal(readiness.unknownRuns, 0);
    assert.equal(readiness.activeLeases, 0);
    assert.equal((await call('GET', '/remote-runs/oc-late', { token: 'openclaw-cloud' })).json.status, 'cancelled');
    assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'cloud-key' })).status, 409);
    assert.equal((await completeLease(call, lease.leaseId)).status, 409, 'a second completion is fenced');
    assert.ok(logs.some((l) => l.includes(`lease ${lease.leaseId} revoked reason=run_cancelled kind=remote_run agent=openclaw-cloud`)));
    assert.ok(logs.some((l) => l.includes('late completion accepted after run_cancelled')));
  });
});

test('a late completion is refused unless it is exit 0, the right seat, in time, and the run closed the task', async () => {
  // Cancelled before the run closed the task (a person or the sweeper cancelled it).
  await withSelfClosedRun(async ({ call, lease }) => {
    assert.equal((await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' })).json.status, 'cancelled');
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
  });
  // Another run's write closed the task.
  await withSelfClosedRun(async ({ call, lease, closeTask }) => {
    closeTask();
    await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' });
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
  }, { activityRunId: 'someone-else' });
  // A failed adapter, then the wrong seat, then a valid completion: one answer per lease, only exit 0 consumes it.
  await withSelfClosedRun(async ({ call, lease, closeTask }) => {
    closeTask();
    await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' });
    assert.equal((await completeLease(call, lease.leaseId, { exitCode: 1 })).status, 409);
    assert.equal((await completeLease(call, lease.leaseId, { exitCode: 0 }, 'pc-key')).status, 409);
    assert.equal((await completeLease(call, lease.leaseId)).status, 200);
  });
  // Past the grace window.
  await withSelfClosedRun(async ({ call, lease, closeTask, advance }) => {
    closeTask();
    await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' });
    advance(5 * 60 * 1000 + 1);
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
  });
});

test('a cancel that lands while a completion is proving ownership still lets that completion through', async () => {
  await withSelfClosedRun(async ({ call, lease, closeTask, setOnIssueRead }) => {
    closeTask();
    let cancelStatus;
    setOnIssueRead(async () => {
      cancelStatus = (await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' })).json.status;
    });
    const done = await completeLease(call, lease.leaseId);
    assert.equal(cancelStatus, 'cancelled');
    assert.equal(done.status, 200);
    assert.equal(done.json.lateAfterCancel, true);
    const readiness = (await drain(call)).json;
    assert.equal(readiness.terminalUncollected, 0);
    assert.equal(readiness.activeLeases, 0);
  });
  // Without the run's own terminal write the in-flight completion is still refused.
  await withSelfClosedRun(async ({ call, lease, setOnIssueRead }) => {
    setOnIssueRead(async () => { await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' }); });
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
  });
});

test('an ESTOP raised while a late completion proves ownership keeps the fence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const estopFile = join(dir, 'ESTOP');
  try {
    await withSelfClosedRun(async ({ call, lease, closeTask, setOnIssueRead }) => {
      closeTask();
      await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' });
      setOnIssueRead(async () => { writeFileSync(estopFile, 'synthetic test stop'); });
      assert.equal((await completeLease(call, lease.leaseId)).status, 409);
      assert.equal((await drain(call)).json.terminalUncollected, 1);
    }, { estopFile });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 22 Dec 2026: Paperclip took 8 to 24 s to say who owned a finished run's task. The sidecar read that as "not the owner",
// revoked the lease and marked finished work failed.
async function withFinishedRun(fn, options = {}) {
  registeredRuns.clear(); runProjects.clear(); issueActivity.clear();
  let onRead = null;
  let reads = 0;
  await withFakePaperclip((paperclipPort) => runSidecar({ paperclipPort, log: () => {}, ownershipWaitMs: 60, ...options }, async (call) => {
    await register(call, 'openclaw-cloud', 'oc-slow');
    const lease = (await poll(call, 'cloud-key')).json.lease;
    const beat = () => call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'cloud-key' });
    assert.equal((await beat()).status, 200);
    reads = 0;
    await fn({ call, lease, beat, reads: () => reads, setOnRead: (f) => { onRead = f; } });
  }), async (body) => { reads += 1; return onRead ? onRead(body) : body; });
}
const unconfirmed = (res) => assert.deepEqual([res.status, res.json.error], [503, 'ownership_unconfirmed']);

test('a slow ownership read keeps the lease, holds up nothing, and settles when the worker asks again', async () => {
  await withFinishedRun(async ({ call, lease, beat, reads, setOnRead }) => {
    const { promise: gate, resolve: answer } = Promise.withResolvers();
    setOnRead(async (body) => { await gate; return body; });
    const first = completeLease(call, lease.leaseId);
    assert.equal((await beat()).status, 200, 'a heartbeat is not blocked by the read');
    unconfirmed(await first);
    unconfirmed(await completeLease(call, lease.leaseId));
    assert.equal(reads(), 1, 'the second request joined the read already running');
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'leased');
    setTimeout(answer, 20);
    assert.equal((await completeLease(call, lease.leaseId)).status, 200);
    assert.equal(reads(), 1);
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'done');
    assert.equal((await completeLease(call, lease.leaseId)).status, 200, 'a retried success is idempotent');
  });
});

test('ownership-unconfirmed complete returns 503 without revoking the lease', async () => {
  await withFinishedRun(async ({ call, lease, beat, setOnRead }) => {
    setOnRead(() => new Promise(() => {}));
    const result = await completeLease(call, lease.leaseId);
    unconfirmed(result);
    assert.equal(result.json.leaseId, lease.leaseId);
    assert.equal((await beat()).status, 200, 'the lease is still held');
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'leased');
    assert.equal((await poll(call, 'cloud-key')).json.lease ?? null, null);
  }, { ownershipReadMs: 80, ownershipWaitMs: 40 });
});

test('genuine not-owned complete still returns 409 and revokes the lease', async () => {
  await withFinishedRun(async ({ call, lease, setOnRead }) => {
    setOnRead((body) => ({ ...body, executionRunId: 'someone-else', assigneeAgentId: 'someone-else' }));
    const result = await completeLease(call, lease.leaseId);
    assert.equal(result.status, 409);
    assert.equal(result.json.error, 'lease_revoked');
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'failed');
  });
});

test('a failed ownership read is not a "no", but a definite other owner is fenced at once', async () => {
  await withFinishedRun(async ({ call, lease, setOnRead }) => {
    setOnRead(() => new Promise(() => {}));
    unconfirmed(await completeLease(call, lease.leaseId));
    setOnRead(null);
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal((await completeLease(call, lease.leaseId)).status, 200, 'a fresh read settles it');
  }, { ownershipReadMs: 100 });
  await withFinishedRun(async ({ call, lease, setOnRead }) => {
    setOnRead((body) => ({ ...body, executionRunId: 'someone-else' }));
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'failed');
  });
});

test('ESTOP and lease expiry during a slow ownership read still fence the completion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const estopFile = join(dir, 'ESTOP');
  let now = Date.now();
  try {
    await withFinishedRun(async ({ call, lease, setOnRead }) => {
      setOnRead((body) => { writeFileSync(estopFile, 'synthetic test stop'); return body; });
      assert.equal((await completeLease(call, lease.leaseId)).status, 409);
    }, { estopFile });
    await withFinishedRun(async ({ call, lease, setOnRead }) => {
      setOnRead((body) => { now += 20 * 60_000; return body; });
      assert.equal((await completeLease(call, lease.leaseId)).status, 200, 'TTL expiry during a slow proof still keeps a proven success');
    }, { nowFn: () => now });
    now = Date.now();
    await withFinishedRun(async ({ call, lease, setOnRead }) => {
      setOnRead((body) => { now += 60 * 60_000; return body; });
      assert.equal((await completeLease(call, lease.leaseId)).status, 409, 'the hard deadline still fences');
    }, { nowFn: () => now });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a late completion waits for a slow proof instead of using up its one answer', async () => {
  await withFinishedRun(async ({ call, lease, setOnRead }) => {
    const { promise: gate, resolve: answer } = Promise.withResolvers();
    issueActivity.set('oc-slow', [{ action: 'issue.updated', runId: 'oc-slow', details: { status: 'done' },
      createdAt: new Date(Date.now() + 1000).toISOString() }]);
    setOnRead(async (body) => { await gate; return { ...body, status: 'done', executionRunId: null }; });
    assert.equal((await call('POST', '/remote-runs/oc-slow/cancel', { token: 'openclaw-cloud' })).json.status, 'cancelled');
    unconfirmed(await completeLease(call, lease.leaseId));
    answer();
    const late = await completeLease(call, lease.leaseId);
    assert.deepEqual([late.status, late.json.lateAfterCancel], [200, true]);
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
  });
});

test('answers that always arrive just after a 503 still settle the run', async () => {
  await withFinishedRun(async ({ call, lease, reads, setOnRead }) => {
    let last;
    setOnRead(async (body) => { await new Promise((resolve) => setTimeout(resolve, 110)); return body; });
    for (let ask = 0; ask < 3 && last?.status !== 200; ask += 1) {
      last = await completeLease(call, lease.leaseId);
      if (last.status !== 200) await new Promise((resolve) => setTimeout(resolve, 100)); // The workers' gap.
    }
    assert.equal(last.status, 200);
    assert.equal(reads(), 1);
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'done');
  });
});

test('an ownership answer past its age limit is not used: a task reassigned meanwhile is fenced', async () => {
  await withFinishedRun(async ({ call, lease, reads, setOnRead }) => {
    const { promise: gate, resolve: answer } = Promise.withResolvers();
    setOnRead(async (body) => { await gate; return body; });
    unconfirmed(await completeLease(call, lease.leaseId));
    answer(); // Still this run's task, but the worker is not asking just now.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    setOnRead((body) => ({ ...body, executionRunId: 'someone-else' }));
    assert.equal((await completeLease(call, lease.leaseId)).status, 409);
    assert.equal(reads(), 2);
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'failed');
  });
});

test('an ownership answer that has aged by the time the lease lock is held settles nothing', async () => {
  await withFinishedRun(async ({ call, lease }) => {
    unconfirmed(await completeLease(call, lease.leaseId));
    assert.equal((await call('GET', '/remote-runs/oc-slow', { token: 'openclaw-cloud' })).json.status, 'leased');
  }, { ownershipFreshMs: -1 });
});

test('a cancel during the ownership read does not start a second full wait', async () => {
  await withFinishedRun(async ({ call, lease, reads, setOnRead }) => {
    issueActivity.set('oc-slow', [{ action: 'issue.updated', runId: 'oc-slow', details: { status: 'done' },
      createdAt: new Date(Date.now() + 1000).toISOString() }]);
    setOnRead(async (body) => {
      if (reads() > 1) return new Promise(() => {});
      await new Promise((resolve) => setTimeout(resolve, 700));
      await call('POST', '/remote-runs/oc-slow/cancel', { token: 'openclaw-cloud' });
      return body;
    });
    const start = performance.now();
    unconfirmed(await completeLease(call, lease.leaseId));
    const took = performance.now() - start;
    assert.equal(reads(), 2);
    assert.ok(took < 1500, `one wait of 1000 ms for the whole request, took ${Math.round(took)} ms`);
  }, { ownershipWaitMs: 1000 });
});

test('settle-orphan-run settles only an ownerless run that Paperclip ended without success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const opts = { stateFile: join(dir, 'leases.json') };
  const old = new Date(Date.now() - 60 * 60_000).toISOString();
  const settle = (call, runId, body = {}) => call('POST', '/admin/settle-orphan-run', { token: 'pc-key', body: { runId, ...body } });
  const unknown = async (call) => (await drain(call)).json.unknownRuns;
  const refused = async (call, runId, status, reason) => {
    const res = await settle(call, runId, { apply: true });
    assert.deepEqual([res.status, res.json.reason], [status, reason]);
  };
  try {
    await withSidecar(opts, async (call) => {
      for (const id of ['orphan', 'other']) assert.equal((await register(call, 'codex', id)).status, 202);
      boardRuns.set('orphan', { status: 'failed', finishedAt: old });
      await refused(call, 'orphan', 409, 'live_record');
    });
    await withSidecar(opts, async (call) => {
      registeredRuns.set('orphan', 'codex').set('other', 'codex');
      assert.equal(await unknown(call), 2); // Queued runs are not kept across a restart.
      assert.equal((await call('POST', '/admin/settle-orphan-run', { body: { runId: 'orphan', apply: true } })).status, 401);
      assert.equal((await settle(call, '')).status, 400);
      await refused(call, 'never-seen', 404, 'run_not_in_ledger');
      await refused(call, 'orphan', 409, 'board_run_not_failed'); // Still running on the board.
      boardRuns.set('orphan', { status: 'succeeded', finishedAt: old });
      await refused(call, 'orphan', 409, 'board_run_not_failed');
      boardRuns.set('orphan', { status: 'failed', finishedAt: new Date().toISOString() });
      await refused(call, 'orphan', 409, 'board_run_too_recent');
      boardRuns.set('orphan', { status: 'failed', finishedAt: null });
      await refused(call, 'orphan', 409, 'board_run_too_recent');
      boardRuns.set('orphan', { status: 'failed', finishedAt: old, companyId: 'someone-else' });
      await refused(call, 'orphan', 502, 'board_receipt_unreadable');
      registeredRuns.delete('orphan');
      await refused(call, 'orphan', 502, 'board_receipt_unreadable');
      registeredRuns.set('orphan', 'codex');
      boardRuns.set('orphan', { status: 'failed', finishedAt: old });
      const check = await settle(call, 'orphan');
      assert.deepEqual([check.status, check.json.eligible, check.json.settled], [200, true, false]);
      assert.equal(await unknown(call), 2);
      const done = await settle(call, 'orphan', { apply: true });
      assert.deepEqual([done.status, done.json.settled, done.json.receipt.status], [200, true, 'failed']);
      assert.equal(await unknown(call), 1); // The other run is untouched.
      await refused(call, 'orphan', 409, 'already_settled');
    });
    await withSidecar(opts, async (call) => {
      assert.equal(await unknown(call), 1);
      assert.equal((await register(call, 'codex', 'orphan')).status, 409); // The replay fence survives.
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('settle-orphan-run refuses a run with a lease or adoptable record, during ESTOP, and on a locked ledger', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  const stateFile = join(dir, 'leases.json');
  const estopFile = join(dir, 'ESTOP');
  const ended = { status: 'failed', finishedAt: new Date(Date.now() - 60 * 60_000).toISOString() };
  const settle = (call, runId) => call('POST', '/admin/settle-orphan-run', { token: 'pc-key', body: { runId, apply: true } });
  const edit = (sql) => { const db = new DatabaseSync(`${stateFile}.runs.sqlite`); try { db.exec(sql); } finally { db.close(); } };
  try {
    await withSidecar({ stateFile }, async (call) => {
      await register(call, 'codex', 'leased');
      assert.ok((await poll(call, 'pc-key')).json.lease);
      await register(call, 'codex', 'queued');
    });
    forgetAdoptable(stateFile);
    await withSidecar({ stateFile, estopFile }, async (call) => {
      registeredRuns.set('leased', 'codex').set('queued', 'codex');
      boardRuns.set('leased', ended).set('queued', ended);
      assert.equal((await settle(call, 'leased')).json.reason, 'lease_present');
      edit(`INSERT INTO adoptable_runs VALUES ('${createHash('sha256').update('queued').digest('hex')}', 'l', 't', 'b', 1, 1)`);
      assert.equal((await settle(call, 'queued')).json.reason, 'adoptable_record');
      edit('DELETE FROM adoptable_runs');
      writeFileSync(estopFile, JSON.stringify({ reason: 'synthetic' }));
      assert.equal((await settle(call, 'queued')).status, 503);
      rmSync(estopFile);
      const blocker = new DatabaseSync(`${stateFile}.runs.sqlite`);
      try {
        blocker.exec('BEGIN IMMEDIATE');
        assert.equal((await settle(call, 'queued')).status, 503);
      } finally { blocker.close(); }
      assert.equal((await settle(call, 'queued')).json.settled, true);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, token, runId, timeoutMs] of [
  ['a blank runId', 'blank', '  ', undefined],
  ['a sub-millisecond timeout', 'tiny', 'tiny-run', 1e-9],
]) test(`${name} never leaves lease state that startup refuses`, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-writer-'));
  const stateFile = join(dir, 'leases.json');
  try {
    await withSidecar({ stateFile, verifyRunToken: async () => ({ agentId: 'codex' }),
      nowFn: () => 1_700_000_000_000 }, async (call) => {
      registeredRuns.set(runId, 'codex');
      await call('POST', '/remote-runs', { token, body: { runId, env: { PAPERCLIP_TASK_ID: `issue-${runId}` }, timeoutMs } });
      const claimed = (await poll(call, 'pc-key')).json;
      if (runId.trim()) assert.equal(claimed.lease?.runId, runId);
    });
    assert.doesNotThrow(() => new LeaseStore(stateFile).runLedger?.db.close());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GET /worker-leases/poll wakes in under 200ms on remote-run admission and authenticated notify', async () => {
  await withSidecar({ pollIntervalMs: 1500 }, async (call) => {
    // 1. Unauthenticated notify is rejected.
    const unauth = await call('POST', '/worker-leases/notify', { body: { reason: 'probe' } });
    assert.equal(unauth.status, 401);

    // 2. Waiting poll wakes in <200ms on POST /remote-runs queue admission (no 1500ms step sleep).
    const start1 = Date.now();
    const waitPoll1 = call('GET', '/worker-leases/poll?wait=5s&workerId=fast-w1', { token: 'pc-key' });
    await delay(30);
    const adm = await register(call, 'codex', 'fast-wake-1');
    assert.equal(adm.status, 202);
    const res1 = await waitPoll1;
    const elapsed1 = Date.now() - start1;
    assert.equal(res1.status, 200);
    assert.equal(res1.json.lease?.runId, 'fast-wake-1');
    assert.ok(elapsed1 < 200, `expected <200ms wakeup on admission, got ${elapsed1}ms`);

    // 3. Authenticated POST /worker-leases/notify wakes a waiting poller in <200ms.
    agentStatus.set('codex', 'paused');
    try {
      const adm2 = await register(call, 'codex', 'fast-wake-2');
      assert.equal(adm2.status, 202);
      const waitPoll2 = call('GET', '/worker-leases/poll?wait=5s&workerId=fast-w2', { token: 'pc-key' });
      await delay(30);
      agentStatus.set('codex', 'idle');
      const start2 = Date.now();
      const notifyRes = await call('POST', '/worker-leases/notify', { token: 'pc-key', body: { reason: 'agent_unpaused' } });
      assert.equal(notifyRes.status, 200);
      assert.equal(notifyRes.json.ok, true);
      assert.ok(notifyRes.json.woken >= 1);
      const res2 = await waitPoll2;
      const elapsed2 = Date.now() - start2;
      assert.equal(res2.status, 200);
      assert.equal(res2.json.lease?.runId, 'fast-wake-2');
      assert.ok(elapsed2 < 200, `expected <200ms wakeup on notify, got ${elapsed2}ms`);
    } finally {
      agentStatus.delete('codex');
    }
  });
});

test('a slow board read still claims when the claim-board timeout covers it', async () => {
  boardDelayMs = 180;
  try {
    await withSidecar({ requestTimeoutMs: 50, claimBoardTimeoutMs: 800 }, async (call) => {
      registeredRuns.set('slow-board', 'codex');
      assert.equal((await register(call, 'codex', 'slow-board')).status, 202);
      const leased = await poll(call, 'agent-key');
      assert.equal(leased.json.lease?.runId, 'slow-board');
    });
  } finally { boardDelayMs = 0; }
});

test('a board timeout backs off instead of treating the run as immediately claimable', async () => {
  boardDelayMs = 200;
  try {
    await withSidecar({ requestTimeoutMs: 50, claimBoardTimeoutMs: 40, candidateRecheckMs: 20 }, async (call) => {
      registeredRuns.set('timeout-board', 'codex');
      assert.equal((await register(call, 'codex', 'timeout-board')).status, 202);
      assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null);
      boardDelayMs = 0;
      assert.equal((await poll(call, 'agent-key')).json.lease ?? null, null, 'backoff still holds after the board recovers');
    });
  } finally { boardDelayMs = 0; }
});

test('a status poll that publishes lease_lost still shows done after the late success', async () => {
  registeredRuns.clear();
  let now = Date.now();
  await withSidecar({ ttlMs: 1_000, nowFn: () => now, heartbeatIntervalMs: 200 }, async (call) => {
    await register(call, 'openclaw-cloud', 'oc-poll-late');
    const lease = (await poll(call, 'cloud-key')).json.lease;
    assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'cloud-key' })).status, 200);
    now += 2_000;
    const lost = await call('GET', '/remote-runs/oc-poll-late', { token: 'openclaw-cloud' });
    assert.equal(lost.json.status, 'failed');
    assert.equal(lost.json.outcomeKind, 'lease_lost');
    const done = await completeLease(call, lease.leaseId);
    assert.equal(done.status, 200);
    const after = await call('GET', '/remote-runs/oc-poll-late', { token: 'openclaw-cloud' });
    assert.equal(after.json.status, 'done');
    assert.equal(after.json.exitCode, 0);
  });
});

test('a cancelled lease cannot acknowledge a first completion after the hard deadline', async () => {
  await withSelfClosedRun(async ({ call, lease, closeTask, advance }) => {
    closeTask();
    assert.equal((await call('POST', '/remote-runs/oc-late/cancel', { token: 'openclaw-cloud' })).json.status, 'cancelled');
    advance(60_001);
    assert.equal((await completeLease(call, lease.leaseId)).status, 409, 'the hard deadline fences the cancelled path too');
  }, { timeoutMs: 60_000 });
});

test('a successful completion after lease expiry is kept when the run still holds the task', async () => {
  registeredRuns.clear();
  let now = Date.now();
  await withSidecar({ ttlMs: 1_000, nowFn: () => now, heartbeatIntervalMs: 200 }, async (call) => {
    await register(call, 'openclaw-cloud', 'oc-expire');
    const lease = (await poll(call, 'cloud-key')).json.lease;
    assert.equal((await call('POST', `/worker-leases/${lease.leaseId}/heartbeat`, { token: 'cloud-key' })).status, 200);
    now += 2_000;
    const done = await completeLease(call, lease.leaseId);
    assert.equal(done.status, 200);
    assert.equal(done.json.ok, true);
    assert.equal((await call('GET', '/remote-runs/oc-expire', { token: 'openclaw-cloud' })).json.status, 'done');
    const again = await completeLease(call, lease.leaseId);
    assert.equal(again.status, 200, 'a retried completion after success is idempotent');
  });
});

test('a retried late completion stays idempotent after the expired lease was revoked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  let now = 1000;
  const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1, ttlMs: 100, nowFn: () => now };
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'revoked-late')).status, 202);
      const lease = (await poll(call, 'pc-key')).json.lease;
      now += 100;
      assert.equal((await register(call, 'codex', 'revoked-late-next')).status, 202);
      const first = await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      });
      assert.equal(first.status, 200);
      const again = await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      });
      assert.equal(again.status, 200, 'a retried success after revoke stays idempotent');
      assert.equal(again.json.idempotent, true);
      assert.equal((await runStatus(call, 'revoked-late')).json.status, 'done');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a late completion keeps the expired lease until the ledger rewrite succeeds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-fixture-'));
  let now = 1000;
  const opts = { stateFile: join(dir, 'leases.json'), maxRemoteRuns: 1, ttlMs: 100, nowFn: () => now };
  try {
    await withSidecar(opts, async (call) => {
      assert.equal((await register(call, 'codex', 'late-ledger')).status, 202);
      const lease = (await poll(call, 'pc-key')).json.lease;
      now += 100;
      assert.equal((await register(call, 'codex', 'late-ledger-next')).status, 202);
      const blocker = new DatabaseSync(`${opts.stateFile}.runs.sqlite`);
      try {
        blocker.exec('BEGIN IMMEDIATE');
        const failed = await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
          token: 'pc-key', body: { exitCode: 0 },
        });
        assert.equal(failed.status, 503);
        assert.equal(failed.json.error, 'remote_run_state_unavailable');
      } finally { blocker.close(); }
      const done = await call('POST', `/worker-leases/${lease.leaseId}/complete`, {
        token: 'pc-key', body: { exitCode: 0 },
      });
      assert.equal(done.status, 200, 'the same proven success settles after the ledger lock clears');
      assert.equal((await runStatus(call, 'late-ledger')).json.status, 'done');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('collect-lease-loss serves only a proven expired synthetic receipt after adoption', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-loss-'));
  let now = Date.now();
  const opts = { stateFile: join(dir, 'state.json'), estopFile: join(dir, 'stop'), nowFn: () => now };
  const runId = 'lost-after-boot';
  const path = '/admin/collect-lease-loss';
  const ended = { companyId: 'default', status: 'failed', finishedAt: new Date(now).toISOString() };
  try {
    await withSidecar(opts, async (call) => {
      await register(call, 'codex', runId);
      const lease = (await poll(call, 'pc-key')).json.lease;
      assert.equal((await call('POST', '/worker-leases/' + lease.leaseId + '/heartbeat', { token: 'pc-key' })).status, 200);
    });
    await withSidecar(opts, async (call) => {
      registeredRuns.set(runId, 'codex');
      const collect = (apply = true, id = runId) => call('POST', path, { token: 'pc-key', body: { runId: id, apply } });
      const count = async () => (await drain(call)).json.terminalUncollected;
      assert.equal((await drain(call)).json.adoptedRuns, 1);
      now += 30 * 60_000;
      await poll(call, 'pc-key');
      assert.equal(await count(), 1);
      assert.equal((await call('POST', path, { body: { runId, apply: true } })).status, 401);
      assert.equal((await collect()).json.reason, 'late_completion_pending');
      now += 6 * 60_000;
      for (const [patch, reason] of [
        [{ companyId: null }, 'board_receipt_unreadable'],
        [{ status: 'succeeded' }, 'board_run_not_failed'],
        [{ finishedAt: new Date(now).toISOString() }, 'board_run_too_recent'],
      ]) {
        boardRuns.set(runId, { ...ended, ...patch });
        assert.equal((await collect()).json.reason, reason);
      }
      boardRuns.set(runId, ended);
      writeFileSync(opts.estopFile, 'stop');
      assert.equal((await collect()).status, 503);
      rmSync(opts.estopFile);
      const preview = await collect(false);
      assert.equal(preview.json.outcome.outcomeKind, 'lease_lost');
      assert.equal(await count(), 1);
      await register(call, 'codex', 'real');
      const lease = (await poll(call, 'pc-key')).json.lease;
      assert.equal((await call('POST', '/worker-leases/' + lease.leaseId + '/complete', {
        token: 'pc-key', body: { exitCode: 0, summary: 'kept' },
      })).status, 200);
      assert.equal((await collect(true, 'real')).json.reason, 'not_synthetic_loss');
      assert.equal(await count(), 2);
      assert.deepEqual((await collect()).json, preview.json);
      assert.equal(await count(), 1);
      assert.equal((await collect()).json.reason, 'not_awaiting_collection');
      assert.equal((await call('GET', '/remote-runs/real', { token: 'codex' })).json.summary, 'kept');
      assert.equal(await count(), 0);
      assert.equal((await call('GET', '/remote-runs/' + runId, { token: 'codex' })).json.status, 'failed');
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
