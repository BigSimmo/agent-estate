import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { computeRemainingRunTimeoutMs, execChecked, hasSensitiveContent, postRunComment, reportRunResult, resolvePaperclipMcpBypass, resolvePaperclipTaskBrief } from "./paperclip-run-helper.mjs";
import * as cloud from "./run-hermes-cloud.mjs";

const COMPANY_ID = "9ce3e1b6-321c-44a2-9d62-f9a2956dbf01";
const AGENT_ID = "5ba497e4-5334-44ca-b6bc-d3edd50d2e87";
const RUN_ID = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
const ISSUE_ID = "59101d22-0b7c-4ad1-9b0e-506fe62515d6";
import { evaluateOpenClawOutput, resolveOpenClawRunBudgets } from "./run-openclaw.mjs";
const STEP = "[PROOF] command=node --test fixture.mjs exit_code=0";
const PROOF = `${STEP} scope=assignment`;
const partial = "Dry run passed. Production rollout remains outstanding.";

function makeBaseIssue(overrides = {}) {
  return {
    id: ISSUE_ID,
    identifier: "JOSA-999",
    companyId: COMPANY_ID,
    assigneeAgentId: AGENT_ID,
    assigneeUserId: null,
    status: "in_progress",
    statusVersion: 7,
    executionRunId: RUN_ID,
    checkoutRunId: RUN_ID,
    executionLockedAt: "2026-12-12T01:00:00Z",
    blockedBy: [],
    ...overrides,
  };
}

async function withMockPaperclip(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const parsedBody = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body: parsedBody, runId: req.headers["x-paperclip-run-id"] });
      const reply = handler(req.method, req.url, parsedBody) ?? { status: 404 };
      if (reply.noAnswer) return; // the client has to give up on its own
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply.body ?? null));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const prevEnv = {
    PAPERCLIP_API_URL: process.env.PAPERCLIP_API_URL,
    PAPERCLIP_API_KEY: process.env.PAPERCLIP_API_KEY,
    PAPERCLIP_COMPANY_ID: process.env.PAPERCLIP_COMPANY_ID,
    PAPERCLIP_AGENT_ID: process.env.PAPERCLIP_AGENT_ID,
    PAPERCLIP_RUN_ID: process.env.PAPERCLIP_RUN_ID,
    PAPERCLIP_SKIP_APPROVAL_NOTIFY: process.env.PAPERCLIP_SKIP_APPROVAL_NOTIFY,
  };

  for (const key of ["PAPERCLIP_TASK_ID", "PAPERCLIP_ISSUE_ID", "PAPERCLIP_WAKE_REASON", "PAPERCLIP_PROMPT"]) {
    prevEnv[key] = process.env[key];
    delete process.env[key];
  }

  process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${addr.port}`;
  process.env.PAPERCLIP_API_KEY = "mock-test-key";
  process.env.PAPERCLIP_COMPANY_ID = COMPANY_ID;
  process.env.PAPERCLIP_AGENT_ID = AGENT_ID;
  process.env.PAPERCLIP_RUN_ID = RUN_ID;
  process.env.PAPERCLIP_SKIP_APPROVAL_NOTIFY = "1";

  try {
    await fn(requests);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

const writes = (requests) => requests.filter(({ method }) => method === "PATCH" || method === "POST");
const statuses = (requests) => writes(requests).filter(({ method }) => method === "PATCH").map(({ body }) => body.status);

function completedIssue(issue) {
  return { ...issue, status: "done", statusVersion: issue.statusVersion + 1,
    executionRunId: null, checkoutRunId: null, executionLockedAt: null };
}

// Model the board transition only after an accepted done PATCH on this issue.
function persistCompletion(issue, handler) {
  const route = `/api/issues/${issue.id}`;
  let completed;
  return (method, url, body) => {
    if (method === "GET" && url === route && completed) return { body: completed };
    const reply = handler(method, url, body);
    if (method === "PATCH" && url === route && body?.status === "done" && reply &&
        (reply.status ?? 200) >= 200 && (reply.status ?? 200) < 300) completed = completedIssue(issue);
    return reply;
  };
}

// The live board answers 404 to GET /issues/:id/children; open children come from the company list.
function isOpenChildList(url, parentId) {
  const u = new URL(url, "http://mock");
  return /^\/api\/companies\/[^/]+\/issues$/.test(u.pathname) && u.searchParams.get("view") === "rows" &&
    u.searchParams.get("status") === "backlog,todo,in_progress,in_review,blocked" &&
    (parentId ? u.searchParams.get("parentIds") === parentId : Boolean(u.searchParams.get("parentIds")));
}

function completionHandler(issue, { children = { body: [] }, latest = issue, comments = [], blocker, write = { body: {} } } = {}) {
  let reads = 0;
  return persistCompletion(latest, (method, url) => {
    const route = `/api/issues/${ISSUE_ID}`;
    if (method === "GET" && url === route) return { body: ++reads === 1 ? issue : latest };
    if (isOpenChildList(url, issue.id)) return children;
    if (url === `${route}/interactions` || url === `${route}/approvals`) return { body: [] };
    if (url.startsWith(`${route}/comments?`)) return { body: comments };
    if (method === "GET" && url === "/api/issues/dependency" && blocker) return { body: blocker };
    if (method === "PATCH" && url === route) return write;
    if (method === "POST" && url === `${route}/comments`) return { body: { id: "result" } };
    return { status: 404 };
  });
}

test("an ACK-only issue stays open even when someone supplies explicit proof", async () => {
  const issue = makeBaseIssue({ title: "ACK-only: dispatch coordination" });
  await withMockPaperclip(completionHandler(issue), async (requests) => {
    await reportRunResult(issue, `[hermes-cloud] Work verified\n${PROOF}`, "done");
    assert.deepEqual(statuses(requests), []);
    assert.doesNotMatch(writes(requests)[0].body.body, /\[PROOF\]/);
  });
});

test("explicit proof without close authority is comment-only", async () => {
  const issue = makeBaseIssue();
  for (const [disposition, wakeReason] of [[undefined, "issue_assigned"], ["done", "issue_comment_mentioned"]]) {
    await withMockPaperclip(completionHandler(issue), async (requests) => {
      await reportRunResult(issue, `Work verified.\n${PROOF}`, disposition, { wakeReason });
      assert.deepEqual(writes(requests).map(({ method }) => method), ["POST"]);
      assert.doesNotMatch(writes(requests)[0].body.body, /\[PROOF\]/);
    });
  }
});

const tracking = {description: 'Tracking only, no automatic dispatch, retry or closure.'};
test('a queued correction or repair never dispatches a tracker even with forwarded input', async () => {
  for (const status of ['blocked','todo','in_progress']) for (const wake of ['issue_assigned','issue_disposition_repair']) {
    const issue = makeBaseIssue({status,...tracking});
    await withMockPaperclip(completionHandler(issue), async requests => {
      process.env.PAPERCLIP_TASK_ID = ISSUE_ID;
      process.env.PAPERCLIP_WAKE_REASON = wake;
      const brief = await resolvePaperclipTaskBrief({parsedArgs:{promptArg:'forwarded job'}});
      assert.equal(brief.prompt,null);
      assert.equal(brief.dispositionRecorded,true);
      assert.deepEqual(writes(requests),[]);
    });
  }
});
test('late tracker hold stops even an apparently valid assignment result before writing', async () => {
  const issue = makeBaseIssue();
  for (const mark of [tracking,{kvLabels:{'tracking-only':'true'}}]) {
    const held = {...issue,...mark};
    for (const handler of [completionHandler(held),completionHandler(issue,{latest:held})]) {
      await withMockPaperclip(handler,async requests => {
        await reportRunResult(issue,`Verified.\n${PROOF}`,'done');
        assert.deepEqual(writes(requests),[]);
      });
    }
  }
});

test("transport proof, marker-only, and ambiguous result text do not authorize a close", async () => {
  const issue = makeBaseIssue();
  for (const reply of [
    "[hermes-cloud] Completed\nACK: received; awaiting execution\n[PROOF] command=dispatch-cloud.ps1 exit_code=0 reply_sha256=abcd",
    "[openclaw-cloud] Completed\n[PROOF] command=openclaw-gateway target=cloud exit_code=0 reply_sha256=abcd",
    "[hermes-cloud] Completed\n[PROOF] command=hermes-cloud-bridge exit_code=0 reply_sha256=abcd",
    "PAPERCLIP-DONE",
    "[PROOF] just a label",
    "[PROOF] command=verify exit_code=1 verified_at=2026-12-12T01:01:00Z",
    "[PROOF] command=verify exit_code=0.5",
    "[PROOF] command=... exit_code=0 or verified_at=...",
    "[PROOF] command=verify verified_at=unknown",
    `> ${PROOF}`,
    `\`\`\`example\n${PROOF}\n\`\`\``,
    `Status: pending\n${PROOF}`,
  ]) {
    await withMockPaperclip(completionHandler(issue), async (requests) => {
      await reportRunResult(issue, reply, "done");
      assert.ok(!statuses(requests).includes("done"), reply);
      assert.doesNotMatch(JSON.stringify(writes(requests)), /\[PROOF\]/i, reply);
    });
  }
});

test("explicit proof does not bypass open, missing or ambiguous dependency data", async () => {
  for (const [issue, opts] of [
    [makeBaseIssue(), { children: { body: [{ id: "child", status: "todo" }] } }],
    [makeBaseIssue(), { children: { status: 503 } }],
    [makeBaseIssue(), { children: { body: { children: [], hasMore: true } } }],
    [makeBaseIssue(), { children: { body: { children: [], nextPage: 2 } } }],
    [makeBaseIssue(), { children: { body: [{ id: "child" }] } }],
    // The open-only query should never return a closed or malformed row; if it does, hold.
    [makeBaseIssue(), { children: { body: [{ id: "child", status: "cancelled" }] } }],
    [makeBaseIssue(), { children: { body: [{ id: "x y", status: "done" }] } }],
    [makeBaseIssue(), { children: { body: [null] } }],
    [makeBaseIssue(), { children: { status: 404 } }],
    [makeBaseIssue(), { children: { body: null } }],
    [makeBaseIssue({ blockedBy: undefined }), {}],
    [makeBaseIssue({ blockedBy: [{}] }), {}],
    [makeBaseIssue({ blockedBy: ["dependency"] }), { blocker: { id: "dependency", companyId: COMPANY_ID, status: "blocked" } }],
    [makeBaseIssue({ blockedBy: ["dependency"] }), {}],
  ]) {
    await withMockPaperclip(completionHandler(issue, opts), async (requests) => {
      await reportRunResult(issue, PROOF, "done");
      assert.deepEqual(statuses(requests), ["in_review"]);
      assert.match(writes(requests)[0].body.comment, /child|blocker/i);
    });
  }
});

test("unfinished inline and latest same-run reports cannot borrow earlier completion", async () => {
  const issue = makeBaseIssue();
  for (const [summary, newest] of [[`${partial}\n${PROOF}`, PROOF], ["Completed run", `${partial}\n${STEP}`], [STEP, null]]) {
    const comments = newest ? [newest, PROOF].map((body, i) => ({ id: `c${i}`, authorAgentId: AGENT_ID, createdByRunId: RUN_ID, body })) : [];
    await withMockPaperclip(completionHandler(issue, { comments }), async requests => {
      await reportRunResult(issue, summary, "done");
      assert.deepEqual(statuses(requests), ["in_review"]);
    });
  }
});

test("OpenClaw and Codex summaries need assignment proof, not gateway or exit success", async () => {
  const issue = makeBaseIssue();
  for (const proof of ["", STEP, PROOF]) {
    const stdout = `Report saved.\n${proof}`;
    const evaluated = evaluateOpenClawOutput({ exitCode: 0, stdout });
    assert.equal(evaluated.disposition, "done");
    for (const summary of [`${evaluated.summary}\n[PROOF] command=openclaw-gateway exit_code=0 reply_sha256=abcd`, `[codex] Completed run:\n${stdout}`]) {
      await withMockPaperclip(completionHandler(issue), async requests => {
        await reportRunResult(issue, summary, "done");
        assert.deepEqual(statuses(requests), [proof === PROOF ? "done" : "in_review"]);
      });
    }
  }
});

test("no open children and terminal blockers preserve a legitimate linked close", async () => {
  const issue = makeBaseIssue({ blockedBy: ["dependency"] });
  await withMockPaperclip(completionHandler(issue, {
    children: { body: [] },
    blocker: { id: "dependency", companyId: COMPANY_ID, status: "done" },
  }), async (requests) => {
    await reportRunResult(issue, PROOF, "done");
    assert.deepEqual(statuses(requests), ["done"]);
    assert.equal(writes(requests)[0].body.comment, PROOF);
    assert.equal(writes(requests)[0].runId, RUN_ID);
    assert.ok(requests.some(({ url }) => isOpenChildList(url)));
    assert.ok(requests.some(({ url }) => url.endsWith("/dependency")));
  });
});

test("late or ambiguous results cannot mutate an issue, even on the same agent", async () => {
  const issue = makeBaseIssue({ statusVersion: 3 });
  for (const [first, latest] of [
    [{ ...issue, checkoutRunId: "other-run" }],
    [issue, { ...issue, blockedBy: ["new-blocker"] }],
    [{ ...issue, id: "wrong-issue" }],
    [issue, { ...issue, assigneeAgentId: "new-owner" }],
    [issue, { ...issue, status: "cancelled" }],
    [issue, { ...issue, statusVersion: 4 }],
    [{ ...issue, statusVersion: 4 }],
  ]) {
    await withMockPaperclip(completionHandler(first, { latest }), async (requests) => {
      await reportRunResult(issue, PROOF, "done");
      assert.deepEqual(writes(requests), []);
    });
  }
  await withMockPaperclip(completionHandler(issue), async (requests) => {
    await reportRunResult({ ...issue, assigneeAgentId: "previous-owner" }, PROOF, "done");
    assert.deepEqual(writes(requests), []);
  });
});

test("an OK Cloud receipt is diagnostic only without correlated explicit work evidence", async () => {
  const issue = makeBaseIssue();
  const runId = `run_${"a".repeat(32)}`;
  const planId = "SYNTHETIC-PLAN";
  const good = { ok: true, status: "completed", run_id: runId, plan_id: planId, reply: `Work verified.\n${PROOF}` };
  for (const [receipt, res, useApi, acceptedRunId, expected] of [
    [{ ...good, reply: "ACK: task received. No work performed." }, { exitCode: 0 }, true, runId, ["blocked"]],
    [{ ...good, reply: "PAPERCLIP-DONE" }, { exitCode: 0 }, true, runId, ["blocked"]],
    [{ ...good, plan_id: "WRONG-PLAN" }, { exitCode: 0 }, true, runId, ["blocked"]],
    [{ ...good, run_id: `run_${"b".repeat(32)}` }, { exitCode: 0 }, true, runId, ["blocked"]],
    [good, { exitCode: 0, stdout: good.reply }, false, null, ["blocked"]],
    [good, { exitCode: 1, timedOut: true }, true, runId, ["blocked"]],
    [{ ...good, reply: `${partial}\n${STEP}` }, { exitCode: 0 }, true, runId, ["blocked"]],
    [{ ...good, reply: `JOSA-543 remains in progress. The rollout is not ready for acceptance.\n${PROOF}` }, { exitCode: 0 }, true, runId, ["blocked"]],
    [{ ...good, reply: "Work verified.\n[PROOF] command=node --test fixture.mjs verified_at=2026-12-12T01:00:00Z scope=assignment" }, { exitCode: 0 }, true, runId, ["done"]],
    [good, { exitCode: 0 }, true, runId, ["done"]],
  ]) {
    await withMockPaperclip(completionHandler(issue), async (requests) => {
      const target = { issue, wakeReason: "issue_assigned" };
      const result = await cloud.reportCloudResult(target, { res, receipt, useApi, acceptedRunId, planId });
      assert.equal(result.reported, true);
      assert.deepEqual(statuses(requests), expected);
      const body = writes(requests)[0].body;
      if (expected.includes("done")) assert.ok(body.comment.includes(receipt.reply));
      else assert.doesNotMatch(body.comment || body.body, /\[PROOF\]/);
    });
  }
  const ackOnly = { ...issue, title: "ACK-only: coordinate handoff" };
  for (const parent of [issue, ackOnly]) {
    await withMockPaperclip(completionHandler(parent, { children: { body: [{ id: "child", status: parent === issue ? "todo" : "done" }] } }), async requests => {
      await cloud.reportCloudResult({ issue: parent, wakeReason: "issue_assigned" }, {
        res: { exitCode: 0 }, receipt: { ...good, reply: `Received; child created.\n${PROOF}` }, useApi: true, acceptedRunId: runId, planId,
      });
      assert.deepEqual(writes(requests).map(r => r.method), [parent === issue ? "PATCH" : "POST"]);
      assert.deepEqual(statuses(requests), parent === issue ? ["in_review"] : []);
      if (parent === issue) assert.ok(requests.some(r => isOpenChildList(r.url)));
    });
  }
  await withMockPaperclip(completionHandler(ackOnly, {
    children: { body: [{ id: "required-child", status: "todo" }] },
  }), async (requests) => {
    const result = await cloud.reportCloudResult({ issue: ackOnly, wakeReason: "issue_assigned" }, {
      res: { exitCode: 0 }, receipt: { ...good, reply: `ACK: handoff received.\n${PROOF}` },
      useApi: true, acceptedRunId: runId, planId,
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(writes(requests).map(({ method }) => method), ["POST"]);
    assert.doesNotMatch(writes(requests)[0].body.body, /\[PROOF\]/);
  });
});

test('pending marker survives a wait timeout and clears on the actual result', async () => {
  const issue = makeBaseIssue();
  const run = `run_${'a'.repeat(32)}`;
  await withMockPaperclip(completionHandler(issue), async () => {
    const notes = [];
    for (const status of ['running', 'completed']) {
      const {note} = await cloud.reportCloudResult({issue, wakeReason:'issue_assigned'}, {
        res:{exitCode:status === 'running' ? 1 : 0}, useApi:true, acceptedRunId:run,
        receipt:{ok:true, status, run_id:run, reply:status === 'completed' ? PROOF : ''},
      });
      notes.unshift({authorAgentId:'worker',body:note});
      assert.equal(cloud.pendingCloudRunFromComments(notes,'worker'), status === 'running' ? run : null);
    }
  });
});

test("Cloud does not post a wake comment after a refused or ambiguous linked update", async () => {
  const issue = makeBaseIssue();
  const runId = `run_${"a".repeat(32)}`;
  for (const status of [403, 422, 502]) {
    await withMockPaperclip(completionHandler(issue, { write: { status } }), async (requests) => {
      const result = await cloud.reportCloudResult({ issue, wakeReason: "issue_assigned" }, {
        res: { exitCode: 0 }, receipt: { ok: true, status: "completed", run_id: runId, reply: PROOF },
        useApi: true, acceptedRunId: runId, planId: "SYNTHETIC-PLAN",
      });
      assert.equal(result.reported, false);
      assert.equal(result.exitCode, 1);
      assert.deepEqual(statuses(requests), status === 422 ? ["done", "in_review"] : ["done"]);
      assert.equal(requests.some(({ method }) => method === "POST"), false);
    });
  }
});

for (const [reason, postWrite, readAttempts = 1] of [
  ["verified", (done) => ({ body: done })],
  ["stale or not done", (done) => ({ body: { ...done, status: "in_progress", statusVersion: 7 } })],
  ["stale or not done", (done) => ({ body: { ...done, statusVersion: 7 } })],
  ["stale or not done", (done) => ({ body: { ...done, statusVersion: 9 } })],
  ["reassigned", (done) => ({ body: { ...done, assigneeAgentId: "another-agent" } })],
  ["reassigned", (done) => ({ body: { ...done, assigneeUserId: "another-user" } })],
  ["reassigned", (done) => ({ body: { ...done, checkoutRunId: "another-run" } })],
  ["still locked", (done) => ({ body: { ...done, checkoutRunId: RUN_ID } })],
  ["still locked", (done) => ({ body: { ...done, executionRunId: RUN_ID } })],
  ["still locked", (done) => ({ body: { ...done, executionLockedAt: "2026-12-12T01:00:00Z" } })],
  ["unknown", (done) => ({ body: { ...done, id: "wrong-issue" } })],
  ["unknown", (done) => ({ body: { ...done, companyId: "wrong-company" } })],
  ["unknown", ({ executionLockedAt, ...partialIssue }) => ({ body: partialIssue })],
  ["unknown", () => ({ status: 404 })],
  ["unknown", () => ({ status: 503 }), 2],
  ["unknown", () => ({ body: "not an issue object" })],
]) {
  test(`post-completion exact issue readback: ${reason}`, async (t) => {
    const issue = makeBaseIssue();
    const done = completedIssue(issue);
    const route = `/api/issues/${ISSUE_ID}`;
    let patched = false;
    await withMockPaperclip((method, url) => {
      if (method === "GET" && url === route) return patched ? postWrite(done) : { body: issue };
      if (method === "GET" && (isOpenChildList(url) || ["interactions", "approvals"].some((name) => url === `${route}/${name}`))) return { body: [] };
      if (method === "PATCH" && url === route) {
        patched = true;
        return { body: done }; // Even a complete success response cannot stand in for readback.
      }
      return { status: 404 };
    }, async (requests) => {
      const diagnostic = t.mock.method(process.stderr, "write", () => true);
      try {
        assert.equal(await reportRunResult(issue, PROOF, "done"), reason === "verified");
      } finally {
        diagnostic.mock.restore();
      }
      assert.deepEqual(writes(requests).map(({ method, url }) => [method, url]), [["PATCH", route]]);
      const patchIndex = requests.findIndex(({ method }) => method === "PATCH");
      assert.deepEqual(requests[patchIndex].body.expectedAssignment, {
        issueId: issue.id, companyId: COMPANY_ID, agentId: AGENT_ID,
        runId: RUN_ID, statusVersion: issue.statusVersion,
      });
      assert.deepEqual(requests.slice(patchIndex + 1).map(({ method, url }) => [method, url]),
        Array.from({ length: readAttempts }, () => ["GET", route]));
      assert.deepEqual(diagnostic.mock.calls.map(({ arguments: [line] }) => line),
        reason === "verified" ? [] : [`[paperclip-wrapper] Completion readback unverified: ${reason}.\n`]);
    });
  });
}

test("done disposition patches status=done without creating Review adapter result", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip(completionHandler(issue), async (requests) => {
    const summary = `[codex] Completed run\n\n${PROOF}`;
    const ok = await reportRunResult(issue, summary, "done");
    assert.equal(ok, true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url.endsWith("/interactions")), false);
    const patchReq = requests.find((r) => r.method === "PATCH" && r.url === `/api/issues/${ISSUE_ID}`);
    assert.ok(patchReq);
    assert.equal(patchReq.body.status, "done");
    assert.equal(patchReq.body.comment, summary);
    assert.equal("expectedStatusVersion" in patchReq.body, false);
    assert.equal(patchReq.body.reviewInteractionId, undefined);
  });
});

test("pending agent-created interaction routes to in_review without creating duplicate confirmation", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/interactions`) {
      return { body: [{ id: "ix-1", kind: "request_confirmation", status: "pending" }] };
    }
    if (method === "GET" && (isOpenChildList(url) || url === `/api/issues/${ISSUE_ID}/approvals`)) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: { ...issue, status: "in_review" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, "[codex] Waiting for confirmation", "done");
    assert.equal(ok, true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url.endsWith("/interactions")), false);
    const patchReq = requests.find((r) => r.method === "PATCH" && r.url === `/api/issues/${ISSUE_ID}`);
    assert.ok(patchReq);
    assert.equal(patchReq.body.status, "in_review");
  });
});

test("Agent Chat conversation only posts comment with no PATCH and no interactions", async () => {
  const convIssue = makeBaseIssue({
    conversationAgentId: AGENT_ID,
    conversationUserId: "user-123",
  });
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: convIssue };
    if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { body: { id: "cmt-1" } };
    return { status: 500, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(convIssue, "[codex] Reply in chat", "done");
    assert.equal(ok, true);
    assert.equal(requests.some((r) => r.method === "PATCH"), false);
    assert.equal(requests.some((r) => r.url.endsWith("/interactions")), false);
    const cmtReq = requests.find((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/comments`);
    assert.ok(cmtReq);
    assert.equal(cmtReq.body.body, "[codex] Reply in chat");
  });
});

test("HTTP 422 on PATCH status=done falls back to comment without calling /release and preserves assigneeAgentId", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/interactions`) return { body: [] };
    if (method === "GET" && (isOpenChildList(url) || url === `/api/issues/${ISSUE_ID}/approvals`)) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { status: 422, body: { error: "quality review required" } };
    if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { body: { id: "cmt-2" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, `[codex] Finished work\n${PROOF}`, "done");
    assert.equal(ok, false);
    assert.equal(requests.some((r) => r.method === "POST" && r.url.endsWith("/interactions")), false);
    assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/comments`), true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/release`), false);
    assert.equal(
      requests.some((r) => r.method === "PATCH" && Object.prototype.hasOwnProperty.call(r.body || {}, "assigneeAgentId") && r.body.assigneeAgentId === null),
      false,
    );
  });
});

test("undefined disposition (error/timeout) posts comment without calling /release and preserves assigneeAgentId", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { body: { id: "cmt-err" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, "[codex] Transient timeout occurred", undefined);
    assert.equal(ok, true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/comments`), true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/release`), false);
    assert.equal(requests.some((r) => r.method === "PATCH"), false);
  });
});

test("validation rejection of a blocked PATCH posts a fallback without releasing or changing the assignee", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { status: 422, body: { error: "validation failed" } };
    if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { body: { id: "cmt-blk" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, "[codex] Blocked on external dependency", "blocked");
    assert.equal(ok, false);
    assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/comments`), true);
    assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/release`), false);
    assert.equal(
      requests.some((r) => r.method === "PATCH" && Object.prototype.hasOwnProperty.call(r.body || {}, "assigneeAgentId") && r.body.assigneeAgentId === null),
      false,
    );
  });
});

// JOSA-306: a recovering adapter already holds its result in its own comment; a failed status change must not post it
// again as a comment, which would wake the task again.
for (const [label, patchReply, disposition] of [
  ["done fails with HTTP 500", () => ({ status: 500, body: { error: "db busy" } }), "done"],
  ["done needs proof and the move to review fails", (body) => (body?.status === "done"
    ? { status: 422, body: { error: "proof required" } }
    : { status: 500, body: { error: "db busy" } }), "done"],
  ["blocked fails with HTTP 500", () => ({ status: 500, body: { error: "db busy" } }), "blocked"],
]) {
  test(`suppressFallbackComment: ${label} posts no comment`, async () => {
    const issue = makeBaseIssue();
    await withMockPaperclip((method, url, body) => {
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}/interactions`) return { body: [] };
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}/approvals`) return { body: [] };
      if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return patchReply(body);
      if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { body: { id: "cmt-x" } };
      return { status: 404, body: { error: "unexpected" } };
    }, async (requests) => {
      const ok = await reportRunResult(issue, `[hermes-cloud] Finished\n${PROOF}`, disposition, { suppressFallbackComment: true });
      assert.equal(ok, false);
      assert.ok(requests.some((r) => r.method === "PATCH"), "the status change was still attempted");
      assert.equal(requests.some((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/comments`), false);
    });
  });
}

test("hasPendingHumanReview honors effectiveResolverPolicy/resolverPolicy and human interaction kinds", async () => {
  const issue = makeBaseIssue();

  // agent_only request_confirmation should NOT block completion
  await withMockPaperclip(persistCompletion(issue, (method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/interactions`) {
      return {
        body: [
          {
            id: "ix-agent",
            kind: "request_confirmation",
            status: "pending",
            effectiveResolverPolicy: "agent_only",
          },
        ],
      };
    }
    if (method === "GET" && (isOpenChildList(url) || url === `/api/issues/${ISSUE_ID}/approvals`)) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: {} };
    return { status: 404, body: { error: "unexpected" } };
  }), async (requests) => {
    const ok = await reportRunResult(issue, `[codex] Done with agent-only interaction\n${PROOF}`, "done");
    assert.equal(ok, true);
    const patchReq = requests.find((r) => r.method === "PATCH");
    assert.equal(patchReq?.body?.status, "done");
  });

  // human_only resolverPolicy on arbitrary kind SHOULD route to in_review
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/interactions`) {
      return {
        body: [
          {
            id: "ix-human",
            kind: "custom_signoff",
            status: "pending",
            resolverPolicy: "human_only",
          },
        ],
      };
    }
    if (method === "GET" && (isOpenChildList(url) || url === `/api/issues/${ISSUE_ID}/approvals`)) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: { ...issue, status: "in_review" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, "[codex] Waiting for human signoff", "done");
    assert.equal(ok, true);
    const patchReq = requests.find((r) => r.method === "PATCH");
    assert.equal(patchReq?.body?.status, "in_review");
  });
});

test("blocked disposition preserves unblockDescriptor", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: { ...issue, status: "blocked" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, "[hermes-cloud] Did not return verified result", "blocked", { agentName: "hermes-cloud" });
    assert.equal(ok, true);
    const patchReq = requests.find((r) => r.method === "PATCH" && r.url === `/api/issues/${ISSUE_ID}`);
    assert.ok(patchReq);
    assert.equal(patchReq.body.status, "blocked");
    assert.equal(patchReq.body.unblockDescriptor?.owner?.agentId, AGENT_ID);
    assert.match(patchReq.body.unblockDescriptor?.action || "", /Reconcile the Cloud Hermes run/);
  });
});

// JOSA-804 (19 Dec 2026): a board cancel + comment woke the agent; core moved the issue to in_progress
// and the run report re-blocked it. Run reports never override the human's status decision.
for (const [name, activity, runStartedAt, expectBlock] of [
  ["does not re-block an issue the human cancelled (core reopened it on the comment wake)",
    [{ action: "issue.updated", actorType: "user", createdAt: "2026-12-19T03:34:34Z", details: { status: "cancelled" } },
     { action: "issue.updated", actorType: "agent", createdAt: "2026-12-19T03:30:00Z", details: { status: "blocked" } }],
    Date.parse("2026-12-19T03:39:00Z"), false],
  ["does not re-block an issue the human marked done",
    [{ action: "issue.updated", actorType: "user", createdAt: "2026-12-18T01:00:00Z", details: { changes: { status: { from: "blocked", to: "done" } } } }],
    Date.parse("2026-12-19T03:39:00Z"), false],
  ["does not override a human status change made after the run started",
    [{ action: "issue.updated", actorType: "user", createdAt: "2026-12-19T03:45:00Z", details: { status: "todo" } }],
    Date.parse("2026-12-19T03:39:00Z"), false],
  ["fails closed for blocked when the activity cannot be read", { status: 503 }, Date.parse("2026-12-19T03:39:00Z"), false],
  ["still blocks when the human's last change predates the run and was not terminal",
    [{ action: "issue.updated", actorType: "user", createdAt: "2026-12-19T03:00:00Z", details: { status: "todo" } }],
    Date.parse("2026-12-19T03:39:00Z"), true],
]) {
  test(`run report ${name}`, async () => {
    const issue = makeBaseIssue();
    await withMockPaperclip((method, url) => {
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}/activity`) return Array.isArray(activity) ? { body: activity } : activity;
      if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: { ...issue, status: "blocked" } };
      if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { status: 201, body: { id: "c1" } };
      return { status: 404, body: { error: "unexpected" } };
    }, async (requests) => {
      const ok = await reportRunResult(issue, "[openclaw-local] Run reported blocked (model):\nSTATUS: blocked", "blocked",
        { agentName: "openclaw-local", runStartedAt });
      assert.equal(ok, true);
      assert.deepEqual(statuses(requests), expectBlock ? ["blocked"] : []);
      const comments = writes(requests).filter((r) => r.method === "POST" && r.url.endsWith("/comments"));
      assert.equal(comments.length, expectBlock ? 0 : 1);
      if (!expectBlock) assert.match(comments[0].body.body, /Run reported blocked/);
    });
  });
}

test("run report does not mark done over a human cancel", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/activity`) {
      return { body: [{ action: "issue.updated", actorType: "user", createdAt: "2026-12-19T03:34:34Z", details: { status: "cancelled" } }] };
    }
    if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { status: 201, body: { id: "c1" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    assert.equal(await reportRunResult(issue, `[codex] Finished\n${PROOF}`, "done"), true);
    assert.deepEqual(statuses(requests), []);
  });
});

test("hasSensitiveContent allows WA Health text, mail-domain mentions and bare UMRNs while blocking UMRN near a name, other patient IDs, and secrets", () => {
  assert.deepEqual(
    hasSensitiveContent("JOSA-41: Keep WA Health PERMISSIONS.md Draft-Only rules with zero new restrictions."),
    { blocked: false, reason: null },
  );
  assert.deepEqual(
    hasSensitiveContent("Policy rule: never log a patient UMRN or Medicare number in Paperclip comments."),
    { blocked: false, reason: null },
  );
  // Josh, 19 Dec 2026: health.wa.gov.au mentions and a bare UMRN no longer block dispatch.
  assert.equal(hasSensitiveContent("From: clinic@health.wa.gov.au\nSubject: Outpatient referral").blocked, false);
  assert.equal(hasSensitiveContent("WA Health roster from rostering@health.wa.gov.au").blocked, false);
  assert.equal(hasSensitiveContent("Patient UMRN 1234567 needs follow-up").blocked, false);
  assert.equal(hasSensitiveContent("check UMRN A1234567 in the Ward Flow fixture").blocked, false);
  assert.equal(hasSensitiveContent("Joshua Simpson JOSA-1332 2026-12-20T11:09:00+08:00 port 3101").blocked, false);
  assert.equal(hasSensitiveContent("Joshua Simpson a1234567-3612-4f2f-8694-3938c1e048e8").blocked, false);
  // A UMRN/MRN next to a likely patient name stays refused.
  for (const phi of ["UMRN A1234567 for Jane Citizen", "Mrs Jane Smith MRN 1234567", "CITIZEN, Jane UMRN: 7654321",
    "Jane Citizen UMRN A1234567-0000-0000-0000-000000000000",
    "Jane Citizen MRN 1234567-0000-0000-0000-000000000000",
    // A non-RFC UUID-shaped token with a UMRN-shaped first group no longer hides a bare UMRN.
    "Jane Citizen A1234567-0000-0000-0000-000000000000", "Jane Citizen f7654321-1111-2222-3333-444444444444",
    // PR 301 review: a kept non-RFC token between the name words must not hide a separate record number.
    "Jane a1234567-0000-0000-0000-000000000000 Citizen A1234567", "John_a1234567-0000-0000-0000-000000000000_Smith A1234567",
    "Citizen_Jane_A1234567.pdf", "Patient: Jane Citizen\nnotes...\nUMRN 1234567",
    // 19 Dec 2026 review fix: overlapping pairs, comma form, all caps and initials.
    "Patient John Smith UMRN 1234567", "Needs John Smith, MRN: 7654321", "Smith, John UMRN 1234567",
    "JOHN SMITH UMRN 1234567", "J. Smith UMRN 1234567", "Mary-Jane Smith MRN 12345678", "Anna Smith-Jones UMRN 1234567",
    "Smith-Jones, Anna UMRN 1234567"]) {
    assert.deepEqual(hasSensitiveContent(phi), { blocked: true, reason: "patient_identifier_umrn" }, phi);
  }
  assert.equal(hasSensitiveContent("Medicare 2123 45678 1 expiry 09/28").blocked, true);
  assert.equal(hasSensitiveContent("General WA Health email body about clinic").blocked, false);
  assert.equal(hasSensitiveContent("WA Health clinic memo mentioned in paperclip").blocked, false);
  assert.equal(hasSensitiveContent("Token " + "pcp" + "_example_secret_123456").blocked, true);
});

test("@mention wakeReason posts concise comment without changing issue status or ownership", async () => {
  const unownedIssue = makeBaseIssue({
    assigneeAgentId: "other-agent-id",
    executionRunId: "other-run-id",
    checkoutRunId: "other-run-id",
    status: "todo",
  });
  for (const wakeReason of ["issue_comment_mentioned", "mention_peer"]) {
    await withMockPaperclip((method, url) => {
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: unownedIssue };
      if (method === "POST" && url === `/api/issues/${ISSUE_ID}/comments`) return { body: { id: "cmt-mention" } };
      return { status: 404, body: { error: "unexpected" } };
    }, async (requests) => {
      const ok = await reportRunResult(unownedIssue, `[codex] Reply for ${wakeReason}`, "done", { wakeReason });
      assert.equal(ok, true);
      assert.equal(requests.some((r) => r.method === "PATCH"), false);
      const cmt = requests.find((r) => r.method === "POST" && r.url === `/api/issues/${ISSUE_ID}/comments`);
      assert.ok(cmt);
      assert.equal(cmt.body.body, `[codex] Reply for ${wakeReason}`);
    });
  }

  // Done/cancelled issues still never receive late @mention comments.
  const doneIssue = makeBaseIssue({
    assigneeAgentId: "other-agent-id",
    executionRunId: "other-run-id",
    status: "done",
  });
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: doneIssue };
    return { status: 500, body: { error: "should not post comment on terminal issue" } };
  }, async (requests) => {
    const ok = await reportRunResult(doneIssue, "[codex] Late reply", "done", { wakeReason: "issue_comment_mentioned" });
    assert.equal(ok, true);
    assert.equal(requests.some((r) => r.method === "POST"), false);
  });
});

test("execChecked resolves bare executables via PATH and honors allowEnvTimeoutOverride=false", async () => {
  const prevTimeout = process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS;
  process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS = "15";
  try {
    const res = await execChecked({
      executable: "node",
      args: ["-e", "setTimeout(() => process.stdout.write('ok'), 60)"],
      defaultTimeoutMs: 5_000,
      allowEnvTimeoutOverride: false,
      streamOutput: false,
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.timedOut, false);
    assert.equal(res.stdout.trim(), "ok");
  } finally {
    if (prevTimeout === undefined) delete process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS;
    else process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS = prevTimeout;
  }
});

test("resolvePaperclipMcpBypass activates stdio bypass when PAPERCLIP_RUN_ID is set", () => {
  const noRun = resolvePaperclipMcpBypass({ env: {} });
  assert.equal(noRun.bypassHub, false);
  assert.deepEqual(noRun.codexConfigArgs, []);

  const withRun = resolvePaperclipMcpBypass({
    env: { PAPERCLIP_RUN_ID: "31ac41ce-f6d4-4533-aa82-169fb93a90df" },
    envKey: "PAPERCLIP_AGENT_KEY_CODEX",
  });
  assert.equal(withRun.bypassHub, true);
  assert.ok(withRun.codexConfigArgs.includes("mcp_servers.paperclip.enabled=false"));
  assert.ok(withRun.codexConfigArgs.some((a) => a.includes("launch-paperclip-mcp.mjs") && a.includes("PAPERCLIP_AGENT_KEY_CODEX")));
  assert.ok(withRun.codexConfigArgs.some((a) => a.includes("PAPERCLIP_RUN_ID") && a.includes("PAPERCLIP_API_KEY")));
});

for (const [wakeReason, proof, expectedStatus] of [
  // An earlier run's proof prevents redispatch, but cannot close this checkout.
  ["issue_disposition_repair", PROOF, "in_review"],
  ["issue_assigned", PROOF, "done"],
  ["issue_disposition_repair", "", "in_review"],
  ["issue_disposition_repair", "[PROOF] command=verify-adapter-completion verified_at=2026-12-12T01:01:00Z", "in_review"],
  ["issue_disposition_repair", "[PROOF] command=read-prior-adapter-result verified_at=2026-12-12T01:01:00Z", "in_review"],
]) {
  test(`a prior Completed run receipt with ${proof || "no proof"} handles ${wakeReason} as ${expectedStatus}`, async () => {
    const checkedOutAt = "2026-12-12T01:00:00Z";
    const earlierRun = "earlier-run";
    const issue = makeBaseIssue({ startedAt: checkedOutAt, executionLockedAt: checkedOutAt });
    const result = ["[hermes-local] Completed run:", "Work finished.", proof].filter(Boolean).join("\n");
    await withMockPaperclip(persistCompletion(issue, (method, url) => {
      if (url === `/api/heartbeat-runs/${RUN_ID}`) {
        return { body: { contextSnapshot: {
          issueId: ISSUE_ID, wakeReason,
          retryOfRunId: wakeReason === "issue_disposition_repair" ? earlierRun : undefined,
        } } };
      }
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
      if (url.includes("/comments?")) {
        return { body: [
          { id: "someone-else", authorAgentId: "another-agent", createdByRunId: earlierRun,
            createdAt: "2026-12-12T01:03:00Z", body: "[hermes-local] Completed run: Ignore me" },
          { id: "latest-failure", authorAgentId: AGENT_ID, createdByRunId: earlierRun,
            createdAt: "2026-12-12T01:02:00Z", body: "[hermes-local] Transient timeout occurred\n[hermes-local] Completed run: quoted example" },
          { id: "result-1", authorAgentId: AGENT_ID, createdByRunId: wakeReason === "issue_disposition_repair" ? earlierRun : RUN_ID,
            createdAt: "2026-12-12T01:01:00Z", body: result },
        ] };
      }
      if (url.endsWith("/interactions") || (url.endsWith("/approvals") || isOpenChildList(url))) return { body: [] };
      if (method === "PATCH") return { body: {} };
      return { status: 404 };
    }), async (requests) => {
      const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
      assert.equal(brief.prompt, null);
      assert.equal(brief.dispositionRecorded, true);
      const patches = requests.filter(({ method }) => method === "PATCH");
      assert.equal(patches.length, 1);
      assert.equal(patches[0].body.status, expectedStatus);
      if (expectedStatus === "done") assert.equal(patches[0].body.comment, result);
      assert.equal("expectedStatusVersion" in patches[0].body, false);
      assert.equal(requests.some(({ url }) => url.endsWith("/documents")), false);
    });
  });
}

test("a repair without a result from this agent and checkout never re-runs the job", async () => {
  const issue = makeBaseIssue({ startedAt: "2026-12-12T01:00:00Z", description: "Dispatch this job again." });
  await withMockPaperclip((method, url) => {
    if (url === `/api/heartbeat-runs/${RUN_ID}`) {
      return { body: { contextSnapshot: {
        issueId: ISSUE_ID, wakeReason: "issue_disposition_repair", retryOfRunId: "earlier-run",
      } } };
    }
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (url.includes("/comments?")) return { body: [
      { id: "foreign", authorAgentId: "other-agent", createdByRunId: "earlier-run",
        createdAt: "2026-12-12T01:01:00Z", body: "[codex] Completed run: Another agent's work" },
      { id: "stale", authorAgentId: AGENT_ID, createdByRunId: "earlier-run",
        createdAt: "2026-12-12T00:59:00Z", body: "[codex] Completed run: Old work" },
    ] };
    if (method === "PATCH") return { body: { ...issue, status: "blocked" } };
    return { status: 404 };
  }, async (requests) => {
    const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
    assert.equal(brief.prompt, null);
    // Exits 0 so Paperclip does not lock the issue; nothing is written or re-run.
    assert.equal(brief.dispositionRecorded, true);
    assert.equal(brief.repairSkipped, true);
    assert.equal(requests.some(({ method }) => method === "PATCH" || method === "POST"), false);
    assert.equal(requests.some(({ url }) => url.endsWith("/documents")), false);
  });
});

test("passes through a complete proof line beyond the comment limit", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip(completionHandler(issue), async (requests) => {
    assert.equal(await reportRunResult(issue, `${"x".repeat(4500)}\n${PROOF}`, "done"), true);
    const patch = requests.find(({ method }) => method === "PATCH");
    assert.equal(patch.body.status, "done");
    assert.ok(patch.body.comment.length <= 4000);
    assert.equal(patch.body.comment.split("\n").at(-1), PROOF);
  });
});

test("passes through proof from a comment written by this agent in the current run", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip(completionHandler(issue, { comments: [
    { id: "foreign", authorAgentId: "other-agent", createdByRunId: RUN_ID,
      body: "[PROOF] command=other exit_code=0" },
    { id: "stale", authorAgentId: AGENT_ID, createdByRunId: "other-run",
      body: "[PROOF] command=stale exit_code=0" },
    { id: "result", derivedAuthorAgentId: AGENT_ID, derivedCreatedByRunId: RUN_ID, body: PROOF },
  ] }), async (requests) => {
    assert.equal(await reportRunResult(issue, "[codex] Completed run", "done"), true);
    const patch = requests.find(({ method }) => method === "PATCH");
    assert.equal(patch.body.status, "done");
    assert.equal(patch.body.comment, `[codex] Completed run\n\n${PROOF}`);
  });
});

for (const pending of [false, true]) {
  test(`invalid review disposition blocks naming the agent itself (pending=${pending})`, async () => {
    const issue = makeBaseIssue();
    await withMockPaperclip((method, url, body) => {
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
      if ((url.endsWith("/approvals") || isOpenChildList(url))) return { body: [] };
      if (url.endsWith("/interactions")) return { body: pending
        ? [{ id: "ix-1", kind: "request_confirmation", status: "pending" }] : [] };
      if (body?.status === "done") return { status: 422, body: { error: "quality_review_required" } };
      if (body?.status === "in_review") return { status: 422, body: { error: "invalid_issue_disposition" } };
      if (body?.status === "blocked") return { body: { ...issue, status: "blocked" } };
      return { status: 404 };
    }, async (requests) => {
      assert.equal(await reportRunResult(issue, "Result is ready", "done"), true);
      const patches = requests.filter(({ method }) => method === "PATCH").map(({ body }) => body);
      assert.deepEqual(patches.map(({ status }) => status), ["in_review", "blocked"]);
      const blocked = patches.at(-1);
      assert.deepEqual(blocked.unblockDescriptor.owner, { agentId: AGENT_ID });
      assert.match(blocked.unblockDescriptor.action, /reviewer/i);
      assert.doesNotMatch(blocked.unblockDescriptor.action, /[\r\n]/);
      assert.match(blocked.comment, /Result is ready/);
      assert.equal(requests.some(({ method }) => method === "POST"), false);
    });
  });
}

test("strips control characters from both posted comments and inline disposition comments", async () => {
  const issue = makeBaseIssue();
  const raw = "check\u0000ed\u001b[32m\r\n\tpass\u001b[0m\u007f\u0085";
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (url.endsWith("/interactions") || (url.endsWith("/approvals") || isOpenChildList(url))) return { body: [] };
    if (method === "POST" || method === "PATCH") return { body: {} };
    return { status: 404 };
  }, async (requests) => {
    assert.equal((await postRunComment(issue.id, raw)).ok, true);
    assert.equal(await reportRunResult(issue, raw, "done"), true);
    assert.equal(requests.find(({ method }) => method === "POST").body.body, "checked\n\tpass");
    assert.equal(requests.find(({ method }) => method === "PATCH").body.comment.split("\n\n")[0], "checked\n\tpass");
  });
});

test("an explicit repair wake never dispatches a forwarded prompt when the issue cannot be read", async () => {
  await withMockPaperclip(() => ({ status: 404 }), async () => {
    process.env.PAPERCLIP_TASK_ID = ISSUE_ID;
    process.env.PAPERCLIP_WAKE_REASON = "issue_disposition_repair";
    process.env.PAPERCLIP_PROMPT = "Forwarded job payload";
    const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
    assert.equal(brief.prompt, null);
    assert.equal(brief.dispositionRecorded, false);
  });
});

const REVIEW_WAKE = "execution_review_requested";

test("only the review decision writes, even if a returned issue looks executor-owned", async () => {
  const issue = makeBaseIssue({ status: "in_review", checkoutRunId: null, executionState: {
    status: "pending", currentStageType: "review",
    currentParticipant: { type: "agent", agentId: AGENT_ID }, returnAssignee: { type: "agent", agentId: "executor" },
  } });
  const route = `/api/issues/${ISSUE_ID}`;
  for (const [status, marker] of [["in_progress", "CHANGES"], ["done", "APPROVE"]]) {
    let current = issue;
    let decision;
    await withMockPaperclip((method, url, body) => {
      if (url === `/api/heartbeat-runs/${RUN_ID}`) return { body: { contextSnapshot: { issueId: ISSUE_ID, wakeReason: REVIEW_WAKE } } };
      if (url.includes("/comments?") || url.endsWith("/documents")) return { body: [] };
      if (url.endsWith("/interactions") || url.endsWith("/approvals") || isOpenChildList(url)) return { body: [] };
      if (method === "POST" && url.endsWith("/comments")) return { body: {} };
      if (method === "GET" && url === route) return { body: current };
      if (method === "PATCH" && url === route) {
        decision = body.comment;
        current = { ...current, status: body.status, statusVersion: current.statusVersion + 1 };
        return { body: current };
      }
    }, async (requests) => {
      const brief = await resolvePaperclipTaskBrief({ parsedArgs: {}, supportsReview: true });
      assert.ok(brief.prompt);
      const comment = `REVIEW: ${marker} - synthetic evidence checked`;
      const result = await fetch(`${process.env.PAPERCLIP_API_URL}/api/issues/${ISSUE_ID}`, {
        method: "PATCH", headers: { "Content-Type": "application/json", "X-Paperclip-Run-Id": RUN_ID },
        body: JSON.stringify({ status, comment }),
      });
      assert.equal(result.ok, true);
      for (const snapshot of [brief.issue, current]) {
        for (const disposition of ["done", "blocked", undefined]) {
          assert.equal(await reportRunResult(snapshot, `Completed wrapper output\n${PROOF}`, disposition, { wakeReason: brief.wakeReason }), true);
        }
      }
      const after = await fetch(`${process.env.PAPERCLIP_API_URL}/api/issues/${ISSUE_ID}`);
      assert.equal((await after.json()).status, status);
      assert.equal(decision, comment);
      assert.deepEqual(writes(requests).map(({ body, runId }) => ({ body, runId })), [{ body: { status, comment }, runId: RUN_ID }]);
      assert.doesNotMatch(brief.prompt, /scope=assignment/);
    });
  }
});

test("a queued reviewer wake cannot dispatch when it sees an executor checkout", async () => {
  const issue = makeBaseIssue({ description: "Do not dispatch this as a reviewer." });
  await withMockPaperclip((method, url) => {
    if (url === `/api/heartbeat-runs/${RUN_ID}`) return { body: { contextSnapshot: { issueId: ISSUE_ID, wakeReason: REVIEW_WAKE } } };
    if (url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    return { body: [] };
  }, async (requests) => {
    for (const supportsReview of [true, false]) {
      const brief = await resolvePaperclipTaskBrief({ parsedArgs: { promptArg: "Forwarded executor prompt" }, supportsReview });
      assert.equal(brief.prompt, null);
      assert.equal(brief.dispositionRecorded, true);
    }
    assert.deepEqual(writes(requests), []);
  });
});

function repairHandler(issue, commentsReply, extra = () => undefined) {
  return (method, url, body) => {
    if (url === `/api/heartbeat-runs/${RUN_ID}`) {
      return { body: { contextSnapshot: {
        issueId: ISSUE_ID, wakeReason: "issue_disposition_repair", retryOfRunId: "earlier-run",
      } } };
    }
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (url.includes("/comments?")) return commentsReply(url);
    return extra(method, url, body) ?? { status: 404 };
  };
}

const receipt = (body, overrides = {}) => ({ id: "receipt", authorAgentId: AGENT_ID,
  createdByRunId: "earlier-run", createdAt: "2026-12-12T01:02:00Z", body, ...overrides });
const legacy = "[codex] Completed run:\nSaved the requested report.";
const legacyWithProof = `${legacy}\n${PROOF}`;
for (const [label, comments, expected] of [
  ["stale", [receipt(legacyWithProof, { createdAt: "2026-12-12T00:59:59Z" })], []],
  ["wrong run", [receipt(legacyWithProof, { createdByRunId: "different-run" })], []],
  ["diagnostic", [receipt(`${legacy}\nACK: received only\n${PROOF}`)], []],
  ["Cloud diagnostic with proof", [receipt(`[hermes-cloud] Plan demo returned a diagnostic receipt (not task completion):\n${PROOF}`)], []],
  ["unfinished with substep proof", [receipt(`${legacy}\n${partial}\n${STEP}`)], []],
  ["unfinished supersedes prior proof", [receipt(`[codex] Completed run:\n${partial}`), receipt(legacyWithProof, { id: "old", createdAt: "2026-12-12T01:01:00Z" })], []],
  ["prior-run legacy proof avoids redispatch but requires review", [receipt(legacyWithProof)], ["in_review"]],
  ["valid legacy without proof", [receipt(legacy)], ["in_review"]],
  ["valid adapter-specific legacy", [receipt("[legacy-fixture] Finished: requested artifact saved.")], ["in_review"]],
  ["adapter-specific unfinished", [receipt(`[legacy-fixture] Finished: ${partial}`)], []],
]) {
  test(`repair receipt: ${label}`, async () => {
    const issue = makeBaseIssue({ startedAt: "2026-12-12T01:00:00Z" });
    await withMockPaperclip(persistCompletion(issue, repairHandler(issue, () => ({ body: comments }), (method, url) => {
      if (url.endsWith("/interactions") || url.endsWith("/approvals") || isOpenChildList(url)) return { body: [] };
      if (method === "PATCH" || method === "POST") return { body: {} };
    })), async (requests) => {
      const brief = await resolvePaperclipTaskBrief({ parsedArgs: {}, isLegacyResult: (body) => body.startsWith("[legacy-fixture] Finished:") });
      assert.equal(brief.prompt, null);
      assert.equal(brief.dispositionRecorded, true);
      assert.deepEqual(statuses(requests), expected);
      assert.deepEqual(writes(requests).map(({ method }) => method), expected.map(() => "PATCH"));
    });
  });
}

test("a repair wake fails closed when the comment list cannot be read", async () => {
  const issue = makeBaseIssue({ startedAt: "2026-12-12T01:00:00Z", description: "Dispatch this job again." });
  await withMockPaperclip(repairHandler(issue, () => ({ status: 503, body: { error: "unavailable" } })), async (requests) => {
    const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
    assert.equal(brief.prompt, null);
    assert.equal(brief.dispositionRecorded, false);
    assert.equal(requests.some(({ method }) => method === "PATCH" || method === "POST"), false);
  });
});

test("a repair wake finds a receipt older than the newest five comments", async () => {
  const checkedOutAt = "2026-12-12T01:00:00Z";
  const issue = makeBaseIssue({ startedAt: checkedOutAt });
  const result = `[hermes-local] Completed run:\nWork finished.\n${PROOF}`;
  const chatter = Array.from({ length: 8 }, (_, i) => ({
    id: `chatter-${i}`, authorAgentId: "another-agent", createdByRunId: "x",
    createdAt: `2026-12-12T01:1${i}:00Z`, body: "progress note",
  })).reverse();
  await withMockPaperclip(persistCompletion(issue, repairHandler(issue, (url) => {
    const limit = Number(new URL(url, "http://x").searchParams.get("limit"));
    const all = [...chatter, { id: "result-1", authorAgentId: AGENT_ID, createdByRunId: "earlier-run",
      createdAt: "2026-12-12T01:01:00Z", body: result }];
    return { body: all.slice(0, limit) };
  }, (method, url) => {
    if (url.endsWith("/interactions") || (url.endsWith("/approvals") || isOpenChildList(url))) return { body: [] };
    if (method === "PATCH") return { body: {} };
  })), async (requests) => {
    const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
    assert.equal(brief.prompt, null);
    assert.equal(brief.dispositionRecorded, true);
    const patches = requests.filter(({ method }) => method === "PATCH");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].body.status, "in_review");
  });
});

for (const proof of [
  "[PROOF] command=node scripts/prod.mjs status verified_at=2026-12-12T12:03:01Z scope=preflight-only",
  "[PROOF] command=deploy --check scope=dry-run exit_code=0",
]) {
  test(`a preflight or dry-run proof never marks done (${proof.slice(-24)})`, async () => {
    const issue = makeBaseIssue();
    await withMockPaperclip((method, url) => {
      if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
      if (url.endsWith("/interactions") || (url.endsWith("/approvals") || isOpenChildList(url))) return { body: [] };
      if (url.includes("/comments?")) return { body: [] };
      if (method === "PATCH") return { body: {} };
      return { status: 404 };
    }, async (requests) => {
      assert.equal(await reportRunResult(issue, `[hermes-local] Completed run:\nNot deployed.\n${proof}`, "done"), true);
      const patches = requests.filter(({ method }) => method === "PATCH");
      assert.deepEqual(patches.map(({ body }) => body.status), ["in_review"]);
    });
  });
}

for (const status of [403, 409, 500, 502]) {
  test(`a ${status} refused or ambiguous status write posts no fallback comment`, async () => {
    const issue = makeBaseIssue();
    for (const disposition of ["done", "blocked"]) {
      await withMockPaperclip((method, url) => {
        if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
        if (url.endsWith("/interactions") || (url.endsWith("/approvals") || isOpenChildList(url))) return { body: [] };
        if (method === "PATCH") return { status, body: { error: "refused" } };
        if (method === "POST") return { body: { id: "c" } };
        return { status: 404 };
      }, async (requests) => {
        assert.equal(await reportRunResult(issue, `[codex] Finished\n${PROOF}`, disposition), false);
        assert.equal(requests.some(({ method }) => method === "POST"), false);
      });
    }
  });
}

async function withRunBudgetMock(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const parsedBody = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body: parsedBody });
      const reply = handler(req.method, req.url, parsedBody);
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply.body ?? null));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseEnv = {
    PAPERCLIP_API_URL: `http://127.0.0.1:${addr.port}`,
    PAPERCLIP_API_KEY: "mock-key",
    PAPERCLIP_COMPANY_ID: "comp-w2",
    PAPERCLIP_AGENT_ID: "ag-w2",
    PAPERCLIP_RUN_ID: "run-w2",
    PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1",
  };
  const prevEnv = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    prevEnv[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    await fn(requests, baseEnv);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

test("computeRemainingRunTimeoutMs clamps env inflation and subtracts server queue delay", () => {
  const nowMs = Date.parse("2026-12-16T05:00:00.000Z");

  // pc-worker sets 1740s for 1800s agents; must never stretch an 850s adapter cap.
  const unqueuedCloud = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: 850_000,
    runStartedAtMs: nowMs - 5_000,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" },
    nowMs,
  });
  assert.equal(unqueuedCloud.preExpired, false);
  assert.equal(unqueuedCloud.timeoutMs, 850_000);

  // Queue delay 685s on 3600s run (0bfb231c shape) leaves 3600 - 685 - 120 = 2795s.
  const queuedClaude = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: 3_480_000,
    runStartedAtMs: nowMs - 685_000,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "3540000" },
    nowMs,
  });
  assert.equal(queuedClaude.preExpired, false);
  assert.equal(queuedClaude.timeoutMs, 2_795_000);

  // Queue delay leaving < minTimeoutMs before server ceiling - 120s margin marks preExpired.
  const exhausted = computeRemainingRunTimeoutMs({
    defaultTimeoutMs: 3_480_000,
    runStartedAtMs: nowMs - 3_500_000,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "3540000" },
    nowMs,
  });
  assert.equal(exhausted.preExpired, true);
  assert.equal(exhausted.timeoutMs, 0);
});

test("resolvePaperclipTaskBrief fetches runStartedAtMs even when PAPERCLIP_ISSUE_ID and PAPERCLIP_WAKE_REASON are set", async () => {
  const issueId = "iss-w2-brief";
  const startedAtIso = "2026-12-16T04:50:00.000Z";
  const issue = {
    id: issueId,
    identifier: "JOSA-799",
    companyId: "comp-w2",
    assigneeAgentId: "ag-w2",
    status: "in_progress",
    executionRunId: "run-w2",
    title: "Check timings",
    description: "Do check",
  };
  await withRunBudgetMock((method, url) => {
    if (method === "GET" && url === "/api/heartbeat-runs/run-w2") {
      return { body: { id: "run-w2", startedAt: startedAtIso, contextSnapshot: { issueId, wakeReason: "issue_assigned" } } };
    }
    if (method === "GET" && url === `/api/issues/${issueId}`) return { body: issue };
    if (url.includes("/comments?")) return { body: [] };
    if (url.includes("/documents")) return { body: [] };
    return { status: 404, body: {} };
  }, async () => {
    const prevIssue = process.env.PAPERCLIP_ISSUE_ID;
    const prevWake = process.env.PAPERCLIP_WAKE_REASON;
    const prevPrompt = process.env.PAPERCLIP_PROMPT;
    process.env.PAPERCLIP_ISSUE_ID = issueId;
    process.env.PAPERCLIP_WAKE_REASON = "issue_assigned";
    delete process.env.PAPERCLIP_PROMPT;
    try {
      const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
      assert.equal(brief.runStartedAtMs, Date.parse(startedAtIso));
    } finally {
      if (prevIssue === undefined) delete process.env.PAPERCLIP_ISSUE_ID;
      else process.env.PAPERCLIP_ISSUE_ID = prevIssue;
      if (prevWake === undefined) delete process.env.PAPERCLIP_WAKE_REASON;
      else process.env.PAPERCLIP_WAKE_REASON = prevWake;
      if (prevPrompt !== undefined) process.env.PAPERCLIP_PROMPT = prevPrompt;
    }
  });
});

test("execChecked clamps PAPERCLIP_WRAPPER_TIMEOUT_MS above default and settles promptly on timeout with grandchild", async () => {
  const prevTimeout = process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS;
  process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS = "5000";
  const started = Date.now();
  try {
    const res = await execChecked({
      executable: process.execPath,
      args: [
        "-e",
        "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' }); setTimeout(() => {}, 30000);",
      ],
      defaultTimeoutMs: 150,
      graceMs: 100,
      streamOutput: false,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.timedOut, true);
    assert.equal(res.exitCode, 124);
    assert.ok(elapsed < 6_000, `Expected fast timeout settle, took ${elapsed}ms`);
  } finally {
    if (prevTimeout === undefined) delete process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS;
    else process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS = prevTimeout;
  }
});

test("resolveOpenClawRunBudgets enforces the 840s cap and shrinks the wait under queue delay", () => {
  const nowMs = Date.parse("2026-12-16T05:30:00.000Z");

  // Unqueued with the 1740s lease env override stays at 840s / 780s.
  const ocNormal = resolveOpenClawRunBudgets({
    runStartedAtMs: nowMs,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" },
    nowMs,
  });
  assert.equal(ocNormal.preExpired, false);
  assert.equal(ocNormal.wrapperTimeoutMs, 840_000);
  assert.equal(ocNormal.waitSeconds, 780);

  // 6ed7e91b shape: 1188s queue wait on 1800s run -> 492s timeout, 432s wait.
  const ocQueued = resolveOpenClawRunBudgets({
    runStartedAtMs: nowMs - 1_188_000,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" },
    nowMs,
  });
  assert.equal(ocQueued.preExpired, false);
  assert.equal(ocQueued.wrapperTimeoutMs, 492_000);
  assert.equal(ocQueued.waitSeconds, 432);

  // Queued past the safety margin: nothing is dispatched.
  const ocExpired = resolveOpenClawRunBudgets({
    runStartedAtMs: nowMs - 1_790_000,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" },
    nowMs,
  });
  assert.equal(ocExpired.preExpired, true);
  assert.equal(ocExpired.waitSeconds, 0);
});

test("a queued run with a fresh lease keeps its budget (JOSA-996)", () => {
  const nowMs = Date.parse("2026-12-16T05:30:00.000Z");
  const budget = resolveOpenClawRunBudgets({
    runStartedAtMs: nowMs - 800_000,
    env: { PAPERCLIP_LEASE_STARTED_AT: new Date(nowMs - 5_000).toISOString() },
    nowMs,
  });
  assert.equal(budget.preExpired, false);
  assert.ok(budget.wrapperTimeoutMs > 700_000);
});

// JOSA-1175: Paperclip took up to 40 s to answer a status write, so a saved result was reported as a failed run.
for (const [label, saved, expected] of [
  ["saved by this run", {}, true],
  ["not saved", { status: "in_progress", statusVersion: 7 }, false],
  ["moved again after the save", { statusVersion: 9 }, false],
  ["reassigned", { assigneeAgentId: "another-agent" }, false],
  ["saved by another run", { run: "another-run" }, false],
  ["saved with other text", { text: "Something else" }, false],
  ["saved, run shown only as derived provenance", { derived: true }, true],
  ["saved by another agent", { agent: "another-agent" }, false],
]) {
  for (const disposition of ["blocked", "in_review"]) {
    test(`an unanswered ${disposition} write is read back once and never resent: ${label}`, async () => {
      const issue = makeBaseIssue();
      const { run = RUN_ID, text, derived, agent = AGENT_ID, ...change } = saved;
      const route = `/api/issues/${ISSUE_ID}`;
      let sent;
      process.env.PAPERCLIP_RUN_WRITE_TIMEOUT_MS = "150";
      try {
        await withMockPaperclip((method, url, body) => {
          if (method === "PATCH" && url === route) { sent = body; return { noAnswer: true }; }
          if (method === "GET" && url === route) {
            return { body: sent ? { ...issue, status: disposition, statusVersion: 8, ...change } : issue };
          }
          if (url.startsWith(`${route}/comments`)) {
            const provenance = derived ? { derivedAuthorAgentId: agent, derivedCreatedByRunId: run } : { authorAgentId: agent, createdByRunId: run };
            return { body: sent ? [{ id: "c1", ...provenance, body: text ?? sent.comment }] : [] };
          }
          return { body: [] };
        }, async (requests) => {
          assert.equal(await reportRunResult(issue, "[hermes-cloud] Needs a person", disposition), expected);
          assert.deepEqual(writes(requests).map(({ method }) => method), ["PATCH"]);
        });
      } finally {
        delete process.env.PAPERCLIP_RUN_WRITE_TIMEOUT_MS;
      }
    });
  }
}

test("a status write slower than the read limit still succeeds", { timeout: 30_000 }, async () => {
  const issue = makeBaseIssue();
  const server = http.createServer((req, res) => {
    req.resume();
    const body = JSON.stringify(req.method === "GET" && !req.url.endsWith(ISSUE_ID) ? [] : issue);
    setTimeout(() => res.end(body), req.method === "PATCH" ? 13_000 : 0);
  });
  await withMockPaperclip(() => ({ body: [] }), async () => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal(await reportRunResult(issue, "[hermes-cloud] Needs a person", "blocked"), true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("a finished result is still recorded when the first task read is slower than the usual limit (JOSA-1759)", { timeout: 45_000 }, async () => {
  const issue = makeBaseIssue();
  const patches = [];
  let firstRead;
  const server = http.createServer((req, res) => {
    req.resume();
    if (req.method === "PATCH") patches.push(req.url);
    const taskRead = req.method === "GET" && req.url.endsWith(ISSUE_ID);
    firstRead ??= Date.now();
    // Every read begun in the first 13 s is slow, so a second try after the usual 12 s limit fails too.
    const slow = taskRead && Date.now() - firstRead < 13_000;
    setTimeout(() => res.end(JSON.stringify(req.method === "GET" && !taskRead ? [] : issue)), slow ? 13_000 : 0);
  });
  await withMockPaperclip(() => ({ body: [] }), async () => {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal(await reportRunResult(issue, "[hermes-cloud] Needs a person", "blocked"), true);
      assert.equal(patches.length, 1);
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
