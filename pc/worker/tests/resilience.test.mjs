import fs, { statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);
  assert.equal(acquireSingleInstanceLock({ lockPath, pid: 444, isPidAliveFn: () => true }).acquired, true);
});

test("lock: concurrent creators, exactly one wins", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-lock-"));
  const lockPath = path.join(dir, "w.lock");
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    Promise.resolve().then(() => acquireSingleInstanceLock({ lockPath, pid: 1000 + i, isPidAliveFn: () => true }))));
  const winners = results.filter((r) => r.acquired);
  assert.equal(winners.length, 1);
  assert.deepEqual(readdirSync(dir).sort(), ["w.lock", "w.lock.gate.sqlite"]);
  winners[0].release();
});

test("lock: young unparsable lock is held; old one is taken over", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-lock-"));
  const lockPath = path.join(dir, "w.lock");
  writeFileSync(lockPath, "");
  assert.equal(acquireSingleInstanceLock({ lockPath, pid: 5, isPidAliveFn: () => false }).acquired, false);
  assert.ok(existsSync(lockPath));
  const old = new Date(Date.now() - 31_000);
  utimesSync(lockPath, old, old);
  const got = acquireSingleInstanceLock({ lockPath, pid: 5, isPidAliveFn: () => false });
  assert.equal(got.acquired, true);
  got.release();
});

test("lock: stale takeover never removes a fresh lock", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-lock-"));
  const lockPath = path.join(dir, "w.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 111 }));
  // Holder 111 is dead; while we judge it, a fresh worker (pid 222) replaces the lock.
  let swapped = false;
  const res = acquireSingleInstanceLock({
    lockPath, pid: 333,
    isPidAliveFn: (p) => {
      if (!swapped) { swapped = true; writeFileSync(lockPath, JSON.stringify({ pid: 222 })); }
      return p === 222;
    },
  });
  assert.equal(res.acquired, false);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 222);
  assert.deepEqual(readdirSync(dir).sort(), ["w.lock", "w.lock.gate.sqlite"]);
});

test("lock: live pid but mtime 10 min old is stale (pid reuse)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-lock-"));
  const lockPath = path.join(dir, "w.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 111 }));
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lockPath, old, old);
  const got = acquireSingleInstanceLock({ lockPath, pid: 222, isPidAliveFn: () => true });
  assert.equal(got.acquired, true);
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 222);
  got.release();
});

test("backoff sleep is capped at the fence point and the child is killed by expiry", async () => {
  const start = Date.now();
  const expiresAt = start + 5_001 + 300; // first renewal attempt will run ~300ms in, with 5.001 s left
  const f = heartbeatFixture((n) => { if (n === 1) return receipt(expiresAt); throw new Error("timeout"); }, { realDelay: 1 });
  let abortedAt = 0;
  const out = await f.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    abortSignal.addEventListener("abort", () => { abortedAt = Date.now(); });
    while (!abortSignal.aborted) await delay(5);
    return { exitCode: 143 };
  } });
  assert.equal(out.status, "fenced");
  assert.ok(f.sleeps.every((ms) => ms <= 8000));
  assert.ok(abortedAt <= expiresAt + 100, `aborted ${abortedAt - expiresAt}ms after expiry`);
});

test("an 8 s backoff cannot overrun the fence: sleep is capped", async () => {
  const expiresAt = Date.now() + 5_050;
  let calls = 0;
  const f = heartbeatFixture((n) => { calls = n; if (n === 1) return receipt(expiresAt); throw new Error("timeout"); }, { realDelay: 1 });
  const out = await f.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    while (!abortSignal.aborted) await delay(5);
    return { exitCode: 143 };
  } });
  assert.equal(out.status, "fenced");
  // every sleep fits inside the time left before expiry minus the 5 s margin
  assert.ok(f.sleeps.every((ms) => ms <= 1000), JSON.stringify(f.sleeps));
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

test("poll logs rejected HTTP responses without reading the body", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pc-poll-http-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = [];
  const worker = new PaperclipPcWorker({
    workerToken: "t",
    freezeDir: root,
    logFn: (line) => logs.push(line),
    uptimeSecondsFn: () => 5000,
    fetchFn: async () => ({
      status: 403,
      ok: false,
      json: () => assert.fail("rejected response body should not be read"),
    }),
  });

  assert.deepEqual(await worker.pollOnce({ lane: "pc" }), { status: "poll_error", statusCode: 403 });
  assert.deepEqual(logs, ["[pc-worker] Poll returned HTTP 403 (lane pc)"]);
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

test("poll timeouts back off from 8s rather than 2s", async () => {
  let i = 0, run = true;
  const sleeps = [];
  const worker = { logFn: () => {}, pollOnce: async () => {
    if (++i >= 3) run = false;
    return { status: "poll_error", reason: "timeout" };
  } };
  const underPressure = Object.assign(() => false, { limited: () => false });
  await runPollSlots(worker, {
    slots: 1, cloudSlots: 0, underPressure, running: () => run, jitter: () => 0, pauseMs: 100,
    sleep: async (ms) => { sleeps.push(ms); await delay(0); }, sampleIntervalMs: 1,
  });
  const loopSleeps = sleeps.filter((ms) => ms !== 1);
  assert.deepEqual(loopSleeps, [8000, 16000]);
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

test("first loser wins: a freeze stays frozen when the expiry timer fires later, and the cloud relay is awaited", async () => {
  const expiresAt = Date.now() + 700;
  const f = heartbeatFixture((n) => (n === 1 ? receipt(expiresAt) : receipt(expiresAt)));
  const freezeDir = f.worker.freezeDir;
  const out = await f.worker.pollOnce({ runnerOverride: async ({ abortSignal }) => {
    writeFileSync(path.join(freezeDir, "ESTOP"), JSON.stringify({ active: true }));
    while (!abortSignal.aborted) await delay(5);
    unlinkSync(path.join(freezeDir, "ESTOP")); // stop the watcher re-asserting the freeze; only the expiry timer remains
    while (Date.now() < expiresAt + 100) await delay(10); // the expiry timer fires after the freeze
    return { exitCode: 143 };
  } });
  assert.equal(out.status, "frozen");
  assert.notEqual(out.cloudEstop, undefined, "freezeRelay was awaited");
});

test("stale takeover excludes two other contenders until publication, then permits a new owner", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-takeover-"));
  const lockPath = path.join(dir, "w.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: 100 }));
  const gate = new DatabaseSync(lockPath + ".gate.sqlite");
  gate.exec("BEGIN IMMEDIATE");
  try {
    for (const pid of [200, 300]) {
      const result = acquireSingleInstanceLock({ lockPath, pid, isPidAliveFn: () => false });
      assert.equal(result.acquired, false);
      assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).pid, 100);
    }
  } finally { gate.close(); }
  const owner = acquireSingleInstanceLock({ lockPath, pid: 400, isPidAliveFn: () => false });
  assert.equal(owner.acquired, true);
  owner.release();
});

test("another process exiting without cleanup releases the acquisition gate", async () => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-gate-crash-"));
  const lockPath = path.join(dir, "w.lock");
  const child = spawn(process.execPath, ["-e", `
    const gate = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    gate.exec("BEGIN IMMEDIATE");
    process.send("ready");
    setTimeout(() => process.exit(1), 10000);
  `, lockPath + ".gate.sqlite"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(child, "exit");
  try {
    await Promise.race([once(child, "message"), exited.then(() => { throw new Error("child exited before lock"); })]);
    for (const pid of [200, 300]) {
      assert.equal(acquireSingleInstanceLock({ lockPath, pid }).acquired, false);
    }
  } finally { child.kill(); await exited; }
  const owner = acquireSingleInstanceLock({ lockPath });
  assert.equal(owner.acquired, true);
  owner.release();
});

test("old ownership cannot remove or refresh a replacement with the same PID and timestamp", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-ownership-"));
  const lockPath = path.join(dir, "w.lock");
  const args = { lockPath, pid: 456, now: () => 12345 };
  const first = acquireSingleInstanceLock(args);
  const other = acquireSingleInstanceLock(args);
  assert.ok(first.acquired && other.acquired);
  other.release();
  writeFileSync(lockPath, JSON.stringify({pid:456, startedAtMs:12345, owner:"replacement"}));
  const past = new Date(100000);
  utimesSync(lockPath, past, past);
  t.mock.timers.tick(61000);
  assert.equal(statSync(lockPath).mtimeMs, past.getTime());
  first.release();
  assert.equal(JSON.parse(readFileSync(lockPath, "utf8")).owner, "replacement");
});

test("release holds the gate while comparing ownership and unlinking", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-release-"));
  const lockPath = path.join(dir, "w.lock");
  const first = acquireSingleInstanceLock({lockPath, pid:100});
  let competing;
  const original = fs.readFileSync;
  try {
    fs.readFileSync = (...args) => {
      const bytes = original(...args);
      if (args[0] === lockPath && !competing) {
        competing = true;
        competing = acquireSingleInstanceLock({lockPath, pid:200, isPidAliveFn: () => false});
      }
      return bytes;
    };
    syncBuiltinESMExports();
    first.release();
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(competing.acquired, false);
  assert.equal(existsSync(lockPath), false);
});
