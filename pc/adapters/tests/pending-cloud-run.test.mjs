import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { assignmentTextDigest } from "../paperclip-run-helper.mjs";
import { admittedCloudRunFromComments, CLOUD_MONITOR_NOTES, dispatchedAssignment, pendingCloudDispatchFromComments, pendingCloudRunFromComments, reportCloudResult, finalCloudExit } from "../run-hermes-cloud.mjs";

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
    const [status, body] = req.method !== "GET" ?
      [typeof writeStatus === "function" ? writeStatus(writes.at(-1).body) : writeStatus, {}] :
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
    // Still active after the deadline note means someone resumed it, so it is blocked again; a mention stays silent.
    assert.equal(writes.length, 4);
    assert.equal(writes[3].body.status, "blocked");
    await reportCloudResult({ issue: ISSUE, wakeReason: "issue_comment_mentioned" }, opts);
    await reportCloudResult({ issue: { ...ISSUE, status: "blocked" } }, opts);
    assert.equal(writes.length, 4);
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
      receipt: { ok: true, run_id: RUN, plan_id: "WRONG-PLAN", status: "completed", reply: `Status: done\nVerified.\n${PROOF}` },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(writes.map(({ method, body }) => [method, body.status]), [["PATCH", "blocked"]]);
    assert.deepEqual(pendingCloudDispatchFromComments([c(writes[0].body.comment)], ME), pendingDispatch);
    assert.doesNotMatch(writes[0].body.comment, /\[PROOF\]/);
  });
});

test("collecting proof from an earlier issue version blocks for comparison, never closes the issue", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
      pendingDispatch: { runId: RUN, planId: PLAN, statusVersion: 7 },
      receipt: { ok: true, run_id: RUN, plan_id: PLAN, status: "completed", reply: `Status: done\nVerified.\n${PROOF}` },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(writes.map(({ method, body }) => [method, body.status]), [["PATCH", "blocked"]]);
    assert.match(writes[0].body.comment, /diagnostic receipt/);
    assert.match(writes[0].body.unblockDescriptor.action, /earlier version of this assignment/);
    assert.doesNotMatch(writes[0].body.comment, /\[PROOF\]/);
    assert.equal(pendingCloudRunFromComments([c(writes[0].body.comment), c(`[hermes-cloud] Cloud run ${RUN} is still running.`)], ME), null);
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
    assert.deepEqual(writes.map(({ method }) => method), ["PATCH"]);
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
      recentComments: [c(writes[0].body.comment)],
      receipt: { ok: true, run_id: RUN, plan_id: PLAN, status: "completed", reply: `Status: done\nVerified.\n${PROOF}` },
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

// JOSA-1684: every finished run leaves the task with an outcome Paperclip can keep. The board fixture lists no
// blockers, so verified work reaches in_review here; test-paperclip-run-helper.mjs covers the move to done.
const DONE_REPLY = { ok: true, run_id: RUN, plan_id: PLAN, status: "completed", reply: `Status: done\nVerified.\n${PROOF}` };
const FIRST = { ...ISSUE, title: "Review change 325", description: "Review change 325 only." };
const EDITED = { ...FIRST, title: "Review change 326", description: "Review change 326 only." };
const statusesOf = (writes) => writes.map(({ method, body }) => [method, body.status]);

async function parkedNote(issue) {
  let note;
  await withBoard(issue, 200, async (writes) => {
    await reportCloudResult({ issue, wakeReason: "issue_assigned" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1, timedOut: true },
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" },
    });
    note = c(writes[0].body.comment);
  });
  return note;
}

test("a diagnostic-only result blocks the task with a named next step instead of leaving it in progress", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE, wakeReason: "issue_assigned" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
      receipt: { ...DONE_REPLY, reply: "Synthetic plan was signed, applied and confirmed." },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(statusesOf(writes), [["PATCH", "blocked"]]);
    assert.match(writes[0].body.comment, /diagnostic receipt[\s\S]*signed, applied and confirmed/);
    assert.match(writes[0].body.unblockDescriptor.action, /without accepted completion proof/);
  });
});

test("a diagnostic-only reply to a mention or for an acknowledgement-only task stays a comment", async () => {
  const ack = { ...ISSUE, title: "ACK-only: coordinate handoff" };
  for (const brief of [{ issue: ISSUE, wakeReason: "issue_comment_mentioned" }, { issue: ack, wakeReason: "issue_assigned" }]) {
    await withBoard(brief.issue, 200, async (writes) => {
      await reportCloudResult(brief, { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
        receipt: { ...DONE_REPLY, reply: "Synthetic answer." } });
      assert.deepEqual(statusesOf(writes), [["POST", undefined]]);
    });
  }
});

test("a wait for the owner's signature is parked, not blocked and not closed", async () => {
  await withBoard(ISSUE, 200, async (writes) => {
    const result = await reportCloudResult({ issue: ISSUE, wakeReason: "issue_assigned" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 },
      receipt: { run_id: RUN, plan_id: PLAN, status: "waiting_for_approval" },
    });
    assert.equal(result.parked, true);
    assert.deepEqual(statusesOf(writes), [["PATCH", undefined]]);
    assert.ok(writes[0].body.executionPolicy.monitor.nextCheckAt);
    assert.equal(dispatchedAssignment([c(writes[0].body.comment)], RUN, ME), assignmentTextDigest(ISSUE));
  });
});

test("valid proof for the unchanged assignment is accepted after a park", async () => {
  const note = await parkedNote(FIRST);
  await withBoard(FIRST, 200, async (writes) => {
    await reportCloudResult({ issue: FIRST, wakeReason: "issue_monitor_due" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: DONE_REPLY,
      pendingDispatch: pendingCloudDispatchFromComments([note], ME), recentComments: [note],
    });
    assert.deepEqual(statusesOf(writes), [["PATCH", "in_review"]]);
    assert.match(writes[0].body.comment, /returned work evidence/);
    assert.doesNotMatch(writes[0].body.comment, /edited after this run was sent/);
  });
});

// JOSA-1500: the text was changed to another review while the version stayed the same, and the old proof closed it.
test("proof for an assignment edited while its run was parked, or read back after a 409, leaves the task open", async () => {
  const note = await parkedNote(FIRST);
  for (const pendingDispatch of [pendingCloudDispatchFromComments([note], ME), undefined]) {
    await withBoard(EDITED, 200, async (writes) => {
      await reportCloudResult({ issue: EDITED, wakeReason: "issue_monitor_due" }, {
        useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: DONE_REPLY,
        pendingDispatch, recentComments: [note],
      });
      assert.deepEqual(statusesOf(writes), [["PATCH", "blocked"]]);
      assert.match(writes[0].body.unblockDescriptor.action, /earlier version of this assignment/);
      assert.doesNotMatch(writes[0].body.comment, /\[PROOF\]/);
    });
  }
});

test("proof for an assignment edited during the dispatch wait is held for review", async () => {
  await withBoard(EDITED, 200, async (writes) => {
    await reportCloudResult({ issue: FIRST, wakeReason: "issue_assigned" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: DONE_REPLY,
    });
    assert.deepEqual(statusesOf(writes), [["PATCH", "in_review"]]);
    assert.match(writes[0].body.comment, /edited after this run was sent/);
  });
});

test("the recorded assignment text comes from the first note's own line, not a later note, a reply or another author", async () => {
  const note = await parkedNote(FIRST);
  const digest = assignmentTextDigest(FIRST), other = "f".repeat(64);
  const header = `[hermes-cloud] Cloud run ${RUN} returned a diagnostic receipt (not task completion) via ssh-api-8642 for plan ${PLAN}:`;
  const later = c(`${header}\n[hermes-cloud-assignment] sha256=${other}\nreply`);
  assert.equal(dispatchedAssignment([later, note], RUN, ME), digest);
  assert.equal(dispatchedAssignment([note, c(`${header}\nreply\n[hermes-cloud-assignment] sha256=${other}`)], RUN, ME), digest);
  assert.equal(dispatchedAssignment([note, { ...later, authorAgentId: "someone-else" }], RUN, ME), digest);
  assert.equal(dispatchedAssignment([c(`${header}\nreply`)], RUN, ME), null);
  assert.equal(admittedCloudRunFromComments([later], PLAN, ME), RUN);
});

// The version does not move with an edit, so an edited task keeps its monitor: the run is still collected, and its
// result is then held for comparison. Dropping the monitor lost the result with nothing on the task to show it.
const WAITING = { run_id: RUN, plan_id: PLAN, status: "waiting_for_approval" };
async function waitingNoteFor(issue) {
  let note;
  await withBoard(issue, 200, async (writes) => {
    await reportCloudResult({ issue, wakeReason: "issue_assigned" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 1 }, receipt: WAITING,
    });
    note = { ...c(writes[0].body.comment), createdAt: new Date().toISOString() };
  });
  return note;
}

test("a run waiting for approval is parked again after the assignment is edited, and its result still cannot close it", async () => {
  const note = await waitingNoteFor(FIRST);
  const opts = { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
    pendingDispatch: pendingCloudDispatchFromComments([note], ME), recentComments: [note] };
  await withBoard(EDITED, 200, async (writes) => {
    const brief = { issue: EDITED, wakeReason: "issue_monitor_due" };
    assert.equal((await reportCloudResult(brief, { ...opts, receipt: WAITING })).parked, true);
    assert.equal(writes.length, 1);
    assert.ok(writes[0].body.executionPolicy.monitor.nextCheckAt);
    await reportCloudResult(brief, { ...opts, receipt: DONE_REPLY });
    assert.equal(writes[1].body.status, "blocked");
    assert.match(writes[1].body.unblockDescriptor.action, /earlier version of this assignment/);
  });
});

test("a running run stays parked after the assignment is edited and keeps the text it was sent", async () => {
  const note = await parkedNote(FIRST);
  await withBoard(EDITED, 200, async (writes) => {
    const result = await reportCloudResult({ issue: EDITED, wakeReason: "issue_monitor_due" }, {
      useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 },
      pendingDispatch: pendingCloudDispatchFromComments([note], ME), recentComments: [note],
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" },
    });
    assert.equal(result.parked, true);
    assert.deepEqual(statusesOf(writes), [["PATCH", undefined]]);
    assert.match(writes[0].body.comment, /edited after this run was sent/);
    assert.equal(dispatchedAssignment([c(writes[0].body.comment)], RUN, ME), assignmentTextDigest(FIRST));
  });
});

test("a waiting run on a task whose version moved is blocked for a decision, never dropped; a mention stays silent", async () => {
  const note = await waitingNoteFor(FIRST);
  const opts = { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: WAITING,
    pendingDispatch: pendingCloudDispatchFromComments([note], ME), recentComments: [note] };
  const moved = { ...FIRST, statusVersion: 11 };
  await withBoard(moved, 200, async (writes) => {
    const result = await reportCloudResult({ issue: moved, wakeReason: "issue_assigned" }, opts);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(statusesOf(writes), [["PATCH", "blocked"]]);
    assert.match(writes[0].body.unblockDescriptor.action, /Josh/);
    await reportCloudResult({ issue: moved, wakeReason: "issue_comment_mentioned" }, opts);
    assert.equal(writes.length, 1);
  });
});

test("a repeated approval wait whose monitor cannot be written is blocked, not left silent", async () => {
  const note = await waitingNoteFor(FIRST);
  for (const monitorStatus of [500, 200]) {
    await withBoard(FIRST, (body) => body.executionPolicy ? monitorStatus : 200, async (writes) => {
      const result = await reportCloudResult({ issue: FIRST, wakeReason: "issue_monitor_due" }, {
        useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: WAITING,
        pendingDispatch: pendingCloudDispatchFromComments([note], ME), recentComments: [note],
      });
      assert.equal(result.exitCode, 0);
      assert.equal(result.parked, monitorStatus === 200);
      assert.equal(writes.at(-1).body.status, monitorStatus === 200 ? undefined : "blocked");
    });
  }
});

// Notes written before the assignment line existed do not say what the run was sent. The current text is not a stand-in.
test("a recovered run with no recorded assignment text is still collected, but its proof never closes the task", async () => {
  const pendingNote = c(`[hermes-cloud] Cloud run ${RUN} is still running on Hermes Cloud.\n[hermes-cloud-dispatch] plan=${PLAN} issueVersion=9\nCollect the existing run before retrying.`);
  const resultNote = c(`[hermes-cloud] Cloud run ${RUN} returned work evidence via ssh-api-8642 for plan ${PLAN}:\nVerified.`);
  const pendingDispatch = pendingCloudDispatchFromComments([pendingNote], ME);
  assert.deepEqual(pendingDispatch, { runId: RUN, planId: PLAN, statusVersion: 9 });
  const base = { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 } };
  const brief = { issue: EDITED, wakeReason: "issue_monitor_due" };
  for (const found of [{ pendingDispatch, recentComments: [pendingNote] }, { readBack: true, recentComments: [resultNote] }]) {
    await withBoard(EDITED, 200, async (writes) => {
      const result = await reportCloudResult(brief, { ...base, ...found, receipt: DONE_REPLY });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(statusesOf(writes), [["PATCH", "blocked"]]);
      assert.match(writes[0].body.unblockDescriptor.action, /an unknown version of this assignment/);
      assert.doesNotMatch(writes[0].body.comment, /\[PROOF\]|\[hermes-cloud-assignment\]/);
    });
  }
  await withBoard(EDITED, 200, async (writes) => {
    const running = await reportCloudResult(brief, { ...base, pendingDispatch, recentComments: [pendingNote],
      receipt: { run_id: RUN, plan_id: PLAN, status: "running" } });
    assert.equal(running.parked, true);
    assert.match(writes[0].body.comment, /was not recorded/);
    // The new note must not record the current text as what the run was sent.
    assert.equal(dispatchedAssignment([c(writes[0].body.comment), pendingNote], RUN, ME), null);
  });
});

test("a first diagnostic result is kept as a comment when its status change is refused; a recovered one is not repeated", async () => {
  const opts = { useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: { ...DONE_REPLY, reply: "Synthetic answer." } };
  const refuse = (status) => (body) => body.status ? status : 200;
  for (const status of [403, 409, 422, 503]) {
    await withBoard(FIRST, refuse(status), async (writes) => {
      const result = await reportCloudResult({ issue: FIRST, wakeReason: "issue_assigned" }, opts);
      assert.equal(result.reported, false);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(statusesOf(writes), [["PATCH", "blocked"], ["POST", undefined]]);
      const kept = c(writes[1].body.body);
      assert.match(kept.body, /Synthetic answer/);
      assert.equal(admittedCloudRunFromComments([kept], PLAN, ME), RUN);
      assert.equal(dispatchedAssignment([kept], RUN, ME), assignmentTextDigest(FIRST));
      await reportCloudResult({ issue: FIRST, wakeReason: "issue_assigned" }, { ...opts, readBack: true, recentComments: [kept] });
      assert.deepEqual(statusesOf(writes).slice(2), [["PATCH", "blocked"]]);
    });
  }
});

test("a finished diagnostic follows the task as it is now: acknowledgement-only gets a comment, a real one is blocked", async () => {
  const ack = { ...FIRST, title: "ACK-only: coordinate handoff" };
  for (const [sent, now, expected] of [[FIRST, ack, ["POST", undefined]], [ack, FIRST, ["PATCH", "blocked"]]]) {
    await withBoard(now, 200, async (writes) => {
      const result = await reportCloudResult({ issue: sent, wakeReason: "issue_assigned" }, {
        useApi: true, acceptedRunId: RUN, planId: PLAN, res: { exitCode: 0 }, receipt: { ...DONE_REPLY, reply: "Synthetic answer." },
      });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(statusesOf(writes), [expected]);
    });
  }
});
