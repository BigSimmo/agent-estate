import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { claudeQuotaNotice } from "../claude-quota.mjs";
import {
  PAUSE_MARKER, allowanceEnabled, allowanceLimit, allowanceWait, blockedUntil, endsPaused, parseRateLimit,
  readAllowance, runHook, watchAllowance,
} from "../claude-allowance.mjs";

const NOW = Date.parse("2026-12-24T01:00:00.000Z");
const RESET = Date.parse("2026-12-24T03:20:30.000Z");
const WAIT = "2026-12-24T03:21:00.000Z";
const windows = (utilization, resetsAtMs = RESET) => [{ name: "five_hour", utilization, resetsAtMs }];
const event = (info) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info });

function tempEnv(t, extra = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "allowance-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { PAPERCLIP_CLAUDE_ALLOWANCE: "on", PAPERCLIP_CLAUDE_ALLOWANCE_CACHE: path.join(dir, "cache.json"), ...extra };
}

test("0.89 starts, 0.90 waits until the rounded-up reset, no reading starts", async (t) => {
  for (const [utilization, expected] of [[0.89, null], [0.9, WAIT], [1, WAIT]]) {
    const probe = async () => windows(utilization);
    assert.equal(await allowanceWait({ env: tempEnv(t), nowMs: NOW, probe }), expected);
  }
  for (const probe of [async () => null, async () => { throw new Error("no"); }]) {
    assert.equal(await allowanceWait({ env: tempEnv(t), nowMs: NOW, probe }), null);
  }
});

test("off by default and never probes", async () => {
  const probe = async () => assert.fail("probed while off");
  for (const env of [{}, { PAPERCLIP_CLAUDE_ALLOWANCE: "report" }]) {
    assert.equal(allowanceEnabled(env), false);
    assert.equal(await allowanceWait({ env, probe }), null);
    const args = ["--session-id", "x"];
    assert.equal(watchAllowance({ args, env, probe }).args, args);
  }
});

test("the later reset wins; past, far-off and under-limit resets are ignored", () => {
  const week = Date.parse("2026-12-27T00:00:00.000Z");
  const both = [...windows(0.95), { name: "seven_day", utilization: 0.92, resetsAtMs: week }];
  assert.equal(blockedUntil(both, NOW), "2026-12-27T00:00:00.000Z");
  assert.equal(blockedUntil([...windows(0.95), { ...both[1], utilization: 0.2 }], NOW), WAIT);
  assert.equal(blockedUntil(windows(0.99, NOW - 1), NOW), null);
  assert.equal(blockedUntil(windows(0.99, NOW + 9 * 86400_000), NOW), null);
  assert.equal(blockedUntil(null, NOW), null);
  assert.equal(allowanceLimit({ PAPERCLIP_CLAUDE_ALLOWANCE_LIMIT: "0.5" }), 0.5);
  for (const bad of ["", "nonsense", "0", "90"]) {
    assert.equal(allowanceLimit({ PAPERCLIP_CLAUDE_ALLOWANCE_LIMIT: bad }), 0.9);
  }
});

test("parses the rate limit event and tolerates absent fields and other units", () => {
  const seconds = RESET / 1000;
  const output = ["junk", event({ unifiedWindows: {
    five_hour: { utilization: 0.91, resetsAt: seconds }, seven_day: { utilization: 42, resetsAt: RESET } } })].join("\n");
  assert.deepEqual(parseRateLimit(output), [
    { name: "five_hour", utilization: 0.91, resetsAtMs: RESET }, { name: "seven_day", utilization: 0.42, resetsAtMs: RESET }]);
  for (const info of [undefined, {}, { status: "allowed" }, { unifiedWindows: { five_hour: { utilization: 0.99 } } },
    { unifiedWindows: { five_hour: { resetsAt: seconds } } }]) {
    assert.equal(parseRateLimit(event(info)), null);
  }
});

test("cache is reused for 10 minutes, then dropped when stale, reset or corrupt", async (t) => {
  const env = tempEnv(t);
  let calls = 0;
  const probe = async () => { calls += 1; return windows(0.95); };
  const read = (nowMs, p = probe) => readAllowance({ env, nowMs, probe: p });
  await read(NOW);
  await read(NOW + 9 * 60_000);
  assert.equal(calls, 1);
  assert.equal(await read(NOW + 11 * 60_000, async () => null), null, "a stale reading is not used");
  assert.equal(await read(RESET + 1000, async () => null), null, "nor is one whose window has reset");
  writeFileSync(env.PAPERCLIP_CLAUDE_ALLOWANCE_CACHE, "{not json");
  await read(NOW);
  assert.equal(calls, 2);
});

test("the marker counts only at the very end of the final message", () => {
  for (const text of [`Saved.\n${PAUSE_MARKER}`, `Saved.\n**${PAUSE_MARKER}**\n`, `Done for now. ${PAUSE_MARKER}.`]) {
    assert.ok(endsPaused(text), text);
  }
  for (const text of [`I will write ${PAUSE_MARKER} later.`, `${PAUSE_MARKER}\nStatus: done`, `NOT-${PAUSE_MARKER}`, ""]) {
    assert.ok(!endsPaused(text), text);
  }
});

async function until(condition) {
  for (let i = 0; i < 200 && !condition(); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(condition(), "timed out");
}

test("mid-run the note is given once, to the main agent, and existing settings are kept", async (t) => {
  const env = tempEnv(t, { PAPERCLIP_CLAUDE_ALLOWANCE_CHECK_MS: "20" });
  const theirs = { model: "x", hooks: { PostToolUse: [{ matcher: "Bash", hooks: [] }], Stop: [] } };
  const watch = watchAllowance({ args: ["--settings", JSON.stringify(theirs), "--verbose"], env,
    now: () => NOW, probe: async () => windows(0.93) });
  t.after(() => watch.stop());
  assert.deepEqual(watch.args.slice(0, 2), ["--verbose", "--settings"]);
  assert.equal(watch.args.length, 3);
  const settings = JSON.parse(readFileSync(watch.args[2], "utf8"));
  assert.equal(settings.model, "x");
  assert.deepEqual(settings.hooks.Stop, []);
  assert.equal(settings.hooks.PostToolUse.length, 2);
  const { command, args } = settings.hooks.PostToolUse[1].hooks[0];
  const noteFile = args.at(-1);
  const hook = (input) => execFileSync(command, args, { input: JSON.stringify(input), encoding: "utf8" });

  assert.equal(watch.pausedUntil(PAUSE_MARKER), null, "no note given yet");
  await until(() => existsSync(noteFile));
  assert.equal(hook({ agent_id: "sub" }), "");
  const first = JSON.parse(hook({ tool_name: "Bash" })).hookSpecificOutput;
  assert.equal(first.hookEventName, "PostToolUse");
  assert.match(first.additionalContext, new RegExp(PAUSE_MARKER));
  assert.equal(hook({ tool_name: "Bash" }), "", "only once");
  assert.equal(runHook(noteFile, "{}"), null);
  assert.equal(watch.pausedUntil("finished normally"), null);
  assert.equal(watch.pausedUntil(`ok\n${PAUSE_MARKER}`), WAIT);
  watch.stop();
  assert.ok(!existsSync(watch.args[2]));
});

test("an unreadable --settings value is left alone", (t) => {
  const args = ["--settings", "no-such-file.json"];
  assert.equal(watchAllowance({ args, env: tempEnv(t) }).args, args);
});

// End to end through run-claude.mjs with a pretend claude.exe on PATH.
const wrapper = fileURLToPath(new URL("../run-claude.mjs", import.meta.url));
const FAKE = `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args.includes("stream-json")) {
  fs.appendFileSync(process.env.FAKE_LOG, "probe\\n");
  const reads = fs.readFileSync(process.env.FAKE_LOG, "utf8").split("probe").length - 1;
  const list = process.env.FAKE_USE.split(",");
  const use = list[Math.min(reads, list.length) - 1];
  if (use !== "none") console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: Number(use), resetsAt: Number(process.env.FAKE_RESET) } } } }));
} else {
  fs.appendFileSync(process.env.FAKE_LOG, "job\\n");
  const at = args.indexOf("--settings");
  if (at < 0) { console.log("finished"); process.exit(0); }
  const hook = JSON.parse(fs.readFileSync(args[at + 1], "utf8")).hooks.PostToolUse.at(-1).hooks[0];
  const timer = setInterval(() => {
    const out = execFileSync(hook.command, hook.args, { input: "{}", encoding: "utf8" });
    if (!out) return;
    clearInterval(timer);
    console.log("Progress noted.\\n${PAUSE_MARKER}");
    process.exit(0);
  }, 50);
  setTimeout(() => { clearInterval(timer); console.log("finished"); }, 1500);
}
`;

async function runWrapper(t, use, extra = {}, task = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "allowance-run-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path.join(home, "claude.exe"), FAKE);
  chmodSync(path.join(home, "claude.exe"), 0o755);
  // A pretend Paperclip holding one task assigned to this agent.
  const issue = { id: "SYN-1", identifier: "SYN-1", title: "Synthetic job", description: "Synthetic work",
    status: "in_progress", assigneeAgentId: "synthetic-agent", statusVersion: 1, companyId: "syn-co",
    executionRunId: "synthetic-run", checkoutRunId: "synthetic-run", ...task };
  const requests = [];
  const api = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });
      const route = req.url.split("?")[0];
      const reply = route === "/api/issues/SYN-1" ? issue
        : route === "/api/issues/SYN-1/checkout" ? issue
        : /\/(comments|activity|approvals|documents)$/.test(route) ? (req.method === "POST" ? { id: "c1" } : [])
        : null;
      res.writeHead(reply ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply ?? {}));
    });
  });
  await new Promise((r) => api.listen(0, "127.0.0.1", r));
  t.after(() => { api.close(); api.closeAllConnections(); });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PAPERCLIP_")));
  const env = { ...clean, HOME: home, PATH: `${home}${path.delimiter}${process.env.PATH}`,
    PAPERCLIP_API_URL: `http://127.0.0.1:${api.address().port}/api`, PAPERCLIP_RUN_ID: "synthetic-run",
    PAPERCLIP_API_KEY: "synthetic-key", PAPERCLIP_AGENT_ID: "synthetic-agent", PAPERCLIP_TASK_ID: "SYN-1",
    PAPERCLIP_COMPANY_ID: "syn-co",
    PAPERCLIP_CLAUDE_ALLOWANCE: "on", PAPERCLIP_CLAUDE_ALLOWANCE_CHECK_MS: "100",
    FAKE_LOG: path.join(home, "calls.log"), FAKE_USE: use,
    FAKE_RESET: String(Math.floor(Date.now() / 1000) + 3600), ...extra };
  const child = spawn(process.execPath, [wrapper, "--paperclip"], { cwd: home, env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => { stdout += c; });
  child.stderr.on("data", (c) => { stderr += c; });
  const code = await new Promise((r) => child.on("close", r));
  const calls = existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, "utf8").trim().split("\n") : [];
  return { code, stdout, stderr, calls, requests, last: stdout.trimEnd().split("\n").at(-1) };
}

const linux = { skip: process.platform === "win32" && "the pretend claude.exe is a script" };
const cooldown = /^\[claude-cli cooldown\] \d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/;

test("run-claude: 0.90 exits 75 with the cooldown line and starts no job", linux, async (t) => {
  const run = await runWrapper(t, "0.90");
  assert.equal(run.code, 75, run.stderr);
  assert.match(run.last, cooldown);
  assert.deepEqual(run.calls, ["probe"]);
  assert.equal(claudeQuotaNotice({ exitCode: run.code, stdout: run.stdout }), null);
});

test("run-claude: 0.89, no reading and switch off all run the job", linux, async (t) => {
  for (const [use, extra] of [["0.89,0.5", {}], ["none", {}], ["0.99", { PAPERCLIP_CLAUDE_ALLOWANCE: "off" }]]) {
    // A long interval: these cases are about the start only.
    const run = await runWrapper(t, use, { PAPERCLIP_CLAUDE_ALLOWANCE_CHECK_MS: "600000", ...extra });
    assert.equal(run.code, 0, run.stderr);
    assert.ok(run.calls.includes("job"));
    if (extra.PAPERCLIP_CLAUDE_ALLOWANCE === "off") assert.deepEqual(run.calls, ["job"]);
  }
});

test("run-claude records the allowance exit before the process ends", () => {
  const src = readFileSync(wrapper, "utf8");
  const finish = src.indexOf("recordAdapterFinish({");
  const decided = src.indexOf("const adapterExit = pausedUntil || quotaReset !== null ? CLAUDE_QUOTA_EXIT : effectiveExitCode;");
  assert.ok(decided >= 0 && decided < finish, "the final exit is chosen before telemetry");
  assert.match(src.slice(finish, finish + 280), /cliExitCode: adapterExit/);
  assert.match(src, /process\.exitCode = finalExit;/);
});

test("run-claude: crossing 90% mid-run tells the job, then exits 75", linux, async (t) => {
  // The first tick's reading must be newer than the cached start reading.
  const run = await runWrapper(t, "0.5,0.95", { PAPERCLIP_CLAUDE_ALLOWANCE_CHECK_MS: "200" });
  assert.equal(run.code, 75, run.stderr);
  assert.match(run.stdout, new RegExp(PAUSE_MARKER));
  assert.match(run.last, cooldown);
  const writes = run.requests.filter((r) => r.method !== "GET");
  assert.ok(writes.some((r) => r.body.includes("Paused for the Claude allowance")));
  assert.ok(!writes.some((r) => /"status":"done"/.test(r.body)), "a paused job is not finished");
});

test("run-claude: the person's own Paperclip conversation is never held", linux, async (t) => {
  const run = await runWrapper(t, "0.99", {}, { conversationAgentId: "synthetic-agent", conversationUserId: "person" });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(run.calls, ["job"]);
});
