import test from "node:test";
import assert from "node:assert/strict";
import { hermesDispatchPoll, reportCloudResult } from "./run-hermes-cloud.mjs";

for (const [dispatchAvailable, expected, outcome] of [
  [true, "the API health check failed twice", "unverified"],
  [false, "the API dispatch script is unavailable", "recheck_next_poll"],
  [undefined, "the API is unavailable", "unverified"],
]) {
  test("stale inbox with dispatchAvailable " + dispatchAvailable, async () => {
    const out = await reportCloudResult({}, {
      planId: "synthetic", useApi: false, dispatchAvailable,
      inboxStale: "cloud inbox collector is not picking up jobs",
    });
    assert.ok(out.note.includes("not sent: " + expected + " and the cloud inbox"));
    assert.equal(out.outcome, outcome);
    assert.equal(out.transport, "inbox-fallback");
    if (dispatchAvailable === false) assert.equal(out.exitCode, 0);
  });
}

test("a missing dispatch script is rechecked on the next poll and then runs", () => {
  const waiting = hermesDispatchPoll({ scriptPresent: false, pending: true });
  assert.deepEqual(waiting, { action: "recheck-next-poll", recheckNextPoll: true, useApi: false });
  const ready = hermesDispatchPoll({ scriptPresent: true, pending: true });
  assert.deepEqual(ready, { action: "run", recheckNextPoll: false, useApi: true });
  assert.deepEqual(hermesDispatchPoll({ scriptPresent: true }), { action: "run", recheckNextPoll: false, useApi: false });
});
