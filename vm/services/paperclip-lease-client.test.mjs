import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { createLeaseClient, DEFAULT_POLL_HEADROOM_MS } from "./paperclip-lease-client.mjs";

const future = () => Date.now() + 60_000;

for (const [name, shift, elapsed, limit, sleep, timeout] of [
  ["keeps its cadence after clock rollback", -300_000, 10, 150_000, 1_990, 15_000],
  ["bounds a retry request by the original deadline", -300_000, 10, 2_800, 1_990, 800],
  ["stops when only the monotonic budget has elapsed", -300_000, 150_001, 150_000, 0, 0],
  ["still honours a forward jump past the deadline", 5_000, 20, 4_000, 0, 0],
]) {
  test(`complete ${name}`, async (t) => {
    const start = Date.now();
    let wall = start, tick = 0, attempts = 0;
    const waits = [], timeouts = [];
    t.mock.method(Date, "now", () => wall);
    t.mock.method(performance, "now", () => tick);
    const nativeTimeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, "timeout", (ms) => {
      timeouts.push(ms);
      return nativeTimeout(ms);
    });
    const client = createLeaseClient({
      sidecarUrl: "http://sidecar.test", workerToken: "fixture", workerId: "w1",
      fetchFn: async () => {
        if (++attempts > 1) return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
        wall += shift;
        tick += elapsed;
        return Response.json({ error: "ownership_unconfirmed", leaseId: "L1" }, { status: 503 });
      },
    });
    const result = await client.complete("L1", { exitCode: 0 }, {
      retryUntil: start + limit,
      sleepFn: async (ms) => { waits.push(ms); tick += ms; wall += ms; },
    });
    assert.deepEqual(waits, sleep ? [sleep] : []);
    assert.deepEqual(timeouts, timeout ? [15_000, timeout] : [15_000]);
    assert.equal(attempts, timeout ? 2 : 1);
    assert.equal(result.ok, Boolean(timeout));
    if (!timeout) assert.equal(result.statusCode, 503);
  });
}

test("poll honors 204 idle, HTTP errors, lane query param, redirect: error, and lease payloads", async () => {
  const seen = [];
  const queue = [
    { status: 204, ok: false },
    { status: 503, ok: false, body: { error: "estop_active" } },
    { status: 200, ok: true, body: {} },
    { status: 200, ok: true, body: { lease: { leaseId: "L1" }, issue: { id: "I1" } } },
  ];
  const client = createLeaseClient({
    sidecarUrl: "http://sidecar.test///",
    workerToken: "tok-123",
    workerId: "w/1",
    fetchFn: async (url, init) => {
      seen.push({ url, init });
      const next = queue.shift();
      return { status: next.status, ok: next.ok, json: async () => next.body };
    },
  });

  assert.deepEqual(await client.poll({ waitSec: 15, lane: "cloud" }), { status: "idle", statusCode: 204 });
  assert.deepEqual(await client.poll({ waitSec: 10, lane: "pc" }), { status: "poll_error", statusCode: 503 });
  assert.deepEqual(await client.poll({ waitSec: 5 }), { status: "idle", statusCode: 200 });
  assert.deepEqual(await client.poll({ waitSec: 5 }), { status: "leased", statusCode: 200, lease: { leaseId: "L1" }, issue: { id: "I1" } });

  assert.equal(seen[0].url, "http://sidecar.test/worker-leases/poll?wait=15s&workerId=w%2F1&lane=cloud");
  assert.equal(seen[1].url, "http://sidecar.test/worker-leases/poll?wait=10s&workerId=w%2F1&lane=pc");
  assert.equal(seen[2].url, "http://sidecar.test/worker-leases/poll?wait=5s&workerId=w%2F1");
  for (const req of seen) {
    assert.equal(req.init.method, "GET");
    assert.equal(req.init.redirect, "error");
    assert.equal(req.init.headers.authorization, "Bearer tok-123");
    assert.ok(req.init.signal instanceof AbortSignal);
  }
});

test("heartbeat validates receipt, safe-integer vs finite expiry, 409/410 fencing, and redirect: error", async () => {
  const responses = [
    () => ({ status: 200, json: async () => ({ ok: true, lease: { leaseId: "L1", expiresAt: future(), verifiedCallerAuth: { verified: true } } }) }),
    () => ({ status: 200, json: async () => ({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 10_000.5 } }) }),
    () => ({ status: 200, json: async () => ({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 10_000.5 } }) }),
    () => ({ status: 200, json: async () => ({ ok: true, lease: { leaseId: "WRONG", expiresAt: future() } }) }),
    () => ({ status: 409, body: { cancel: async () => {} } }),
    () => ({ status: 410, body: { cancel: async () => {} } }),
    () => ({ status: 503, body: { cancel: async () => {} } }),
    () => { throw new Error("network down"); },
  ];
  const inits = [];
  const client = createLeaseClient({
    sidecarUrl: "http://sidecar.test",
    workerToken: "tok",
    workerId: "w1",
    fetchFn: async (_url, init) => { inits.push(init); return responses.shift()(); },
  });

  const ok = await client.heartbeat("L1");
  assert.equal(ok.status, 200);
  assert.equal(ok.fenced, false);
  assert.ok(ok.expiresAt > Date.now());
  assert.deepEqual(ok.callerAuth, { verified: true });

  const floatStrict = await client.heartbeat("L1", { strictExpiry: true });
  assert.equal(floatStrict.expiresAt, undefined);
  assert.equal(floatStrict.reason, "unverified_heartbeat");

  const floatLoose = await client.heartbeat("L1", { strictExpiry: false });
  assert.equal(floatLoose.status, 200);
  assert.ok(floatLoose.expiresAt > Date.now());

  const wrong = await client.heartbeat("L1");
  assert.equal(wrong.reason, "unverified_heartbeat");
  assert.equal(wrong.fenced, false);

  const r409 = await client.heartbeat("L1");
  assert.deepEqual(r409, { status: 409, reason: "heartbeat_http_error", fenced: true });

  const r410 = await client.heartbeat("L1");
  assert.deepEqual(r410, { status: 410, reason: "heartbeat_http_error", fenced: true });

  const r503 = await client.heartbeat("L1");
  assert.deepEqual(r503, { status: 503, reason: "heartbeat_http_error", fenced: false });

  const rErr = await client.heartbeat("L1");
  assert.deepEqual(rErr, { status: null, reason: "heartbeat_unavailable", fenced: false });

  for (const init of inits) assert.equal(init.redirect, "error");
});

test("heartbeat with raceAbort resolves immediately on timeout even if fetch hangs", async () => {
  const client = createLeaseClient({
    sidecarUrl: "http://sidecar.test",
    workerToken: "tok",
    workerId: "w1",
    fetchFn: () => new Promise(() => {}),
  });
  const started = Date.now();
  const res = await client.heartbeat("L1", { deadline: Date.now() + 25, raceAbort: true });
  assert.equal(res.status, null);
  assert.equal(res.reason, "heartbeat_unavailable");
  assert.ok(Date.now() - started < 500);
});

test("complete validates receipts, honors 409/410 fencing, and retries unconfirmed ownership or an explicit no-commit answer", async () => {
  let seq = [
    () => Response.json({ error: "ownership_unconfirmed", leaseId: "L1" }, { status: 503 }),
    () => Response.json({ ok: true, action: "complete", lease: { leaseId: "L1", runId: "R1", issueId: "I1" } }),
  ];
  const client = createLeaseClient({
    sidecarUrl: "http://sidecar.test",
    workerToken: "tok",
    workerId: "w1",
    fetchFn: async (_url, init) => {
      assert.equal(init.redirect, "error");
      return seq.shift()();
    },
  });
  const retried = await client.complete("L1", { exitCode: 0 }, {
    expectedRunId: "R1", expectedIssueId: "I1", retryMs: 1, retryForMs: 5_000, sleepFn: async () => {},
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.status, "completed");

  seq = [() => Response.json({ error: "ownership_unconfirmed", leaseId: "OTHER" }, { status: 503 })];
  const mismatchRetry = await client.complete("L1", { exitCode: 0 }, { retryMs: 1, retryForMs: 5_000 });
  assert.equal(mismatchRetry.ok, false);
  assert.equal(mismatchRetry.status, "completion_unresolved");
  assert.equal(mismatchRetry.statusCode, 503);

  seq = [
    () => Response.json({ error: "remote_run_state_unavailable" }, { status: 503 }),
    () => Response.json({ ok: true, action: "complete", lease: { leaseId: "L1", runId: "R1", issueId: "I1" } }),
  ];
  const ledgerRetry = await client.complete("L1", { exitCode: 0 }, {
    expectedRunId: "R1", expectedIssueId: "I1", retryMs: 1, retryForMs: 5_000, sleepFn: async () => {},
  });
  assert.equal(ledgerRetry.ok, true);
  assert.equal(ledgerRetry.status, "completed");

  seq = [() => Response.json({}, { status: 409 })];
  assert.equal((await client.complete("L1", { exitCode: 0 })).status, "fenced");

  seq = [() => Response.json({}, { status: 410 })];
  assert.equal((await client.complete("L1", { exitCode: 0 })).status, "fenced");

  seq = [() => Response.json({ ok: true, action: "complete", lease: { leaseId: "L1", issueId: "OTHER" } })];
  const badIssue = await client.complete("L1", { exitCode: 0 }, { expectedIssueId: "I1" });
  assert.equal(badIssue.ok, false);
  assert.equal(badIssue.reason, "unverified_receipt");
});

test("release validates optional vs required disposition receipts and 409/410 fencing", async () => {
  const queue = [
    () => Response.json({ ok: true, action: "release", lease: { leaseId: "L1" } }),
    () => Response.json({ ok: true, action: "release", lease: { leaseId: "L1" } }),
    () => Response.json({ ok: true, action: "release", lease: { leaseId: "L1", issueId: "I1" }, disposition: { issueId: "I1", unlocked: true, status: "todo" } }),
    () => Response.json({}, { status: 410 }),
  ];
  const client = createLeaseClient({
    sidecarUrl: "http://sidecar.test",
    workerToken: "tok",
    workerId: "w1",
    fetchFn: async (_url, init) => {
      assert.equal(init.redirect, "error");
      return queue.shift()();
    },
  });

  assert.equal((await client.release("L1", { reason: "worker_shutdown" })).ok, true);
  assert.equal((await client.release("L1", {}, { expectedIssueId: "I1", requireDisposition: true })).reason, "unverified_receipt");
  assert.equal((await client.release("L1", {}, { expectedIssueId: "I1", requireDisposition: true })).ok, true);
  const fenced = await client.release("L1");
  assert.equal(fenced.ok, false);
  assert.equal(fenced.fenced, true);
  assert.equal(fenced.statusCode, 410);
});

test("poll timeout returns poll_error instead of throwing, with headroom past the wait", async () => {
  assert.equal(DEFAULT_POLL_HEADROOM_MS, 45_000);
  const client = createLeaseClient({
    sidecarUrl: "http://sidecar.test",
    fetchFn: async (_url, init) => {
      // AbortSignal.timeout doesn't keep Node running by itself, as a real open request would.
      const open = setInterval(() => {}, 1000);
      try {
        await new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")));
        });
      } finally {
        clearInterval(open);
      }
    },
  });
  const result = await client.poll({ waitSec: 1, timeoutMs: 30 });
  assert.deepEqual(result, { status: "poll_error", statusCode: null, reason: "timeout" });
});
