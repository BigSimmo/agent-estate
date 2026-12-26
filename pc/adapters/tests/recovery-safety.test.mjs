import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const here = name => fileURLToPath(new URL("../" + name, import.meta.url));

test("a skipped repair and refused reports preserve evidence without additional posts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const issue = { id: "issue", companyId: "company", status: "in_progress", assigneeAgentId: "agent",
    executionRunId: "run", checkoutRunId: "run", startedAt: "2026-12-10T00:00:00Z", statusVersion: 1,
    title: "Synthetic task", description: "Synthetic task" };
  const writes = [];
  let refusal = 403;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let result = [];
    if (req.method !== "GET") {
      writes.push([req.method, JSON.parse(raw)]);
      res.statusCode = refusal;
    } else if (req.url.includes("/comments?")) result = [{ id: "note", authorUserId: "person", body: "Please wait", createdAt: "2026-12-10T01:00:00Z" }];
    else if (req.url === "/api/agents/me") result = { status: "running" };
    else if (req.url === "/api/issues/issue") result = issue;
    else if (req.url === "/api/heartbeat-runs/run") result = {
      contextSnapshot: { issueId: issue.id, wakeReason: "issue_disposition_repair", retryOfRunId: "prior" },
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const log = join(dir, "telemetry.jsonl");
  const env = {
    HOME: dir, USERPROFILE: dir, PAPERCLIP_BRIDGE_TELEMETRY_LOG: log, HERMES_FREEZE_DIR: dir,
    PAPERCLIP_API_KEY: "fixture", PAPERCLIP_API_URL: "http://127.0.0.1:" + server.address().port,
    PAPERCLIP_RUN_ID: "run", PAPERCLIP_AGENT_ID: "agent", PAPERCLIP_COMPANY_ID: "company",
    PAPERCLIP_TASK_ID: issue.id, PAPERCLIP_WAKE_REASON: "issue_disposition_repair",
    PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1",
  };
  const invoke = async source => run(process.execPath, ["--input-type=module", "-e",
    'import { resolvePaperclipTaskBrief, reportRunResult } from "./paperclip-run-helper.mjs";' + source],
    { env, cwd: fileURLToPath(new URL("../", import.meta.url)) });
  const skipped = await invoke('console.log(JSON.stringify(await resolvePaperclipTaskBrief({ parsedArgs: {} })))');
  const brief = JSON.parse(skipped.stdout);
  assert.equal(brief.repairSkipped, true);
  assert.equal(brief.dispositionRecorded, true);
  assert.deepEqual(writes, []);
  assert.equal(JSON.parse(readFileSync(log, "utf8")).outcome, "repair_no_receipt");

  for (const code of [403, 409]) {
    refusal = code;
    await invoke(`await reportRunResult(${JSON.stringify(issue)}, "Synthetic output ${code}", "blocked")`);
  }
  assert.deepEqual(writes.map(([method]) => method), ["PATCH", "PATCH"]);
  const folder = join(dir, ".paperclip", "refused-results");
  const files = readdirSync(folder);
  assert.equal(files.length, 1);
  const record = join(folder, files[0]);
  assert.equal(JSON.parse(readFileSync(record, "utf8")).comment, "Synthetic output 403");
  if (process.platform !== "win32") assert.equal(statSync(record).mode & 0o077, 0);

  if (process.platform !== "win32") {
    refusal = 200;
    const callLog = join(dir, "dispatch-calls.log");
    const fakeDispatch = join(dir, "fake-dispatch.mjs");
    writeFileSync(fakeDispatch, `
      import { appendFileSync, readFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("-Health")) {
        appendFileSync(${JSON.stringify(callLog)}, "health\\n");
        if (readFileSync(${JSON.stringify(callLog)}, "utf8").trim().split("\\n").length === 2) {
          console.log(JSON.stringify({ ok: true }));
          process.exit(0);
        }
        process.stdout.write(JSON.stringify({ ok: false, error: "transient preflight blip" }) + "\\n");
        process.exit(1);
      }
      appendFileSync(${JSON.stringify(callLog)}, "dispatch\\n");
      const planId = args[args.indexOf("-PlanId") + 1];
      process.stdout.write(JSON.stringify({
        ok: true,
        status: "completed",
        run_id: "run_" + "a".repeat(32),
        plan_id: planId,
        reply: "Synthetic cloud diagnostic after preflight blip",
      }) + "\\n");
    `);
    const res = await run(process.execPath, [here("run-hermes-cloud.mjs")], { env: {
      ...env, PAPERCLIP_WAKE_REASON: "issue_assigned", PAPERCLIP_DISPATCH_CLOUD_SCRIPT: fakeDispatch,
    } });
    assert.deepEqual(readFileSync(callLog, "utf8").trim().split("\n"), ["health", "health", "dispatch"]);
    assert.doesNotMatch(res.stdout, /No dispatch attempted/i);
    assert.equal(writes.length, 4);
    assert.match(writes[2][1].body, /was not delivered/);
    assert.equal(writes[2][0], "POST");
    assert.equal(writes[3][0], "PATCH");
    assert.equal(writes[3][1].status, "blocked");
    assert.match(writes[3][1].comment, /Synthetic cloud diagnostic after preflight blip/);
  }
});

test("inbox fallback requires enough time for both the wait and reporting", async () => {
  const { inboxFallbackBudget } = await import("../run-hermes-cloud.mjs");
  assert.equal(inboxFallbackBudget(119999), 0);
  assert.equal(inboxFallbackBudget(120000), 90000);
  assert.equal(inboxFallbackBudget(600000), 445000);
});
