import assert from "node:assert/strict";
import test from "node:test";
import { usageAction, usageComment, usageRefusal } from "../out-of-usage.mjs";
import { evaluateOpenClawOutput } from "../run-openclaw.mjs";
import { adapterRefusal, refusal, refusalComment, usageParked } from "../../../vm/services/paperclip-availability.mjs";

const at = Date.parse("2026-12-30T15:06:00Z");
// Real refusals from Hermes Cloud's log, December 2026, in the forms Hermes uses for its last reply.
const real = [
  ["plan_limit", null, "HTTP 429: The Token Plan usage limit has been reached. To avoid interruption, please upgrade your plan or buy credits and turn on auto consumption. (2056)"],
  ["plan_limit", null, "API call failed after 3 retries. ChatGPT plan sharing limit reached. Manage usage at https://chatgpt.com/#settings/Usage or wait for it to reset. To use Nous credits, pause plan sharing."],
  ["no_credit", null, "Billing or credits exhausted: HTTP 429: Your organization has reached its configured enforced spend limit. Update your limit.\n\nSee billing."],
  ["plan_limit", at + (8 * 60 + 30) * 60_000, "Nous is rate limiting requests after 3 attempts — its usage limit resets in 8h 30m. Send /retry after that, or switch models with /model. To avoid this in future, add a backup provider.\n\nProvider said: HTTP 429: ChatGPT plan sharing limit reached. Manage usage at https://chatgpt.com/#settings/Usage"],
  ["plan_limit", at + 120 * 60_000, "⚠️ You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min."],
];

test("every real refusal reaches the server as out of usage, with its return time when given", () => {
  for (const [reason, until, reply] of real) {
    const body = usageComment("hermes-cloud", usageRefusal(reply));
    assert.ok(refusalComment(body), body);
    const run = { id: "r1", agentId: "a1", issueId: "i1", status: "failed", errorCode: "adapter_failed", exitCode: 1, finishedAt: new Date(at).toISOString() };
    const event = adapterRefusal(run, { id: "a1", name: "hermes-cloud" },
      [{ issueId: "i1", authorType: "agent", authorAgentId: "a1", createdByRunId: "r1", body }]);
    assert.deepEqual(refusal(event, at), { reason, until }, body);
  }
});

test("the waiting task is one the server restarts by itself", () => {
  for (const name of ["Hermes Cloud", "OpenClaw cloud", "OpenClaw local"])
    assert.ok(usageParked({ status: "blocked", assigneeAgentId: "a1", unblockDescriptor: { owner: { agentId: "a1" }, action: usageAction(name) } }));
});

test("other failures and replies that only mention limits are left alone", () => {
  for (const reply of ["", null, "API call failed after 3 retries. HTTP 500: internal error", "⚠️ API rate limit reached. Please try again later.",
    "Status: done\nGrok says: you have hit your usage limit.", "Checked Grok.\nUsage limit reached for Grok.",
    `Usage limit reached. ${"Report. ".repeat(300)}`]) assert.equal(usageRefusal(reply), null, String(reply));
});

test("OpenClaw waits when its plan runs out, and is otherwise unchanged", () => {
  const run = (reply) => evaluateOpenClawOutput({ exitCode: 0, target: "cloud", stdout: JSON.stringify({ ok: true, reply }) });
  const out = run(real[4][2]);
  assert.equal(out.outcome, "out_of_usage");
  assert.equal(out.disposition, "blocked");
  assert.equal(out.earlyStop, false);
  assert.ok(refusalComment(out.summary));
  assert.notEqual(run("Status: done\nAll finished.").outcome, "out_of_usage");
  assert.equal(evaluateOpenClawOutput({ exitCode: 1, target: "cloud", stderr: "gateway closed" }).disposition, undefined);
});
