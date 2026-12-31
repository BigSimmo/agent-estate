import test from "node:test";
import assert from "node:assert/strict";
import { execChecked, recordAdapterFinish } from "./paperclip-run-helper.mjs";
import { runWithOneRetry, shouldRetryStartFailure } from "./run-hermes-local.mjs";

test("retry requires an OS spawn failure and the same durable run identity", async () => {
  const runId = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
  const failure = { exitCode: 1, spawnFailed: true };
  assert.equal(shouldRetryStartFailure(failure, runId), true);
  assert.equal(shouldRetryStartFailure(failure, ""), false);
  const crashed = await execChecked({ executable: process.execPath, args: ["-e", "process.exit(1)"], streamOutput: false });
  assert.equal(shouldRetryStartFailure(crashed, runId), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, stdout: "", stderr: "Windows Credential Manager: applied 9 secrets" }, runId), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, stdout: "session_id: abc\nerror", stderr: "" }), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, stdout: "", stderr: "session_id: abc" }), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 0, stdout: "OK", stderr: "" }), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, timedOut: true, stdout: "", stderr: "" }), false);
  assert.equal(shouldRetryStartFailure(undefined), false);
});

test("final telemetry records a failed Paperclip report after a successful CLI exit", () => {
  const stderr = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { stderr.push(String(chunk)); return true; };
  try {
    assert.equal(recordAdapterFinish({
      adapter: "run-hermes-local", cliExitCode: 0, reported: false, worker: "hermes-local",
    }), 1);
    assert.match(stderr.join(""), /Paperclip report failed after CLI exit 0; exiting 1/);
    assert.equal(recordAdapterFinish({
      adapter: "run-hermes-local", cliExitCode: 0, reported: true, worker: "hermes-local",
    }), 0);
  } finally {
    process.stderr.write = write;
  }
});

test("a stop set while waiting to retry means no second start", async () => {
  const runId = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
  const failure = { exitCode: 1, spawnFailed: true };
  const go = async (first, frozen) => {
    const results = [first, { exitCode: 0, stdout: "OK" }];
    let starts = 0;
    let looks = 0;
    const res = await runWithOneRetry(async () => results[starts++], runId, {
      delayMs: 1, stopped: () => { looks += 1; return { frozen, reason: frozen ? "estop_freeze_active" : "" }; },
    });
    return { starts, looks, exitCode: res.exitCode };
  };
  assert.deepEqual(await go(failure, true), { starts: 1, looks: 1, exitCode: 1 });
  assert.deepEqual(await go(failure, false), { starts: 2, looks: 1, exitCode: 0 });
  assert.deepEqual(await go({ exitCode: 1 }, true), { starts: 1, looks: 0, exitCode: 1 }); // it did start, so no retry
});
