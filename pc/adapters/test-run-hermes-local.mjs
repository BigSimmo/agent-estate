import test from "node:test";
import assert from "node:assert/strict";
import { execChecked } from "./paperclip-run-helper.mjs";
import { shouldRetryStartFailure } from "./run-hermes-local.mjs";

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
