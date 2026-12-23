import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isInspectionRun, resolveCodexSandbox } from "../codex-sandbox.mjs";
import { resolvePaperclipTaskBrief } from "../paperclip-run-helper.mjs";

// The wrapper's executable paths are fixed Windows paths. Run a scratch copy that points at a fake Codex
// which only reports its arguments and folder, so these tests need neither Windows nor a model.
const ROOT = mkdtempSync(join(tmpdir(), "codex-sandbox-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
const ADAPTERS = join(ROOT, "pc", "adapters");
const FAKE = join(ROOT, "fake-codex.mjs");
const WORK = join(ROOT, "work");
mkdirSync(WORK);
const BIN = join(ROOT, "bin");
mkdirSync(BIN);
writeFileSync(join(BIN, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
cpSync(fileURLToPath(new URL("..", import.meta.url)), ADAPTERS, { recursive: true });
cpSync(fileURLToPath(new URL("../../../vm/services", import.meta.url)), join(ROOT, "vm", "services"), { recursive: true });
writeFileSync(FAKE, "console.log('FAKE ' + JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n");
const WRAPPER = join(ADAPTERS, "run-codex.mjs");
const source = readFileSync(WRAPPER, "utf8");
const patched = source
  .replace(/const NODE_EXE = .*;/, () => `const NODE_EXE = ${JSON.stringify(process.execPath)};`)
  .replace(/const CODEX_JS =\s*".*";/, () => `const CODEX_JS = ${JSON.stringify(FAKE)};`);
assert.ok(patched.includes(JSON.stringify(FAKE)), "scratch wrapper must not launch the real Codex");
writeFileSync(WRAPPER, patched);

function run(args, env = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PAPERCLIP|HERMES)_/.test(k)));
  const child = spawn(process.execPath, [WRAPPER, ...args], {
    cwd: ROOT, env: { ...base, HOME: ROOT, USERPROFILE: ROOT, ...env },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  return new Promise((resolve) => child.on("close", (status) => resolve({ status, stdout, stderr })));
}
const dryRun = async (extra = [], env = {}) => {
  const res = await run(["--dry-run", "--prompt", "synthetic", ...extra], env);
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim());
};
const sandboxOf = (args) => args.flatMap((a, i) => (a === "--sandbox" ? [args[i + 1]] : []));

test("ask, planning and review runs inspect; everything else does work", () => {
  for (const workMode of ["ask", "planning"]) assert.equal(isInspectionRun({ workMode }), true);
  assert.equal(isInspectionRun({ reviewWake: true, workMode: "standard" }), true);
  for (const workMode of [undefined, null, "", "standard", "ASK"]) assert.equal(isInspectionRun({ workMode }), false);
});

test("the default is unchanged; auto gives read-only to inspect and workspace-write to work, approvals never", () => {
  const flags = (mode) => ["-c", 'approval_policy="never"', "--sandbox", mode];
  const auto = { PAPERCLIP_CODEX_SANDBOX: "auto" };
  for (const inspection of [true, false]) {
    const plain = resolveCodexSandbox({ env: {}, inspection });
    assert.deepEqual([plain.flags, plain.sandboxed], [flags("danger-full-access"), false]);
  }
  assert.deepEqual(resolveCodexSandbox({ env: auto, inspection: true }).flags, flags("read-only"));
  assert.deepEqual(resolveCodexSandbox({ env: auto, inspection: false }).flags, flags("workspace-write"));
});

test("authorised overrides still win for both kinds of run", () => {
  for (const inspection of [true, false]) {
    const env = { PAPERCLIP_CODEX_SANDBOX: " danger-full-access " };
    assert.equal(resolveCodexSandbox({ env, inspection }).label, "danger-full-access");
    assert.deepEqual(resolveCodexSandbox({ env: { ...env, PAPERCLIP_CODEX_UNSAFE_BYPASS: "1" }, inspection }).flags,
      ["--dangerously-bypass-approvals-and-sandbox"]);
  }
});

test("wrapper: default, explicit --sandbox, and forwarded --cd/--add-dir", async () => {
  const plain = await dryRun();
  assert.equal(plain.sandbox, "danger-full-access");
  assert.deepEqual(sandboxOf(plain.args), ["danger-full-access"]);
  assert.ok(plain.args.includes('approval_policy="never"'));
  assert.ok(!plain.args.includes("--add-dir") && !plain.args.includes("--cd"));
  assert.deepEqual(sandboxOf((await dryRun(["--sandbox", "read-only"])).args), ["read-only"]);
  const dirs = (await dryRun(["--cd", "/synthetic/work", "--add-dir", "/synthetic/extra"])).args;
  assert.deepEqual(sandboxOf(dirs), ["danger-full-access"]);
  assert.deepEqual(dirs.slice(dirs.indexOf("--cd"), dirs.indexOf("--cd") + 4),
    ["--cd", "/synthetic/work", "--add-dir", "/synthetic/extra"]);
});

test("leased checkout: an existing folder is used; an empty or missing one is never a writable root", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-lease-"));
  const keys = ["PAPERCLIP_WORKSPACE_CWD", "PAPERCLIP_TASK_ID", "PAPERCLIP_ISSUE_ID", "PAPERCLIP_RUN_ID", "PAPERCLIP_WAKE_REASON"];
  const before = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  t.after(() => {
    for (const k of keys) before[k] === undefined ? delete process.env[k] : (process.env[k] = before[k]);
    rmSync(dir, { recursive: true, force: true });
  });
  const cwd = async () => (await resolvePaperclipTaskBrief({ parsedArgs: { promptArg: "synthetic" } })).projectCwd;
  process.env.PAPERCLIP_WORKSPACE_CWD = dir;
  assert.equal(await cwd(), dir);
  for (const empty of ["", "   ", join(dir, "gone")]) {
    process.env.PAPERCLIP_WORKSPACE_CWD = empty;
    assert.equal(await cwd(), undefined);
  }
});

test("a wrapper run picks the sandbox from the task Paperclip returns, in the leased folder", async (t) => {
  let issue;
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(path.endsWith("/issues/issue-1") ? issue : path.includes("/heartbeat-runs/") ? { id: "run-1" } : []));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const env = {
    PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_API_KEY: "synthetic",
    PAPERCLIP_COMPANY_ID: "company-1", PAPERCLIP_AGENT_ID: "agent-1", PAPERCLIP_RUN_ID: "run-1",
    PAPERCLIP_ISSUE_ID: "issue-1", PAPERCLIP_WORKSPACE_CWD: WORK,
  };
  const base = { id: "issue-1", identifier: "TEST-1", title: "Synthetic", description: "Synthetic", companyId: "company-1",
    assigneeAgentId: "agent-1", executionRunId: "run-1", checkoutRunId: "run-1", status: "in_progress" };
  const review = { ...base, status: "in_review", executionState: { status: "pending", currentStageType: "review",
    currentParticipant: { type: "agent", agentId: "agent-1" }, returnAssignee: { agentId: "agent-2" } } };
  const cases = [
    ["issue_assigned", { ...base, workMode: "standard" }, "workspace-write"],
    ["issue_assigned", { ...base, workMode: "ask" }, "read-only"],
    ["issue_assigned", { ...base, workMode: "planning" }, "read-only"],
    ["execution_review_requested", review, "read-only"],
  ];
  const jobs = join(ROOT, "jobs-root");
  const runs = [...cases.map((c) => [...c, "auto"]), ["issue_assigned", { ...base, workMode: "standard" }, "danger-full-access", ""]];
  for (const [wake, task, expected, setting] of runs) {
    issue = task;
    const res = await run([], { ...env, PAPERCLIP_WAKE_REASON: wake, PAPERCLIP_CODEX_SANDBOX: setting, PAPERCLIP_CODEX_JOBS_ROOT: jobs,
      PATH: `${BIN}:${process.env.PATH}` });
    const line = res.stdout.split("\n").find((l) => l.startsWith("FAKE "));
    assert.ok(line, `${expected}: no fake Codex output\n${res.stdout}\n${res.stderr}`);
    const seen = JSON.parse(line.slice(5));
    assert.deepEqual(sandboxOf(seen.args), [expected]);
    assert.equal(seen.args.some((a) => a.startsWith("mcp_servers.github_job.")), setting === "auto");
    assert.equal(realpathSync(seen.cwd), realpathSync(WORK));
  }
});
