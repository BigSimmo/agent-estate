import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { CLOUD_RUN_AGENTS, createLeaseSidecarServer } from './paperclip-lease-sidecar.mjs';

// Run-token verifier stub: the token IS the agent slug, so a test registers a run for any seat.
const verifyRunToken = async (token) => ({ agentId: token });

const keys = {
  'cloud-key': { ok: true, keyId: 'cloud-1', agent: null, profile: 'cloud' },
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
const SEATS = ['codex', 'claude-cli', 'claude-desktop', 'hermes-cloud', 'openclaw-cloud'];
const registeredRuns = new Map();

async function withFakePaperclip(fn) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body = null;
    if (req.method === 'GET' && url.pathname.endsWith('/agents')) {
      body = SEATS.map((slug) => ({ id: slug, name: slug, status: 'idle' }));
    } else if (req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      for (const [runId, slug] of registeredRuns) {
        const issueId = `issue-${runId}`;
        if (url.pathname === `/api/heartbeat-runs/${encodeURIComponent(runId)}`) {
          body = { id: runId, agentId: slug, status: 'running', contextSnapshot: { issueId } };
        } else if (url.pathname.startsWith('/api/issues/') && id === issueId) {
          body = { id: issueId, identifier: issueId, projectId: `project-${runId}`, status: 'in_progress',
            assigneeAgentId: slug, executionRunId: runId };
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
  return withFakePaperclip((paperclipPort) => runSidecar({ paperclipPort, ...options }, fn));
}

async function runSidecar(options, fn) {
  const server = createLeaseSidecarServer({
    host: '127.0.0.1',
    port: 0,
    workerKeys,
    verifyRunToken,
    remoteRunsOnly: true,
    estopFile: '/nonexistent/paperclip-test-ESTOP',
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
    return { status: res.status, json };
  };
  try {
    await fn(call);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const register = (call, slug, runId) => {
  registeredRuns.set(runId, slug);
  return call('POST', '/remote-runs', { token: slug, body: { runId, env: { PAPERCLIP_TASK_ID: `issue-${runId}` } } });
};
const poll = (call, token) => call('GET', '/worker-leases/poll?wait=0&workerId=test', { token });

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

test('an unknown worker key is refused', async () => {
  await withSidecar({}, async (call) => {
    assert.equal((await poll(call, 'nope')).status, 401);
  });
});
