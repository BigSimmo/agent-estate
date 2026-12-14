// End to end on Linux: the shared run-hermes-cloud.mjs adapter -> dispatch-cloud.mjs -> a fake `ssh` and a fake
// tailnet /health. Proves the VM path works with the unmodified PC adapter file. Linux only (the PC path is covered by
// pc/adapters/tests); skipped on Windows.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

async function withFixture(fakeSshBody, fn) {
  const dir = mkdtempSync(join(tmpdir(), "adapter-e2e-"));
  const sshLog = join(dir, "ssh.log");
  const ssh = join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh\necho "$@" >> ${sshLog}\ncat > ${join(dir, "ssh.stdin")}\ncat ${join(dir, "ssh.stdin")} >> ${join(dir, "ssh.all")}\necho >> ${join(dir, "ssh.all")}\n${fakeSshBody}\n`);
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
  const child = spawn(process.execPath, [ADAPTER, "--prompt", prompt], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = ""; let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("adapter timed out after 60s")); }, 60_000);
  child.on("error", (err) => { clearTimeout(timer); reject(err); });
  child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});

test("adapter + Linux dispatcher: a clean brief reaches Hermes Cloud over ssh and the reply comes back", linuxOnly, async () => {
  await withFixture(`echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'\necho '{"ok":true,"status":"completed","run_id":"${RUN_ID}","reply":"E2E reply"}'`, async ({ env, dir, sshLog }) => {
    const res = await run(env, "Summarise the open pull requests for the estate repo.");
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Cloud run run_f{32} returned a result via ssh-api-8642/);
    const sent = JSON.parse(readFileSync(join(dir, "ssh.stdin"), "utf8"));
    assert.equal(sent.mode, "run");
    assert.equal(sent.sender, "paperclip");
    assert.equal(sent.caller_identity.key_id, "paperclip-cloud-e2e");
    assert.match(sent.message, /Summarise the open pull requests/);
    const sshArgs = readFileSync(sshLog, "utf8");
    assert.match(sshArgs, /-i .*vm-only\.key/);
    assert.match(sshArgs, /IdentitiesOnly=yes/);
    assert.match(sshArgs, /\/opt\/data\/bin\/api-run/);
    assert.match(readFileSync(join(dir, "telemetry.jsonl"), "utf8"), /"outcome":"completed"/);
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
  await withFixture(`echo 'RUN_ACCEPTED:{"run_id":"${RUN_ID}","session_id":"s1"}'\nexit 255`, async ({ env }) => {
    const res = await run(env, "Summarise the open pull requests for the estate repo.");
    assert.notEqual(res.status, 0);
    assert.match(res.stdout + res.stderr, /still running|did not return a verified result|post_admission/i);
  });
});
