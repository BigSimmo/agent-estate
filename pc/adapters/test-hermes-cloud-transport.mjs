import test from "node:test";
import assert from "node:assert/strict";
import { reportCloudResult } from "./run-hermes-cloud.mjs";

for (const [dispatchAvailable, expected] of [
  [true, "the API health check failed twice"],
  [false, "the API dispatch script is unavailable"],
  [undefined, "the API is unavailable"],
]) {
  test("stale inbox with dispatchAvailable " + dispatchAvailable, async () => {
    const out = await reportCloudResult({}, {
      planId: "synthetic", useApi: false, dispatchAvailable,
      inboxStale: "cloud inbox collector is not picking up jobs",
    });
    assert.ok(out.note.includes("not sent: " + expected + " and the cloud inbox"));
    assert.equal(out.outcome, "unverified");
    assert.equal(out.transport, "inbox-fallback");
  });
}
