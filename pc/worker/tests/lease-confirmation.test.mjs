import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PaperclipPcWorker } from "../paperclip-pc-worker.mjs";

const lease = { leaseId: "L1", identifier: "JOSA-0", skipGitWorktree: true };
const confirmed = (expiresAt = Date.now() + 5_000) => ({ ok: true, lease: { leaseId: lease.leaseId, expiresAt } });
const heartbeat = (expiresAt) => Response.json(confirmed(expiresAt));

function fixture(respond, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pc-lease-"));
  const calls = [];
  const events = [];
  const logs = [];
  const worker = new PaperclipPcWorker({
    workerId: "test-worker", workerToken: "test-token", sidecarUrl: "http://sidecar.test", freezeDir: root,
    worktreeBase: path.join(root, "wt"), logFn: (msg) => logs.push(msg),
    importFn: async () => ({ originEnv: () => ({}) }),
    uptimeSecondsFn: () => 3600,
    queryUserRunner: async () => ({ stdout: "USERNAME SESSIONNAME ID STATE\nuser console 1 Active\n" }),
    fetchFn: async (url, init) => {
      const action = new URL(url).pathname.split("/").at(-1);
      calls.push(action);
      events.push(action);
      return respond(action, init);
    },
    ...options,
  });
  const run = (runner = () => ({ exitCode: 0 })) => worker.pollOnce({ runnerOverride: (args) => {
    events.push("child");
    return runner(args);
  } });
  return { root, calls, events, logs, worker, run };
}

for (const [label, respond] of [
  ["cancelled", () => Response.json({}, { status: 409 })],
  ["gone", () => Response.json({}, { status: 410 })],
  ["wrong lease", () => Response.json({ ...confirmed(), lease: { ...confirmed().lease, leaseId: "other" } })],
  ["negative receipt", () => Response.json({ ...confirmed(), ok: false })],
  ["expired receipt", () => heartbeat(Date.now() - 1)],
  ["missing expiry", () => Response.json({ ok: true, lease: { leaseId: lease.leaseId } })],
  ["non-numeric expiry", () => heartbeat(String(Date.now() + 5_000))],
  ["malformed response", () => new Response("raw-response-marker", { status: 200 })],
  ["non-200 receipt", () => Response.json(confirmed(), { status: 202 })],
  ["network error", () => { throw new Error("raw-response-marker"); }],
]) {
  test(`${label} cannot start a child after a delayed poll`, async () => {
    let delayed = false;
    const f = fixture(async (action) => {
      if (action === "poll") {
        await delay(5);
        delayed = true;
        return Response.json({ lease });
      }
      if (action === "heartbeat") {
        assert.equal(delayed, true);
        return respond();
      }
      return Response.json({ ok: true, action: "complete", lease });
    });
    const outcome = await f.run();
    assert.deepEqual(f.events, ["poll", "heartbeat"]);
    assert.equal(outcome.closed, false);
    assert.equal(outcome.pushed, false);
    assert.doesNotMatch(f.logs.join("\n"), /raw-response-marker/);
  });
}

test("the runner starts only after the heartbeat body has confirmed the lease", async () => {
  const f = fixture((action, init) => {
    if (action === "poll") return Response.json({ lease });
    if (action === "heartbeat") {
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.ok(init.signal instanceof AbortSignal);
      return { status: 200, json: async () => { await delay(5); f.events.push("confirmed"); return confirmed(); } };
    }
    return Response.json({ ok: true, action: "complete", lease });
  });
  assert.equal((await f.run()).status, "completed");
  assert.deepEqual(f.events, ["poll", "heartbeat", "confirmed", "child", "heartbeat", "confirmed", "complete"]);
});

test("a local ESTOP placed while confirmation is pending prevents the child from starting", async () => {
  const f = fixture((action) => {
    if (action === "poll") return Response.json({ lease });
    if (action === "heartbeat") {
      writeFileSync(path.join(f.root, "ESTOP"), "");
      return heartbeat();
    }
    return Response.json({ ok: true, action: "complete", lease });
  });
  assert.equal((await f.run()).status, "frozen");
  assert.deepEqual(f.events, ["poll", "heartbeat", "estop"]);
});

test("a poll that returns after shutdown cannot start a child", async () => {
  let running = true;
  const f = fixture(async (action) => {
    if (action === "poll") {
      await delay(5);
      running = false;
      return Response.json({ lease });
    }
    return action === "heartbeat" ? heartbeat() : Response.json({ ok: true, action: "complete", lease });
  });
  const outcome = await f.worker.pollOnce({ running: () => running, runnerOverride: () => f.events.push("child") });
  assert.deepEqual(f.events, ["poll"]);
  assert.equal(outcome.status, "stopped");
});

test("shutdown during confirmation prevents a start even with a valid receipt", async () => {
  let running = true;
  const f = fixture((action) => {
    if (action === "poll") return Response.json({ lease });
    if (action === "heartbeat") {
      running = false;
      return heartbeat();
    }
    assert.fail(`unexpected ${action}`);
  });
  const outcome = await f.worker.pollOnce({ running: () => running, runnerOverride: () => f.events.push("child") });
  assert.deepEqual(f.events, ["poll", "heartbeat"]);
  assert.equal(outcome.status, "stopped");
  assert.equal(outcome.worktreePreserved, true);
});

for (const [label, renew] of [
  ["HTTP 503", () => Response.json({}, { status: 503 })],
  ["409 fence", () => Response.json({}, { status: 409 })],
  ["lost response", () => { throw new Error("raw-response-marker"); }],
  ["unverified renewal", () => Response.json({ ok: true })],
  ["stalled response", () => new Promise(() => {})],
  ["stalled response body", () => ({ status: 200, json: () => new Promise(() => {}) })],
]) {
  test(`${label} stops the running child without retry, release or completion`, { timeout: 2000 }, async () => {
    let renewals = 0;
    const kills = [];
    const child = new EventEmitter();
    child.kill = (signal) => { kills.push(signal); child.emit("close", null); };
    const f = fixture((action) => {
      if (action === "poll") return Response.json({ lease });
      if (action === "heartbeat") return ++renewals === 1 ? heartbeat(Date.now() + 300) : renew();
      return Response.json({ ok: true, action: "complete", lease });
    }, { heartbeatMs: 15, spawnFn: () => { f.events.push("child"); return child; } });
    const outcome = await Promise.race([f.worker.pollOnce(), delay(1000, "child was not stopped", { ref: false })]);
    assert.equal(outcome.status, "fenced", String(outcome));
    assert.equal(outcome.closed, false);
    assert.equal(outcome.worktreePreserved, true);
    assert.deepEqual(f.worker.preservedWorktrees, [outcome.worktreePath]);
    assert.deepEqual(kills, ["SIGKILL"]);
    assert.deepEqual(f.events, ["poll", "heartbeat", "child", "heartbeat"]);
    assert.doesNotMatch(f.logs.join("\n"), /raw-response-marker/);
  });
}

test("a valid renewal extends the running lease and a pending later renewal is cancelled on exit", { timeout: 2000 }, async () => {
  let renewals = 0;
  let previousExpiry;
  let lastSignal;
  let exit;
  const f = fixture(async (action, init) => {
    if (action === "poll") return Response.json({ lease });
    if (action === "heartbeat") {
      if (++renewals === 1) {
        previousExpiry = Date.now() + 300;
        return heartbeat(previousExpiry);
      }
      if (renewals === 2) return heartbeat();
      assert.equal(renewals, 3, "only one renewal can be in flight");
      lastSignal = init.signal;
      await delay(Math.max(0, previousExpiry - Date.now() + 10));
      exit();
      return new Promise(() => {});
    }
    return Response.json({ ok: true, action: "complete", lease });
  }, { heartbeatMs: 15 });
  const outcome = await f.run(({ abortSignal }) => new Promise((resolve) => {
    abortSignal.addEventListener("abort", () => resolve({ exitCode: 143 }), { once: true });
    exit = () => resolve({ exitCode: 0 });
  }));
  assert.equal(outcome.status, "completed");
  assert.ok(lastSignal.aborted);
  assert.deepEqual(f.events, ["poll", "heartbeat", "child", "heartbeat", "heartbeat", "heartbeat", "complete"]);
});