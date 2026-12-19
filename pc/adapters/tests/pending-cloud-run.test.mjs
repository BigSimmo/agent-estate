import test from "node:test";
import assert from "node:assert/strict";
import { pendingCloudRunFromComments } from "../run-hermes-cloud.mjs";

const RUN = "run_" + "a".repeat(32);
const ME = "agent-me";
const c = (body, authorAgentId = ME) => ({ body, authorAgentId });

test("finds this agent's still-running marker", () => {
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running on Hermes Cloud.`)], ME), RUN);
});

test("marker after a route envelope line still counts", () => {
  assert.equal(pendingCloudRunFromComments([c(`[route] hops=1\n[hermes-cloud] Cloud run ${RUN} is still running.`)], ME), RUN);
});

test("a newer result comment means nothing is pending", () => {
  const list = [c(`[hermes-cloud] Cloud run ${"run_" + "b".repeat(32)} returned a result via ssh-api-8642:\nok`), c(`[hermes-cloud] Cloud run ${RUN} is still running.`)];
  assert.equal(pendingCloudRunFromComments(list, ME), null);
});

test("ignores markers from other authors or without an agent id", () => {
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running.`, "someone-else")], ME), null);
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running.`, null)], ME), null);
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running.`)], ""), null);
});

test("non-array input is safe", () => {
  assert.equal(pendingCloudRunFromComments(null, ME), null);
});
