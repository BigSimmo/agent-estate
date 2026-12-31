// JOSA-306 follow-up: the plan-key run lookup and the wait budget of run-hermes-cloud.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { admittedCloudRunFromComments, cloudWaitBudget, confirmFreshDispatch, confirmUnsentBlock, localDispatchFailure, readIssueActivity } from "../run-hermes-cloud.mjs";
import { completeProofList } from "../paperclip-run-helper.mjs";

const RUN = "run_" + "a".repeat(32);
const OTHER = "run_" + "b".repeat(32);
const ME = "agent-me";
const PLAN = "PAPERCLIP-59101d22-0b7c-4ad1-9b0e-506fe62515d6-7";
const c = (body, authorAgentId = ME, extra = {}) => ({ body, authorAgentId, ...extra });

test("only local pre-spawn evidence identifies an unsent dispatch", () => {
  const res = { exitCode: 1, timedOut: false, stderr: "Connection refused" };
  const localReceipt = { local_failure: "ssh_spawn_failed", plan_id: PLAN };
  const args = { res, planId: PLAN, isWindows: false };
  assert.equal(localDispatchFailure({ ...args, localReceipt }), "ssh_spawn_failed");
  assert.equal(localDispatchFailure({ ...args, isWindows: true, localReceipt }), null);
  assert.equal(localDispatchFailure({ ...args, receipt: localReceipt }), null);
  assert.equal(localDispatchFailure({ ...args, planId: PLAN + "0", localReceipt }), null);
  assert.equal(localDispatchFailure({ ...args, receipt: { run_id: RUN }, localReceipt }), null);
  assert.equal(localDispatchFailure({ ...args, res: { ...res, timedOut: true }, localReceipt }), null);
  assert.equal(localDispatchFailure({ ...args, res: { ...res, spawnFailed: true } }), "launcher_spawn_failed");
  assert.equal(localDispatchFailure(args), null);
});

test("only a confirmed board block settles a locally unsent dispatch", async () => {
  const issue = { id: "issue", statusVersion: 7, assigneeAgentId: ME };
  let recordedAction;
  const args = { issue, planId: PLAN, reason: "ssh_spawn_failed", runStartedAtMs: 12345,
    report: async (_issue, note, status, options) => {
      assert.equal(status, "blocked");
      assert.match(note, /was not sent because the local SSH process could not start/);
      assert.equal(options.runStartedAt, 12345);
      assert.match(options.unblockAction, /resume the Paperclip issue/);
      assert.ok(options.unblockAction.endsWith("Unsent plan reference: " + PLAN + "."));
      recordedAction = options.unblockAction;
      return true;
    },
  };
  const current = (overrides) => ({ ...issue, status: "blocked", statusVersion: 8,
    unblockDescriptor: { owner: { agentId: ME }, action: recordedAction }, ...overrides });
  assert.equal(await confirmUnsentBlock({ ...args, request: async () => ({ ok: true, body: current() }) }), true);
  for (const overrides of [{ status: "in_progress" }, { assigneeAgentId: "other" }, { unblockDescriptor: {} }, { statusVersion: 9 }]) {
    assert.equal(await confirmUnsentBlock({ ...args, request: async () => ({ ok: true, body: current(overrides) }) }), false);
  }
  assert.equal(await confirmUnsentBlock({ ...args, report: async () => false, request: async () => assert.fail("unexpected read") }), false);
});

test("a delayed wake cannot send after another wake confirms an unsent block", async (t) => {
  const env = { PAPERCLIP_AGENT_ID: ME, PAPERCLIP_RUN_ID: "board-run", PAPERCLIP_COMPANY_ID: "company" };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const original = { id: "issue", companyId: "company", assigneeAgentId: ME, status: "in_progress",
    statusVersion: 7, executionRunId: "board-run", checkoutRunId: "board-run" };
  let current = original;
  const request = async (path) => {
    assert.equal(path, "/issues/issue");
    return { ok: true, body: current };
  };
  assert.equal(await confirmFreshDispatch(original, request), true);

  assert.equal(await confirmUnsentBlock({
    issue: original, planId: PLAN, reason: "ssh_spawn_failed", request,
    report: async (_issue, _note, status, { unblockAction }) => {
      current = { ...original, status, statusVersion: 8,
        unblockDescriptor: { owner: { agentId: ME }, action: unblockAction } };
      return true;
    },
  }), true);
  assert.equal(await confirmFreshDispatch(original, request), false);
  current = { ...original, statusVersion: 9 };
  assert.equal(await confirmFreshDispatch(original, request), false, "a resumed issue requires a fresh wake");
  current = { ...original, executionRunId: "other", checkoutRunId: "other" };
  assert.equal(await confirmFreshDispatch(original, request), false, "a different run owns the issue");
  assert.equal(await confirmFreshDispatch(original, async () => ({ ok: false })), false);
});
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

test("approval activity refuses a partial or cursor-bearing page", async () => {
  const complete = await readIssueActivity("issue-1", async () => ({ ok: true, status: 200, body: [{ action: "issue.updated" }] }));
  assert.equal(complete.length, 1);
  const partial = await readIssueActivity("issue-1", async () => ({
    ok: true, status: 200, body: { activity: [{ action: "issue.updated" }], hasMore: true, nextCursor: "c2" },
  }));
  assert.equal(partial, null);
  assert.equal(completeProofList({ statusCode: 200, json: { activity: [], complete: false } }, "activity"), null);
  assert.deepEqual(completeProofList({ statusCode: 200, json: { activity: [] } }, "activity"), []);
});
