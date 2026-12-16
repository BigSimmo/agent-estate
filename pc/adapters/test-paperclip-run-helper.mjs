import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execChecked, hasSensitiveContent, postRunComment, reportRunResult, resolvePaperclipMcpBypass, resolvePaperclipTaskBrief } from "./paperclip-run-helper.mjs";

const COMPANY_ID = "9ce3e1b6-321c-44a2-9d62-f9a2956dbf01";
const AGENT_ID = "5ba497e4-5334-44ca-b6bc-d3edd50d2e87";
const RUN_ID = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
const ISSUE_ID = "59101d22-0b7c-4ad1-9b0e-506fe62515d6";
const PROOF = "[PROOF] command=node --test fixture.mjs exit_code=0";

function makeBaseIssue(overrides = {}) {
  return {
    id: ISSUE_ID,
    identifier: "JOSA-999",
    companyId: COMPANY_ID,
    assigneeAgentId: AGENT_ID,
    status: "in_progress",
    executionRunId: RUN_ID,
    checkoutRunId: RUN_ID,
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
      requests.push({ method: req.method, url: req.url, body: parsedBody });
      const reply = handler(req.method, req.url, parsedBody);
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

test("done disposition patches status=done without creating Review adapter result", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/interactions`) return { body: [] };
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/approvals`) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: { ...issue, status: "done" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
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
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/approvals`) return { body: [] };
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
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/approvals`) return { body: [] };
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

test("failed blocked PATCH posts fallback comment without calling /release and preserves assigneeAgentId", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { status: 500, body: { error: "db busy" } };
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
  await withMockPaperclip((method, url) => {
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
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/approvals`) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${ISSUE_ID}`) return { body: { ...issue, status: "done" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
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
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}/approvals`) return { body: [] };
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

test("hasSensitiveContent allows WA Health text and policy prose while blocking WA Health mail addresses, patient IDs, and secrets", () => {
  assert.deepEqual(
    hasSensitiveContent("JOSA-41: Keep WA Health PERMISSIONS.md Draft-Only rules with zero new restrictions."),
    { blocked: false, reason: null },
  );
  assert.deepEqual(
    hasSensitiveContent("Policy rule: never log a patient UMRN or Medicare number in Paperclip comments."),
    { blocked: false, reason: null },
  );
  assert.equal(hasSensitiveContent("From: clinic@health.wa.gov.au\nSubject: Outpatient referral").blocked, true);
  assert.equal(hasSensitiveContent("Patient UMRN 1234567 needs follow-up").blocked, true);
  assert.equal(hasSensitiveContent("Medicare 2123 45678 1 expiry 09/28").blocked, true);
  // Josh, 13 Dec 2026 (ai-rules PR 336): the bare "WA Health" label passes; identifiers and health.wa.gov.au addresses still block.
  assert.equal(hasSensitiveContent("General WA Health email body about clinic").blocked, false);
  assert.equal(hasSensitiveContent("WA Health clinic memo mentioned in paperclip").blocked, false);
  assert.equal(hasSensitiveContent("WA Health roster from rostering@health.wa.gov.au").blocked, true);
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
  ["issue_disposition_repair", PROOF, "done"],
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
    await withMockPaperclip((method, url) => {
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
          { id: "result-1", authorAgentId: AGENT_ID, createdByRunId: earlierRun,
            createdAt: "2026-12-12T01:01:00Z", body: result },
        ] };
      }
      if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
      if (method === "PATCH") return { body: { ...issue, status: "done" } };
      return { status: 404 };
    }, async (requests) => {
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
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
    if (method === "PATCH") return { body: {} };
    return { status: 404 };
  }, async (requests) => {
    assert.equal(await reportRunResult(issue, `${"x".repeat(4500)}\n${PROOF}`, "done"), true);
    const patch = requests.find(({ method }) => method === "PATCH");
    assert.equal(patch.body.status, "done");
    assert.ok(patch.body.comment.length <= 4000);
    assert.equal(patch.body.comment.split("\n").at(-1), PROOF);
  });
});

test("passes through proof from a comment written by this agent in the current run", async () => {
  const issue = makeBaseIssue();
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
    if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
    if (url.includes("/comments?")) return { body: [
      { id: "foreign", authorAgentId: "other-agent", createdByRunId: RUN_ID,
        body: "[PROOF] command=other exit_code=0" },
      { id: "stale", authorAgentId: AGENT_ID, createdByRunId: "other-run",
        body: "[PROOF] command=stale exit_code=0" },
      { id: "result", derivedAuthorAgentId: AGENT_ID, derivedCreatedByRunId: RUN_ID, body: PROOF },
    ] };
    if (method === "PATCH") return { body: {} };
    return { status: 404 };
  }, async (requests) => {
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
      if (url.endsWith("/approvals")) return { body: [] };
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
    if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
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
  await withMockPaperclip(repairHandler(issue, (url) => {
    const limit = Number(new URL(url, "http://x").searchParams.get("limit"));
    const all = [...chatter, { id: "result-1", authorAgentId: AGENT_ID, createdByRunId: "earlier-run",
      createdAt: "2026-12-12T01:01:00Z", body: result }];
    return { body: all.slice(0, limit) };
  }, (method, url) => {
    if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
    if (method === "PATCH") return { body: { ...issue, status: "done" } };
  }), async (requests) => {
    const brief = await resolvePaperclipTaskBrief({ parsedArgs: {} });
    assert.equal(brief.prompt, null);
    assert.equal(brief.dispositionRecorded, true);
    const patches = requests.filter(({ method }) => method === "PATCH");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].body.status, "done");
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
      if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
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

for (const status of [403, 409]) {
  test(`a ${status} refusal of a status change posts no fallback comment`, async () => {
    const issue = makeBaseIssue();
    for (const disposition of ["done", "blocked"]) {
      await withMockPaperclip((method, url) => {
        if (method === "GET" && url === `/api/issues/${ISSUE_ID}`) return { body: issue };
        if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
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
