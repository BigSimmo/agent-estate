import assert from "node:assert/strict";
import test from "node:test";
import { classifyOpenClawReply, evaluateOpenClawOutput, isEarlyStop } from "../run-openclaw.mjs";

const proof = "[PROOF] command=check exit_code=0 scope=assignment";
const run = (reply) => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, status: "done", reply }) });
const outcome = (reply) => evaluateOpenClawOutput({ ...run(reply), target: "cloud" }).disposition;

test("a finished job that says it cleared an obstacle is done", () => {
  for (const body of [
    "The first download timed out, so I used the mirror and it worked.",
    "I found a missing file and restored it. All 12 checks pass.",
    "The upload was blocked by a lock file; I cleared it and the upload finished.",
    "The first upload failed; the retry succeeded.",
  ]) {
    assert.equal(outcome(`Status: done\n${body}\n${proof}`), "done", body);
    assert.equal(outcome(`**Status: done**\n- ${body}\n[PROOF] command=check verified_at=2026-12-24T10:00:00Z scope=assignment`), "done", body);
  }
});

test("a done line does not hide a stop, a failure or unfinished work", () => {
  for (const body of [
    "Blocked by ESTOP.",
    "The upload was blocked by the patient filter.",
    "Access was denied, so I used another account and it worked.",
    "The write was blocked by the policy; I cleared it.",
    "Task failed.",
    "The build failed and lint passed.",
    "The upload failed after I restored it.",
    "Error: vault sign-in rejected",
    "Failed to upload the second file.",
    "I did two of the three files; the third timed out.",
    "The upload timed out, I fixed it. The second upload timed out.",
    "State: blocked",
    "Status: blocked",
    "I cannot access the second folder.",
    "The second half is not yet verified.",
  ]) assert.notEqual(outcome(`Status: done\n${body}\n${proof}`), "done", body);
});

test("only a first-line done with passing proof gets this reading", () => {
  const body = "The first download timed out, so I used the mirror and it worked.";
  for (const reply of [
    `Status: done\n${body}`,
    `${body}\nStatus: done\n${proof}`,
    `Status: done\n${body}\n${proof.replace("exit_code=0", "exit_code=1")}`,
    `Status: done\n${body}\n- [PROOF] command=x exit_code=1 scope=assignment\n${proof}`,
    `Status: done\n${body}\n[PROOF] command=x exit_code=0 exit_code=1`,
    `Status: done\n${body}\n[PROOF] command=check`,
  ]) assert.equal(classifyOpenClawReply(reply), "blocked", reply);
});

test("finished replies are not run again", () => {
  for (const body of ["**Remaining:** none", "Remaining: **none**", "Remaining: nil", "No tests are failing."])
    assert.equal(isEarlyStop(run(`Status: done\n${body}\n${proof}`)), false, body);
});

test("a very long reply is read without the extra scan", () => {
  const started = Date.now();
  classifyOpenClawReply(`Status: done\n${"-\n".repeat(20_000)}${"command=x ".repeat(5_000)}\n${proof}`);
  assert.ok(Date.now() - started < 5_000);
});
