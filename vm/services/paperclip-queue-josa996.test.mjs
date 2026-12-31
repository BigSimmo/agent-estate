// JOSA-996 (b) and (c): cloud-to-cloud runs do not wait for the PC slots, and a long queue wait raises
// exactly one task and stops retrying.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const ctl = { failPosts: 0, dropAfterCreate: 0, gatewayErrorAfterCreate: 0, hits: [] };
  const paperclip = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    ctl.hits.push(`${req.method} ${url.pathname}`);
    let body = null;
    if (req.method === 'GET' && url.pathname.endsWith('/issues')) {
      const q = url.searchParams.get('q') || '';
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(posted.filter((p) => p.description.includes(q))));
    }
    if (req.method === 'POST' && url.pathname.endsWith('/issues')) {
      let raw = ''; for await (const c of req) raw += c;
      ctl.beforePost?.();
      if (ctl.failPosts > 0) { ctl.failPosts--; res.writeHead(503); return res.end('{}'); }
      if (ctl.dropAfterCreate > 0) { ctl.dropAfterCreate--; posted.push(JSON.parse(raw)); return req.socket.destroy(); }
      posted.push(JSON.parse(raw));
      if (ctl.gatewayErrorAfterCreate) {
        res.writeHead(ctl.gatewayErrorAfterCreate);
        ctl.gatewayErrorAfterCreate = 0;
        return res.end('{}');
      }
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
    paperclipPort: paperclip.address().port, companyId: 'co', nowFn: () => clock.now,
    // These tests pin the original 2-min registration / 10-min task limits; the defaults are longer since 20 Dec.
    queueTtlMs: 120_000, maxQueueWaitMs: 10 * 60_000, ...options,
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
    await fn({ register, poll, status, clock, posted, ctl });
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

const settle = () => new Promise((r) => setTimeout(r, 80)); // the alert post is fire-and-forget

test('(P2) idle time between attempts does not count toward the queue cap', async () => {
  await harness({}, async ({ register, poll, status, clock, posted }) => {
    // Five 2-minute queued attempts, each separated by a 9-minute gap with nothing queued.
    for (let i = 1; i <= 4; i++) {
      assert.equal((await register('codex', `gap-${i}`, 'task-gap')).status, 202);
      clock.now += 121_000;
      await poll('cloud-key');
      assert.equal((await status('codex', `gap-${i}`)).json.reason, 'queue_unclaimed', `attempt ${i}`);
      clock.now += 9 * 60_000; // 11 min since the first registration by attempt 2: old code failed here
    }
    await settle();
    assert.equal(posted.length, 0, 'about 8 queued minutes so far, under the cap');
    // The fifth attempt may only queue for the remaining ~2 min, then the cap is reached.
    assert.equal((await register('codex', 'gap-5', 'task-gap')).status, 202);
    clock.now += 121_000;
    await poll('cloud-key');
    assert.equal((await status('codex', 'gap-5')).json.reason, 'queue_wait_exceeded');
    await settle();
    assert.equal(posted.length, 1);
  });
});

test('(P2) a retry after a long gap is queued with only its remaining allowance', async () => {
  await harness({}, async ({ register, status, poll, clock }) => {
    await register('codex', 'a-1', 'task-rem');
    clock.now += 121_000;
    await poll('cloud-key');
    clock.now += 60 * 60_000; // an hour of silence; far past the 10 min since first registration
    const reg = await register('codex', 'a-2', 'task-rem');
    assert.equal(reg.status, 202, 'must queue, not fail immediately with queue_wait_exceeded');
    assert.equal((await status('codex', 'a-2')).json.status, 'queued');
  });
});

test('(P1) a failed alert post is retried and ends with exactly one task', async () => {
  await harness({ maxQueueWaitMs: 120_000 }, async ({ register, poll, status, clock, posted, ctl }) => {
    ctl.failPosts = 1;
    await register('codex', 'f-1', 'task-f');
    clock.now += 121_000;
    await poll('cloud-key');
    assert.equal((await status('codex', 'f-1')).json.reason, 'queue_wait_exceeded');
    await settle();
    assert.equal(posted.length, 0, 'the 503 created nothing');
    // No confirmed alert, so the retry is not held off silently: it fails now and re-raises the alert.
    const retry = await register('codex', 'f-2', 'task-f');
    assert.equal(retry.status, 200);
    assert.equal((await status('codex', 'f-2')).json.reason, 'queue_wait_exceeded');
    await settle();
    assert.equal(posted.length, 1);
    // Confirmed now: further retries fail fast and raise nothing more.
    await register('codex', 'f-3', 'task-f');
    await settle();
    assert.equal(posted.length, 1);
  });
});

test('(P1) an ambiguous post (created, connection reset) is reconciled, not duplicated', async () => {
  await harness({ maxQueueWaitMs: 120_000 }, async ({ register, poll, clock, posted, ctl }) => {
    ctl.dropAfterCreate = 1;
    await register('codex', 'd-1', 'task-d');
    clock.now += 121_000;
    await poll('cloud-key');
    await settle();
    assert.equal(posted.length, 1, 'the first post did reach Paperclip');
    await register('codex', 'd-2', 'task-d'); // retry: finds the existing task instead of posting again
    await settle();
    await register('codex', 'd-3', 'task-d');
    await settle();
    assert.equal(posted.length, 1);
  });
});

for (const status of [502, 503]) {
  test(`reconciles a queue alert created before an HTTP ${status} response`, async () => {
    await harness({ maxQueueWaitMs: 120_000 }, async ({ register, poll, clock, posted, ctl }) => {
      ctl.gatewayErrorAfterCreate = status;
      await register('codex', 'g-1', 'task-gateway');
      clock.now += 121_000;
      await poll('cloud-key');
      await settle();
      assert.equal(posted.length, 1);

      await register('codex', 'g-2', 'task-gateway');
      await settle();
      assert.ok(ctl.hits.includes('GET /api/companies/co/issues'), 'retry checked for the first alert');
      assert.equal(posted.length, 1, 'retry reused the first alert');
    });
  });
}

test('(P1) an alert that is never confirmed does not block the task forever', async () => {
  await harness({ maxQueueWaitMs: 120_000 }, async ({ register, poll, status, clock, posted, ctl }) => {
    ctl.failPosts = 1000; // Paperclip rejects every alert post without creating a task
    await register('codex', 'n-1', 'task-n');
    clock.now += 121_000;
    await poll('cloud-key');
    assert.equal((await status('codex', 'n-1')).json.reason, 'queue_wait_exceeded');
    // Retries inside the hold window fail fast and keep retrying the alert.
    for (let i = 0; i < 3; i++) {
      clock.now += (i ? 10 : 5) * 60_000; // 5, 15 and 25 min after the allowance ran out
      assert.equal((await register('codex', `n-r${i}`, 'task-n')).status, 200, `retry ${i}`);
      await settle();
    }
    assert.equal(posted.length, 0);
    clock.now += 6 * 60_000; // 31 min since the allowance ran out: the hold is over even without a confirmed alert
    const reg = await register('codex', 'n-fresh', 'task-n');
    assert.equal(reg.status, 202, 'a fresh wait queues again instead of failing fast indefinitely');
    assert.equal((await status('codex', 'n-fresh')).json.status, 'queued');
  });
});

test('default limits: a registration waits 5 min for a slot and the task allowance is 30 min', async () => {
  await harness({ queueTtlMs: undefined, maxQueueWaitMs: undefined }, async ({ register, poll, status, clock }) => {
    assert.equal((await register('codex', 'long-wait', 'task-long')).status, 202);
    clock.now += 4 * 60_000; // past the old 2-min limit
    await poll('cloud-key');
    assert.equal((await status('codex', 'long-wait')).json.status, 'queued');
    clock.now += 61_000; // past 5 min
    await poll('cloud-key');
    const s = (await status('codex', 'long-wait')).json;
    assert.equal(s.reason, 'queue_unclaimed'); // not yet over the 30-min task allowance
  });
});

test('a longer queue TTL is honoured, up to the 30 min cap', async () => {
  await harness({ queueTtlMs: 20 * 60_000, maxQueueMs: undefined, maxQueueWaitMs: undefined }, async ({ register, poll, status, clock }) => {
    assert.equal((await register('codex', 'longer', 'task-longer')).status, 202);
    clock.now += 19 * 60_000;
    await poll('cloud-key');
    assert.equal((await status('codex', 'longer')).json.status, 'queued');
    clock.now += 61_000;
    await poll('cloud-key');
    assert.equal((await status('codex', 'longer')).json.reason, 'queue_unclaimed');
  });
  await harness({ queueTtlMs: 90 * 60_000, maxQueueMs: undefined, maxQueueWaitMs: 120 * 60_000 }, async ({ register, poll, status, clock }) => {
    assert.equal((await register('codex', 'cap', 'task-cap')).status, 202);
    clock.now += 30 * 60_000 + 1_000;
    await poll('cloud-key');
    assert.equal((await status('codex', 'cap')).json.reason, 'queue_unclaimed');
  });
});

test('with every PC slot busy, a scan makes no board reads', async () => {
  await harness({ maxPcGlobalWip: 2 }, async ({ register, poll, ctl }) => {
    for (let i = 1; i <= 5; i++) await register('codex', `w-${i}`);
    assert.ok((await poll('pc-key')).json.lease);
    assert.ok((await poll('pc-key')).json.lease);
    ctl.hits.length = 0;
    assert.equal((await poll('pc-key')).json.lease, null);
    assert.deepEqual(ctl.hits, []);
  });
});

test('unclaimed queued runs log one skip summary per window, with counts only', async () => {
  const lines = [];
  await harness({ maxPcGlobalWip: 1, log: (l) => lines.push(l) }, async ({ register, poll, clock }) => {
    for (const id of ['s-1', 's-2', 's-3']) await register('codex', id);
    assert.equal((await poll('pc-key')).json.lease.agentSlug, 'codex');
    assert.deepEqual(lines, [], 'nothing skipped yet');
    await poll('pc-key');
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[sidecar\] unclaimed queued=2 reasons=\{wip_pc_global_limit:2\} activePc=1\/1$/);
    await poll('pc-key');
    await poll('pc-key');
    assert.equal(lines.length, 1, 'rate limited inside the 60 s window');
    clock.now += 61_000;
    await poll('pc-key');
    assert.equal(lines.length, 2, 'next window logs again');
    assert.doesNotMatch(lines.join('\n'), /s-[123]|task-/, 'no run or task ids in the log');
  });
});

test('queue budgets survive a restart on the same state file, and a corrupt file is tolerated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'josa996-qw-'));
  const stateFile = join(dir, 'leases.json');
  const waitsFile = `${stateFile}.queue-waits.json`;
  try {
    await harness({ stateFile }, async ({ register, poll, clock }) => {
      for (let i = 1; i <= 4; i++) {
        await register('codex', `r-${i}`, 'task-persist');
        clock.now += 121_000;
        await poll('cloud-key');
      }
    });
    const saved = JSON.parse(readFileSync(waitsFile, 'utf8'));
    assert.equal(saved.length, 1);
    assert.ok(saved[0][1].queuedMs >= 8 * 60_000);
    // Restart: the fifth attempt only has the remaining ~2 min, so it exceeds the cap rather than getting 30 fresh min.
    await harness({ stateFile }, async ({ register, poll, status, clock }) => {
      await register('codex', 'r-5', 'task-persist');
      clock.now += 121_000;
      await poll('cloud-key');
      assert.equal((await status('codex', 'r-5')).json.reason, 'queue_wait_exceeded');
    });
    writeFileSync(waitsFile, '{not json');
    const lines = [];
    await harness({ stateFile, log: (l) => lines.push(l) }, async ({ register, status }) => {
      assert.equal((await register('codex', 'c-1', 'task-persist')).status, 202);
      assert.equal((await status('codex', 'c-1')).json.status, 'queued');
    });
    assert.equal(lines.filter((l) => /queue-waits file corrupt/.test(l)).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('(P2) an alert post in flight at restart is reconciled after reload, not posted twice', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'josa996-qa-'));
  const stateFile = join(dir, 'leases.json');
  const firstQueuedAt = 1_000_000 - 3 * 60_000;
  // Saved just before the restart: allowance used up, the alert post sent but never confirmed. The pending flag
  // may or may not have reached the file, so the saved entry shows neither pending nor ambiguous.
  writeFileSync(`${stateFile}.queue-waits.json`, JSON.stringify([['task-x', {
    firstQueuedAt, queuedMs: 120_000, touchedAt: 1_000_000 - 60_000, exhaustedAt: 1_000_000 - 60_000,
    alertedAt: null, alertPending: false, alertAmbiguous: false }]]));
  try {
    await harness({ stateFile, maxQueueWaitMs: 120_000 }, async ({ register, posted, ctl }) => {
      // Paperclip did create the task before the restart.
      posted.push({ title: 't', description: `x\n\nqueue-alert-key: task-x@${firstQueuedAt}` });
      assert.equal((await register('codex', 'x-1', 'task-x')).status, 200, 'retry inside the hold fails fast');
      await settle();
      assert.ok(ctl.hits.some((h) => h.startsWith('GET ') && h.endsWith('/issues')), 'reconciled first');
      assert.equal(posted.length, 1, 'no duplicate alert');
      await register('codex', 'x-2', 'task-x');
      await settle();
      assert.equal(posted.length, 1, 'confirmed by reconciliation, so nothing more is raised');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the pending alert marker reaches disk before POST even when queue writes are throttled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'josa996-pending-'));
  const stateFile = join(dir, 'leases.json');
  try {
    await harness({ stateFile, maxQueueWaitMs: 120_000, queueWaitsFlushMs: 60_000 }, async ({ register, poll, clock, ctl, posted }) => {
      let saved;
      ctl.beforePost = () => { saved = JSON.parse(readFileSync(`${stateFile}.queue-waits.json`, 'utf8')); };
      await register('codex', 'pending-1', 'task-pending');
      clock.now += 121_000;
      await poll('cloud-key');
      await settle();
      assert.equal(posted.length, 1);
      assert.equal(saved.find(([key]) => key === 'task-pending')[1].alertPending, true);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
