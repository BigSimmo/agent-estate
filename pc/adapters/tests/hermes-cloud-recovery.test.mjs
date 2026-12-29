// JOSA-306 follow-up: the plan-key run lookup and the wait budget of run-hermes-cloud.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { admittedCloudRunFromComments, cloudWaitBudget, cloudWrapperTimeoutMs, pendingCloudDispatchFromComments } from "../run-hermes-cloud.mjs";

const RUN = "run_" + "a".repeat(32);
const OTHER = "run_" + "b".repeat(32);
const ME = "agent-me";
const PLAN = "PAPERCLIP-59101d22-0b7c-4ad1-9b0e-506fe62515d6-7";
const c = (body, authorAgentId = ME, extra = {}) => ({ body, authorAgentId, ...extra });
// This branch's pending marker: the plan is on the dispatch line under the header.
const marker = (run, plan) => `[hermes-cloud] Cloud run ${run} is still running on Hermes Cloud.\n` +
  `[hermes-cloud-dispatch] plan=${plan} issueVersion=7\nCollect the existing run before retrying.`;

test("finds the run named by this agent's own result comment for this plan", () => {
  const list = [c(`[hermes-cloud] Cloud run ${RUN} returned a result via ssh-api-8642 for plan ${PLAN}:\nok`)];
  assert.equal(admittedCloudRunFromComments(list, PLAN, ME), RUN);
});

test("finds the run named by a still-running marker for this plan, after a route envelope line", () => {
  const list = [c(`[HERMES_ROUTE hops=1]\n${marker(RUN, PLAN)}`)];
  assert.equal(admittedCloudRunFromComments(list, PLAN, ME), RUN);
  // This branch's result headers name the plan too: work evidence and diagnostic receipts both count.
  assert.equal(admittedCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} returned work evidence via ssh-api-8642 for plan ${PLAN}:\nok`)], PLAN, ME), RUN);
  assert.equal(admittedCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} returned a diagnostic receipt (not task completion) via ssh-api-8642 for plan ${PLAN}:\nok`)], PLAN, ME), RUN);
});

test("a still-running marker for another plan, or with no dispatch line, does not count", () => {
  assert.equal(admittedCloudRunFromComments([c(marker(RUN, `${PLAN}0`))], PLAN, ME), null);
  assert.equal(admittedCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running on Hermes Cloud.`)], PLAN, ME), null);
});

test("newest comment for the plan wins", () => {
  const list = [
    c(`[hermes-cloud] Cloud run ${OTHER} returned a result via ssh-api-8642 for plan ${PLAN}:\nnew`),
    c(marker(RUN, PLAN)),
  ];
  assert.equal(admittedCloudRunFromComments(list, PLAN, ME), OTHER);
});

test("a comment for another plan, an unstamped comment or a longer plan id does not count", () => {
  assert.equal(admittedCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} returned a result via ssh-api-8642 for plan ${PLAN.slice(0, -1)}8:\nok`)], PLAN, ME), null);
  assert.equal(admittedCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} returned a result via ssh-api-8642:\nok`)], PLAN, ME), null);
  assert.equal(admittedCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} returned a result via ssh-api-8642 for plan ${PLAN}0:\nok`)], PLAN, ME), null);
});

test("another author, a deleted comment, a missing agent id or a bad plan id never count", () => {
  const body = `[hermes-cloud] Cloud run ${RUN} returned a result via ssh-api-8642 for plan ${PLAN}:\nok`;
  assert.equal(admittedCloudRunFromComments([c(body, "someone-else")], PLAN, ME), null);
  assert.equal(admittedCloudRunFromComments([c(body, ME, { deletedAt: "2026-12-16T00:00:00Z" })], PLAN, ME), null);
  assert.equal(admittedCloudRunFromComments([c(body)], PLAN, ""), null);
  assert.equal(admittedCloudRunFromComments([c(body)], "PLAN with space", ME), null);
  assert.equal(admittedCloudRunFromComments(null, PLAN, ME), null);
});

test("completed or pending mention comments stay isolated from assignment 409 recovery", () => {
  const mentionResult = c(`[hermes-cloud] Cloud run ${RUN} returned a diagnostic receipt (not task completion) via ssh-api-8642 for plan ${PLAN} [wake=mention]:\nok`);
  const mentionMarker = c(`[hermes-cloud] Cloud run ${RUN} is still running on Hermes Cloud.\n[hermes-cloud-dispatch] plan=${PLAN} issueVersion=7 wake=mention`);
  assert.equal(admittedCloudRunFromComments([mentionResult], PLAN, ME, false), null);
  assert.equal(admittedCloudRunFromComments([mentionMarker], PLAN, ME, false), null);
  assert.equal(admittedCloudRunFromComments([mentionResult], PLAN, ME, true), RUN);
  assert.equal(admittedCloudRunFromComments([mentionMarker], PLAN, ME, true), RUN);
  // Assignment notes must not leak onto a mention 409 recovery either.
  const assignResult = c(`[hermes-cloud] Cloud run ${RUN} returned work evidence via ssh-api-8642 for plan ${PLAN}:\nok`);
  assert.equal(admittedCloudRunFromComments([assignResult], PLAN, ME, true), null);
  // A terminal [wake=mention] result clears an earlier mention pending marker so subsequent assignment wakes do not park forever.
  assert.equal(pendingCloudDispatchFromComments([mentionResult, mentionMarker], ME), null);
});

test("only the first line is read: a marker quoted inside a reply does not count", () => {
  const list = [c(`[codex] Completed run\n[hermes-cloud] Cloud run ${RUN} returned a result via ssh-api-8642 for plan ${PLAN}:`)];
  assert.equal(admittedCloudRunFromComments(list, PLAN, ME), null);
});

test("the dispatch wait leaves room for a status check and the report", () => {
  assert.deepEqual(cloudWaitBudget(505_000), { waitSeconds: 425, processTimeoutMs: 455_000 });
  assert.deepEqual(cloudWaitBudget(700_000), { waitSeconds: 450, processTimeoutMs: 650_000 });
  // After a 70 s preflight the wait shrinks, and the dispatcher's ssh call (wait + 20 s) ends before the process limit.
  const late = cloudWaitBudget(435_000);
  assert.equal(late.waitSeconds, 355);
  assert.ok(late.waitSeconds * 1000 + 20_000 < late.processTimeoutMs);
  assert.ok(late.processTimeoutMs <= 435_000 - 50_000);
  assert.deepEqual(cloudWaitBudget(10_000), { waitSeconds: 5, processTimeoutMs: 1000 });
});

test("cloudWrapperTimeoutMs honors PAPERCLIP_WRAPPER_TIMEOUT_MS with upper bound and safe fallback", () => {
  assert.equal(cloudWrapperTimeoutMs({}), 505_000);
  assert.equal(cloudWrapperTimeoutMs({ PAPERCLIP_WRAPPER_TIMEOUT_MS: "" }), 505_000);
  assert.equal(cloudWrapperTimeoutMs({ PAPERCLIP_WRAPPER_TIMEOUT_MS: "invalid" }), 505_000);
  assert.equal(cloudWrapperTimeoutMs({ PAPERCLIP_WRAPPER_TIMEOUT_MS: "-10" }), 505_000);
  assert.equal(cloudWrapperTimeoutMs({ PAPERCLIP_WRAPPER_TIMEOUT_MS: "120000" }), 120_000);
  assert.equal(cloudWrapperTimeoutMs({ PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" }), 1_740_000);
  assert.equal(cloudWrapperTimeoutMs({ PAPERCLIP_WRAPPER_TIMEOUT_MS: "99999999" }), 7_200_000);
});
