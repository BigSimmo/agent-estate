import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import test from "node:test";
import {
  computeRemainingRunTimeoutMs,
  execChecked,
  resolvePaperclipTaskBrief,
} from "./paperclip-run-helper.mjs";
import { resolveCloudRunBudgets } from "./run-hermes-cloud.mjs";
import { resolveOpenClawRunBudgets } from "./run-openclaw.mjs";

const CLAUDE_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-claude.mjs";
const CODEX_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-codex.mjs";
const OPENCLAW_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-openclaw.mjs";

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
  const baseEnv = {
    PAPERCLIP_API_URL: `http://127.0.0.1:${addr.port}`,
    PAPERCLIP_API_KEY: "mock-wave2-key",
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

function runNodeAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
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
  await withMockPaperclip((method, url) => {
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

test("resolveCloudRunBudgets and resolveOpenClawRunBudgets enforce 850s/840s caps and shrink wait under queue delay", () => {
  const nowMs = Date.parse("2026-12-16T05:30:00.000Z");

  // Unqueued with 1740s lease env override -> stays at 850s / 780s and 840s / 780s.
  const cloudNormal = resolveCloudRunBudgets({
    startedAt: nowMs,
    runStartedAtMs: nowMs,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" },
    nowMs,
  });
  assert.equal(cloudNormal.preExpired, false);
  assert.equal(cloudNormal.dispatchTimeoutMs, 850_000);
  assert.equal(cloudNormal.waitSeconds, 780);

  // b80615a3 shape: 1174s queue wait on 1800s run -> 1800 - 1174 - 120 = 506s budget, 436s wait.
  const cloudQueued = resolveCloudRunBudgets({
    startedAt: nowMs,
    runStartedAtMs: nowMs - 1_174_000,
    env: { PAPERCLIP_WRAPPER_TIMEOUT_MS: "1740000" },
    nowMs,
  });
  assert.equal(cloudQueued.preExpired, false);
  assert.equal(cloudQueued.dispatchTimeoutMs, 506_000);
  assert.equal(cloudQueued.waitSeconds, 436);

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
});

test("run-openclaw BOARD_NOTE DPAPI prose no longer false-triggers vital-set exit 3; genuine vital-set blocks owned issue and exits 0", async () => {
  const issueId = "iss-oc-w2";

  // Case A: Benign agent-origin issue passes agentOriginRefusal (reaches route-loop guard exit 2, NOT vital-set exit 3).
  const benignIssue = {
    id: issueId,
    identifier: "JOSA-710",
    companyId: "comp-w2",
    assigneeAgentId: "ag-w2",
    status: "in_progress",
    executionRunId: "run-w2",
    title: "Check Windows pressure via node_exec",
    description: "Run pc-tools.py pressure and summarise results.",
  };
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === "/api/heartbeat-runs/run-w2") {
      return { body: { id: "run-w2", startedAt: new Date().toISOString(), contextSnapshot: { issueId, wakeReason: "issue_assigned" } } };
    }
    if (method === "GET" && url === `/api/issues/${issueId}`) return { body: benignIssue };
    if (url.includes("/comments?")) return { body: [] };
    if (url.includes("/documents")) return { body: [] };
    if (method === "POST" && url === `/api/issues/${issueId}/comments`) return { body: { id: "cmt-route" } };
    return { status: 404, body: {} };
  }, async (requests, baseEnv) => {
    const res = await runNodeAsync([OPENCLAW_ADAPTER], {
      ...process.env,
      ...baseEnv,
      PC_TASK_ORIGIN: "hermes-cloud",
      HERMES_CORRELATION_ID: "corr_w2loop1234",
      HERMES_ROUTE_HOPS: "1",
      HERMES_ROUTE_VISITED: "openclaw-local",
    });
    assert.equal(res.status, 2, `Expected route guard exit 2 (not vital-set exit 3), stderr=${res.stderr}`);
    assert.doesNotMatch(res.stderr, /vital-set action/);
    assert.match(res.stderr, /route_loop_blocked/);
    assert.equal(requests.some((r) => r.method === "POST" && /route_loop_blocked/.test(r.body?.body || "")), true);
  });

  // Case B: Genuine agent-origin vital-set issue marks owned issue blocked and exits 0 (prevents recovery loop + exit-3 error).
  const vitalIssue = {
    ...benignIssue,
    title: "Delete old backup files",
    description: "Please delete the backups folder on D: drive.",
  };
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === "/api/heartbeat-runs/run-w2") {
      return { body: { id: "run-w2", startedAt: new Date().toISOString(), contextSnapshot: { issueId, wakeReason: "issue_assigned" } } };
    }
    if (method === "GET" && url === `/api/issues/${issueId}`) return { body: vitalIssue };
    if (url.includes("/comments?")) return { body: [] };
    if (url.includes("/documents")) return { body: [] };
    if (method === "PATCH" && url === `/api/issues/${issueId}`) return { body: { ...vitalIssue, status: "blocked" } };
    return { status: 404, body: {} };
  }, async (requests, baseEnv) => {
    const res = await runNodeAsync([OPENCLAW_ADAPTER], {
      ...process.env,
      ...baseEnv,
      PC_TASK_ORIGIN: "hermes-cloud",
    });
    assert.equal(res.status, 0, `Expected clean exit 0 after blocking owned issue, stderr=${res.stderr}`);
    assert.match(res.stderr, /vital-set action \(delete\)/);
    const patch = requests.find((r) => r.method === "PATCH" && r.url === `/api/issues/${issueId}`);
    assert.ok(patch);
    assert.equal(patch.body.status, "blocked");
    assert.match(patch.body.comment, /vital-set action \(delete\)/);
  });

  // Case C: CLI --prompt mode without Paperclip issue still exits 3.
  const cliRes = await runNodeAsync([OPENCLAW_ADAPTER, "--prompt", "Please delete the backups folder"], {
    ...process.env,
    HERMES_TASK_ORIGIN: "hermes-cloud",
    PAPERCLIP_API_URL: "",
    PAPERCLIP_API_KEY: "",
    PAPERCLIP_RUN_ID: "",
  });
  assert.equal(cliRes.status, 3);
});

test("run-claude and run-codex exit 124 cleanly without spawning when queue wait already exhausted 3600s server budget", async () => {
  const issueId = "iss-qexp-1";
  const staleStartedAt = new Date(Date.now() - 3_550_000).toISOString();
  const issue = {
    id: issueId,
    identifier: "JOSA-798",
    companyId: "comp-w2",
    assigneeAgentId: "ag-w2",
    status: "in_progress",
    executionRunId: "run-w2",
    title: "Long queued task",
    description: "Run checks",
  };
  for (const adapter of [CLAUDE_ADAPTER, CODEX_ADAPTER]) {
    await withMockPaperclip((method, url) => {
      if (method === "GET" && url === "/api/heartbeat-runs/run-w2") {
        return { body: { id: "run-w2", startedAt: staleStartedAt, contextSnapshot: { issueId, wakeReason: "issue_assigned" } } };
      }
      if (method === "GET" && url === `/api/issues/${issueId}`) return { body: issue };
      if (url.includes("/comments?")) return { body: [] };
      if (url.includes("/documents")) return { body: [] };
      if (method === "POST" && url === `/api/issues/${issueId}/comments`) return { body: { id: "cmt-to" } };
      return { status: 404, body: {} };
    }, async (requests, baseEnv) => {
      const res = await runNodeAsync([adapter], {
        ...process.env,
        ...baseEnv,
        PAPERCLIP_WRAPPER_TIMEOUT_MS: "3540000",
      });
      assert.equal(res.status, 124, `${adapter} expected clean 124 pre-expiry, stderr=${res.stderr}`);
      const cmt = requests.find((r) => r.method === "POST" && r.url === `/api/issues/${issueId}/comments`);
      assert.ok(cmt, `${adapter} should report queue timeout comment before server kill`);
      assert.match(cmt.body.body, /Run exited 124/);
    });
  }
});
