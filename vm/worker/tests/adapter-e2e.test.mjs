// End to end on Linux: the shared run-hermes-cloud.mjs adapter -> dispatch-cloud.mjs -> a fake `ssh` and a fake
// tailnet /health. Proves the VM path works with the unmodified PC adapter file. Linux only (the PC path is covered by
// pc/adapters/tests); skipped on Windows.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ADAPTER = join(here, "../../../pc/adapters/run-hermes-cloud.mjs");
const DISPATCH = join(here, "../adapters/dispatch-cloud.mjs");
const RUN_ID = "run_" + "f".repeat(32);
const linuxOnly = { skip: process.platform === "win32" ? "Linux-only path" : false };

async function withFixture(fakeSshBody, fn, evidence = "") {
  const dir = mkdtempSync(join(tmpdir(), "adapter-e2e-"));
  const sshLog = join(dir, "ssh.log");
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh\ncase "$*" in *paperclip-evidence*) printf '%s\\n' '${evidence}'; exit 0;; esac\necho "$@" >> ${sshLog}\ncat > ${join(dir, "ssh.stdin")}\ncat ${join(dir, "ssh.stdin")} >> ${join(dir, "ssh.all")}\necho >> ${join(dir, "ssh.all")}\n${fakeSshBody}\n`);
  chmodSync(ssh, 0o755);
  writeFileSync(join(dir, "caller-identity.json"), JSON.stringify({ "paperclip-cloud-e2e": { secret_hex: "cd".repeat(32), allowed_senders: ["paperclip"], active: true } }));
  const health = http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end('{"ok":true,"status":"ok"}'); });
  await new Promise((r) => health.listen(0, "127.0.0.1", r));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    PAPERCLIP_DISPATCH_CLOUD_SCRIPT: DISPATCH,
    PAPERCLIP_BRIDGE_TELEMETRY_LOG: join(dir, "telemetry.jsonl"),
    HERMES_FREEZE_DIR: join(dir, "control"),
    HERMES_CALLER_KEY_FILE: join(dir, "caller-identity.json"),
    HERMES_CLOUD_HEALTH_URL: `http://127.0.0.1:${health.address().port}`,
    HERMES_CLOUD_SSH_EXE: ssh,
    HERMES_CLOUD_SSH_HOST: "hermes-cloud-test",
    HERMES_CLOUD_SSH_KEY_FILE: join(dir, "vm-only.key"),
  };
  try {
    await fn({ dir, env, sshLog });
  } finally {
    health.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// Async on purpose: the fake tailnet /health server lives in this process's event loop, so a blocking spawnSync would
// starve it and the child's health probe would time out.
const run = (env, prompt) => new Promise((resolve, reject) => {
  // A null prompt leaves the brief to the Paperclip issue named in the environment.
  const args = prompt == null ? [ADAPTER] : [ADAPTER, "--prompt", prompt];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("adapter timed out after 60s")); }, 60_000);
  child.on("error", (err) => { clearTimeout(timer); reject(err); });
  child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});

// A plain Hermes reply is only a diagnostic receipt (JOSA-543): it reaches the caller but never counts as completion.
test("adapter + Linux dispatcher: a clean brief reaches Hermes Cloud over ssh and the reply comes back as a diagnostic receipt", linuxOnly, async () => {
  await withFixture(`echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'\necho '{"ok":true,"status":"completed","run_id":"${RUN_ID}","reply":"E2E reply"}'`, async ({ env, dir, sshLog }) => {
    const res = await run(env, "Summarise the open pull requests for the estate repo.");
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Cloud run run_f{32} returned a diagnostic receipt \(not task completion\) via ssh-api-8642 for plan [A-Za-z0-9-]+:\nE2E reply/);
    assert.doesNotMatch(res.stdout, /returned (?:a result|work evidence)/);
    const sent = JSON.parse(readFileSync(join(dir, "ssh.stdin"), "utf8"));
    assert.equal(sent.mode, "run");
    assert.equal(sent.sender, "paperclip");
    assert.equal(sent.caller_identity.key_id, "paperclip-cloud-e2e");
    assert.match(sent.message, /Summarise the open pull requests/);
    const sshArgs = readFileSync(sshLog, "utf8");
    assert.match(sshArgs, /-i .*vm-only\.key/);
    assert.match(sshArgs, /IdentitiesOnly=yes/);
    assert.match(sshArgs, /\/opt\/data\/bin\/api-run/);
    assert.match(readFileSync(join(dir, "telemetry.jsonl"), "utf8"), /"outcome":"result_received"/);
  });
});

// Issue-bound runs against a loopback Paperclip API: only a reply carrying assignment-scoped proof closes the issue.
const ISSUE = {
  id: "fixture", identifier: "TEST-1", companyId: "company", title: "Summarise the open pull requests",
  description: "Summarise the open pull requests for the estate repo.", assigneeAgentId: "agent", assigneeUserId: null,
  status: "in_progress", statusVersion: 7, executionRunId: "run", checkoutRunId: "run",
  executionLockedAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:00Z", blockedBy: [],
};

async function withPaperclip(fn, { persistComments = false } = {}) {
  const comments = [];
  let snapshot = ISSUE;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ method: req.method, url: req.url, body });
    res.setHeader("content-type", "application/json");
    let response = [];
    if (req.url === "/api/agents/me") response = { status: "running" };
    else if (req.url === "/api/issues/fixture") {
      if (req.method === "PATCH" && body?.status) {
        snapshot = { ...snapshot, status: body.status, statusVersion: snapshot.statusVersion + 1,
          ...(body.status === "done" ? { executionRunId: null, checkoutRunId: null, executionLockedAt: null } : {}) };
      }
      response = snapshot;
    } else if (persistComments && req.url.startsWith("/api/issues/fixture/comments")) {
      if (req.method === "POST") {
        res.statusCode = 201;
        comments.unshift({ id: String(comments.length + 1), authorAgentId: "agent", body: body.body });
      }
      response = req.method === "POST" ? comments[0] : comments;
    } else if (/^\/api\/heartbeat-runs\//.test(req.url)) {
      response = { contextSnapshot: { issueId: ISSUE.id } };
    } else if (req.method === "POST") {
      res.statusCode = 201;
      response = { id: "comment" };
    }
    res.end(JSON.stringify(response));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn({
      env: {
        PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_API_KEY: "synthetic",
        PAPERCLIP_AGENT_ID: "agent", PAPERCLIP_COMPANY_ID: "company", PAPERCLIP_RUN_ID: "run",
        PAPERCLIP_TASK_ID: ISSUE.id, PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1",
      },
      requests,
      final: () => snapshot,
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

// printf, not echo: /bin/sh's echo would turn the JSON's \n escapes into real line breaks.
const replyFixture = (reply) =>
  `echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'\nprintf '%s\\n' '${JSON.stringify({ ok: true, status: "completed", run_id: RUN_ID, reply })}'`;
const doneWrites = (requests) => requests.filter(({ method, body }) => method !== "GET" && body?.status === "done");

test("adapter + Linux dispatcher: a plain Hermes reply on an issue is a diagnostic receipt and does not complete it", linuxOnly, async () => {
  for (const reply of [
    "Looked at the pull requests. Nothing else to report.",
    // Older unscoped proof is intentionally insufficient for automatic completion.
    "Summary written.\n[PROOF] command=node --test fixture.mjs exit_code=0",
  ]) {
    await withFixture(replyFixture(reply), async ({ env }) => {
      await withPaperclip(async ({ env: paperclip, requests, final }) => {
        const res = await run({ ...env, ...paperclip }, null);
        assert.equal(res.status, 0, res.stderr);
        assert.deepEqual(doneWrites(requests), [], `a reply without assignment-scoped proof must not close the issue: ${reply}`);
        assert.notEqual(final().status, "done");
        const reported = requests.filter(({ method }) => method !== "GET").map(({ body }) => JSON.stringify(body)).join("\n");
        assert.match(reported, /returned a diagnostic receipt \(not task completion\) via ssh-api-8642/);
        assert.doesNotMatch(reported, /\[PROOF\]/, "an unscoped proof line is not passed on as proof");
      });
    });
  }
});

test("adapter + Linux dispatcher: a reply with assignment-scoped proof completes the issue", linuxOnly, async () => {
  const proof = "[PROOF] command=node --test fixture.mjs exit_code=0 scope=assignment";
  await withFixture(replyFixture(`Summary written.\n${proof}`), async ({ env }) => {
    await withPaperclip(async ({ env: paperclip, requests, final }) => {
      const res = await run({ ...env, ...paperclip }, null);
      assert.equal(res.status, 0, res.stderr);
      const done = doneWrites(requests);
      assert.equal(done.length, 1, JSON.stringify(requests.filter(({ method }) => method !== "GET")));
      assert.match(JSON.stringify(done[0].body), /returned work evidence via ssh-api-8642/);
      assert.ok(JSON.stringify(done[0].body).includes(proof));
      assert.equal(final().status, "done");
    });
  });
});

test("adapter + Linux dispatcher: the dispatch guard refusal is reported and nothing is sent", linuxOnly, async () => {
  await withFixture(`echo '{"ok":true,"status":"completed","run_id":"${RUN_ID}","reply":"must not happen"}'`, async ({ env, dir }) => {
    const res = await run(env, "Please check the UMRN for this patient and report back.");
    assert.equal(res.status, 2);
    assert.match(res.stderr, /PC dispatch guard refused the brief: patient_umrn/);
    // The health preflight may legitimately reach ssh; the refused run and its brief must not.
    let all = "";
    try { all = readFileSync(join(dir, "ssh.all"), "utf8"); } catch { /* no ssh call at all is fine */ }
    for (const line of all.split("\n").filter(Boolean)) {
      assert.equal(JSON.parse(line).mode, "health", "only health probes may reach ssh");
    }
    assert.doesNotMatch(all, /UMRN|patient|"mode":"run"|must not happen/i, "no run payload or brief was sent");
  });
});

test("adapter + Linux dispatcher: an ESTOP marker refuses before any network call", linuxOnly, async () => {
  await withFixture(`echo '{"ok":true}'`, async ({ env, dir }) => {
    const control = join(dir, "control");
    spawnSync("mkdir", ["-p", control]);
    writeFileSync(join(control, "ESTOP"), '{"reason":"test"}');
    const res = await run(env, "Summarise the open pull requests for the estate repo.");
    assert.notEqual(res.status, 0);
    assert.match(res.stderr + res.stdout, /route guard \(estop_freeze_active\)|estop/i);
    assert.throws(() => readFileSync(join(dir, "ssh.stdin"), "utf8"), /ENOENT/);
  });
});

test("adapter + Linux dispatcher: a run still going when ssh drops is reported as still running, never re-sent", linuxOnly, async () => {
  await withFixture(`if grep -q '"mode":"health"' "$(dirname "$0")/ssh.stdin"; then echo '{"ok":true,"status":"ok"}'; exit 0; fi
echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'\nexit 255`, async ({ env }) => {
    const res = await run(env, "Summarise the open pull requests for the estate repo.");
    assert.notEqual(res.status, 0);
    assert.match(res.stdout + res.stderr, /still running|did not return a verified result|post_admission/i);
  });
});

test("adapter reports Hermes evidence once and sends no execution on repeated wakes", linuxOnly, async () => {
  const evidence = "PAPERCLIP_EVIDENCE_V1 " + Buffer.from("issueVersion: 7\nThree synthetic checks passed.").toString("base64");
  await withFixture("exit 255", async ({ env: transport, sshLog }) => {
    await withPaperclip(async ({ env, requests, final }) => {
      for (let wake = 0; wake < 2; wake += 1) {
        const result = await run({ ...transport, ...env }, "");
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /own recorded evidence is on the task/);
      }
      const writes = requests.filter(({ method }) => method !== "GET");
      assert.equal(writes.length, 1, JSON.stringify(writes));
      assert.equal(writes[0].method, "POST");
      assert.match(writes[0].body.body, /Hermes Cloud’s own recorded evidence/);
      assert.match(writes[0].body.body, /Three synthetic checks passed/);
      assert.equal(final().status, "in_progress");
      assert.equal(existsSync(sshLog), false, "no dispatch or health preflight reached the transport");
    }, { persistComments: true });
  }, evidence);
});
