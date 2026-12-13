import assert from "node:assert/strict";
import { test } from "node:test";
import * as adapter from "./run-hermes-cloud.mjs";

const runId = "run_" + "a".repeat(32);

test("a verified late receipt wins over a launcher timeout", () => {
  const receipt = { ok: true, status: "completed", run_id: runId, reply: "SYNTHETIC-OK", under_budget: false };
  assert.equal(adapter.completedCloudDispatch?.(receipt, { exitCode: 1, timedOut: true }, true), true);
});

test("a plan conflict uses only a recorded run handle", () => {
  const conflict = { ok: false, http: 409 };
  assert.equal(adapter.selectCloudReceipt?.(conflict, { status: "running", run_id: runId })?.run_id, runId);
  assert.equal(adapter.selectCloudReceipt?.(conflict, { status: "running", run_id: "invalid" })?.http, 409);
  assert.equal(adapter.selectCloudReceipt?.({ ok: false, http: 403 }, { status: "running", run_id: runId })?.http, 403);
});
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const vmAdapter = fileURLToPath(new URL("../../vm/services/run-hermes-cloud.mjs", import.meta.url));

test("VM entry point records a single result while the PC route is unreachable", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hermes-cloud-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trace = path.join(root, "trace");
  const bridge = path.join(root, "bridge.mjs");
  const estop = path.join(root, "ESTOP");
  await writeFile(bridge, `
    import { appendFileSync, readFileSync } from "node:fs";
    if (process.env.PAPERCLIP_API_KEY) process.exit(8);
    const request = JSON.parse(readFileSync(process.argv[3], "utf8"));
    appendFileSync(process.argv[2], request.mode + "\\n");
    const run_id = "${runId}";
    if (request.mode === "run") {
      process.stdout.write(JSON.stringify({ ok: true, run_id, status: "running" }));
    } else if (request.run_id === run_id) {
      process.stdout.write(JSON.stringify({
        ok: true, run_id, status: "completed", reply: "PAPERCLIP-DONE\\nSYNTHETIC-OK", under_budget: false,
      }));
    }
  `);
  const issue = {
    id: "synthetic-issue", title: "Synthetic receipt", status: "in_progress", statusVersion: 1,
    assigneeAgentId: "synthetic-agent", companyId: "synthetic-company", executionRunId: "synthetic-run",
  };
  const updates = [];
  const unexpected = [];
  let rejectClosure = true;
  const server = createServer(async (req, res) => {
    const route = "/api/issues/synthetic-issue";
    let payload = [];
    if (req.url === route && req.method === "GET") payload = issue;
    else if (req.url === route && req.method === "PATCH") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      updates.push({ runId: req.headers["x-paperclip-run-id"], ...JSON.parse(Buffer.concat(chunks)) });
      if (rejectClosure) res.statusCode = 503;
      else issue.status = updates.at(-1).status;
    } else if (req.method !== "GET" || !req.url.startsWith(route + "/")) {
      unexpected.push([req.method, req.url]);
      res.statusCode = 404;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const invoke = () => execFileAsync(process.execPath, [vmAdapter, process.execPath, bridge, trace], {
    timeout: 8_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: root,
      USERPROFILE: root,
      PAPERCLIP_ESTOP_FILE: estop,
      PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`,
      PAPERCLIP_REMOTE_RUN_SIDECAR: "http://127.0.0.1:1",
      PAPERCLIP_API_KEY: "synthetic-fixture-token",
      PAPERCLIP_TASK_ID: issue.id,
      PAPERCLIP_AGENT_ID: issue.assigneeAgentId,
      PAPERCLIP_COMPANY_ID: issue.companyId,
      PAPERCLIP_RUN_ID: issue.executionRunId,
      PAPERCLIP_WAKE_REASON: "issue_assigned",
    },
  });

  await writeFile(estop, "synthetic stop");
  await assert.rejects(invoke(), { code: 2 });
  await assert.rejects(readFile(trace), { code: "ENOENT" });
  await rm(estop);

  // A rejected disposition leaves the task open and does not post a wake-generating comment.
  await assert.rejects(invoke(), { code: 1 });
  assert.equal(issue.status, "in_progress");
  rejectClosure = false;
  await invoke();
  await invoke(); // terminal issue is a no-op
  assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["run", "status", "status"]);
  assert.deepEqual(unexpected, []);
  assert.equal(updates.length, 2);
  assert.equal(updates[1].runId, issue.executionRunId);
  assert.equal(issue.status, "done");
  assert.match(updates[1].comment, /SYNTHETIC-OK/);
  assert.match(updates[1].comment, /\[PROOF\] command=hermes-cloud-bridge .*reply_sha256=/);
});
