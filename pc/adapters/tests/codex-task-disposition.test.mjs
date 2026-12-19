import assert from "node:assert/strict";
import { test } from "node:test";
import { codexTaskDisposition } from "../codex-task-disposition.mjs";

const progress = "JOSA-871 remains in progress pending a fresh checksum and verification of the first live sweep.";
const stepProof = "[PROOF] command=paperclipGetComment exit_code=0";
const assignmentProof = "[PROOF] command=node-compile-fixture exit_code=0 scope=assignment";
const issue = { id: "synthetic-issue", title: "Compile the sample index", description: "" };

for (const [name, stdout, expected, processResult] of [
  ["the historical JOSA-871 reply with a successful substep", `${progress}\n\n${stepProof}`],
  ["an explicit in-progress result", `Status: in_progress\n${progress}\n${stepProof}`],
  ["an explicit blocker", "Status: blocked\r\nWaiting for the owner to verify the first sweep.", "blocked"],
  ["an explicit review request", "Status: in_review\nThe reviewer can now inspect the draft.", "in_review"],
  ["an explicit completion request with assignment proof", `Status: done\nCompiled the sample index.\n${assignmentProof}`, "done"],
  ["an explicit completion request without proof", "Status: done\nCompiled the sample index."],
  ["an explicit completion request with substep proof", `Status: done\n${stepProof}`],
  ["an explicit completion request contradicted by its report", `Status: done\n${progress}\n${assignmentProof}`],
  ["an embedded status in a code example", "Example only:\n```\nStatus: done\n```"],
  ["conflicting status lines", "Status: done\nStatus: in_progress"],
  ["a failed process", "Status: done", undefined, { exitCode: 1 }],
  ["a timed-out process", "Status: done", undefined, { timedOut: true }],
  ["an empty result", ""],
]) {
  test(`Codex disposition: ${name}`, () => {
    assert.equal(codexTaskDisposition({ stdout, exitCode: 0, ...processResult }, issue), expected);
  });
}
