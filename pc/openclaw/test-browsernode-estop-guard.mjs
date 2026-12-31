// Tests for browsernode-estop-guard.cjs. Every ESTOP file lives in a temp dir via HERMES_ESTOP_PATH;
// the real %LOCALAPPDATA%\hermes\ESTOP is never read, written or released.
//   node --test pc/openclaw/test-browsernode-estop-guard.mjs
// The real-parser cases use ai-rules scripts/estop.mjs (HERMES_ESTOP_CHECK_SCRIPT, else the default
// C:\Users\joshs\ai-rules path) and are skipped when it is not present.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const guardPath = path.join(here, "browsernode-estop-guard.cjs");
const guard = require(guardPath);

const realScript = String(process.env.HERMES_ESTOP_CHECK_SCRIPT ?? "").trim() || guard.DEFAULT_CHECK_SCRIPT;
const haveRealScript = existsSync(realScript);

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "oc-estop-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stubScript(dir, body) {
  const file = path.join(dir, `stub-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(file, body);
  return file;
}

function invokeFrame({ seq = 7, id = "inv-1", nodeId = "node-abc", command = "system.run" } = {}) {
  return { type: "event", event: "node.invoke.request", seq, payload: { id, nodeId, command, paramsJSON: "{\"command\":[\"cmd\"]}" } };
}

const CLEAR = () => ({ blocked: false, reason: "" });
const STOPPED = () => ({ blocked: true, reason: "BLOCKED: Global emergency stop (ESTOP) is active." });

// ---- checkEstop: exit-code contract, fail closed ----

test("checkEstop allows only exit 0 with blocked:false JSON", (t) => {
  const dir = tempDir(t);
  const script = stubScript(dir, 'console.log(JSON.stringify({blocked:false,corrupt:false,reason:null}));');
  assert.deepEqual(guard.checkEstop({ script, env: {} }), { blocked: false, reason: "" });
});

test("checkEstop refuses on exit 10 (active) and passes the reason through", (t) => {
  const dir = tempDir(t);
  const script = stubScript(dir, 'console.log(JSON.stringify({blocked:true,corrupt:false,reason:"stop for testing"})); process.exit(10);');
  const v = guard.checkEstop({ script, env: {} });
  assert.equal(v.blocked, true);
  assert.equal(v.reason, "stop for testing");
});

test("checkEstop refuses on exit 3 (corrupt)", (t) => {
  const dir = tempDir(t);
  const script = stubScript(dir, "process.exit(3);");
  const v = guard.checkEstop({ script, env: {} });
  assert.equal(v.blocked, true);
  assert.match(v.reason, /corrupt/i);
});

test("checkEstop fails closed on unknown exit, bad output, missing script, crash and timeout", (t) => {
  const dir = tempDir(t);
  const cases = {
    unknownExit: stubScript(dir, "process.exit(2);"),
    zeroButGarbage: stubScript(dir, 'console.log("not json");'),
    zeroButBlocked: stubScript(dir, 'console.log(JSON.stringify({blocked:true}));'),
    crash: stubScript(dir, 'throw new Error("boom");'),
  };
  for (const [name, script] of Object.entries(cases)) {
    const v = guard.checkEstop({ script, env: {} });
    assert.equal(v.blocked, true, name);
    assert.match(v.reason, /failing closed/, name);
  }
  const missing = guard.checkEstop({ script: path.join(dir, "nope.mjs"), env: {} });
  assert.equal(missing.blocked, true);
  assert.match(missing.reason, /not found/);
  const slow = stubScript(dir, "setTimeout(() => {}, 20000);");
  const timedOut = guard.checkEstop({ script: slow, env: {}, timeoutMs: 300, totalMs: 600 });
  assert.equal(timedOut.blocked, true);
  assert.match(timedOut.reason, /failing closed/);
  const throwingSpawn = guard.checkEstop({ script: cases.unknownExit, env: {}, spawn: () => { throw new Error("EPERM"); } });
  assert.equal(throwingSpawn.blocked, true);
});

test("checkEstop strips NODE_OPTIONS from the child and honours HERMES_ESTOP_CHECK_SCRIPT", (t) => {
  const dir = tempDir(t);
  const script = stubScript(dir, 'if (process.env.NODE_OPTIONS) process.exit(2); console.log(JSON.stringify({blocked:false}));');
  const env = { HERMES_ESTOP_CHECK_SCRIPT: script, NODE_OPTIONS: "--require nonexistent-module" };
  assert.equal(guard.resolveCheckScript(env), script);
  assert.equal(guard.resolveCheckScript({}), guard.DEFAULT_CHECK_SCRIPT);
  assert.deepEqual(guard.checkEstop({ env }), { blocked: false, reason: "" });
});

test("checkEstop asks once more when the first try gets no answer, and believes the second", () => {
  const slow = { error: new Error("spawnSync ETIMEDOUT"), status: null };
  const say = (status, body) => ({ status, stdout: JSON.stringify(body) });
  const clear = say(0, { blocked: false });
  const ask = (...answers) => {
    const waits = [];
    const spawn = (_node, _args, options) => {
      waits.push(options.timeout);
      const answer = answers[waits.length - 1];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const { blocked } = guard.checkEstop({ script: guardPath, env: {}, spawn });
    return { blocked, waits };
  };
  assert.deepEqual([guard.CHECK_TIMEOUT_MS, guard.CHECK_TOTAL_MS], [10000, 30000]);
  for (const none of [slow, new Error("EAGAIN"), { status: 2, stdout: "" }, { status: 0, stdout: "not json" }]) {
    const passed = ask(none, clear);
    assert.deepEqual([passed.blocked, passed.waits.length], [false, 2]);
    assert.ok(passed.waits[1] > 29000 && passed.waits[1] <= 30000, "the second try gets what is left of 30 s");
    assert.equal(ask(none, none).blocked, true, "no answer twice");
    assert.equal(ask(none, none).waits.length, 2, "never a third try");
    assert.equal(ask(none, say(10, { blocked: true })).blocked, true);
  }
  for (const no of [say(10, { blocked: true }), say(3, { blocked: true }), say(0, { blocked: true }), say(2, { blocked: true })]) {
    assert.deepEqual(ask(no, clear), { blocked: true, waits: [10000] }, "a clear no is not asked again");
  }
});

test("checkEstop: both tries together stay inside the total time", (t) => {
  const slow = stubScript(tempDir(t), "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000);");
  const started = performance.now();
  assert.equal(guard.checkEstop({ script: slow, env: {}, timeoutMs: 500, totalMs: 1200 }).blocked, true);
  const took = performance.now() - started;
  assert.ok(took >= 1000 && took < 3000, `${took} ms`);
});

// ---- checkEstop against the shared ai-rules parser (temp ESTOP files only) ----

test("real estop.mjs: none, lapsed and released allow; active, empty and corrupt refuse", { skip: !haveRealScript && `no estop.mjs at ${realScript}` }, (t) => {
  const dir = tempDir(t);
  const cases = [
    ["none", null, false],
    ["lapsed", '{"active":true,"expires_at":"2020-01-01T00:00:00Z"}', false],
    ["released", '{"active":false}', false],
    ["active", JSON.stringify({ active: true, expires_at: new Date(Date.now() + 3_600_000).toISOString() }), true],
    ["empty", "", true],
    ["corrupt", "{not json", true],
  ];
  for (const [name, content, blocked] of cases) {
    const sub = path.join(dir, name);
    mkdirSync(sub);
    const estopPath = path.join(sub, "ESTOP");
    if (content !== null) writeFileSync(estopPath, content);
    const v = guard.checkEstop({ script: realScript, env: { ...process.env, HERMES_ESTOP_PATH: estopPath } });
    assert.equal(v.blocked, blocked, `${name}: ${v.reason}`);
    if (name === "corrupt") assert.match(v.reason, /corrupt|tampered/i);
  }
});

// ---- inspectFrame ----

test("inspectFrame passes non-invoke frames and invokes while clear", () => {
  let calls = 0;
  const counting = () => { calls += 1; return CLEAR(); };
  assert.equal(guard.inspectFrame(Buffer.from(JSON.stringify({ type: "event", event: "tick", seq: 1 })), counting), null);
  assert.equal(guard.inspectFrame(Buffer.from(JSON.stringify({ type: "res", id: "x", ok: true })), counting), null);
  assert.equal(guard.inspectFrame("node.invoke.request but not json", counting), null);
  assert.equal(calls, 0, "no ESTOP check for frames that are not invoke requests");
  assert.equal(guard.inspectFrame(Buffer.from(JSON.stringify(invokeFrame())), counting), null);
  assert.equal(calls, 1);
});

test("inspectFrame refuses an invoke while stopped: renamed frame keeps seq, result carries ESTOP_ACTIVE", () => {
  const d = guard.inspectFrame(Buffer.from(JSON.stringify(invokeFrame({ seq: 42, command: "file.write" }))), STOPPED);
  assert.ok(d);
  assert.equal(d.command, "file.write");
  assert.equal(d.rewritten.type, "event");
  assert.equal(d.rewritten.event, guard.REFUSED_EVENT);
  assert.equal(d.rewritten.seq, 42);
  assert.equal(d.rewritten.payload.paramsJSON, undefined, "parameters are dropped");
  assert.equal(d.result.type, "req");
  assert.equal(d.result.method, "node.invoke.result");
  assert.deepEqual(
    { id: d.result.params.id, nodeId: d.result.params.nodeId, ok: d.result.params.ok, code: d.result.params.error.code },
    { id: "inv-1", nodeId: "node-abc", ok: false, code: "ESTOP_ACTIVE" },
  );
  assert.match(d.result.params.error.message, /emergency stop/i);
});

test("inspectFrame fails closed when the check throws or returns nothing", () => {
  const frame = Buffer.from(JSON.stringify(invokeFrame()));
  const threw = guard.inspectFrame(frame, () => { throw new Error("kaboom"); });
  assert.ok(threw);
  assert.match(threw.reason, /failing closed/);
  assert.ok(guard.inspectFrame(frame, () => undefined));
});

test("inspectFrame still swallows a stopped invoke with no id (no result frame to send)", () => {
  const d = guard.inspectFrame(JSON.stringify({ type: "event", event: "node.invoke.request", payload: { command: "screen.snapshot" } }), STOPPED);
  assert.ok(d);
  assert.equal(d.result, null);
  assert.equal(d.rewritten.event, guard.REFUSED_EVENT);
});

// ---- installEstopGuard on a ws-like class ----

class FakeSocket extends EventEmitter {
  constructor() { super(); this.sent = []; }
  send(data) { this.sent.push(JSON.parse(data)); }
}

test("installEstopGuard: stopped invoke never reaches listeners as a request and is answered", () => {
  class Sock extends FakeSocket {}
  let stopped = true;
  const logs = [];
  assert.equal(guard.installEstopGuard(Sock, { check: () => (stopped ? STOPPED() : CLEAR()), log: (l) => logs.push(l) }), true);
  assert.equal(guard.installEstopGuard(Sock, { check: CLEAR }), false, "second install is a no-op");
  const ws = new Sock();
  const seen = [];
  ws.on("message", (data, isBinary) => seen.push({ frame: JSON.parse(data.toString("utf8")), isBinary }));
  ws.emit("message", Buffer.from(JSON.stringify(invokeFrame({ seq: 5 }))), false);
  assert.equal(seen[0].frame.event, guard.REFUSED_EVENT);
  assert.equal(seen[0].frame.seq, 5);
  assert.equal(seen[0].isBinary, false);
  assert.equal(ws.sent.length, 1);
  assert.equal(ws.sent[0].params.error.code, "ESTOP_ACTIVE");
  assert.match(logs[0], /refused node\.invoke system\.run/);

  stopped = false; // released or lapsed
  ws.emit("message", Buffer.from(JSON.stringify(invokeFrame({ seq: 6 }))), false);
  assert.equal(seen[1].frame.event, "node.invoke.request");
  assert.equal(ws.sent.length, 1, "nothing sent while clear");
  ws.emit("open");
  ws.emit("message", Buffer.from(JSON.stringify({ type: "event", event: "tick", seq: 7 })), false);
  assert.equal(seen[2].frame.event, "tick");
});

test("installEstopGuard: a failing send still swallows the request", () => {
  class Sock extends FakeSocket { send() { throw new Error("socket closed"); } }
  const logs = [];
  guard.installEstopGuard(Sock, { check: STOPPED, log: (l) => logs.push(l) });
  const ws = new Sock();
  const seen = [];
  ws.on("message", (data) => seen.push(JSON.parse(data.toString("utf8")).event));
  ws.emit("message", Buffer.from(JSON.stringify(invokeFrame())), false);
  assert.deepEqual(seen, [guard.REFUSED_EVENT]);
  assert.ok(logs.some((l) => /could not send refusal/.test(l)));
});

test("installEstopGuard rejects a class without emit", () => {
  assert.throws(() => guard.installEstopGuard(function NoEmit() {}), /no emit/);
});

// ---- preload wiring: `node --require guard openclaw.mjs` ----

function fakeInstall(dir, { withWs = true } = {}) {
  const pkg = path.join(dir, "node_modules", "openclaw");
  mkdirSync(pkg, { recursive: true });
  if (withWs) {
    const ws = path.join(dir, "node_modules", "ws");
    mkdirSync(path.join(ws, "lib"), { recursive: true });
    writeFileSync(path.join(ws, "package.json"), '{"name":"ws","version":"0.0.0-test","main":"lib/websocket.js"}');
    writeFileSync(path.join(ws, "lib", "websocket.js"), [
      "const { EventEmitter } = require('node:events');",
      "class WebSocket extends EventEmitter { constructor() { super(); this.sent = []; } send(d) { this.sent.push(JSON.parse(d)); } }",
      "module.exports = WebSocket;",
    ].join("\n"));
  }
  // Loads ws the way the OpenClaw gateway client does (createRequire + ws/package.json).
  writeFileSync(path.join(pkg, "openclaw.mjs"), [
    "import { createRequire } from 'node:module';",
    "import path from 'node:path';",
    "const require = createRequire(import.meta.url);",
    "const root = path.dirname(require.resolve('ws/package.json'));",
    "const WebSocket = require(path.join(root, 'lib/websocket.js'));",
    "const ws = new WebSocket();",
    "let got = null;",
    "ws.on('message', (d) => { got = JSON.parse(d.toString('utf8')).event; });",
    "ws.emit('message', Buffer.from(JSON.stringify({type:'event',event:'node.invoke.request',seq:1,payload:{id:'i1',nodeId:'n1',command:'system.run'}})), false);",
    "console.log(JSON.stringify({ got, sent: ws.sent.map((f) => f.params && f.params.error && f.params.error.code) }));",
  ].join("\n"));
  return path.join(pkg, "openclaw.mjs");
}

function runPreloaded(entry, env) {
  return spawnSync(process.execPath, ["--require", guardPath, entry], { env, encoding: "utf8", timeout: 30000 });
}

test("preload attaches to the ws copy OpenClaw loads and refuses while a temp ESTOP is active", (t) => {
  const dir = tempDir(t);
  const entry = fakeInstall(dir);
  const stopped = stubScript(dir, 'console.log(JSON.stringify({blocked:true,corrupt:false,reason:"temp stop"})); process.exit(10);');
  const clear = stubScript(dir, 'console.log(JSON.stringify({blocked:false,corrupt:false,reason:null}));');
  const base = { ...process.env, NODE_OPTIONS: "" };

  const refused = runPreloaded(entry, { ...base, HERMES_ESTOP_CHECK_SCRIPT: stopped });
  assert.equal(refused.status, 0, refused.stderr);
  assert.deepEqual(JSON.parse(refused.stdout.trim()), { got: guard.REFUSED_EVENT, sent: ["ESTOP_ACTIVE"] });
  assert.match(refused.stderr, /openclaw-estop-guard: refused node\.invoke system\.run: temp stop/);

  const allowed = runPreloaded(entry, { ...base, HERMES_ESTOP_CHECK_SCRIPT: clear });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout.trim()), { got: "node.invoke.request", sent: [] });
});

test("preload with the real parser and a temp ESTOP path", { skip: !haveRealScript && `no estop.mjs at ${realScript}` }, (t) => {
  const dir = tempDir(t);
  const entry = fakeInstall(dir);
  const estopPath = path.join(dir, "hermes", "ESTOP");
  mkdirSync(path.dirname(estopPath));
  const env = { ...process.env, NODE_OPTIONS: "", HERMES_ESTOP_CHECK_SCRIPT: realScript, HERMES_ESTOP_PATH: estopPath };

  writeFileSync(estopPath, JSON.stringify({ active: true, expires_at: new Date(Date.now() + 3_600_000).toISOString() }));
  const refused = runPreloaded(entry, env);
  assert.equal(refused.status, 0, refused.stderr);
  assert.equal(JSON.parse(refused.stdout.trim()).got, guard.REFUSED_EVENT);

  rmSync(estopPath); // released
  const allowed = runPreloaded(entry, env);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(JSON.parse(allowed.stdout.trim()).got, "node.invoke.request");
});

test("preload exits (fail closed) when it cannot find the ws module", (t) => {
  const dir = tempDir(t);
  const entry = fakeInstall(dir, { withWs: false });
  const res = runPreloaded(entry, { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" });
  assert.equal(res.status, 78, res.stdout + res.stderr);
  assert.match(res.stderr, /cannot attach/);
});

test("preload does nothing in processes that are not the OpenClaw entrypoint", () => {
  assert.equal(guard.isOpenClawEntrypoint(["node", path.join("x", "node_modules", "openclaw", "openclaw.mjs")]), true);
  assert.equal(guard.isOpenClawEntrypoint(["node", path.join("x", "other.mjs")]), false);
  assert.equal(guard.isOpenClawEntrypoint(["node"]), false);
});
