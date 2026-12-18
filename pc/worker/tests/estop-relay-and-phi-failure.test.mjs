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

test("a local ESTOP raised during a running job stops the child and sends no completion", async () => {
  const dir = tmp();
  try {
    const calls = [];
    let markerWritten = false;
    const w = makeWorker(dir, async (url, init) => {
      calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith("/heartbeat")) {
        // The stop marker appears only after the child is already running.
        if (!markerWritten) {
          markerWritten = true;
          writeFileSync(path.join(dir, "ESTOP"), JSON.stringify({ active: true, expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
        }
        return Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000 } });
      }
      return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
    }, { heartbeatMs: 5 });
    const r = await w.executeLease(
      { leaseId: "L1", identifier: "JOSA-1", runId: "r1", skipGitWorktree: true },
      { runnerOverride: async ({ abortSignal }) => {
        await new Promise((resolve) => {
          abortSignal.addEventListener("abort", resolve, { once: true });
          setTimeout(resolve, 2_000);
        });
        return { exitCode: 1, stdout: "", stderr: "" };
      } },
    );
    assert.equal(r.status, "frozen");
    assert.equal(r.closed, false);
    assert.equal(calls.some((c) => c.url.endsWith("/worker-leases/L1/complete")), false);
    assert.equal(calls.some((c) => c.url.endsWith("/admin/estop")), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
