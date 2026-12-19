import test from "node:test";
import assert from "node:assert/strict";
import { shouldRetryStartFailure } from "./run-hermes-local.mjs";

test("retries once only when Hermes exited non-zero before a session started", () => {
  assert.equal(shouldRetryStartFailure({ exitCode: 1, stdout: "", stderr: "Windows Credential Manager: applied 9 secrets" }), true);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, stdout: "session_id: abc\nerror", stderr: "" }), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, stdout: "", stderr: "session_id: abc" }), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 0, stdout: "OK", stderr: "" }), false);
  assert.equal(shouldRetryStartFailure({ exitCode: 1, timedOut: true, stdout: "", stderr: "" }), false);
  assert.equal(shouldRetryStartFailure(undefined), false);
});
