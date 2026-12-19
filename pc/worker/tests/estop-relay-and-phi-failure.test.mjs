// Relay of temporary local stops to the cloud, and sanitized failure on rejected output.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const { PaperclipPcWorker } = await import("../paperclip-pc-worker.mjs");
const { readEstop, writeEstop } = await import("../../../vm/services/paperclip-ops-common.mjs");

function tmp() { return mkdtempSync(path.join(os.tmpdir(), "w43-")); }
function makeWorker(dir, fetchFn, options = {}) {
  return new PaperclipPcWorker({
    sidecarUrl: "http://sidecar.test", workerToken: "t", freezeDir: dir, worktreeBase: path.join(dir, "wt"),
    activeRunsDir: path.join(dir, "ar"), fetchFn, logFn: () => {}, heartbeatMs: 3_600_000, ...options,
  });
}

test("relay carries expires_at of a temporary local stop", async () => {
  const dir = tmp();
  try {
    const exp = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(path.join(dir, "ESTOP"), JSON.stringify({ active: true, expires_at: exp }));
    const calls = [];
    const w = makeWorker(dir, async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200 }; });
    const r = await w.pollOnce();
    assert.equal(r.status, "frozen");
    assert.equal(calls[0].body.expires_at, exp);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("relay omits expires_at when expiry unknown or invalid (stays permanent)", async () => {
  for (const content of ["", JSON.stringify({ active: true, expires_at: "garbage" })]) {
    const dir = tmp();
    try {
      writeFileSync(path.join(dir, "ESTOP"), content);
      const calls = [];
      const w = makeWorker(dir, async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200 }; });
      await w.pollOnce();
      assert.equal("expires_at" in calls[0], false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("cloud marker: expiry honoured by readEstop; missing/invalid/past stays safe", () => {
  const dir = tmp();
  const f = path.join(dir, "estop");
  try {
    writeEstop("x", "w", f, new Date(Date.now() + 3_600_000).toISOString());
    assert.equal(readEstop(f).active, true);
    writeFileSync(f, JSON.stringify({ reason: "x", expires_at: new Date(Date.now() - 1000).toISOString() }));
    assert.equal(readEstop(f).active, false);
    writeEstop("x", "w", f, null);
    assert.equal(readEstop(f).active, true);
    assert.equal(JSON.parse(readFileSync_(f)).expires_at, undefined);
    writeEstop("x", "w", f, "garbage");
    assert.equal(readEstop(f).active, true);
    writeEstop("x", "w", f, new Date(Date.now() - 1000).toISOString()); // already past on write: not stored, stays permanent
    assert.equal(readEstop(f).active, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
import { readFileSync as readFileSync_ } from "node:fs";

test("a local ESTOP aborts the running child before the cloud relay can stall", async () => {
  const dir = tmp();
  try {
    const calls = [];
    let childAborted = false;
    const relayStarted = Promise.withResolvers();
    const relayReply = Promise.withResolvers();
    const w = makeWorker(dir, async (url) => {
      const request = new URL(url).pathname;
      calls.push(request);
      if (request.endsWith("/heartbeat")) {
        return Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000 } });
      }
      if (request === "/admin/estop") {
        relayStarted.resolve(childAborted);
        return relayReply.promise;
      }
      return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
    }, { heartbeatMs: 5 });
    const execution = w.executeLease(
      { kind: "remote_run", leaseId: "L1", identifier: "JOSA-1", runId: "r1", skipGitWorktree: true },
      { runnerOverride: async ({ abortSignal }) => {
        await new Promise((resolve) => {
          const watchdog = setTimeout(resolve, 2_000);
          abortSignal.addEventListener("abort", () => {
            childAborted = true;
            clearTimeout(watchdog);
            resolve();
          }, { once: true });
          writeFileSync(path.join(dir, "ESTOP"), "");
        });
        return { exitCode: 1, stdout: "", stderr: "" };
      } },
    );
    const abortedAtRelayStart = await Promise.race([relayStarted.promise, execution.then(() => false)]);
    relayReply.resolve(Response.json({ ok: true }));
    const r = await execution;
    assert.equal(abortedAtRelayStart, true, "child was still running when the cloud relay started");
    assert.equal(r.status, "frozen");
    assert.equal(r.closed, false);
    assert.deepEqual(r.cloudEstop, { relayed: true });
    assert.deepEqual(calls, ["/worker-leases/L1/heartbeat", "/admin/estop"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a stalled renewal cannot keep the child alive after a local ESTOP", async () => {
  const dir = tmp();
  try {
    const calls = [];
    const renewalStarted = Promise.withResolvers();
    const renewalReply = Promise.withResolvers();
    const aborted = Promise.withResolvers();
    let renewals = 0;
    const w = makeWorker(dir, async (url) => {
      const request = new URL(url).pathname;
      calls.push(request);
      if (request.endsWith("/heartbeat")) {
        if (++renewals === 1) {
          return Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000 } });
        }
        // The renewal never answers: the local stop must not wait for it.
        renewalStarted.resolve();
        return renewalReply.promise;
      }
      return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
    }, { heartbeatMs: 12 });
    const execution = w.executeLease(
      { kind: "remote_run", leaseId: "L1", identifier: "JOSA-1", runId: "r1", skipGitWorktree: true },
      { runnerOverride: async ({ abortSignal }) => {
        await Promise.race([
          new Promise((resolve) => abortSignal.addEventListener("abort", () => { aborted.resolve(true); resolve(); }, { once: true })),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ]);
        return { exitCode: 1, stdout: "", stderr: "" };
      } },
    );
    await renewalStarted.promise;
    writeFileSync(path.join(dir, "ESTOP"), "");
    const abortedBeforeRenewal = await Promise.race([aborted.promise, new Promise((r) => setTimeout(() => r(false), 400))]);
    renewalReply.resolve(Response.json({ ok: true }));
    const r = await execution;
    assert.equal(abortedBeforeRenewal, true, "the child waited for the stalled renewal");
    assert.equal(r.status, "frozen");
    assert.equal(r.closed, false);
    assert.ok(!calls.includes("/worker-leases/L1/complete"), "a stopped job must not complete");
    assert.ok(!calls.includes("/worker-leases/L1/release"), "a stopped job must not release");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ESTOP raised just before child exit blocks release and completion between heartbeats", async () => {
  for (const kind of ["todo", "remote_run"]) {
    const dir = tmp();
    try {
      const calls = [];
      const w = makeWorker(dir, async (url) => {
        const request = new URL(url).pathname;
        calls.push(request);
        if (request.endsWith("/heartbeat")) {
          return Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000 } });
        }
        return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
      });
      const r = await w.executeLease(
        { kind, leaseId: "L1", identifier: "JOSA-1", runId: "r1", skipGitWorktree: true },
        { runnerOverride: async () => {
          writeFileSync(path.join(dir, "ESTOP"), "");
          return { exitCode: 0, stdout: "done", stderr: "" };
        } },
      );
      assert.deepEqual(calls, ["/worker-leases/L1/heartbeat", "/admin/estop"], kind);
      assert.equal(r.status, "frozen");
      assert.equal(r.closed, false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("PHI validation failure completes the lease as a sanitized failure", async () => {
  const dir = tmp();
  try {
    const calls = [];
    const w = makeWorker(dir, async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith("/heartbeat")) {
        return Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000 } });
      }
      return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
    });
    const secret = "Patient: Jane Citizen UMRN A1234567";
    const r = await w.executeLease(
      { leaseId: "L1", identifier: "JOSA-1", runId: "r1", skipGitWorktree: true },
      { runnerOverride: async () => ({ exitCode: 0, stdout: secret, stderr: "" }) },
    );
    assert.equal(r.status, "failed");
    assert.equal(r.closed, true);
    const done = calls.find((c) => c.url.endsWith("/worker-leases/L1/complete"));
    assert.ok(done, "complete was called");
    assert.equal(done.body.exitCode, 1);
    assert.equal(done.body.summary, "output withheld: patient identifier check failed");
    assert.equal(JSON.stringify(calls).includes("A1234567"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
