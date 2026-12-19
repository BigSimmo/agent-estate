import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { CLAUDE_QUOTA_EXIT, claudeQuotaNotice } from "./claude-quota.mjs";
import {
  appendLongRunInstructions,
  evaluateCliRunResult,
  extractCliProofLine,
  reportRunResult,
  setLongRunMonitor,
} from "./paperclip-run-helper.mjs";
import {
  CLOUD_WAIT_SECONDS,
  CLOUD_WRAPPER_TIMEOUT_MS,
  HERMES_CLOUD_PENDING_UNBLOCK_ACTION,
  parkStillRunningCloudRun,
  pendingCloudRunFromComments,
} from "./run-hermes-cloud.mjs";

const HERMES_CLOUD_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-cloud.mjs";
const CLAUDE_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-claude.mjs";
const CODEX_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-codex.mjs";
const AGY_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-agy.mjs";
const HERMES_LOCAL_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-local.mjs";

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
  process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${addr.port}`;
  process.env.PAPERCLIP_API_KEY = "mock-autonomy-key";
  process.env.PAPERCLIP_COMPANY_ID = "comp-1";
  process.env.PAPERCLIP_AGENT_ID = "ag-1";
  process.env.PAPERCLIP_RUN_ID = "run-1";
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

test("claude-quota.mjs parses weekly, dated, session, and bare limit notices cleanly", () => {
  assert.equal(CLAUDE_QUOTA_EXIT, 75);
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "You've hit your weekly limit · resets Dec 17, 8am (Australia/Perth)",
    }),
    "Dec 17, 8am (Australia/Perth)",
  );
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: false,
      stdout: "You've hit your 5-hour limit · resets 1:10am",
      stderr: "",
    }),
    "1:10am",
  );
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "You've hit your session limit · resets Jan 3 at 12:30pm (UTC)",
    }),
    "Jan 3 at 12:30pm (UTC)",
  );
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: false,
      stdout: "",
      stderr: "You've hit your limit",
    }),
    "",
  );
  // Negative controls: multiline turn output, exitCode !== 1, timedOut, or both streams populated must return null.
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: false,
      stdout: "You've hit your weekly limit · resets Dec 17, 8am (Australia/Perth)\nEdited file.ts",
      stderr: "",
    }),
    null,
  );
  assert.equal(
    claudeQuotaNotice({
      exitCode: 0,
      timedOut: false,
      stdout: "",
      stderr: "You've hit your weekly limit · resets Dec 17, 8am (Australia/Perth)",
    }),
    null,
  );
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: true,
      stdout: "",
      stderr: "You've hit your weekly limit · resets Dec 17, 8am (Australia/Perth)",
    }),
    null,
  );
  assert.equal(
    claudeQuotaNotice({
      exitCode: 1,
      timedOut: false,
      stdout: "Tool ran",
      stderr: "You've hit your weekly limit · resets Dec 17, 8am (Australia/Perth)",
    }),
    null,
  );
});

test("run-hermes-cloud.mjs uses raised lease wait/timeout (780s / 850s) and dry-run aligns", () => {
  assert.equal(CLOUD_WAIT_SECONDS, 780);
  assert.equal(CLOUD_WRAPPER_TIMEOUT_MS, 850_000);
  const dry = spawnSync(process.execPath, [HERMES_CLOUD_ADAPTER, "--dry-run", "--prompt", "ping"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(dry.status, 0, dry.stderr);
  const json = JSON.parse(dry.stdout.trim());
  assert.equal(json.timeoutMs, 850_000);
  const idx = json.args.indexOf("-TimeoutSec");
  assert.ok(idx !== -1 && json.args[idx + 1] === "780");
});

test("parkStillRunningCloudRun schedules Paperclip monitor and keeps comment detectable by pendingCloudRunFromComments", async () => {
  const runId = "run_0123456789abcdef0123456789abcdef";
  const issue = {
    id: "iss-hc-1",
    companyId: "comp-1",
    assigneeAgentId: "ag-1",
    status: "in_progress",
    executionPolicy: { existingKey: "keep" },
  };

  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === "/api/issues/iss-hc-1") return { body: issue };
    if (method === "PATCH" && url === "/api/issues/iss-hc-1") return { body: { ...issue } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const parked = await parkStillRunningCloudRun({
      issue,
      runId,
      statusLabel: "running",
      routeEnvelope: "[HERMES_ROUTE cid=c1 hops=1 visited=paperclip mode=dispatch]",
      delaySec: 600,
      now: Date.parse("2026-12-16T01:00:00.000Z"),
    });
    assert.equal(parked.ok, true);
    assert.equal(parked.mode, "monitor");
    assert.equal(parked.nextCheckAt, "2026-12-16T01:10:00.000Z");

    const patch = requests.find((r) => r.method === "PATCH");
    assert.ok(patch);
    assert.equal(patch.body.executionPolicy.existingKey, "keep");
    assert.equal(patch.body.executionPolicy.monitor.nextCheckAt, "2026-12-16T01:10:00.000Z");
    assert.equal(patch.body.executionPolicy.monitor.scheduledBy, "assignee");
    assert.equal(
      pendingCloudRunFromComments([{ authorAgentId: "ag-1", body: patch.body.comment }], "ag-1"),
      runId,
    );
  });

  // Fallback to blocked when monitor PATCH fails, and skip when reassigned (not_owner).
  let reportedArgs = null;
  const fallback = await parkStillRunningCloudRun({
    issue,
    runId,
    monitorFn: async () => ({ ok: false, reason: "patch_http_403" }),
    reportFn: async (...args) => {
      reportedArgs = args;
      return true;
    },
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.mode, "blocked");
  assert.equal(reportedArgs[2], "blocked");
  assert.equal(reportedArgs[3].unblockAction, HERMES_CLOUD_PENDING_UNBLOCK_ACTION);

  let touchedOnNotOwner = false;
  const skipped = await parkStillRunningCloudRun({
    issue,
    runId,
    monitorFn: async () => ({ ok: false, reason: "not_owner" }),
    reportFn: async () => {
      touchedOnNotOwner = true;
      return true;
    },
  });
  assert.equal(skipped.mode, "skipped_not_owner");
  assert.equal(touchedOnNotOwner, false);
});

test("setLongRunMonitor refuses non-owner or non-in_progress issues", async () => {
  const wrongOwner = await setLongRunMonitor("iss-x", "note", 600, {
    agentId: "ag-1",
    fetchImpl: async () => ({ ok: true, body: { assigneeAgentId: "ag-2", status: "in_progress" } }),
  });
  assert.deepEqual(wrongOwner, { ok: false, reason: "not_owner" });
});

test("evaluateCliRunResult attaches structured [PROOF] for verified exit 0 runs and never fabricates empty/incomplete proofs", async () => {
  const now = new Date("2026-12-16T01:00:00.000Z");

  // JOSA-684 shape: exit 0 with PR #1837 and no [PROOF] line -> generates verified [PROOF] and closes done.
  const prEval = evaluateCliRunResult({
    adapter: "run-codex",
    worker: "codex",
    stdout: "Opened PR #1837 with fixes and 0 errors, 0 failed tests.",
    stderr: "",
    exitCode: 0,
    timedOut: false,
    now,
  });
  assert.equal(prEval.disposition, "done");
  assert.equal(prEval.hasProof, true);
  assert.match(prEval.summary, /\[PROOF\] command=run-codex exit_code=0 pr=#1837 reply_sha256=[a-f0-9]{16} verified_at=2026-12-16T01:00:00\.000Z/);

  const issue = {
    id: "iss-684",
    identifier: "JOSA-684",
    companyId: "comp-1",
    assigneeAgentId: "ag-1",
    status: "in_progress",
    executionRunId: "run-1",
    checkoutRunId: "run-1",
  };
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === "/api/issues/iss-684") return { body: issue };
    if (url.endsWith("/interactions") || url.endsWith("/approvals")) return { body: [] };
    if (method === "PATCH" && url === "/api/issues/iss-684") return { body: { ...issue, status: "done" } };
    return { status: 404, body: { error: "unexpected" } };
  }, async (requests) => {
    const ok = await reportRunResult(issue, prEval.summary, prEval.disposition);
    assert.equal(ok, true);
    const patch = requests.find((r) => r.method === "PATCH");
    assert.equal(patch?.body?.status, "done");
  });

  // Commit extraction + bulleted [PROOF] normalization.
  const commitEval = evaluateCliRunResult({
    adapter: "run-claude",
    worker: "claude-cli",
    stdout: "Landed commit abc1234def5678 and verified build.",
    exitCode: 0,
    now,
  });
  assert.match(commitEval.summary, /commit=abc1234def56/);
  assert.equal(extractCliProofLine("- [PROOF] command=npm test exit_code=0"), "[PROOF] command=npm test exit_code=0");
  const bulleted = evaluateCliRunResult({
    adapter: "run-agy",
    worker: "antigravity",
    stdout: "Completed check.\n- [PROOF] command=npm test exit_code=0",
    exitCode: 0,
    now,
  });
  assert.equal(bulleted.hasProof, true);
  assert.equal(bulleted.summary.split("\n").at(-1), "[PROOF] command=npm test exit_code=0");

  // Negative controls: never fabricate proof for empty, trivial, timedOut, non-zero, preflight, blocked, or incomplete output.
  assert.equal(evaluateCliRunResult({ adapter: "run-codex", worker: "codex", stdout: "", exitCode: 0, now }).hasProof, false);
  assert.equal(evaluateCliRunResult({ adapter: "run-codex", worker: "codex", stdout: "ok", exitCode: 0, now }).hasProof, false);
  assert.equal(evaluateCliRunResult({ adapter: "run-codex", worker: "codex", stdout: "Long output text here", exitCode: 0, timedOut: true, now }).hasProof, false);
  assert.equal(evaluateCliRunResult({ adapter: "run-codex", worker: "codex", stdout: "Failed check", exitCode: 1, now }).hasProof, false);
  assert.equal(
    evaluateCliRunResult({
      adapter: "run-codex",
      worker: "codex",
      stdout: "Checked prod status.\n[PROOF] command=node scripts/prod.mjs status scope=preflight-only",
      exitCode: 0,
      now,
    }).hasProof,
    false,
  );
  const blocked = evaluateCliRunResult({
    adapter: "run-codex",
    worker: "codex",
    stdout: "Status: blocked\nWaiting for missing API token.",
    exitCode: 0,
    now,
  });
  assert.equal(blocked.disposition, "blocked");
  assert.equal(blocked.hasProof, false);

  const wip = evaluateCliRunResult({
    adapter: "run-codex",
    worker: "codex",
    stdout: "Work in progress; remaining steps: finish integration tests.",
    exitCode: 0,
    now,
  });
  assert.equal(wip.disposition, undefined);
  assert.equal(wip.hasProof, false);
});

test("appendLongRunInstructions appends instructions for active runs and skips review wakes", () => {
  const out = appendLongRunInstructions("Fix bug X");
  assert.match(out, /\[Run & Proof Instructions\]/);
  assert.match(out, /\[PROOF\]/);
  assert.equal(appendLongRunInstructions("Review PR", { reviewWake: true }), "Review PR");
});

test("local CLI wrappers pass --dry-run cleanly after autonomy edits", () => {
  for (const [name, file] of [
    ["run-claude", CLAUDE_ADAPTER],
    ["run-codex", CODEX_ADAPTER],
    ["run-agy", AGY_ADAPTER],
    ["run-hermes-local", HERMES_LOCAL_ADAPTER],
  ]) {
    const res = spawnSync(process.execPath, [file, "--dry-run", "--prompt", "safe test"], {
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(res.status, 0, `${name} failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.wrapper, name);
  }
});
