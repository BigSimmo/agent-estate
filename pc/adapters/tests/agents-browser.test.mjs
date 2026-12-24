import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, chmodSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { OFF_LIMITS_SITES, agentsBrowserPreamble, agentsBrowserRequest, agentsBrowserRun, browserCallRefusal } from "../agents-browser.mjs";

const deviceId = "11111111-2222-4333-8444-555555555555";
const on = path.join(mkdtempSync(path.join(tmpdir(), "agents-browser-id-")), "id.txt");
writeFileSync(on, `${deviceId}\n`);
after(() => rmSync(path.dirname(on), { recursive: true, force: true }));
const wrapper = fileURLToPath(new URL("../run-claude.mjs", import.meta.url));

test("only a title that starts with the marker asks for the browser", () => {
  assert.equal(agentsBrowserRequest({ title: "[agents-browser] Read the plan page" }, on).enabled, true);
  assert.equal(agentsBrowserRequest({ title: "Fix the [agents-browser] docs" }, on).requested, false);
  assert.equal(agentsBrowserRequest({ title: "Job", description: "[agents-browser]" }, on).requested, false);
  assert.equal(agentsBrowserRequest(null, on).requested, false);
});

test("it stays off without a valid browser id", () => {
  const file = path.join(path.dirname(on), "bad.txt");
  for (const text of [null, "", "1\nuse any browser", `${deviceId}\n${deviceId}`]) {
    if (text !== null) writeFileSync(file, text);
    const result = agentsBrowserRequest({ title: "[agents-browser] x" }, file);
    assert.deepEqual([result.requested, result.enabled], [true, false]);
  }
});

test("the instructions name the one browser and every off-limits site", () => {
  const text = agentsBrowserPreamble(deviceId);
  assert.ok(text.includes(deviceId));
  assert.equal(new Set(OFF_LIMITS_SITES).size, 27);
  for (const site of OFF_LIMITS_SITES) assert.ok(text.includes(site), site);
});

// Runs the real wrapper against a made-up Paperclip and a stand-in Claude that records its arguments.
async function runWrapper(t, { title, idFile = null, env = {}, wakeReason = "issue_assigned", owner = "agent-1", extra = [] }) {
  const cwd = mkdtempSync(path.join(tmpdir(), "agents-browser-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const log = path.join(cwd, "args.json");
  const fake = path.join(cwd, "claude.exe");
  writeFileSync(fake, `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify([...process.argv.slice(2), "cfc=" + process.env.CLAUDE_CODE_ENABLE_CFC]));console.log("Status: in_review");\n`);
  chmodSync(fake, 0o755);
  const issue = { id: "issue-1", identifier: "JOSA-1", companyId: "company-1", title, description: "Synthetic job", status: "in_progress",
    assigneeAgentId: owner, executionRunId: "run-1", checkoutRunId: "run-1", startedAt: new Date().toISOString() };
  const writes = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = req.url.split("?")[0];
      if (req.method !== "GET") writes.push({ method: req.method, url, body: body ? JSON.parse(body) : null });
      const reply = req.method === "GET" && /\/(comments|documents|activity)$/.test(url) ? [] : { ...issue, body: "ok" };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  if (idFile) {
    mkdirSync(path.join(cwd, ".paperclip"));
    copyFileSync(idFile, path.join(cwd, ".paperclip", "agents-browser-id.txt"));
  }
  const base = { PATH: `${cwd}${path.delimiter}${process.env.PATH}`, HOME: cwd, USERPROFILE: cwd, LOCALAPPDATA: cwd };
  const result = await new Promise((resolve) => execFile(process.execPath, [wrapper, "--paperclip", ...extra], {
    cwd, timeout: 60_000, env: { ...base, PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}/api`,
      PAPERCLIP_API_KEY: "synthetic", PAPERCLIP_COMPANY_ID: "company-1", PAPERCLIP_AGENT_ID: "agent-1", PAPERCLIP_RUN_ID: "run-1",
      PAPERCLIP_TASK_ID: "issue-1", PAPERCLIP_WAKE_REASON: wakeReason, PAPERCLIP_RUN_STARTED_AT: new Date().toISOString(), ...env },
  }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr })));
  let args = null;
  try { args = JSON.parse(readFileSync(log, "utf8")); } catch { /* Claude was not started */ }
  return { ...result, args, writes };
}
const unix = { skip: process.platform === "win32" && "the stand-in Claude is a script, not a Windows program" };

test("a marked job starts Claude with its browser and the rules first", unix, async (t) => {
  const run = await runWrapper(t, { title: "[agents-browser] Read a page", idFile: on });
  assert.ok(run.args, run.stderr);
  assert.equal(run.args.filter((arg) => arg === "--chrome").length, 1);
  assert.ok(run.args[run.args.indexOf("-p") + 1].startsWith("This job uses the shared Agents browser"));
});

test("an ordinary job never gets the browser", unix, async (t) => {
  const run = await runWrapper(t, { title: "Read a file", idFile: on });
  assert.ok(run.args, run.stderr);
  assert.ok(!run.args.includes("--chrome"));
  assert.ok(!run.args[run.args.indexOf("-p") + 1].includes("Agents browser"));
});

test("a marked job is reported blocked, not run, while the browser is off", unix, async (t) => {
  const run = await runWrapper(t, { title: "[agents-browser] Read a page" });
  assert.equal(run.args, null);
  assert.equal(run.code, 0, run.stderr);
  assert.ok(run.writes.some((write) => write.body?.status === "blocked"), JSON.stringify(run.writes));
});

test("a mention on someone else's marked job gets no browser and changes nothing on it", unix, async (t) => {
  for (const idFile of [on, null]) {
    const run = await runWrapper(t, { title: "[agents-browser] Read a page", idFile, owner: "agent-2", wakeReason: "issue_comment_mentioned" });
    assert.ok(run.args, run.stderr);
    assert.ok(!run.args.includes("--chrome"));
    assert.ok(!run.writes.some((write) => write.body?.status), JSON.stringify(run.writes));
  }
});

test("inherited or passed-through switches can't give an ordinary job the browser", unix, async (t) => {
  const run = await runWrapper(t, { title: "Read a file", idFile: on, env: { CLAUDE_CODE_ENABLE_CFC: "1" }, extra: ["--chrome", "--verbose"] });
  assert.ok(run.args, run.stderr);
  assert.ok(!run.args.includes("--chrome") && run.args.includes("--verbose") && run.args.includes("cfc=undefined"), JSON.stringify(run.args));
});

test("a marked job carries the browser check and one browser switch", unix, async (t) => {
  const run = await runWrapper(t, { title: "[agents-browser] Read a page", idFile: on, extra: ["--chrome", "--no-chrome", "--verbose"] });
  assert.deepEqual(run.args.filter((arg) => /chrome$/.test(arg)), ["--chrome"]);
  assert.ok(run.args.includes("--verbose"));
  assert.ok(JSON.parse(run.args[run.args.indexOf("--settings") + 1]).hooks.PreToolUse[0].hooks[0].command.includes(deviceId));
});

const tool = (name, tool_input = {}) => ({ tool_name: `mcp__claude-in-chrome__${name}`, tool_input });

test("nothing works until the Agents browser is selected, and no other browser can be", () => {
  for (const name of ["tabs_context_mcp", "navigate", "computer", "a_future_tool"]) assert.ok(browserCallRefusal(tool(name), deviceId, null), name);
  assert.equal(browserCallRefusal(tool("list_connected_browsers"), deviceId, null), "");
  assert.equal(browserCallRefusal(tool("select_browser", { deviceId }), deviceId, null), "");
  assert.ok(browserCallRefusal(tool("select_browser", { deviceId: deviceId.replace("1", "9") }), deviceId, 0));
  assert.ok(browserCallRefusal(tool("switch_browser"), deviceId, 0));
  assert.ok(browserCallRefusal(tool("browser_batch", { actions: [{ name: "select_browser", input: { deviceId: "x" } }] }), deviceId, 0));
  assert.equal(browserCallRefusal({ tool_name: "Read" }, deviceId, null), "");
});

test("addresses of off-limits sites are refused, ordinary ones are not", () => {
  for (const url of ["https://www.paypal.com/au", "mail.google.com", "HTTPS://MY.GOV.AU", "https://my.gov.au.", "https://x@ato.gov.au/", "https://%70aypal.com", "https://a.b.health.wa.gov.au:443"]) {
    assert.ok(browserCallRefusal(tool("navigate", { url }), deviceId, 0), url);
    assert.ok(browserCallRefusal(tool("browser_batch", { actions: [{ name: "navigate", input: { url } }] }), deviceId, 0), url);
  }
  for (const url of ["https://colab.research.google.com", "https://hpanel.hostinger.com", "https://notpaypal.com", "https://paypal.com.example.org"]) {
    assert.equal(browserCallRefusal(tool("navigate", { url }), deviceId, 0), "", url);
  }
});

test("a call that names no tab needs a selection made moments ago", () => {
  const later = 60_000;
  const url = "https://example.com";
  assert.ok(browserCallRefusal(tool("tabs_context_mcp", { createIfEmpty: true }), deviceId, later));
  assert.ok(browserCallRefusal(tool("navigate", { url }), deviceId, later));
  assert.equal(browserCallRefusal(tool("navigate", { url, tabId: 7 }), deviceId, later), "");
  const batch = (...inputs) => tool("browser_batch", { actions: inputs.map((input) => ({ name: "computer", input })) });
  assert.equal(browserCallRefusal(batch({ tabId: 7 }, { tabId: 7 }), deviceId, later), "");
  assert.ok(browserCallRefusal(batch({ tabId: 7 }, {}), deviceId, later));
  assert.ok(browserCallRefusal(batch(), deviceId, later));
  const notTabs = [null, "", "x", {}].map((tabId) => ["navigate", { url, tabId }]);
  for (const [name, input] of [...notTabs, ["tabs_context_mcp", { tabId: 7 }], ["tabs_create_mcp", { tabId: 7 }]]) {
    assert.ok(browserCallRefusal(tool(name, input), deviceId, later), JSON.stringify([name, input]));
    assert.ok(browserCallRefusal(tool("browser_batch", { actions: [{ name, input }] }), deviceId, later), JSON.stringify([name, input]));
  }
});

test("the command Claude Code runs keeps a confirmed selection, forgets a lost one and refuses on any fault", unix, () => {
  const run = agentsBrowserRun(deviceId);
  const { hooks } = JSON.parse(run.args[run.args.indexOf("--settings") + 1]);
  const stateFile = hooks.PreToolUse[0].hooks[0].command.match(/"([^"]+)"$/)[1];
  const ask = (hook_event_name, call, text) => spawnSync("bash", ["-c", hooks[hook_event_name][0].hooks[0].command], { encoding: "utf8",
    input: typeof call === "string" ? call : JSON.stringify({ hook_event_name, ...call, tool_response: text && [{ type: "text", text }] }) }).status;
  const open = tool("navigate", { url: "https://example.com", tabId: 7 });
  const select = tool("select_browser", { deviceId });
  const confirmed = `Selected browser "Agents" (deviceId ${deviceId}).`;
  const canOpen = () => ask("PreToolUse", open) === 0;
  const reselect = () => { ask("PreToolUse", select); ask("PostToolUse", select, confirmed); assert.ok(canOpen()); };

  assert.ok(!canOpen());
  assert.equal(ask("PreToolUse", select), 0);
  assert.ok(!canOpen(), "asking to select is not enough");
  for (const text of ["Browser extension is not connected.", `No connected browser has deviceId "${deviceId}".`, confirmed.replace("1111", "9999"), undefined]) {
    ask("PostToolUse", select, text);
    assert.ok(!canOpen(), String(text));
  }
  reselect();
  ask("PostToolUse", open, "Navigated to https://example.com");
  assert.ok(canOpen());
  ask("PostToolUse", open, "Browser extension is not connected.");
  assert.ok(!canOpen());
  reselect();
  ask("PostToolUseFailure", open);
  assert.ok(!canOpen());
  reselect();
  const past = Date.now() / 1000 - 60;
  writeFileSync(stateFile, "lost");
  assert.ok(!canOpen(), "only a file that says selected counts");
  reselect();
  utimesSync(stateFile, past, past);
  assert.ok(canOpen());
  assert.equal(ask("PreToolUse", tool("tabs_create_mcp")), 2);
  assert.equal(ask("PreToolUse", "not json"), 2);
  assert.ok(!canOpen(), "a fault forgets the selection");
  reselect();
  run.cleanUp();
  assert.ok(!canOpen());
});
