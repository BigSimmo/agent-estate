import assert from "node:assert/strict";
import test from "node:test";
import { classifyOpenClawReply, evaluateOpenClawOutput } from "../run-openclaw.mjs";

const proof = "[PROOF] command=check exit_code=0 scope=assignment";
const outcome = (reply) => evaluateOpenClawOutput({
  exitCode: 0, target: "cloud", stdout: JSON.stringify({ ok: true, status: "done", reply }),
}).disposition;

test("a finished job that got past an obstacle is done", () => {
  for (const body of [
    "The first download timed out, so I used the mirror and it worked.",
    "I found a missing file and restored it. All 12 checks pass.",
    "The upload was blocked by a lock file; I cleared it and the upload finished.",
    "All finished. Want me to do the next one too?",
    "Remaining: none",
  ]) assert.equal(outcome(`Status: done\n${body}\n${proof}`), "done", body);
});

test("a done line does not hide unfinished, uncertain or refused work", () => {
  for (const body of [
    "Remaining: two files",
    "Blocked: the vault sign-in",
    "I cannot access the second folder.",
    "The second half is not yet verified.",
    "The upload is still blocked.",
    "Status: blocked",
  ]) assert.notEqual(outcome(`Status: done\n${body}\n${proof}`), "done", body);
});

test("failed proof does not count as finished", () => {
  const body = "The first download timed out, so I used the mirror.";
  assert.equal(classifyOpenClawReply(`Status: done\n${body}\n${proof.replace("exit_code=0", "exit_code=1")}`), "blocked");
  assert.equal(classifyOpenClawReply(`Status: done\n${body}\n[PROOF] command=check`), "blocked");
});

test("without the first-line status and proof, the wording checks still apply", () => {
  const body = "The first download timed out, so I used the mirror.";
  assert.equal(classifyOpenClawReply(`Status: done\n${body}`), "blocked");
  assert.equal(classifyOpenClawReply(`${body}\nStatus: done\n${proof}`), "blocked");
  assert.equal(classifyOpenClawReply(`Status: blocked\n${body}\n${proof}`), "blocked");
});
