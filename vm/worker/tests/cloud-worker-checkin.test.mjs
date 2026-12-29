import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { mock } from "node:test";
import { HubCheckin, errorClassOf } from "../hub-checkin.mjs";

const KEY = "hub-key-" + "k".repeat(24);

async function fakeHub(t, status = 200) {
  const hits = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      hits.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}") });
      res.statusCode = status;
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { hits, url: `http://127.0.0.1:${server.address().port}/api/checkin` };
}

function make(env, extra = {}) {
  const logs = [];
  let now = 1_000_000;
  const c = new HubCheckin({ env, logFn: (m) => logs.push(m), nowFn: () => now, version: "1.2.3", keyFile: "/nonexistent", ...extra });
  // tick() is fire-and-forget. Observe the real sends without assuming a network latency.
  const send = mock.method(c, "_send");
  const settle = () => Promise.all(send.mock.calls.map(({ result }) => result));
  return { c, logs, settle, advance: (ms) => { now += ms; } };
}


test("sends at the interval, not on every poll", async (t) => {
  const hub = await fakeHub(t);
  const { c, advance, settle } = make({ EDGE_HUB_CHECKIN_URL: hub.url, EDGE_HUB_CHECKIN_KEY: KEY, CLOUD_WORKER_CHECKIN_SEC: "300" });
  c.record({ status: "completed", leaseId: "L1", closed: true });
  c.tick(); await settle();
  assert.equal(hub.hits.length, 1);
  advance(100_000); c.tick(); await settle();
  assert.equal(hub.hits.length, 1);
  advance(200_001); c.record({ status: "poll_error", statusCode: 409 }); c.tick(); await settle();
  assert.equal(hub.hits.length, 2);
  const h = hub.hits[1];
  assert.equal(h.method, "POST");
  assert.equal(h.auth, `Bearer ${KEY}`);
  assert.equal(h.body.agent, "paperclip-cloud-worker");
  assert.equal(h.body.kind, "service");
  assert.equal(h.body.version, "1.2.3");
  assert.match(h.body.note, /started=1/);
  assert.match(h.body.note, /finished=1/);
  assert.match(h.body.note, /err=HTTP_409/);
  assert.match(h.body.note, /lastPoll=/);
});

test("hub 500 does not throw and failure is logged at most once an hour, without the key", async (t) => {
  const hub = await fakeHub(t, 500);
  const { c, logs, advance, settle } = make({ EDGE_HUB_CHECKIN_URL: hub.url, EDGE_HUB_CHECKIN_KEY: KEY, CLOUD_WORKER_CHECKIN_SEC: "1" });
  for (let i = 0; i < 4; i++) { advance(2000); c.record({ status: "idle" }); assert.doesNotThrow(() => c.tick()); await settle(); }
  assert.equal(hub.hits.length, 4);
  assert.equal(logs.filter((l) => /check-in failed/.test(l)).length, 1);
  advance(3_600_001); c.tick(); await settle();
  assert.equal(logs.filter((l) => /check-in failed/.test(l)).length, 2);
  assert.ok(!logs.join("\n").includes(KEY));
});

test("unreachable hub is swallowed", async () => {
  const { c, logs, settle } = make({ EDGE_HUB_CHECKIN_URL: "http://127.0.0.1:1/api/checkin", EDGE_HUB_CHECKIN_KEY: KEY });
  c.tick(); await settle();
  assert.ok(logs.some((l) => /check-in failed/.test(l)));
  assert.ok(!logs.join("\n").includes(KEY));
});

test("unset URL or key means no calls, logged once", async (t) => {
  const hub = await fakeHub(t);
  for (const env of [{ EDGE_HUB_CHECKIN_KEY: KEY }, { EDGE_HUB_CHECKIN_URL: hub.url }]) {
    const { c, logs, settle } = make(env);
    assert.equal(c.enabled, false);
    c.start(); c.start(); c.tick(); c.tick(); await settle();
    assert.equal(logs.filter((l) => /check-in disabled/.test(l)).length, 1);
  }
  assert.equal(hub.hits.length, 0);
});

test("payload carries no title/prompt/body/issue fields and no task text", async (t) => {
  const hub = await fakeHub(t);
  const { c, settle } = make({ EDGE_HUB_CHECKIN_URL: hub.url, EDGE_HUB_CHECKIN_KEY: KEY });
  c.record({ status: "failed", leaseId: "lease-SECRETLEASE", issueKey: "JOSA-999", issueTitle: "Patient X title", summary: "prompt text", closed: true });
  c.tick(); await settle();
  const raw = JSON.stringify(hub.hits[0].body);
  for (const k of ["title", "prompt", "body", "issue", "summary"]) assert.ok(!(k in hub.hits[0].body), k);
  for (const s of ["Patient X", "JOSA-999", "SECRETLEASE", "prompt text", KEY]) assert.ok(!raw.includes(s), s);
});

test("error class never carries message text", () => {
  assert.equal(errorClassOf({ status: "poll_error", statusCode: 503 }), "HTTP_503");
  assert.equal(errorClassOf({ status: "fenced", fencedStatus: 409 }), "HTTP_409");
  assert.equal(errorClassOf(Object.assign(new Error("secret words"), { name: "TimeoutError" })), "TIMEOUT");
  assert.equal(errorClassOf(new Error("secret words")), "EXCEPTION");
  assert.equal(errorClassOf({ status: "completed" }), null);
});

test("sticky lastError survives a single clean poll and failed check-in, clears on check-in success or N clean polls", async () => {
  let failSend = true;
  let holdResolve = null;
  const statuses = [];
  const c = new HubCheckin({
    env: { EDGE_HUB_CHECKIN_URL: "http://hub.test/api/checkin", EDGE_HUB_CHECKIN_KEY: KEY, CLOUD_WORKER_CHECKIN_SEC: "1" },
    clearAfterCleanPolls: 3,
    activeCountFn: () => 2,
    keyFile: "/nonexistent",
    fetchFn: async (_url, init) => {
      statuses.push(JSON.parse(init.body));
      if (holdResolve) await new Promise((r) => { holdResolve(r); });
      return { ok: !failSend, status: failSend ? 500 : 200, body: { cancel: async () => {} } };
    },
  });
  c.record({ status: "poll_error", statusCode: 503 });
  assert.equal(c.payload(Date.now()).status, "warn");
  assert.match(c.payload(Date.now()).note, /active=2/);
  // One or two clean polls must not hide the error before Hub sees it.
  c.record({ status: "idle" });
  c.record({ status: "idle" });
  assert.equal(c.payload(Date.now()).status, "warn");
  // Failed check-in keeps lastError sticky.
  await c._send(Date.now());
  assert.equal(c.lastError, "HTTP_503");
  // Successful check-in clears lastError when no newer error arrived mid-flight.
  failSend = false;
  await c._send(Date.now());
  assert.equal(statuses.at(-1).status, "warn");
  assert.equal(c.lastError, null);
  assert.equal(c.payload(Date.now()).status, "ok");
  // A newer error recorded while a check-in is in flight is NOT cleared by the older send succeeding.
  c.record({ status: "poll_error", statusCode: 409 });
  let releaseSend;
  const sending = new Promise((resolve) => { holdResolve = (r) => { releaseSend = r; resolve(); }; });
  const inFlight = c._send(Date.now());
  await sending;
  c.record({ status: "poll_error", statusCode: 502 });
  releaseSend();
  await inFlight;
  assert.equal(c.lastError, "HTTP_502");
  // N consecutive clean polls clear lastError even without a check-in send.
  c.record({ status: "idle" });
  c.record({ status: "idle" });
  assert.equal(c.lastError, "HTTP_502");
  c.record({ status: "idle" });
  assert.equal(c.lastError, null);
});

test("start drives tick on an unref'd interval even with no polls, and stop clears it", async (t) => {
  const hub = await fakeHub(t);
  let active = 1;
  const c = new HubCheckin({
    env: { EDGE_HUB_CHECKIN_URL: hub.url, EDGE_HUB_CHECKIN_KEY: KEY, CLOUD_WORKER_CHECKIN_SEC: "1" },
    tickIntervalMs: 25,
    activeCountFn: () => active,
    keyFile: "/nonexistent",
  });
  t.after(() => c.stop());
  c.start();
  assert.ok(c._timer);
  await new Promise((r) => setTimeout(r, 90));
  c.stop();
  assert.equal(c._timer, null);
  assert.ok(hub.hits.length >= 1);
  assert.equal(hub.hits[0].body.status, "warn");
  assert.match(hub.hits[0].body.note, /lastPoll=unknown/);
  assert.match(hub.hits[0].body.note, /active=1/);
  const count = hub.hits.length;
  active = 0;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(hub.hits.length, count);
});

test("reports warn POLL_STALLED without advancing lastPoll if polling stops, while touchPoll keeps healthy long jobs ok", async () => {
  const { c, advance } = make({ EDGE_HUB_CHECKIN_URL: "http://hub.test/api/checkin", EDGE_HUB_CHECKIN_KEY: KEY, CLOUD_WORKER_CHECKIN_SEC: "300" });
  c.record({ status: "idle" });
  const okPayload = c.payload(1_000_000);
  assert.equal(okPayload.status, "ok");
  const expectedLastPoll = new Date(1_000_000).toISOString();
  assert.match(okPayload.note, new RegExp(`lastPoll=${expectedLastPoll}`));
  // During a healthy 15-minute job, periodic lease heartbeats call touchPoll() and stay ok.
  advance(600_000);
  c.touchPoll();
  assert.equal(c.payload(1_600_000).status, "ok");
  // Advance past 20 min default pollStaleMs without record() or touchPoll() -> flags POLL_STALLED and freezes lastPoll.
  advance(3_600_000);
  // Frozen/disconnected poll outcomes must NOT refresh lastPollAt or clear stale status.
  c.record({ status: "frozen" });
  c.record(new Error("connect ECONNREFUSED"));
  const stalled = c.payload(5_200_000);
  assert.equal(stalled.status, "warn");
  assert.match(stalled.note, /err=EXCEPTION/);
  assert.match(stalled.note, new RegExp(`lastPoll=${new Date(1_600_000).toISOString()}`));
  const c2 = make({ EDGE_HUB_CHECKIN_URL: "http://hub.test/api/checkin", EDGE_HUB_CHECKIN_KEY: KEY, CLOUD_WORKER_CHECKIN_SEC: "300" }).c;
  c2.record({ status: "idle" });
  c2.record({ status: "frozen" });
  assert.equal(c2.payload(1_000_000 + 3_600_000).status, "warn");
  assert.match(c2.payload(1_000_000 + 3_600_000).note, /err=POLL_STALLED/);
  assert.match(c2.payload(1_000_000 + 3_600_000).note, new RegExp(`lastPoll=${expectedLastPoll}`));
});
