import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { admittedCloudRunFromComments, CLOUD_MONITOR_NOTES, pendingCloudDispatchFromComments, pendingCloudRunFromComments, reportCloudResult, finalCloudExit } from "../run-hermes-cloud.mjs";

const RUN = "run_" + "a".repeat(32);
const ME = "agent-me";

test('older Cloud work survives a full first page; incomplete or repeating pages defer', async () => {
  const { readCloudHistory } = await import('../run-hermes-cloud.mjs');
  const first = Array.from({length:100}, (_,i) => ({id:`c${i}`, ...c('progress')}));
  const marker = {id:'older', ...c(`[hermes-cloud] Cloud run ${RUN} is still running.`)};
  const load = second => readCloudHistory('task', async path => path.endsWith('&after=c98') ? second : {ok:true,body:first});
  const all = await load({ok:true,body:[first[99],marker]});
  assert.equal(all.length,101);
  assert.equal(pendingCloudRunFromComments(all,ME),RUN);
  for (const second of [{ok:false},{ok:true,body:[]},{ok:true,body:first}]) assert.equal(await load(second),null);
});
const c = (body, authorAgentId = ME) => ({ body, authorAgentId });

test("finds this agent's still-running marker", () => {
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running on Hermes Cloud.`)], ME), RUN);
});

test("marker after a route envelope line still counts", () => {
  assert.equal(pendingCloudRunFromComments([c(`[route] hops=1\n[hermes-cloud] Cloud run ${RUN} is still running.`)], ME), RUN);
  assert.equal(pendingCloudRunFromComments([c(`[HERMES_ROUTE cid=synthetic hops=1 visited=paperclip mode=dispatch]\n[hermes-cloud] Cloud run ${RUN} is still running.`)], ME), RUN);
});

test("a newer result for a different run does not clear a pending run", () => {
  const list = [c(`[hermes-cloud] Cloud run ${"run_" + "b".repeat(32)} returned a result via ssh-api-8642:\nok`), c(`[hermes-cloud] Cloud run ${RUN} is still running.`)];
  assert.equal(pendingCloudRunFromComments(list, ME), RUN);
});

test("only a correlated diagnostic header for the pending run clears it", () => {
  const marker = c(`[hermes-cloud] Cloud run ${RUN} is still running.`);
  const terminal = `[hermes-cloud] Cloud run ${RUN} returned a diagnostic receipt (not task completion) via ssh-api-8642:`;
  assert.equal(pendingCloudRunFromComments([c(`${terminal}\nNo completion proof.`), marker], ME), null);
  assert.equal(pendingCloudRunFromComments([c(`${terminal}\nThe receipt could not be correlated to this dispatch.`), marker], ME), RUN);
  assert.equal(pendingCloudRunFromComments([c(`Non-result comment:\n${terminal}\nQuoted text.`), marker], ME), RUN);
});

test("recognizes a legacy approval wait so it cannot trigger a fresh dispatch", () => {
  const waiting = c(`[hermes-cloud] Cloud run ${RUN} did not return a verified result via ssh-api-8642 (waiting for approval). It is waiting for Josh's approval.`);
  assert.equal(pendingCloudRunFromComments([waiting], ME), RUN);
});

test("ignores markers from other authors or without an agent id", () => {
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running.`, "someone-else")], ME), null);
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running.`, null)], ME), null);
  assert.equal(pendingCloudRunFromComments([c(`[hermes-cloud] Cloud run ${RUN} is still running.`)], ""), null);
});

test("non-array input is safe", () => {
  assert.equal(pendingCloudRunFromComments(null, ME), null);
});

const ISSUE = { id: "synthetic-issue", companyId: "test-company", status: "in_progress", statusVersion: 9, assigneeAgentId: ME, executionRunId: "synthetic-wake" };
const PLAN = "CUSTOM-ORIGINAL-PLAN";
const PROOF = "[PROOF] command=node --test fixture.mjs exit_code=0 scope=assignment";

async function withBoard(issue, writeStatus, run) {
  const writes = [];
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    if (req.method !== "GET") writes.push({ method: req.method, body: JSON.parse(data) });
    const issuePath = `/api/issues/${issue.id}`;
    const [status, body] = req.method !== "GET" ? [writeStatus, {}] :
      req.url === issuePath ? [200, issue] : [200, []];
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const vars = {
    PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`,
    PAPERCLIP_API_KEY: "synthetic-key", PAPERCLIP_RUN_ID: issue.executionRunId, PAPERCLIP_AGENT_ID: ME, PAPERCLIP_COMPANY_ID: issue.companyId,
  };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  try { await run(writes); }
  finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

test("approval and running notes retain the original dispatch identity across issue versions", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const waiting = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 },
      receipt: { run_id: RUN, plan_id: PLAN, status: "waiting_for_approval" },
    });
    assert.equal(waiting.exitCode, 0);
    assert.ok(writes[0].body.executionPolicy.monitor.nextCheckAt);
    const opts = { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 },
      receipt: { run_id: RUN, plan_id: PLAN, status: "waiting_for_approval" },
      recentComments: [{ ...c(writes[0].body.comment), createdAt: new Date().toISOString() }] };
    await reportCloudResult({ issue: ISSUE }, opts);
    assert.equal(writes[1].body.comment, undefined);
    opts.recentComments[0].createdAt = "2000-01-01T00:00:00Z";
    await reportCloudResult({ issue: ISSUE }, opts);
    assert.equal(writes[2].body.status, "blocked");
    assert.match(writes[2].body.unblockDescriptor.action, /Josh/);
    opts.recentComments.unshift(c(writes[2].body.comment));
    await reportCloudResult({ issue: ISSUE }, opts);
    assert.equal(writes.length, 3);
    const pendingDispatch = pendingCloudDispatchFromComments([c(writes[0].body.comment)], ME);
    assert.deepEqual(pendingDispatch, { runId: RUN, planId: PLAN, statusVersion: 9 });
    const resumed = { ...ISSUE, statusVersion: 11 };
    const running = await reportCloudResult({ issue: resumed }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, pendingDispatch, res: { exitCode: 0 },
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" },
    });
    assert.deepEqual(pendingCloudDispatchFromComments([c(running.note)], ME), pendingDispatch);
  });
});

test("a receipt for the wrong plan keeps the original dispatch pending even with proof", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const pendingDispatch = { runId: RUN, planId: PLAN, statusVersion: ISSUE.statusVersion };
    const result = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, pendingDispatch, res: { exitCode: 0 },
      receipt: { ok: true, run_id: RUN, plan_id: "WRONG-PLAN", status: "completed", reply: `Verified.\n${PROOF}` },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(writes.map(({ method, body }) => [method, body.status]), [["PATCH", "blocked"]]);
    assert.deepEqual(pendingCloudDispatchFromComments([c(writes[0].body.comment)], ME), pendingDispatch);
    assert.doesNotMatch(writes[0].body.comment, /\[PROOF\]/);
  });
});

test("collecting proof from an earlier issue version records a diagnostic, never closes the issue", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
      pendingDispatch: { runId: RUN, planId: PLAN, statusVersion: 7 },
      receipt: { ok: true, run_id: RUN, plan_id: PLAN, status: "completed", reply: `Verified.\n${PROOF}` },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(writes.map(({ method }) => method), ["POST"]);
    assert.match(writes[0].body.body, /diagnostic receipt/);
    assert.doesNotMatch(writes[0].body.body, /\[PROOF\]/);
    assert.equal(pendingCloudRunFromComments([c(writes[0].body.body), c(`[hermes-cloud] Cloud run ${RUN} is still running.`)], ME), null);
  });
});

test("a failed diagnostic report propagates a nonzero exit and does not post a fallback", async () => {
  await withBoard(ISSUE, 403, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
      pendingDispatch: { runId: RUN, planId: PLAN, statusVersion: 7 },
      receipt: { ok: true, run_id: RUN, plan_id: PLAN, status: "completed", reply: "No completion proof." },
    });
    assert.equal(result.reported, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.outcome, "report_failed");
    assert.deepEqual(writes.map(({ method }) => method), ["POST"]);
  });
});

test("a run still going is parked on a monitor, not blocked, and its later proof still counts as work evidence", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const parked = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1, timedOut: true },
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" },
    });
    assert.equal(parked.exitCode, 0);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, "PATCH");
    assert.equal(writes[0].body.status, undefined);
    assert.equal(writes[0].body.executionPolicy.monitor.notes, CLOUD_MONITOR_NOTES);
    assert.ok(Date.parse(writes[0].body.executionPolicy.monitor.nextCheckAt) > Date.now());
    const pendingDispatch = pendingCloudDispatchFromComments([c(writes[0].body.comment)], ME);
    const { parkedSince, ...identity } = pendingDispatch;
    assert.deepEqual(identity, { runId: RUN, planId: PLAN, statusVersion: ISSUE.statusVersion });
    assert.ok(Math.abs(Date.now() - Date.parse(parkedSince)) < 60_000);
    await reportCloudResult({ issue: ISSUE, wakeReason: "issue_monitor_due" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, pendingDispatch, res: { exitCode: 0 },
      receipt: { ok: true, run_id: RUN, plan_id: PLAN, status: "completed", reply: `Verified.\n${PROOF}` },
    });
    const closing = writes.slice(1).filter(({ method }) => method === "PATCH");
    assert.equal(closing.length, 1);
    // This board fixture has no blocker list, so verified work goes to in_review; a stale result would only be a comment.
    assert.equal(closing[0].body.status, "in_review");
    assert.match(closing[0].body.comment, /returned work evidence/);
  });
});

test("a running cloud run on a changed task falls back to blocked without a monitor", async () => {
  await withBoard({ ...ISSUE, statusVersion: 10 }, 200, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 },
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" },
    });
    assert.ok(writes.every(({ body }) => !body.executionPolicy));
    assert.match(result.note, /is still running on Hermes Cloud/);
  });
});

test("a refused monitor write falls back to the blocked report", async () => {
  await withBoard(ISSUE, 403, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 },
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" },
    });
    assert.ok(writes[0].body.executionPolicy);
    assert.equal(writes[1].body.status, "blocked");
    assert.equal(result.exitCode, 1);
  });
});

test("a successfully parked run keeps exit 0 even though the dispatch wait failed", async () => {
  await withBoard(ISSUE, 200, async () => {
    const res = { exitCode: 1, timedOut: true };
    const receipt = { run_id: RUN, plan_id: PLAN, status: "running" };
    const reported = await reportCloudResult({ issue: ISSUE }, { useApi: true, acceptedRunId: RUN, planId: PLAN, res, receipt });
    assert.equal(reported.parked, true);
    const base = { reportExitCode: reported.exitCode, outcome: reported.outcome, provedReceipt: false, receivedPending: true, res };
    assert.deepEqual(finalCloudExit({ ...base, parked: reported.parked }), { failed: false, exitCode: 0 });
    // Without the park the same failed wait still fails the wrapper.
    assert.equal(finalCloudExit({ ...base, parked: false, receivedPending: false }).exitCode, 1);
  });
});

test("re-parking keeps the first park time and stops as blocked after the limit", async () => {
  const run = (hours) => {
    const parkedSince = new Date(Date.now() - hours * 3_600_000).toISOString();
    return [parkedSince, { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
      pendingDispatch: { runId: RUN, planId: PLAN, statusVersion: ISSUE.statusVersion, parkedSince },
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" } }];
  };
  await withBoard(ISSUE, 200, async (writes) => {
    const [parkedSince, young] = run(47);
    assert.equal((await reportCloudResult({ issue: ISSUE, wakeReason: "issue_monitor_due" }, young)).parked, true);
    assert.equal(pendingCloudDispatchFromComments([c(writes[0].body.comment)], ME).parkedSince, parkedSince);
    assert.equal(admittedCloudRunFromComments([c(writes[0].body.comment)], PLAN, ME), RUN);
    const mentioned = await reportCloudResult({ issue: ISSUE, wakeReason: "issue_comment_mentioned" }, young);
    assert.equal(mentioned.parked, false);
    assert.equal(pendingCloudDispatchFromComments([c(mentioned.note)], ME).parkedSince, parkedSince);
    const expired = await reportCloudResult({ issue: ISSUE, wakeReason: "issue_monitor_due" }, run(49)[1]);
    assert.equal(expired.parked, false);
    assert.equal(writes.at(-1).body.status, "blocked");
    assert.equal(writes.at(-1).body.executionPolicy, undefined);
    assert.match(writes.at(-1).body.comment, /automatic checks have stopped/);
  });
});

test("a mention wake or a task without a version never writes a monitor", async () => {
  const { statusVersion: _v, ...unversioned } = ISSUE;
  for (const brief of [{ issue: ISSUE, wakeReason: "issue_comment_mentioned" }, { issue: unversioned }]) {
    await withBoard(brief.issue, 200, async (writes) => {
      const result = await reportCloudResult(brief, { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 },
        receipt: { run_id: RUN, plan_id: PLAN, status: "running" } });
      assert.equal(result.parked, false);
      assert.ok(writes.length && writes.every(({ body }) => !body.executionPolicy));
    });
  }
});
