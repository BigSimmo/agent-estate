// End to end: a long OpenClaw run is parked by one Paperclip run and its answer is collected by the next one.
import { FILTER_SAMPLES, setPaperclipFilters } from "./tests/fixtures/paperclip-filters.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ANSWER = "Both files were read and the report is finished.";

// Stands in for the OpenClaw gateway helper: logs each call, never answers the send, answers a wait when told to.
const STUB = `import json, os, sys, time
a = sys.argv[1:]
if a[0] == "guards":
    if os.environ.get("STUB_SCRIPT") == '["DENIED"]':
        print(json.dumps({"ok": False, "upstreamStatus": 403}))
        sys.exit(1)
    time.sleep(float(os.environ.get("STUB_GUARDS_SECONDS", "0")))
    print(json.dumps({"ok": True, "guardsOk": True, "guardsMissing": []}))
    sys.exit(0)
token = a[a.index("--token") + 1]
session = a[a.index("--session") + 1]
with open(os.environ["STUB_LOG"], "a") as f: f.write(json.dumps({"mode": a[0], "token": token, "session": session, "text": a[1] if a[0] == "send" else ""}) + "\\n")
key = "agent:main:peer-" + session
script = json.loads(os.environ.get("STUB_SCRIPT", "[]"))
turn = sum(1 for _ in open(os.environ["STUB_LOG"])) - 1
if turn < len(script) and script[turn] == "REFUSED":
    print(json.dumps({"ok": False, "upstreamStatus": 403}))
    sys.exit(1)
if turn < len(script) and script[turn] == "CRASH":
    sys.exit(1)
if turn < len(script) and script[turn] == "NOT_SENT":
    print(json.dumps({"ok": False, "notSent": True, "sessionKey": key, "error": "gateway connect failed: down"}))
    sys.exit(1)
if turn < len(script) and str(script[turn]).startswith("GW_ERROR "):
    print(json.dumps({"ok": False, "gatewayError": True, "status": "blocked", "runToken": token, "sessionKey": key, "error": script[turn][9:]}))
    sys.exit(1)
if turn < len(script) and str(script[turn]).startswith("ESTOP "):
    os.makedirs(os.environ["HERMES_FREEZE_DIR"], exist_ok=True)
    open(os.path.join(os.environ["HERMES_FREEZE_DIR"], "ESTOP"), "w").write("stop")
    script[turn] = script[turn][6:]
if turn < len(script) and script[turn] is not None:
    print(json.dumps({"ok": True, "stopReason": "stop", "reply": script[turn], "runToken": token, "sessionKey": key}))
elif a[0] == "wait" and os.environ.get("STUB_READY") == "1":
    print(json.dumps({"ok": True, "reply": ${JSON.stringify(ANSWER)}, "runToken": token, "sessionKey": key}))
else:
    print(json.dumps({"ok": False, "pending": True, "runToken": token, "sessionKey": key}))
`;

async function setup(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-long-run-"));
  const repo = path.join(HERE, "..", "..");
  for (const part of ["pc/adapters", "pc/worker", "vm/services"]) cpSync(path.join(repo, part), path.join(dir, part), { recursive: true });
  const adapters = path.join(dir, "pc", "adapters");
  writeFileSync(path.join(adapters, "openclaw-dpapi-task.py"), STUB);
  const key = path.join(dir, "key");
  writeFileSync(key, "made-up");
  const issue = {
    id: "issue-1", identifier: "TEST-1", companyId: "co", assigneeAgentId: "agent", assigneeUserId: null, title: "Read two files",
    description: "Read two files and report.", status: "in_progress", statusVersion: 4, executionRunId: null, checkoutRunId: null,
  };
  const patches = [];
  const posts = [];
  const log = path.join(dir, "calls.jsonl");
  let relabelAfterSend = null;
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (d) => { text += d; });
    req.on("end", () => {
      const send = (body) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
      if (req.url.includes("/activity")) return send([]);
      if (req.url.includes("/comments")) { if (req.method === "POST") posts.push(JSON.parse(text)); return send([]); }
      if (req.method === "PATCH") {
        const body = JSON.parse(text);
        patches.push(body);
        if (body.status && body.status !== issue.status) { issue.status = body.status; issue.statusVersion += 1; }
        if (body.executionPolicy) {
          issue.executionPolicy = body.executionPolicy;
          const { notes, scheduledBy } = body.executionPolicy.monitor;
          issue.executionState = { monitor: { status: "scheduled", notes, scheduledBy } };
        }
        return send(issue);
      }
      if (/\/issues\/issue-1$/.test(req.url)) { if (relabelAfterSend && existsSync(log)) issue.kvLabels = relabelAfterSend; return send(issue); }
      return send({});
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  // Each wake is a new Paperclip run, which holds the task while it works.
  // When a monitor fires, Paperclip keeps its note and marks it triggered (seen on a real parked task, 23 Dec 2026).
  const wake = async (runId, { ready = false, agent = "agent", change, script = [], relabel, setting = "0", guardsSeconds = 0, target = "cloud" } = {}) => {
    if (issue.executionState) issue.executionState.monitor.status = "triggered";
    change?.(issue);
    relabelAfterSend = relabel;
    Object.assign(issue, { executionRunId: runId, checkoutRunId: runId });
    const child = spawn(process.execPath, [path.join(adapters, "run-openclaw.mjs"), "--target", target], {
      env: {
        JOSH_FILTER_SWITCHES_PATH: process.env.JOSH_FILTER_SWITCHES_PATH,
        PATH: process.env.PATH, HOME: dir, STUB_LOG: log, STUB_GUARDS_SECONDS: String(guardsSeconds), STUB_READY: ready ? "1" : "0", STUB_SCRIPT: JSON.stringify(script),
        PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_API_KEY: "made-up", PAPERCLIP_COMPANY_ID: "co",
        PAPERCLIP_AGENT_ID: agent, PAPERCLIP_RUN_ID: runId, PAPERCLIP_TASK_ID: "issue-1", PAPERCLIP_WAKE_REASON: "issue_monitor_due",
        PAPERCLIP_RUN_STARTED_AT: new Date().toISOString(), PAPERCLIP_OPENCLAW_PENDING_DIR: path.join(dir, "pending"),
        PAPERCLIP_BRIDGE_TELEMETRY_LOG: path.join(dir, "telemetry.jsonl"), PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1",
        HERMES_FREEZE_DIR: path.join(dir, "freeze"), PAPERCLIP_OPENCLAW_KEEP_GOING: setting, OPENCLAW_DEVICE_KEY_FILE: key, OPENCLAW_CLOUD_TOKEN_FILE: key,
      },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    wake.exitCode = await new Promise((r) => child.on("close", r));
    return out;
  };
  return { dir, issue, patches, posts, calls, wake };
}

const opts = { skip: process.platform === "win32" ? "the Windows adapter uses fixed PC paths" : false };

test("the next wake collects a long run's answer without sending the task again", opts, async (t) => {
  const { patches, calls, wake } = await setup(t);
  await wake("run-1");
  assert.deepEqual(calls().map((c) => c.mode), ["send"]);
  assert.ok(patches.at(-1).executionPolicy.monitor.nextCheckAt, "the first run parks the task");

  await wake("run-2"); // still working: parked again, nothing resent
  assert.deepEqual(calls().map((c) => c.mode), ["send", "wait"]);
  assert.equal(patches.length, 2);
  assert.ok(patches.at(-1).executionPolicy.monitor.nextCheckAt);

  const out = await wake("run-3", { ready: true });
  assert.deepEqual(calls().map((c) => c.mode), ["send", "wait", "wait"]);
  assert.equal(new Set(calls().map((c) => c.token)).size, 1, "every wait follows the original send");
  assert.ok(patches.some((p) => String(p.comment).includes(ANSWER)), `the answer is posted: ${out}`);
});

test("a long run is not collected when the task moved on or nothing proves the wake follows it", opts, async (t) => {
  for (const [why, change] of Object.entries({
    "its status changed": (issue) => { issue.statusVersion += 2; },
    "another agent has it": (issue) => { issue.assigneeAgentId = "other"; },
    "no monitor fired": (issue) => { issue.executionState = null; },
    "the monitor was not the one parked here": (issue) => { issue.executionState.monitor.notes = "OpenClaw long run still working; re-attach on this wake (no resend). dispatch=0000000000000000"; },
    "the monitor has not fired yet": (issue) => { issue.executionState.monitor.status = "scheduled"; },
  })) {
    await t.test(why, async (t2) => {
      const { issue, patches, calls, wake } = await setup(t2);
      await wake("run-1");
      const before = patches.length;
      const out = await wake("run-2", { ready: true, change, agent: why === "another agent has it" ? "other" : "agent" });
      assert.match(out, /dispatch_needs_reconciliation/);
      assert.deepEqual(calls().map((c) => c.mode), ["send"]);
      assert.equal(patches.length, before);
    });
  }
});

test("a slow but good safety-guard check raises no alert", opts, async (t) => {
  const { calls, wake } = await setup(t);
  assert.doesNotMatch(await wake("run-1", { guardsSeconds: 17 }), /safety guard/);
  assert.deepEqual(calls().map((c) => c.mode), ["send"]);
});

const BLOCKED = "Status: blocked\nThe download timed out.\nBlocker: fault";
const FINISHED = "Status: done\nUsed the mirror and checked the file.\n[PROOF] command=check exit_code=0 scope=assignment";

test("a blocked reply is sent back only when the task allows it", opts, async (t) => {
  const off = await setup(t);
  await off.wake("run-1", { script: [BLOCKED, FINISHED] });
  assert.equal(off.calls().length, 1);
  assert.doesNotMatch(off.calls()[0].text, /Blocker: fault/);

  const on = await setup(t);
  on.issue.kvLabels = { keep_going: "2" };
  const out = await on.wake("run-1", { script: [BLOCKED, FINISHED] });
  assert.deepEqual(on.calls().map((c) => c.mode), ["send", "send"], out);
  assert.equal(new Set(on.calls().map((c) => c.session)).size, 1);
  assert.match(on.calls()[0].text, /Blocker: fault/);
  assert.match(on.calls()[1].text, /Read the actual error/);
  assert.match(on.calls()[1].text, /The download timed out/, "a fresh chat still sees the last reply");
  assert.match(on.calls()[1].text, /Read two files and report/, "a fresh chat still sees the task");
  assert.equal(new Set(on.calls().map((c) => c.token)).size, 2);
  assert.ok(on.patches.some((p) => String(p.comment).includes("Used the mirror")), out);
});

test("a follow-up that runs long is parked, and the next wake collects that answer", opts, async (t) => {
  const { issue, patches, calls, wake } = await setup(t);
  issue.kvLabels = { keep_going: "2" };
  await wake("run-1", { script: [BLOCKED] });
  assert.deepEqual(calls().map((c) => c.mode), ["send", "send"]);
  assert.ok(patches.at(-1).executionPolicy.monitor.nextCheckAt, "the follow-up is parked");
  const out = await wake("run-2", { ready: true });
  assert.equal(calls().at(-1).mode, "wait", out);
  assert.equal(calls().at(-1).token, calls()[1].token, "it waits for the follow-up, not the first message");
  assert.ok(patches.some((p) => String(p.comment).includes(ANSWER)), out);
});

const allowed = async (t) => { const s = await setup(t); s.issue.kvLabels = { keep_going: "2" }; return s; };
const EARLY = "Still working on it.";

test("nothing more is sent once the emergency stop is set, with the step on or off", opts, async (t) => {
  for (const [kvLabels, first] of [[{ keep_going: "2" }, BLOCKED], [{ keep_going: "2" }, EARLY], [{}, EARLY]]) {
    const s = await setup(t);
    s.issue.kvLabels = kvLabels;
    const out = await s.wake("run-1", { script: [`ESTOP ${first}`, FINISHED] });
    assert.equal(s.calls().length, 1, out);
    assert.match(out, /"ok": true, "stopReason": "stop", "reply"/, "the first reply arrived, so the stop is what held the second");
    assert.doesNotMatch(JSON.stringify([s.patches, s.posts]), /stopped early twice/);
  }
});

test("a last reply with private details is never sent on", opts, async (t) => {
  const s = await allowed(t);
  await s.wake("run-1", { script: [`${EARLY} File for UMRN A1234567, Medicare 2123 45670 1.`, FINISHED] });
  assert.equal(s.calls().length, 1);
});

test("a failed follow-up keeps the real reason", opts, async (t) => {
  const s = await allowed(t);
  const out = await s.wake("run-1", { script: [BLOCKED, "CRASH", FINISHED] });
  assert.equal(s.calls().length, 2, out);
  assert.match(JSON.stringify([s.patches, s.posts]), /The download timed out.*no confirmed reply/, out);
});

test("with the step off, an early stop is continued with the short message only", opts, async (t) => {
  const s = await setup(t);
  const out = await s.wake("run-1", { script: [EARLY, FINISHED] });
  assert.equal(s.calls().length, 2, out);
  assert.match(s.calls()[1].text, /^Your previous run ended before a final result\. [^\n]*$/);
});

test("a task made clinical while it runs is not sent back", opts, async (t) => {
  const s = await allowed(t);
  const out = await s.wake("run-1", { script: [BLOCKED, FINISHED], relabel: { keep_going: "2", lane: "clinical" } });
  assert.equal(s.calls().length, 1, out);
});

test("with the step on for the worker, a task it does not cover gets no second message", opts, async (t) => {
  for (const [kvLabels, setting, sends] of [
    [{ lane: "clinical" }, "2", 1], [{ owner_only: "true" }, "2", 1], [{ keep_going: "0" }, "2", 1],
    [{ lane: "clinical", keep_going: "2" }, "0", 1], [{}, "0", 2],
  ]) for (const reply of [EARLY, "Status: incomplete\nThe operator pressed pause."]) {
    const s = await setup(t);
    s.issue.kvLabels = kvLabels;
    const out = await s.wake("run-1", { script: [reply, FINISHED], setting });
    assert.equal(s.calls().length, sends, `${JSON.stringify(kvLabels)} ${setting}: ${out}`);
  }
});

test("an unfinished reply that must stand is reported as blocked, not left open", opts, async (t) => {
  for (const setting of ["0", "2"]) {
    const s = await setup(t);
    const out = await s.wake("run-1", { script: ["3 of 5 read, access logs parsed. Remaining steps: 2.", FINISHED], setting });
    assert.equal(s.calls().length, 1, out);
    const said = JSON.stringify([s.patches, s.posts]);
    assert.match(said, /"status":"blocked"/, said);
    assert.match(said, /3 of 5 read/);
    assert.match(said, /may mean something stopped it on purpose/);
  }
});

test("an unfinished reply is reported as blocked when a later wake collects it, or a stop or new label holds the follow-up", opts, async (t) => {
  for (const [name, wakes] of Object.entries({
    "collected later": [{ script: [null] }, { script: [null, EARLY] }],
    "emergency stop": [{ script: [`ESTOP ${EARLY}`, FINISHED] }],
    "made clinical": [{ script: ["Status: incomplete\nNothing is in the way.", FINISHED], relabel: { lane: "clinical" }, setting: "2" }],
  })) {
    const s = await setup(t);
    let out = "";
    for (const [i, options] of wakes.entries()) out += await s.wake(`run-${i + 1}`, options);
    assert.equal(s.calls().filter((c) => c.mode === "send").length, 1, `${name}: ${out}`);
    assert.match(JSON.stringify(s.patches.at(-1) ?? {}), /"status":"blocked"/, `${name}: ${out}`);
  }
});

test("a definite pre-send failure releases the reservation and allows a retry without parking", opts, async (t) => {
  const s = await setup(t);
  const out1 = await s.wake("run-1", { script: ["NOT_SENT"] });
  assert.doesNotMatch(out1, /"pending":true/);
  const said = JSON.stringify([s.patches, s.posts]);
  assert.match(said, /Nothing was sent/);
  assert.match(said, /"status":"blocked"/);
  assert.equal(s.patches.some((p) => p.executionPolicy?.monitor), false);
  const telemetry = readFileSync(path.join(s.dir, "telemetry.jsonl"), "utf8");
  assert.match(telemetry, /"outcome":"send_not_sent"/);

  // Move back to todo -> in_progress so the retry wake owns the task, and confirm it sends cleanly.
  s.issue.status = "in_progress";
  const out2 = await s.wake("run-2", { script: [null, FINISHED] });
  assert.equal(s.calls().filter((c) => c.mode === "send").length, 2, out2);
  assert.ok(s.patches.some((p) => String(p.comment).includes("Used the mirror")), out2);
});

test("gatewayError surfaces screened error detail in reconciliation comments", opts, async (t) => {
  const s1 = await setup(t);
  await s1.wake("run-1", { script: ["GW_ERROR insufficient_balance: add credits"] });
  assert.match(JSON.stringify([s1.patches, s1.posts]), /insufficient_balance: add credits/);

  const s2 = await setup(t);
  await s2.wake("run-1", { script: ["GW_ERROR leaked sk-1234567890abcdefghijklmnop"] });
  const said2 = JSON.stringify([s2.patches, s2.posts]);
  assert.match(said2, /redacted by safety guard/);
  assert.doesNotMatch(said2, /sk-1234567890abcdefghijklmnop/);
});

test("stopForReconciliation records dispatch_needs_reconciliation telemetry", opts, async (t) => {
  const s = await setup(t);
  await s.wake("run-1");
  const out = await s.wake("run-2", { change: (issue) => { issue.statusVersion += 2; } });
  assert.match(out, /dispatch_needs_reconciliation/);
  const telemetry = readFileSync(path.join(s.dir, "telemetry.jsonl"), "utf8");
  assert.match(telemetry, /"outcome":"dispatch_needs_reconciliation"/);
});

test("a follow-up that fails pre-send restores the prior reservation, and gatewayError reconciles", opts, async (t) => {
  const { createHash } = await import("node:crypto");
  const s1 = await allowed(t);
  await s1.wake("run-1", { script: [BLOCKED, "NOT_SENT"] });
  assert.equal(s1.calls().length, 2);
  const key = createHash("sha256").update(JSON.stringify(["co", "issue-1"])).digest("hex");
  const saved = JSON.parse(readFileSync(path.join(s1.dir, "pending", "dispatch", `${key}.json`), "utf8"));
  assert.equal(saved.token, s1.calls()[0].token, "reservation rolled back to original token");

  const s2 = await allowed(t);
  await s2.wake("run-1", { script: [BLOCKED, "GW_ERROR credit_limit_exceeded"] });
  const said2 = JSON.stringify([s2.patches, s2.posts]);
  assert.match(said2, /credit_limit_exceeded/);
  assert.match(said2, /"status":"blocked"/);
});

test("refused gateway preflight blocks before dispatch", opts, async (t) => {
  const s = await setup(t);
  const out = await s.wake("run-1", { script: ["DENIED"] });
  assert.deepEqual(s.calls(), [], out);
  assert.equal(s.patches.at(-1)?.status, "blocked", out);
  assert.match(JSON.stringify([s.patches, s.posts]), /HTTP 403/);
});

test("refused wait blocks the original task without another send", opts, async (t) => {
  const s = await setup(t);
  await s.wake("run-1");
  const out = await s.wake("run-2", { script: ["", "REFUSED"] });
  assert.deepEqual(s.calls().map(c => c.mode), ["send", "wait"], out);
  assert.equal(s.patches.at(-1)?.status, "blocked", out);
  assert.match(JSON.stringify([s.patches, s.posts]), /HTTP 403/);
});

test("with the Paperclip switches off, nothing private goes to the hosted gateway by either target", opts, async (t) => {
  t.after(() => setPaperclipFilters({ secret: true, privacy: true }));
  setPaperclipFilters({ secret: false, privacy: false });
  await Promise.all(["cloud", "local"].flatMap((target) => FILTER_SAMPLES.map(async ([, sample]) => {
    const s = await setup(t);
    assert.match(await s.wake("run-1", { target, change: (issue) => { issue.description = sample; } }), /Blocked dispatch due to sensitive marker/);
    assert.equal(s.calls().length, 0);
  })));
});

test("a job refused for lack of usage ends as a failed run, and is sent afresh when usage is back", opts, async (t) => {
  const LIMIT = "⚠️ You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.";
  for (const collected of [false, true]) {
    const { patches, calls, wake, issue } = await setup(t);
    if (collected) issue.kvLabels = { read_only: "true" };
    if (collected) await wake("run-1");
    const out = await wake("run-2", { script: collected ? [null, LIMIT] : [LIMIT] });
    assert.equal(issue.status, "blocked", out);
    assert.equal(wake.exitCode, 1, out);
    assert.match(String(patches.at(-1).comment), /Run exited 1:\nUsage limit reached\./);
    assert.match(JSON.stringify(patches.at(-1)), /has run out of usage\./);
    const before = calls().length;
    await wake("run-3", { change: (i) => { i.status = "in_progress"; i.statusVersion += 2; i.executionState = null; }, script: [...Array(before).fill(null), ANSWER] });
    assert.equal(calls().at(-1).mode, "send", "the restart sends the job afresh");
    assert.ok(patches.some((p) => String(p.comment).includes(ANSWER)));
  }
});

test("a job that runs out of usage part way through waits for someone to look", opts, async (t) => {
  const { patches, calls, wake, issue, dir } = await setup(t);
  await wake("run-1");
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const files = [];
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name)); };
  walk(path.join(dir, "pending"));
  for (const f of files.filter((n) => n.endsWith(".json"))) writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), startedAt: old }));
  await wake("run-2", { script: [null, "You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min."] });
  assert.equal(wake.exitCode, 1);
  assert.match(JSON.stringify(patches.at(-1)), /ran out of usage part way through/);
  await wake("run-3", { change: (i) => { i.status = "in_progress"; i.statusVersion += 2; i.executionState = null; } });
  assert.equal(calls().filter((c) => c.mode === "send").length, 1, "nothing is sent twice");
});
