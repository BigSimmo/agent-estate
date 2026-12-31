// JOSA-306 follow-up, end to end on Linux: run-hermes-cloud.mjs -> dispatch-cloud.mjs -> a fake `ssh`, with a fake
// tailnet /health and (for issue runs) a fake Paperclip API. Nothing leaves this process's loopback. Linux only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assignmentTextDigest } from "../../../pc/adapters/paperclip-run-helper.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ADAPTER = join(here, "../../../pc/adapters/run-hermes-cloud.mjs");
const DISPATCH = join(here, "../adapters/dispatch-cloud.mjs");
const RUN_ID = "run_" + "e".repeat(32);
const linuxOnly = { skip: process.platform === "win32" ? "Linux-only path" : false };

const COMPANY_ID = "9ce3e1b6-321c-44a2-9d62-f9a2956dbf01";
const AGENT_ID = "c0ae8356-0fcb-4a9e-b0ee-261aac71383c";
const PC_RUN_ID = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
const ISSUE_ID = "59101d22-0b7c-4ad1-9b0e-506fe62515d6";
const TITLE = "Summarise the open pull requests";
const DESCRIPTION = "Summarise the open pull requests for the estate repo.";
const PLAN_ID = `PAPERCLIP-${ISSUE_ID}-7`;

// The fake ssh answers by request mode: it saves each stdin payload, then runs the shell snippet for that mode.
function fakeSsh(dir, { health = `echo '{"ok":true,"status":"ok"}'`, run, status = "exit 255" }) {
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, [
    "#!/bin/sh",
    'case "$*" in *paperclip-evidence*) exit 0;; esac',
    `IN=$(mktemp ${join(dir, "req.XXXXXX")})`,
    'cat > "$IN"',
    `cat "$IN" >> ${join(dir, "ssh.all")}; echo >> ${join(dir, "ssh.all")}`,
    `if grep -q '"mode":"health"' "$IN"; then ${health}`,
    `elif grep -q '"mode":"status"' "$IN"; then ${status}`,
    `else cp "$IN" ${join(dir, "run.json")}; ${run}`,
    "fi",
    "",
  ].join("\n"));
  chmodSync(ssh, 0o755);
  return ssh;
}

async function withFixture(ssh, fn) {
  const dir = mkdtempSync(join(tmpdir(), "hermes-recovery-e2e-"));
  writeFileSync(join(dir, "caller-identity.json"), JSON.stringify({ "paperclip-cloud-e2e": { secret_hex: "cd".repeat(32), allowed_senders: ["paperclip"], active: true } }));
  const health = http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end('{"ok":true,"status":"ok"}'); });
  await new Promise((r) => health.listen(0, "127.0.0.1", r));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    PAPERCLIP_DISPATCH_CLOUD_SCRIPT: DISPATCH,
    PAPERCLIP_BRIDGE_TELEMETRY_LOG: join(dir, "telemetry.jsonl"),
    PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1",
    HERMES_FREEZE_DIR: join(dir, "control"),
    HERMES_CALLER_KEY_FILE: join(dir, "caller-identity.json"),
    HERMES_CLOUD_HEALTH_URL: `http://127.0.0.1:${health.address().port}`,
    HERMES_CLOUD_SSH_EXE: fakeSsh(dir, ssh),
    HERMES_CLOUD_SSH_HOST: "hermes-cloud-test",
    HERMES_CLOUD_SSH_KEY_FILE: join(dir, "vm-only.key"),
  };
  try {
    await fn({ dir, env });
  } finally {
    health.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// A fake Paperclip API for one issue owned by this run. `onPatch` answers the status change.
async function withPaperclip(comments, onPatch, fn, { blockDuringPreflight = false } = {}) {
  const requests = [];
  const issue = {
    id: ISSUE_ID, identifier: "JOSA-999", companyId: COMPANY_ID, assigneeAgentId: AGENT_ID, status: "in_progress",
    statusVersion: 7, executionRunId: PC_RUN_ID, checkoutRunId: PC_RUN_ID, title: TITLE,
    description: DESCRIPTION,
    startedAt: "2026-12-16T00:00:00.000Z", executionLockedAt: "2026-12-16T00:00:00.000Z",
    // This branch checks blockers and reads the issue back after a done, so the fixture carries both.
    assigneeUserId: null, blockedBy: [],
  };
  let snapshot = issue;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });
      const path = req.url.split("?")[0];
      let reply = { status: 404, body: { error: "unexpected" } };
      if (path === "/api/agents/me") {
        if (blockDuringPreflight && snapshot === issue &&
            requests.some((request) => request.method === "GET" && request.url === `/api/issues/${ISSUE_ID}`)) {
          snapshot = { ...issue, status: "blocked", statusVersion: issue.statusVersion + 1 };
        }
        reply = { body: { status: "running" } };
      }
      else if (req.method === "GET" && path === `/api/issues/${ISSUE_ID}`) reply = { body: snapshot };
      else if (req.method === "GET" && path === `/api/issues/${ISSUE_ID}/comments`) reply = { body: comments };
      // children: this branch checks child issues before a done (no children here).
      else if (req.method === "GET" && (/\/(?:interactions|approvals)$/.test(path) ||
        (path === `/api/companies/${COMPANY_ID}/issues` && req.url.includes(`parentIds=${ISSUE_ID}&`)))) reply = { body: [] };
      else if (req.method === "PATCH" && path === `/api/issues/${ISSUE_ID}`) {
        reply = onPatch(body);
        if ((reply.status ?? 200) < 300 && body?.status) {
          snapshot = { ...snapshot, status: body.status, statusVersion: snapshot.statusVersion + 1,
            ...(body.status === "done" ? { executionRunId: null, checkoutRunId: null, executionLockedAt: null } : {}) };
        }
      }
      else if (req.method === "POST" && path === `/api/issues/${ISSUE_ID}/comments`) reply = { body: { id: "c-new" } };
      res.statusCode = reply.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(reply.body ?? null));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = {
    PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`,
    PAPERCLIP_API_KEY: "mock-test-key",
    PAPERCLIP_COMPANY_ID: COMPANY_ID,
    PAPERCLIP_AGENT_ID: AGENT_ID,
    PAPERCLIP_RUN_ID: PC_RUN_ID,
    PAPERCLIP_TASK_ID: ISSUE_ID,
    PAPERCLIP_WAKE_REASON: "issue_commented",
  };
  try {
    await fn({ env, requests });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const run = (env, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [ADAPTER, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("adapter timed out after 90s")); }, 90_000);
  child.on("error", (err) => { clearTimeout(timer); reject(err); });
  child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});

const completedJson = `'{"ok":true,"status":"completed","run_id":"${RUN_ID}","reply":"E2E reply"}'`;
const sends = (dir) => (existsSync(join(dir, "ssh.all")) ? readFileSync(join(dir, "ssh.all"), "utf8") : "")
  .split("\n").filter(Boolean).map((line) => JSON.parse(line).mode);

test("a wake blocked during preflight does not launch Hermes", linuxOnly, async () => {
  await withFixture({ run: `echo ${completedJson}` }, async ({ env, dir }) => {
    await withPaperclip([], () => ({ status: 500, body: { error: "unexpected write" } }), async ({ env: pc, requests }) => {
      const res = await run({ ...env, ...pc }, []);
      assert.match(res.stderr, /no longer owns the current issue state/);
      assert.equal(sends(dir).includes("run"), false);
      assert.equal(requests.some((request) => request.method === "PATCH"), false);
    }, { blockDuringPreflight: true });
  });
});

test("a verified receipt counts even when the launcher exits non-zero and status reads fail", linuxOnly, async () => {
  // Hermes completed the run, then ssh closed with an error; the later status reads cannot reach the VM.
  await withFixture({ run: `echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'; echo ${completedJson}; exit 1` }, async ({ env, dir }) => {
    const res = await run(env, ["--prompt", "Summarise the open pull requests for the estate repo."]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    // On this branch a plain reply is a diagnostic receipt (JOSA-543), and the adapter never writes a proof line of
    // its own: only a scoped proof line in the reply itself can complete an issue.
    assert.match(res.stdout, /Cloud run run_e{32} returned a diagnostic receipt \(not task completion\) via ssh-api-8642 for plan [A-Za-z0-9-]+:/);
    assert.match(res.stdout, /E2E reply/);
    assert.doesNotMatch(res.stdout, /\[PROOF\]/);
    assert.equal(sends(dir).filter((m) => m === "run").length, 1, "sent once");
  });
});

test("after a slow preflight the dispatch wait shrinks to leave room for a status check", linuxOnly, async () => {
  await withFixture({
    health: `sleep 6; echo '{"ok":true,"status":"ok"}'`,
    run: `echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'; echo ${completedJson}`,
  }, async ({ env, dir }) => {
    const res = await run(env, ["--prompt", "Summarise the open pull requests for the estate repo."]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const sent = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
    // 505 s budget - 6 s already spent - 80 s kept for the status check and report.
    assert.ok(sent.timeout_sec <= 419, `timeout_sec ${sent.timeout_sec} leaves no room for a status check`);
    assert.ok(sent.timeout_sec >= 400, `timeout_sec ${sent.timeout_sec}`);
  });
});

// The Cloud reply carries its own scoped proof line, which this branch's evidence gate requires before done.
const PROOF = "[PROOF] command=node --test fixture.mjs exit_code=0 scope=assignment";
const SENT = `[hermes-cloud-assignment] sha256=${assignmentTextDigest({ title: TITLE, description: DESCRIPTION })}\n`;
const ownResult = (runId, plan, sent = SENT) => ({
  id: "c-1", authorAgentId: AGENT_ID, createdAt: "2026-12-16T00:05:00.000Z",
  body: `[hermes-cloud] Cloud run ${runId} returned work evidence via ssh-api-8642 for plan ${plan}:\n${sent}E2E reply\n${PROOF}`,
});
const conflict = `echo '{"ok":false,"http":409,"error":"idempotency key reused with a different request"}'; exit 1`;
const provedJson = `'${JSON.stringify({ ok: true, status: "completed", run_id: RUN_ID, plan_id: PLAN_ID, reply: `Status: done\nE2E reply\n${PROOF}` }).replace(/\n/g, "\\n")}'`;
const statusOf = `if grep -q '${RUN_ID}' "$IN"; then printf '%s\\n' ${provedJson}; else exit 255; fi`;

test("HTTP 409 for an admitted plan reads that plan's run and records it, without sending again", linuxOnly, async () => {
  await withFixture({ run: conflict, status: statusOf }, async ({ env, dir }) => {
    await withPaperclip([ownResult(RUN_ID, PLAN_ID)], () => ({ body: { ok: true } }), async ({ env: pc, requests }) => {
      const res = await run({ ...env, ...pc }, []);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const patches = requests.filter((r) => r.method === "PATCH");
      assert.equal(patches.length, 1, JSON.stringify(patches));
      assert.equal(patches[0].body.status, "done");
      assert.match(patches[0].body.comment, new RegExp(`Cloud run ${RUN_ID} returned work evidence via ssh-api-8642 for plan ${PLAN_ID}:`));
      assert.match(patches[0].body.comment, /\[PROOF\] command=node --test fixture\.mjs exit_code=0 scope=assignment/);
      assert.deepEqual(sends(dir).filter((m) => m !== "health"), ["run", "status"], "one refused send, then one read");
    });
  });
});

test("HTTP 409 for a run whose note does not record the assignment text is collected but never closes the task", linuxOnly, async () => {
  await withFixture({ run: conflict, status: statusOf }, async ({ env, dir }) => {
    await withPaperclip([ownResult(RUN_ID, PLAN_ID, "")], () => ({ body: { ok: true } }), async ({ env: pc, requests }) => {
      const res = await run({ ...env, ...pc }, []);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const patches = requests.filter((r) => r.method === "PATCH");
      assert.deepEqual(patches.map((r) => r.body.status), ["blocked"]);
      assert.match(patches[0].body.unblockDescriptor.action, /an unknown version of this assignment/);
      assert.doesNotMatch(patches[0].body.comment, /\[PROOF\]/);
      assert.deepEqual(sends(dir).filter((m) => m !== "health"), ["run", "status"]);
    });
  });
});

test("HTTP 409 stays blocked when no own comment names a run for this plan", linuxOnly, async () => {
  await withFixture({ run: conflict, status: statusOf }, async ({ env, dir }) => {
    await withPaperclip([ownResult(RUN_ID, `PAPERCLIP-${ISSUE_ID}-6`)], () => ({ body: { ok: true } }), async ({ env: pc, requests }) => {
      const res = await run({ ...env, ...pc }, []);
      // On this branch a refused send is a failed transport: the issue is marked blocked and the wrapper exits 1,
      // keeping its dispatch reservation for reconciliation.
      assert.equal(res.status, 1, res.stdout + res.stderr);
      const patches = requests.filter((r) => r.method === "PATCH");
      assert.equal(patches.length, 1);
      assert.equal(patches[0].body.status, "blocked");
      assert.match(patches[0].body.comment, /HTTP 409/);
      assert.deepEqual(sends(dir).filter((m) => m !== "health"), ["run"], "no status read of another plan's run");
    });
  });
});

test("a recovered run whose status change fails posts no wake-generating comment", linuxOnly, async () => {
  await withFixture({ run: conflict, status: statusOf }, async ({ env }) => {
    await withPaperclip([ownResult(RUN_ID, PLAN_ID)], () => ({ status: 500, body: { error: "db busy" } }), async ({ env: pc, requests }) => {
      await run({ ...env, ...pc }, []);
      assert.ok(requests.some((r) => r.method === "PATCH" && r.body?.status === "done"), "done was attempted");
      assert.equal(requests.some((r) => r.method === "POST" && r.url.startsWith(`/api/issues/${ISSUE_ID}/comments`)), false);
    });
  });
});
