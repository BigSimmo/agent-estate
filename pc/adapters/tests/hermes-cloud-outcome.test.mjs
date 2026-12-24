import assert from "node:assert/strict";
import test from "node:test";
import { reportCloudResult, statedOutcome } from "../run-hermes-cloud.mjs";

const cases = {
  done: ["Status: done", "**Status: done**", "Status: `done`.", "```\nStatus: done\n```", "Status: done\nStatus: done", "Status: done \u2705", "| Status | done |",
    "Status: done\nHTTP status: 200", "Status: done\nStatus: 14/14 tests pass", "Status: done\nBlocked users list updated."],
  blocked: ["Status: blocked", "Status: blocked - needs a key", "**Status**: blocked", "Status: blocked (review later)"],
  in_review: ["Status: in_review", "Status: In-Review", "```text\nStatus: in review", "[Status: in_review]", "1. Status: in_review",
    "\u2022 Status: in_review", "<b>Status:</b> in_review", "Status - in_review", "Final status: in_review", "\u200bStatus: in_\u200breview"],
  in_progress: ["Status: in_progress"],
  unclear: ["Status: done (blocked on Josh)", "Status: done or blocked", "Status: done | blocked", "Status: done - in review",
    "Status: done, except tests", "Status: done? not yet", "Status: done?", "Status: done/blocked", "Status: not done", "Status:",
    "Status: waiting", "Status: undone", "Status: done \u2717 \u672a", "Status: done\nStatus: blocked",
    "Current state: blocked", "Status update: blocked", "Status (final): not done", "Status blocked", "## Status\nBlocked",
    "{\n\"status\": \"blocked\"\n}", "**Blocked** - need a key", "Hi Josh,\nStatus: blocked", "Checked it.\nStatus: in_review",
    "Status: done \u274c", "~~Status: done~~", "Status: done\nStatus: waiting on Josh", "Status: done\nStatus: not done", "Status: still blocked",
    "Status: done\nThe task is not finished.", "The task is not done.", "I am blocked on a login.", "Status: done\nMerged, not live yet."],
  undefined: ["All finished.", "Status report ready.", "Status update: all fine", "I unblocked the queue.", "Checked it.\nStatus: 200 OK", "", null],
};
for (const [expected, replies] of Object.entries(cases)) {
  test(`a stated outcome reads as ${expected}`, () => {
    for (const reply of replies) assert.equal(String(statedOutcome(reply)), expected, JSON.stringify(reply));
  });
}

test("a warning about a relayed yes stays above a long reply", async () => {
  const runId = `run_${"a".repeat(32)}`;
  const reply = `Report ${"word ".repeat(2000)}`;
  const { note } = await reportCloudResult({}, { useApi: true, acceptedRunId: runId, planId: "plan-1", untold: true, relayed: 1,
    res: { exitCode: 0 }, receipt: { ok: true, status: "completed", run_id: runId, reply } });
  assert.match(note.slice(0, 600), /no notice to him is confirmed yet/);
  assert.match(note.split("\n", 1)[0], /returned a diagnostic receipt .*:$/);
});
