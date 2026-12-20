import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  PaperclipPcWorker, acquireSingleInstanceLock, createBoundedOutput, runIsolatedChild, runPollSlots,
} from "../paperclip-pc-worker.mjs";

const lease = { leaseId: "L1", identifier: "JOSA-0", skipGitWorktree: true };
const receipt = (expiresAt) => Response.json({ ok: true, lease: { leaseId: "L1", expiresAt } });

function heartbeatFixture(hbResponder, options = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pc-res-"));
  const sleeps = [];
  let hbCalls = 0;
  const worker = new PaperclipPcWorker({
    workerId: "w", workerToken: "t", sidecarUrl: "http://sidecar.test", freezeDir: root,
    worktreeBase: path.join(root, "wt"), logFn: () => {}, heartbeatMs: 50,
    importFn: async () => ({ originEnv: () => ({}) }),
    uptimeSecondsFn: () => 3600,
    queryUserRunner: async () => ({ stdout: "USERNAME SESSIONNAME ID STATE\nuser console 1 Active\n" }),
    heartbeatJitterFn: () => 0,
    heartbeatSleepFn: async (ms) => { sleeps.push(ms); await delay(options.realDelay ?? 1); },
    fetchFn: async (url) => {
      const action = new URL(url).pathname.split("/").at(-1);
      if (action === "poll") return Response.json({ lease });
      if (action === "heartbeat") return hbResponder(++hbCalls);
      return Response.json({ ok: true });
    },
  });
  return { worker, sleeps, hbCalls: () => hbCalls };
}

test("two heartbeat timeouts then success: child survives and expiry is renewed", async () => {
  const far = Date.now() + 120_000;
  const f = heartbeatFixture((n) => {
    if (n === 1) return receipt(far); // start confirmation
    if (n <= 3) throw new Error("timeout");
    return receipt(far + 60_000);
  });
  let aborted = false;
  const outcome = await f.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    abortSignal.addEventListener("abort", () => { aborted = true; });
    while (f.hbCalls() < 4) await delay(5);
    await delay(20);
    return { exitCode: 0 };
  } });
  assert.equal(aborted, false);
  assert.notEqual(outcome.status, "fenced");
  assert.deepEqual(f.sleeps.slice(0, 2), [1000, 2000]);
});

test("HTTP 5xx is retried; 409 fences immediately", async () => {
  const far = Date.now() + 120_000;
  const ok = heartbeatFixture((n) => (n === 1 ? receipt(far) : n === 2 ? new Response("x", { status: 503 }) : receipt(far)));
  let aborted = false;
  await ok.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    abortSignal.addEventListener("abort", () => { aborted = true; });
    while (ok.hbCalls() < 3) await delay(5);
    return { exitCode: 0 };
  } });
  assert.equal(aborted, false);
  const bad = heartbeatFixture((n) => (n === 1 ? receipt(far) : new Response("x", { status: 409 })));
  const out = await bad.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    while (!abortSignal.aborted) await delay(5);
    return { exitCode: 143 };
  } });
  assert.equal(out.status, "fenced");
  assert.equal(bad.sleeps.length, 0);
});

test("heartbeat failing until expiry ends fenced", async () => {
  const soon = Date.now() + 5_300;
  const f = heartbeatFixture((n) => { if (n === 1) return receipt(soon); throw new Error("timeout"); }, { realDelay: 400 });
  const out = await f.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    while (!abortSignal.aborted) await delay(5);
    return { exitCode: 143 };
  } });
  assert.equal(out.status, "fenced");
  assert.ok(f.sleeps.length >= 1);
});

test("single-instance lock: live holder blocks, dead holder is taken over, release removes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-lock-"));
  const lockPath = path.join(dir, "w.lock");
  const first = acquireSingleInstanceLock({ lockPath, pid: 111, isPidAliveFn: () => true });
  assert.equal(first.acquired, true);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 111);
  const second = acquireSingleInstanceLock({ lockPath, pid: 222, isPidAliveFn: (p) => p === 111 });
  assert.equal(second.acquired, false);
  assert.equal(second.holder.pid, 111);
  const takeover = acquireSingleInstanceLock({ lockPath, pid: 333, isPidAliveFn: () => false });
  assert.equal(takeover.acquired, true);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 333);
  first.release(); // not the holder any more: must not remove
  assert.ok(existsSync(lockPath));
  takeover.release();
  assert.ok(!existsSync(lockPath));
  writeFileSync(lockPath, "garbage");
  assert.equal(acquireSingleInstanceLock({ lockPath, pid: 444, isPidAliveFn: () => true }).acquired, true);
});

test("standby probe is shared across slots, cached for 60 s, and skipped after the boot window", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pc-sb-"));
  let probes = 0, now = 0, uptime = 10;
  const worker = new PaperclipPcWorker({
    workerToken: "t", freezeDir: root, logFn: () => {}, nowFn: () => now,
    uptimeSecondsFn: () => uptime,
    queryUserRunner: async () => { probes++; await delay(5); return { stdout: "USERNAME SESSIONNAME ID STATE\nuser console 1 Active\n" }; },
    fetchFn: async () => ({ status: 204 }),
  });
  await Promise.all([1, 2, 3, 4].map(() => worker.pollOnce()));
  assert.equal(probes, 1);
  now = 59_000; await worker.pollOnce();
  assert.equal(probes, 1);
  now = 61_000; await worker.pollOnce();
  assert.equal(probes, 2);
  uptime = 5000; now = 200_000;
  await worker.pollOnce();
  assert.equal(probes, 2);
});

test("poll slots back off exponentially on errors and poll_error, and reset on success", async () => {
  const seq = ["throw", "poll_error", "throw", "idle", "throw"];
  let i = 0, run = true;
  const sleeps = [];
  const worker = { logFn: () => {}, pollOnce: async () => {
    const s = seq[i++];
    if (i >= seq.length) run = false;
    if (s === "throw") throw new Error("boom");
    return { status: s };
  } };
  const underPressure = Object.assign(() => false, { limited: () => false });
  await runPollSlots(worker, {
    slots: 1, cloudSlots: 0, underPressure, running: () => run, jitter: () => 0, pauseMs: 100,
    sleep: async (ms) => { sleeps.push(ms); await delay(0); }, sampleIntervalMs: 1,
  });
  const loopSleeps = sleeps.filter((ms) => ms !== 1);
  // run goes false after 5th poll, so the last backoff is not slept
  assert.deepEqual(loopSleeps, [2000, 4000, 8000, 100]);
});

test("bounded output keeps head and tail with a truncation marker", async () => {
  const b = createBoundedOutput();
  const chunk = "x".repeat(65536);
  for (let k = 0; k < 80; k++) b.append(k === 0 ? "HEAD" + chunk : k === 79 ? chunk + "TAIL" : chunk);
  const out = b.toString();
  assert.ok(out.startsWith("HEAD"));
  assert.ok(out.endsWith("TAIL"));
  assert.match(out, /\[truncated \d+ bytes\]/);
  assert.ok(out.length < 16 * 1024 + 512 * 1024 + 100);

  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  child.pid = 1; child.kill = () => {};
  const p = runIsolatedChild({ executable: "x", spawnFn: () => child, postExitMs: 10 });
  for (let k = 0; k < 80; k++) child.stdout.emit("data", Buffer.from(chunk)); // 5 MB
  child.stdout.emit("data", Buffer.from("END"));
  child.emit("close", 0);
  const res = await p;
  assert.ok(res.stdout.endsWith("END"));
  assert.ok(res.stdout.length < 600_000);
  assert.match(res.stdout, /\[truncated/);
});
