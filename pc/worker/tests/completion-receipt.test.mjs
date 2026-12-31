import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PaperclipPcWorker, resolveWorktreePath } from "../paperclip-pc-worker.mjs";

const lease = { leaseId: "lease-1", identifier: "JOSA-0", skipGitWorktree: true };
const validReceipt = { ok: true, action: "complete", lease: { leaseId: lease.leaseId } };
const receipt = (body = validReceipt, status = 200) => Response.json(body, { status });
const evidence = "synthetic work";

function fixture(respond, workerId = 'fixture-🌷-"') {
  const root = mkdtempSync(path.join(os.tmpdir(), "pc-receipt-"));
  const calls = [];
  const heartbeats = [];
  const logs = [];
  let runs = 0;
  const options = {
    sidecarUrl: "http://sidecar.test", workerToken: "test-token", workerId, freezeDir: root,
    activeRunsDir: path.join(root, "active"), worktreeBase: path.join(root, "wt"),
    cloudIntakePath: path.join(root, "unused.mjs"), logFn: (msg) => logs.push(msg),
    fetchFn: async (url, init) => {
      if (url.endsWith("/heartbeat")) {
        heartbeats.push({ url, ...init });
        return Response.json({ ok: true, lease: { leaseId: lease.leaseId, expiresAt: Date.now() + 60_000 } });
      }
      calls.push({ url, ...init });
      return respond();
    },
  };
  const worker = new PaperclipPcWorker(options);
  const run = (stdout = "synthetic-output-marker", exitCode = 0) => worker.executeLease(lease, {
    runnerOverride: ({ worktreePath }) => {
      runs++;
      writeFileSync(path.join(worktreePath, "evidence.txt"), evidence);
      return { stdout, exitCode };
    },
  });
  return { worker, run, calls, heartbeats, logs, options, runs: () => runs };
}

function checkAttempt(f) {
  assert.equal(f.runs(), 1);
  assert.equal(f.heartbeats.length, 2, "confirmation before spawn, then renewal before complete");
  assert.equal(f.calls.length, 1, "only one non-heartbeat request: no completion retry or release");
  assert.equal(f.calls[0].url, "http://sidecar.test/worker-leases/lease-1/complete");
  assert.equal(f.calls[0].method, "POST");
  assert.equal(f.calls[0].redirect, "error");
  assert.ok(f.calls[0].signal instanceof AbortSignal);
}

for (const [label, exitCode, expected] of [["success", 0, "completed"], ["failure", 37, "failed"]]) {
  test(`a matching HTTP 200 receipt verifies ${label}`, async () => {
    const f = fixture(() => receipt());
    const result = await f.run("ordinary output", exitCode);
    assert.equal(result.closed, true);
    assert.equal(result.status, expected);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.pushed, false);
    assert.equal(JSON.parse(f.calls[0].body).summary, "ordinary output");
    checkAttempt(f);
  });
}

for (const [label, respond, statusCode] of [
  ["content-free 200", () => new Response(null, { status: 200 }), 200],
  ["malformed JSON", () => new Response("raw-response-marker", { status: 200 }), 200],
  ["wrong lease", () => receipt({ ...validReceipt, lease: { leaseId: "other" } }), 200],
  ["missing lease", () => receipt({ ok: true, action: "complete" }), 200],
  ["wrong action", () => receipt({ ...validReceipt, action: "release" }), 200],
  ["negative receipt", () => receipt({ ...validReceipt, ok: false }), 200],
  ["accepted but not completed", () => receipt(validReceipt, 202), 202],
  ["no content", () => new Response(null, { status: 204 }), 204],
  ["redirect", () => Response.redirect("http://redirect.test", 307), 307],
  ["rejected body", () => receipt({ error: "raw-response-marker" }, 413), 413],
  ["server error", () => receipt({ error: "raw-response-marker" }, 502), 502],
  ["conflict fence", () => receipt(validReceipt, 409), 409],
  ["expired fence", () => receipt(validReceipt, 410), 410],
  ["lost response", () => { throw new Error("raw-response-marker"); }, null],
]) {
  test(`${label} preserves the worktree without claiming success or replaying`, async () => {
    const f = fixture(respond);
    const result = await f.run();
    const fenced = statusCode === 409 || statusCode === 410;
    assert.equal(result.status, fenced ? "fenced" : "completion_unresolved");
    assert.equal(result.statusCode, statusCode);
    if (fenced) assert.equal(result.fencedStatus, statusCode);
    assert.equal(result.closed, false);
    assert.equal(result.pushed, false);
    assert.equal(result.worktreePreserved, true);
    assert.deepEqual(f.worker.preservedWorktrees, [result.worktreePath]);
    assert.equal(readFileSync(path.join(result.worktreePath, "evidence.txt"), "utf8"), evidence);
    new PaperclipPcWorker(f.options).boot();
    assert.ok(existsSync(path.join(result.worktreePath, "evidence.txt")));
    checkAttempt(f);
    assert.match(f.logs.join("\n"), /completion unresolved/);
    assert.doesNotMatch(f.logs.join("\n"), /raw-response-marker|synthetic-output-marker/);
  });
}

const askAgain = () => receipt({ error: "ownership_unconfirmed", leaseId: lease.leaseId }, 503);

test("a ledger lock that clears is retried and the same proven success is kept", async () => {
  const answers = [
    () => receipt({ error: "remote_run_state_unavailable" }, 503),
    () => receipt(),
  ];
  const f = fixture(() => answers.shift()());
  f.worker.completionRetryMs = 1;
  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(result.closed, true);
  assert.equal(f.runs(), 1);
  assert.equal(f.calls.length, 2);
  assert.equal(new Set(f.calls.map((call) => call.body)).size, 1);
});

test("the same completion is sent again only while the sidecar says nothing is settled", async () => {
  const answers = [askAgain, askAgain, () => receipt()];
  const f = fixture(() => answers.shift()());
  f.worker.completionRetryMs = 1;
  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(f.runs(), 1);
  assert.equal(f.calls.length, 3);
  assert.equal(new Set(f.calls.map((call) => call.body)).size, 1);
});

test("asking again stops at the time limit, at a lost response and at any other answer", async () => {
  for (const [forMs, then, calls, statusCode] of [
    [0, askAgain, 1, 503],
    [60_000, () => { throw new Error("lost"); }, 2, null],
    [60_000, () => receipt({ error: "sidecar_error" }, 503), 2, 503],
    [60_000, () => receipt({}, 409), 2, 409],
  ]) {
    const answers = [askAgain];
    const f = fixture(() => (answers.shift() ?? then)());
    Object.assign(f.worker, { completionRetryMs: 1, completionRetryForMs: forMs });
    const result = await f.run();
    assert.deepEqual([f.calls.length, result.statusCode, result.closed], [calls, statusCode, false]);
  }
});

const limit = 256 * 1024;

test("the limit includes JSON escaping, UTF-8, and the entire completion envelope", async () => {
  const f = fixture(() => receipt());
  const worktreePath = resolveWorktreePath({
    worktreeBase: f.options.worktreeBase, issueKey: lease.identifier, runId: lease.leaseId,
  });
  const prefix = '🌷\n"\\'.repeat(20_000);
  const used = Buffer.byteLength(JSON.stringify({ workerId: f.worker.workerId, exitCode: 0, worktreePath, summary: prefix }));
  const remaining = limit - used;
  const fits = prefix + "🌷".repeat(Math.floor(remaining / 4)) + ".".repeat(remaining % 4);
  const exact = await f.run(fits);
  assert.equal(Buffer.byteLength(f.calls[0].body), limit);
  assert.ok(JSON.parse(f.calls[0].body).summary === fits);
  assert.equal(exact.status, "completed");
  assert.equal(exact.closed, true);

  const over = await f.run(`${fits}b`);
  assert.equal(f.calls.length, 2, "one request per run");
  assert.ok(Buffer.byteLength(f.calls[1].body) <= limit);
  const sent = JSON.parse(f.calls[1].body);
  assert.match(sent.summary, /withheld.*size limit/i);
  assert.doesNotMatch(sent.summary, /🌷/);
  assert.equal(sent.exitCode, 1, "missing delivery must not settle as success");
  assert.equal(over.exitCode, 0, "preserve the local adapter result");
  assert.equal(over.status, "withheld", "the receipt closes the lease, not the missing deliverable");
  assert.equal(over.closed, true);
  assert.equal(over.worktreePreserved, true);
  assert.equal(readFileSync(path.join(over.worktreePath, "evidence.txt"), "utf8"), evidence);
});

test("patient details are filtered before size withholding", async () => {
  const f = fixture(() => receipt());
  const result = await f.run(`Patient: Synthetic Example UMRN A1234567\n${"🌷".repeat(70_000)}`);
  checkAttempt(f);
  assert.ok(Buffer.byteLength(f.calls[0].body) <= limit);
  const body = JSON.parse(f.calls[0].body);
  assert.equal(body.summary, "output withheld: patient identifier check failed");
  assert.equal(body.exitCode, 1);
  assert.doesNotMatch(f.calls[0].body + f.logs.join("\n"), /A1234567|🌷{2}/);
  assert.equal(result.status, "failed");
  assert.equal(result.closed, true);
});

test("an oversized completion even with a replacement summary is never sent", async () => {
  const f = fixture(() => receipt(), "🌷".repeat(70_000));
  const result = await f.run();
  assert.equal(f.calls.length, 0);
  assert.equal(f.heartbeats.length, 1);
  assert.equal(f.runs(), 1);
  assert.equal(result.status, "completion_unresolved");
  assert.equal(result.reason, "completion_body_too_large");
  assert.equal(result.closed, false);
  assert.equal(result.worktreePreserved, true);
  assert.deepEqual(f.worker.preservedWorktrees, [result.worktreePath]);
  assert.equal(readFileSync(path.join(result.worktreePath, "evidence.txt"), "utf8"), evidence);
});