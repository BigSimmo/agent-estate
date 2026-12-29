import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  agentTaskOpsAllowed,
  checkoutIssue,
  paperclipFetch,
  patchIssue,
  rewriteUnblockOwnerForUnpatchedServer,
  shouldAttachPaperclipRunId,
} from "./paperclip-run-helper.mjs";

const AGENT_ID = "5ba497e4-5334-44ca-b6bc-d3edd50d2e87";
const OTHER_AGENT = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const RUN_ID = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
const ISSUE_ID = "59101d22-0b7c-4ad1-9b0e-506fe62515d6";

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
      requests.push({
        method: req.method,
        url: req.url,
        body: parsedBody,
        runId: req.headers["x-paperclip-run-id"],
      });
      const reply = handler(req.method, req.url, parsedBody, req.headers) ?? { status: 404, body: { error: "missing" } };
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply.body ?? null));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const prev = {
    PAPERCLIP_API_URL: process.env.PAPERCLIP_API_URL,
    PAPERCLIP_API_KEY: process.env.PAPERCLIP_API_KEY,
    PAPERCLIP_AGENT_ID: process.env.PAPERCLIP_AGENT_ID,
    PAPERCLIP_RUN_ID: process.env.PAPERCLIP_RUN_ID,
    PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: process.env.PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS,
  };
  process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PAPERCLIP_API_KEY = "mock-test-key";
  process.env.PAPERCLIP_AGENT_ID = AGENT_ID;
  process.env.PAPERCLIP_RUN_ID = RUN_ID;
  delete process.env.PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS;
  try {
    await fn(requests);
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("mutating paperclipFetch attaches X-Paperclip-Run-Id even when includeRunId is omitted", async () => {
  assert.equal(shouldAttachPaperclipRunId("PATCH", false, RUN_ID), true);
  assert.equal(shouldAttachPaperclipRunId("POST", false, RUN_ID), true);
  assert.equal(shouldAttachPaperclipRunId("GET", false, RUN_ID), false);
  assert.equal(shouldAttachPaperclipRunId("GET", true, RUN_ID), true);
  assert.equal(shouldAttachPaperclipRunId("PATCH", false, ""), false);

  await withMockPaperclip((method, url) => {
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { status: 200, body: { id: ISSUE_ID, status: "todo" } };
    if (method === "POST" && url === `/api/issues/${ISSUE_ID}/checkout`) return { status: 200, body: { id: ISSUE_ID } };
    if (method === "GET") return { status: 200, body: { id: ISSUE_ID } };
    return { status: 404, body: { error: "missing" } };
  }, async (requests) => {
    const patched = await paperclipFetch(`/issues/${ISSUE_ID}`, { method: "PATCH", body: { status: "todo" } });
    const checkedOut = await checkoutIssue(ISSUE_ID);
    const read = await paperclipFetch(`/issues/${ISSUE_ID}`);
    assert.equal(patched.ok, true);
    assert.equal(checkedOut.ok, true);
    assert.equal(read.ok, true);
    assert.deepEqual(requests.map((row) => [row.method, row.url, row.runId]), [
      ["PATCH", `/api/issues/${ISSUE_ID}`, RUN_ID],
      ["POST", `/api/issues/${ISSUE_ID}/checkout`, RUN_ID],
      ["GET", `/api/issues/${ISSUE_ID}`, undefined],
    ]);
  });
});

test("cross-task PATCH skips checkout while allowAgentTaskOps is on", async () => {
  assert.equal(agentTaskOpsAllowed({}), true);
  assert.equal(agentTaskOpsAllowed({ PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: "0" }), false);

  await withMockPaperclip((method, url, body, headers) => {
    if (!headers["x-paperclip-run-id"]) return { status: 401, body: { error: "Agent run id required" } };
    if (method === "POST" && url.endsWith("/checkout")) return { status: 409, body: { error: "should not checkout" } };
    if (method === "PATCH") return { status: 200, body: { id: ISSUE_ID, title: body.title } };
    return { status: 404, body: { error: "missing" } };
  }, async (requests) => {
    const result = await patchIssue(ISSUE_ID, { title: "Edited by another agent" }, { checkoutIfNeeded: true });
    assert.equal(result.ok, true);
    assert.deepEqual(requests.map((row) => row.method), ["PATCH"]);
    assert.equal(requests[0].runId, RUN_ID);
  });
});

test("legacy mode still checkouts before a requested cross-task edit", async () => {
  await withMockPaperclip((method, url, body, headers) => {
    if (!headers["x-paperclip-run-id"]) return { status: 401, body: { error: "Agent run id required" } };
    if (method === "POST" && url.endsWith("/checkout")) return { status: 200, body: { id: ISSUE_ID, status: "in_progress" } };
    if (method === "PATCH") return { status: 200, body: { id: ISSUE_ID, title: body.title } };
    return { status: 404, body: { error: "missing" } };
  }, async (requests) => {
    process.env.PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS = "0";
    const result = await patchIssue(ISSUE_ID, { title: "Legacy edit" }, { checkoutIfNeeded: true });
    assert.equal(result.ok, true);
    assert.deepEqual(requests.map((row) => [row.method, row.url]), [
      ["POST", `/api/issues/${ISSUE_ID}/checkout`],
      ["PATCH", `/api/issues/${ISSUE_ID}`],
    ]);
  });
});

test("unpatched servers fall back to a self unblock owner without dropping the named owner from the action", async () => {
  const rewritten = rewriteUnblockOwnerForUnpatchedServer({
    status: "blocked",
    unblockDescriptor: { owner: { agentId: OTHER_AGENT }, action: "Need a reviewer" },
  }, AGENT_ID);
  assert.deepEqual(rewritten.unblockDescriptor.owner, { agentId: AGENT_ID });
  assert.match(rewritten.unblockDescriptor.action, /Need a reviewer/);
  assert.match(rewritten.unblockDescriptor.action, new RegExp(OTHER_AGENT));

  await withMockPaperclip((method, url, body) => {
    if (method !== "PATCH") return { status: 404, body: { error: "missing" } };
    if (body.unblockDescriptor?.owner?.agentId !== AGENT_ID) {
      return { status: 403, body: { error: "Agents may only name themselves as an unblock owner" } };
    }
    return { status: 200, body: { id: ISSUE_ID, status: "blocked", unblockDescriptor: body.unblockDescriptor } };
  }, async (requests) => {
    const result = await patchIssue(ISSUE_ID, {
      status: "blocked",
      comment: "Waiting on a reviewer.",
      unblockDescriptor: { owner: "board", action: "Josh to answer: which colour?" },
    });
    assert.equal(result.ok, true);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body.unblockDescriptor.owner, "board");
    assert.deepEqual(requests[1].body.unblockDescriptor.owner, { agentId: AGENT_ID });
    assert.match(requests[1].body.unblockDescriptor.action, /board/);
  });
});

test("a running execution lock still surfaces as 409 and is not retried as an unblock-owner fallback", async () => {
  await withMockPaperclip((method) => {
    if (method === "PATCH") {
      return { status: 409, body: { error: "MCP_ACTIVE_EXECUTION", code: "MCP_ACTIVE_EXECUTION" } };
    }
    return { status: 404, body: { error: "missing" } };
  }, async (requests) => {
    const result = await patchIssue(ISSUE_ID, {
      status: "blocked",
      unblockDescriptor: { owner: { agentId: OTHER_AGENT }, action: "Wait" },
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(requests.length, 1);
  });
});
