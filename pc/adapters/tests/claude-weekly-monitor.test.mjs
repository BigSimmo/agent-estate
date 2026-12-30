import test from "node:test";
import assert from "node:assert/strict";
import { monitorWeeklyRefusal } from "../claude-weekly-monitor.mjs";
import { claudeQuotaNotice } from "../claude-quota.mjs";

Object.assign(process.env, {
  PAPERCLIP_RUN_ID: "run", PAPERCLIP_AGENT_ID: "claude", PAPERCLIP_COMPANY_ID: "company",
});
const now = Date.parse("2026-12-29T07:10:00.001Z");
const notice = "You've hit your weekly limit · resets Dec 31, 8am (Australia/Perth) · out of usage credits";
const refusal = { exitCode: 1, stdout: notice };
const reset = claudeQuotaNotice(refusal, now);
const issue = { id: "child", status: "in_progress", executionRunId: "run", checkoutRunId: "run",
  companyId: "company", assigneeAgentId: "claude", executionPolicy: { mode: "normal" } };

for (const outcome of ["accepted", "lost response", "refused", "not saved", "concurrent edit"]) {
  test("weekly monitor: " + outcome, async () => {
    let saved = issue;
    let writes = 0;
    const read = async (path, opts) => {
      assert.equal(path, "/issues/child");
      if (!opts) return {ok:true, body:saved};
      writes++;
      assert.equal(opts.method, "PATCH");
      assert.equal(opts.includeRunId, true);
      assert.deepEqual(Object.keys(opts.body), ["executionPolicy", "expectedExecutionPolicy"]);
      assert.deepEqual(opts.body.expectedExecutionPolicy, issue.executionPolicy);
      if (outcome === "concurrent edit") {
        saved = {...issue, executionPolicy:{monitor:{nextCheckAt:reset, notes:"other owner"}}};
        return {ok:false, status:409};
      }
      assert.equal(opts.body.executionPolicy.mode, "normal");
      assert.equal(opts.body.executionPolicy.monitor.nextCheckAt, "2026-12-31T00:00:00.001Z");
      if (outcome === "refused") return {ok:false, status:403};
      if (outcome !== "not saved") saved = {...issue, ...opts.body};
      return {ok:outcome !== "lost response", status:0};
    };
    assert.equal(await monitorWeeklyRefusal(issue, reset, read, now),
      outcome === "accepted" || outcome === "lost response");
    assert.equal(writes, 1);
  });
}

test("no new timer for changed work or existing monitors", async () => {
  for (const changes of [{executionRunId:"another"}, {checkoutRunId:"another"},
    {assigneeAgentId:"another"}, {id:"another"}, {status:"done"},
    {executionPolicy:{monitor:{nextCheckAt:reset}}}, {monitorNextCheckAt:reset}]) {
    const read = async (_,opts) => {
      assert.equal(opts, undefined);
      return {ok:true,body:{...issue,...changes}};
    };
    assert.equal(await monitorWeeklyRefusal(issue, reset, read, now), false);
  }
});

test("first monitor explicitly compares against a null policy", async () => {
  let current = {...issue, executionPolicy:null};
  const read = async (_, opts) => {
    if (opts) {
      assert.equal(opts.body.expectedExecutionPolicy, null);
      current = {...current, executionPolicy:opts.body.executionPolicy};
    }
    return {ok:true,body:current};
  };
  assert.equal(await monitorWeeklyRefusal(current, reset, read, now), true);
});

test("no timer for mixed output, checkpoint, undated or elapsed quota", async () => {
  for (const value of [null, "", "8am", new Date(now).toISOString(),
    claudeQuotaNotice({...refusal, exitCode:0}, now),
    claudeQuotaNotice({...refusal, stderr:"work began"}, now)]) {
    assert.equal(await monitorWeeklyRefusal(issue, value, assert.fail, now), false);
  }
});
