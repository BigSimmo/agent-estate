import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createLeaseSidecarServer } from "../../services/paperclip-lease-sidecar.mjs";
import {
  CLOUD_AGENT_SLUGS, CODER_AGENT_ADAPTERS, PaperclipCloudWorker, adaptersForRole, killStrays, strayPids, STRIPPED_ENV_KEYS, buildSanitizedChildEnv, originForLease, reapOldRunDirs,
  resolveAgentAdapterScript, resolveRunDir, runIsolatedChild,
} from "../paperclip-cloud-worker.mjs";

const SECRET_TOKEN = "worker-secret-" + "x".repeat(24);

// Windows process.kill terminates the child without invoking its SIGTERM handler.
const signalWorker = process.platform === "win32"
  ? "process.emit('SIGTERM')"
  : "process.kill(process.pid, 'SIGTERM')";

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "cloud-worker-test-"));
  const adapters = join(root, "adapters");
  const runs = join(root, "runs");
  mkdirSync(adapters);
  return { root, adapters, runs, done: () => rmSync(root, { recursive: true, force: true }) };
}

/** Fake adapter: records what the worker handed it in a side file, so tests can assert on the environment and
 *  arguments. It writes to a file, not stdout, because the worker's result filter rightly withholds a summary that
 *  echoes secret-named fields such as PAPERCLIP_API_KEY. */
function writeAdapter(dir, name, body) {
  writeFileSync(join(dir, name), body);
}
const echoAdapter = (out) => `
import { writeFileSync } from "node:fs";
const keep = ["PAPERCLIP_RUN_ID","PAPERCLIP_API_KEY","PAPERCLIP_WORKER_LEASE_ID","PAPERCLIP_WORKER_TOKEN","PAPERCLIP_TASK_ID","PC_TASK_ORIGIN","PC_TASK_VIA","PAPERCLIP_API_URL","PAPERCLIP_PROMPT","PAPERCLIP_WRAPPER_TIMEOUT_MS","ANTHROPIC_API_KEY","OP_SERVICE_ACCOUNT_TOKEN"];
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), env: Object.fromEntries(keep.filter(k => k in process.env).map(k => [k, process.env[k]])) }));
console.log("adapter done");
`;

const defaultReceipt = (action, leaseId) => ({ ok: true, action, lease: { leaseId } });
const heartbeatReceipt = (leaseId, expiresAt = Date.now() + 60_000) => ({ ok: true, lease: { leaseId, expiresAt } });

/** A fetch stub for the sidecar: records calls, answers heartbeat/complete/release from the supplied handlers. */
function fakeSidecar({ heartbeat = () => 200, heartbeatBody = heartbeatReceipt, complete = () => 200, release = () => 200, receipt = defaultReceipt } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method || "GET", path: u.pathname, search: u.search, body,
      bytes: Buffer.byteLength(init.body ?? ""), auth: init.headers?.authorization, redirect: init.redirect });
    const [, id, action] = /\/worker-leases\/([^/]+)\/(heartbeat|complete|release)$/.exec(u.pathname) ?? [];
    const status = action === "heartbeat" ? await heartbeat(init) : action === "complete" ? await complete() : action === "release" ? release() : 200;
    const leaseId = decodeURIComponent(id ?? "");
    return { status, ok: status >= 200 && status < 300, json: async () => action === "heartbeat" ? heartbeatBody(leaseId) : receipt(action, leaseId) };
  };
  return { calls, fetchFn, of: (kind) => calls.filter((c) => c.path.endsWith(`/${kind}`)) };
}

function makeWorker(sb, over = {}) {
  const logs = [];
  const worker = new PaperclipCloudWorker({
    sidecarUrl: "http://sidecar.test",
    workerToken: SECRET_TOKEN,
    runsDir: sb.runs,
    adaptersDir: sb.adapters,
    estopPath: join(sb.root, "ESTOP"),
    cloudIntakePath: join(sb.root, "no-such-intake.mjs"),
    heartbeatMs: 40,
    postExitMs: 50,
    logFn: (m) => logs.push(m),
    baseEnv: { PATH: process.env.PATH, PAPERCLIP_WORKER_TOKEN: SECRET_TOKEN, ANTHROPIC_API_KEY: "sk-test", OP_SERVICE_ACCOUNT_TOKEN: "op-test", KEEP_ME: "1" },
    ...over,
  });
  worker.logs = logs;
  return worker;
}

const remoteLease = (over = {}) => ({
  leaseId: "lease-1", kind: "remote_run", agentSlug: "hermes-cloud", runId: "run-1", issueId: "task-9", identifier: "JOSA-560",
  runEnv: { PAPERCLIP_RUN_ID: "run-1", PAPERCLIP_API_KEY: "run-token-1", PAPERCLIP_TASK_ID: "task-9", PAPERCLIP_API_URL: "http://evil.test", NOT_PAPERCLIP: "x" },
  ...over,
});

test("a poll response delayed until after cancellation cannot start the adapter", async () => {
  const sb = sandbox();
  try {
    let deliver;
    let cancelled = false;
    const side = fakeSidecar({ heartbeat: () => cancelled ? 409 : 200 });
    const worker = makeWorker(sb, { fetchFn: (url, init) => new URL(url).pathname.endsWith("/poll")
      ? new Promise((resolve) => { deliver = resolve; }) : side.fetchFn(url, init),
    spawnFn: () => assert.fail("spawned after the lease was cancelled") });
    const run = worker.pollOnce();
    cancelled = true;
    deliver({ status: 200, ok: true, json: async () => ({ lease: remoteLease({ expiresAt: Date.now() + 60_000 }) }) });
    const r = await run;
    assert.equal(r.status, "fenced");
    assert.equal(r.fencedStatus, 409);
    assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/heartbeat"]);
  } finally { sb.done(); }
});

test("shutdown drains a delayed poll body and releases its lease without adapter setup", async () => {
  const sb = sandbox();
  try {
    let readBody;
    let deliver;
    let settling;
    let confirmRelease;
    const reading = new Promise((resolve) => { readBody = resolve; });
    const releaseSent = new Promise((resolve) => { settling = resolve; });
    const side = fakeSidecar({ receipt: () => new Promise((resolve) => { confirmRelease = resolve; settling(); }) });
    const worker = makeWorker(sb, {
      fetchFn: (url, init) => new URL(url).pathname.endsWith("/poll")
        ? { status: 200, ok: true, json: () => new Promise((resolve) => { deliver = resolve; readBody(); }) }
        : side.fetchFn(url, init),
      importFn: () => assert.fail("set up an adapter after shutdown"),
      spawnFn: () => assert.fail("spawned after shutdown"),
    });
    const run = worker.pollOnce();
    await reading;
    let drained = false;
    const shutdown = worker.shutdown().then((r) => { drained = true; return r; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(drained, false, "drain finished before the delayed lease was read");
    deliver({ lease: remoteLease() });
    await releaseSent;
    assert.equal(drained, false, "drain finished without a release receipt");
    confirmRelease(defaultReceipt("release", "lease-1"));
    const r = await run;
    assert.equal(r.status, "released");
    assert.equal(r.closed, true);
    assert.equal((await shutdown).status, "drained");
    assert.equal(existsSync(sb.runs), false);
    assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/release"]);
    assert.deepEqual(side.of("release")[0].body, { workerId: worker.workerId, exitCode: 143, reason: "worker_shutdown" });
    assert.equal((await worker.pollOnce()).status, "stopping");
    assert.equal((await worker.executeLease(remoteLease())).status, "stopping");
    assert.equal(side.of("release").length, 1);
  } finally { sb.done(); }
});

test("shutdown during adapter setup releases the known lease without a heartbeat or spawn", async () => {
  const sb = sandbox();
  try {
    let finishSetup;
    let enterSetup;
    const settingUp = new Promise((resolve) => { enterSetup = resolve; });
    const side = fakeSidecar();
    const worker = makeWorker(sb, {
      fetchFn: side.fetchFn,
      importFn: () => new Promise((resolve) => { finishSetup = resolve; enterSetup(); }),
      spawnFn: () => assert.fail("spawned after shutdown"),
    });
    const run = worker.executeLease(remoteLease());
    await settingUp;
    const shutdown = worker.shutdown();
    let evaluatedOrigin = false;
    finishSetup({ originEnv: () => { evaluatedOrigin = true; return {}; } });
    const r = await run;
    assert.equal(evaluatedOrigin, false);
    assert.equal(r.status, "released");
    assert.equal(r.closed, true);
    assert.equal((await shutdown).status, "drained");
    assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/release"]);
  } finally { sb.done(); }
});

for (const [name, options] of [
  ["non-200", { heartbeat: () => 202 }],
  ["negative receipt", { heartbeatBody: (id) => ({ ...heartbeatReceipt(id), ok: false }) }],
  ["wrong lease", { heartbeatBody: () => heartbeatReceipt("other-lease") }],
  ["expired lease", { heartbeatBody: (id) => heartbeatReceipt(id, Date.now() - 1) }],
  ["missing expiry", { heartbeatBody: (id) => ({ ok: true, lease: { leaseId: id } }) }],
  ["malformed JSON", { heartbeatBody: () => { throw new Error("raw-heartbeat-marker"); } }],
  ["transport error", { heartbeat: () => { throw new Error("raw-heartbeat-marker"); } }],
]) {
  test(`pre-spawn heartbeat rejects ${name} without running or settling the lease`, async () => {
    const sb = sandbox();
    try {
      const side = fakeSidecar(options);
      const worker = makeWorker(sb, { fetchFn: side.fetchFn });
      const r = await worker.executeLease(remoteLease(), { runnerOverride: () => assert.fail("ran without a confirmed lease") });
      assert.equal(r.closed, false);
      assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/heartbeat"]);
      assert.equal(side.of("heartbeat")[0].redirect, "error");
      assert.doesNotMatch(worker.logs.join("\n"), /raw-heartbeat-marker/);
    } finally { sb.done(); }
  });
}

for (const [stop, http, outcome] of [["shutdown", 200, "released"], ["ESTOP", 200, "frozen"], ["shutdown", 409, "fenced"]]) {
  test(`${stop} while confirmation is pending prevents spawn after a late heartbeat HTTP ${http}`, async () => {
    const sb = sandbox();
    try {
      let entered;
      let respond;
      const awaitingHeartbeat = new Promise((resolve) => { entered = resolve; });
      const side = fakeSidecar({ heartbeat: ({ signal }) => new Promise((resolve) => {
        respond = resolve;
        entered(signal);
      }) });
      const worker = makeWorker(sb, { fetchFn: side.fetchFn });
      const run = worker.executeLease(remoteLease(), { runnerOverride: () => assert.fail("ran after stop") });
      const signal = await awaitingHeartbeat;
      let shutdown;
      if (stop === "shutdown") {
        shutdown = worker.shutdown();
        assert.equal(signal.aborted, true);
      } else {
        writeFileSync(worker.estopPath, "synthetic freeze\n");
      }
      respond(http);
      const r = await run;
      if (shutdown) assert.equal((await shutdown).status, "drained");
      assert.equal(r.status, outcome);
      assert.equal(r.closed, outcome === "released");
      assert.equal(worker.active.size, 0);
      assert.deepEqual(side.calls.map(({ path }) => path), outcome === "released"
        ? ["/worker-leases/lease-1/heartbeat", "/worker-leases/lease-1/release"]
        : ["/worker-leases/lease-1/heartbeat"]);
    } finally { sb.done(); }
  });
}

test("the worker runs exactly the two cloud seats", () => {
  assert.deepEqual([...CLOUD_AGENT_SLUGS].sort(), ["hermes-cloud", "openclaw-cloud"]);
  assert.throws(() => resolveAgentAdapterScript("codex"));
  assert.throws(() => resolveAgentAdapterScript(""));
  assert.match(resolveAgentAdapterScript("openclaw-cloud", "/a"), /run-openclaw\.mjs$/);
});

test("coder role: runs codex and claude-cli only, hands cloud seats back, and refuses an unknown role", async () => {
  assert.deepEqual(Object.keys(CODER_AGENT_ADAPTERS).sort(), ["claude-cli", "codex"]);
  assert.equal(adaptersForRole(undefined).role, "cloud");
  assert.throws(() => adaptersForRole("codr"), /Unknown worker role/);
  const sb = sandbox();
  try {
    const out = join(sb.root, "out.json");
    writeAdapter(sb.adapters, "run-codex.mjs", echoAdapter(out));
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", echoAdapter(out));
    const sidecar = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: sidecar.fetchFn, role: "coder", killStraysFn: async () => true });
    assert.match(worker.workerId, /^coder-/);
    const refused = await worker.executeLease(remoteLease());
    assert.equal(refused.reason, "agent_not_cloud_executable");
    assert.equal(existsSync(out), false);
    const ran = await worker.executeLease(remoteLease({ agentSlug: "codex" }));
    assert.equal(ran.status, "completed");
    assert.equal("PAPERCLIP_WORKER_TOKEN" in JSON.parse(readFileSync(out, "utf8")).env, false);
  } finally { sb.done(); }
});

test("coder role: a command left in a session of its own is stopped, on a normal end and on an abort", { skip: process.platform === "win32" }, async () => {
  for (const abort of [false, true]) {
    const sb = sandbox();
    try {
      const pidFile = join(sb.root, "pid");
      // The grandchild leaves the adapter's process group, as Claude Code's shell commands do.
      writeAdapter(sb.adapters, "run-codex.mjs", `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" }); c.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); ${abort ? "setInterval(() => {}, 1000);" : ""}`);
      const alive = (p) => { try { return !/^State:\s+Z/m.test(readFileSync(`/proc/${p}/status`, "utf8")); } catch { return false; } };
      const listFn = () => existsSync(pidFile) ? [Number(readFileSync(pidFile, "utf8"))].filter(alive) : [];
      let beats = 0;
      const sidecar = fakeSidecar({ heartbeat: () => (abort && ++beats > 1 && existsSync(pidFile) ? 409 : 200) });
      const worker = makeWorker(sb, { fetchFn: sidecar.fetchFn, role: "coder", heartbeatMs: 100, killStraysFn: () => killStrays({ listFn, waitMs: 20 }) });
      const done = await worker.executeLease(remoteLease({ agentSlug: "codex" }));
      assert.equal(done.status, abort ? "fenced" : "completed");
      assert.equal(alive(Number(readFileSync(pidFile, "utf8"))), false);
    } finally { sb.done(); }
  }
});

test("coder role: takes no job while the readiness check fails or after a clear-up that did not work", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-codex.mjs", "");
    const sidecar = fakeSidecar();
    let ok = false;
    const worker = makeWorker(sb, { fetchFn: sidecar.fetchFn, role: "coder", readyFn: async () => ({ ok, detail: "x" }), killStraysFn: async () => false });
    assert.equal((await worker.pollOnce()).status, "not_ready");
    assert.equal(sidecar.calls.length, 0);
    ok = true;
    assert.notEqual((await worker.pollOnce()).status, "not_ready");
    await worker.executeLease(remoteLease({ agentSlug: "codex" }));
    assert.equal((await worker.pollOnce()).status, "not_ready");
  } finally { sb.done(); }
});

test("stray processes: only this service's own group counts, and never this process", () => {
  const files = { "/proc/self/cgroup": "0::/system.slice/paperclip-coder-worker.service\n", "/sys/fs/cgroup/system.slice/paperclip-coder-worker.service/cgroup.procs": "10\n11\n12\n" };
  assert.deepEqual(strayPids({ pid: 10, readFn: (f) => files[f] }), [11, 12]);
  assert.equal(strayPids({ readFn: () => "0::/user.slice/session-1.scope\n" }), null);
});

test("child env: secrets and the worker key are stripped, the lease id is added", () => {
  const env = buildSanitizedChildEnv({ baseEnv: Object.fromEntries(STRIPPED_ENV_KEYS.map((k) => [k, "v"]).concat([["KEEP", "1"]])), leaseId: "L", extraEnv: { X: "2" } });
  for (const k of STRIPPED_ENV_KEYS) assert.equal(k in env, false, k);
  assert.equal(env.KEEP, "1");
  assert.equal(env.X, "2");
  assert.equal(env.PAPERCLIP_WORKER_LEASE_ID, "L");
  assert.throws(() => buildSanitizedChildEnv({ baseEnv: {} }));
});

test("origin: with no intake module the run is marked as not Josh's (fail closed)", async () => {
  const r = await originForLease({ issue: { createdByUserId: "u1" }, intakePath: "/nonexistent/intake.mjs" });
  assert.equal(r.cloud, true);
  assert.equal(r.env.PC_TASK_ORIGIN, "hermes-cloud");
  assert.equal(r.env.PC_TASK_VIA, "paperclip");
  const marked = await originForLease({ issue: { description: "pc-task-origin: grok" }, intakePath: "/nonexistent/intake.mjs" });
  assert.equal(marked.env.PC_TASK_VIA, "paperclip");
  assert.equal(marked.env.PC_TASK_ORIGIN, "hermes-cloud");
});

test("origin: the intake module decides when present (Josh's own task runs unmarked)", async () => {
  const r = await originForLease({
    issue: { createdByUserId: "u1" },
    importFn: async () => ({ originEnv: (task) => (task.createdBy.includes("josh") ? {} : { PC_TASK_ORIGIN: "x" }) }),
  });
  assert.equal(r.cloud, false);
});

test("a remote run executes the adapter with the run's identity and a clean env, then completes", async () => {
  const sb = sandbox();
  try {
    const out = join(sb.root, "seen.json");
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", echoAdapter(out));
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease(), { issue: { identifier: "JOSA-560" } });
    assert.equal(r.status, "completed");
    assert.equal(r.closed, true);
    assert.equal(r.exitCode, 0);
    const complete = side.of("complete")[0];
    assert.equal(complete.auth, `Bearer ${SECRET_TOKEN}`);
    assert.equal(complete.body.exitCode, 0);
    assert.equal(complete.body.summary.trim(), "adapter done");
    const seen = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(seen.env.PAPERCLIP_RUN_ID, "run-1");
    assert.equal(seen.env.PAPERCLIP_API_KEY, "run-token-1"); // the run's own token, not the worker key
    assert.equal(seen.env.PAPERCLIP_TASK_ID, "task-9");
    assert.equal(seen.env.PAPERCLIP_WORKER_LEASE_ID, "lease-1");
    assert.equal(seen.env.PAPERCLIP_API_URL, "http://127.0.0.1:3101"); // a server-supplied API url is ignored
    assert.equal("PAPERCLIP_PROMPT" in seen.env, false); // the adapter reads the task itself
    assert.equal(seen.env.PC_TASK_ORIGIN, "hermes-cloud");
    for (const k of ["PAPERCLIP_WORKER_TOKEN", "ANTHROPIC_API_KEY", "OP_SERVICE_ACCOUNT_TOKEN"]) assert.equal(k in seen.env, false, k);
    assert.deepEqual(seen.args, []);
    assert.equal(existsSync(r.runDir), false, "scratch dir removed after a clean run");
    assert.ok(!worker.logs.join("\n").includes(SECRET_TOKEN));
  } finally { sb.done(); }
});

test("openclaw-cloud gets --target cloud; its lease args are appended", async () => {
  const sb = sandbox();
  try {
    const out = join(sb.root, "seen.json");
    writeAdapter(sb.adapters, "run-openclaw.mjs", echoAdapter(out));
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    await worker.executeLease(remoteLease({ agentSlug: "openclaw-cloud", args: ["--session", "s1"] }));
    const seen = JSON.parse(readFileSync(out, "utf8"));
    assert.deepEqual(seen.args, ["--target", "cloud", "--session", "s1"]);
  } finally { sb.done(); }
});

test("a lease for any other seat is released unrun", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `require("node:fs").writeFileSync(${JSON.stringify(join(sb.root, "RAN"))}, "x")`);
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease({ agentSlug: "codex" }));
    assert.equal(r.status, "released");
    assert.equal(side.of("release").length, 1);
    assert.equal(side.of("release")[0].body.reason, "agent_not_cloud_executable");
    assert.equal(side.of("complete").length, 0);
    assert.equal(existsSync(join(sb.root, "RAN")), false);
  } finally { sb.done(); }
});

test("a non-zero adapter exit is reported as that exit code and the dir is kept", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `console.log("boom"); process.exit(4);`);
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease());
    assert.equal(r.status, "failed");
    assert.equal(r.exitCode, 4);
    assert.equal(side.of("complete")[0].body.exitCode, 4);
    assert.equal(existsSync(r.runDir), true);
  } finally { sb.done(); }
});

test("a run past its timeout is killed and reported as 124", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `setInterval(() => {}, 1000);`);
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease({ timeoutMs: 300 }));
    assert.equal(r.exitCode, 124);
    assert.equal(side.of("complete")[0].body.exitCode, 124);
  } finally { sb.done(); }
});

test("a fenced lease (heartbeat 409) kills the child, reports nothing, keeps the dir", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `setInterval(() => {}, 1000);`);
    let calls = 0;
    const side = fakeSidecar({ heartbeat: () => ++calls === 1 ? 200 : 409 });
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease());
    assert.equal(r.status, "fenced");
    assert.equal(r.fencedStatus, 409);
    assert.equal(r.runDirPreserved, true);
    assert.equal(existsSync(r.runDir), true);
    assert.equal(side.of("complete").length, 0);
  } finally { sb.done(); }
});

for (const [name, renewal, expected] of [
  ["HTTP error", { heartbeat: () => 503 }, "renewal_unconfirmed"],
  ["transport error", { heartbeat: () => { throw new Error("raw-heartbeat-marker"); } }, "renewal_unconfirmed"],
  ["wrong lease", { heartbeatBody: () => heartbeatReceipt("other-lease") }, "renewal_unconfirmed"],
  ["hung transport", { heartbeat: () => new Promise(() => {}) }, "lease_expired"],
]) {
  test(`renewal ${name} stops a real child without completing, releasing or replaying`, async () => {
    const sb = sandbox();
    try {
      writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `setInterval(() => {}, 1000);`);
      let attempts = 0;
      let renewalSignal;
      const side = fakeSidecar({
        heartbeat: (init) => {
          if (++attempts === 1) return 200;
          renewalSignal = init.signal;
          return renewal.heartbeat?.() ?? 200;
        },
        heartbeatBody: (id) => attempts === 1 ? heartbeatReceipt(id, Date.now() + 180) : renewal.heartbeatBody?.() ?? heartbeatReceipt(id),
      });
      const worker = makeWorker(sb, { fetchFn: side.fetchFn });
      const r = await worker.executeLease(remoteLease({ timeoutMs: 400 }));
      assert.equal(r.status, "fenced");
      assert.equal(r.fencedStatus, expected);
      assert.equal(r.closed, false);
      assert.equal(existsSync(r.runDir), true);
      assert.equal(renewalSignal.aborted, true);
      assert.deepEqual(side.calls.map(({ path }) => path), Array(2).fill("/worker-leases/lease-1/heartbeat"));
      assert.doesNotMatch(worker.logs.join("\n"), /raw-heartbeat-marker/);
    } finally { sb.done(); }
  });
}

test("a valid renewal extends the watchdog; a later hang stops the child at the renewed deadline", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `setInterval(() => {}, 1000);`);
    let attempts = 0;
    let renewedUntil;
    const side = fakeSidecar({
      heartbeat: () => ++attempts <= 2 ? 200 : new Promise(() => {}),
      heartbeatBody: (id) => heartbeatReceipt(id, attempts === 1 ? Date.now() + 180 : (renewedUntil = Date.now() + 300)),
    });
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease({ timeoutMs: 650 }));
    assert.equal(r.status, "fenced");
    assert.equal(r.fencedStatus, "lease_expired");
    assert.ok(Date.now() >= renewedUntil - 2, "the original watchdog did not fence the renewed lease");
    assert.deepEqual(side.calls.map(({ path }) => path), Array(3).fill("/worker-leases/lease-1/heartbeat"));
  } finally { sb.done(); }
});

for (const scenario of ["wrong lease", "missing lease", "lease expires before retry"]) {
  test(`completion stays unresolved without a resend: ${scenario}`, async () => {
    const sb = sandbox();
    try {
      let attempts = 0;
      const side = fakeSidecar({
        heartbeatBody: (id) => heartbeatReceipt(id, Date.now() + 500),
        complete: () => ++attempts === 1 ? 503 : 200,
        receipt: (action, id) => attempts === 1
          ? { error: "ownership_unconfirmed", leaseId: scenario === "wrong lease" ? "other" : scenario === "missing lease" ? undefined : id }
          : defaultReceipt(action, id),
      });
      const worker = makeWorker(sb, {
        fetchFn: side.fetchFn, completionRetryMs: scenario === "lease expires before retry" ? 600 : 1,
      });
      const result = await worker.executeLease(remoteLease(), { runnerOverride: () => ({ exitCode: 0, stdout: "ok" }) });
      if (scenario === "lease expires before retry") {
        assert.equal(attempts, 2, "heartbeats continue through completion so a slow proof can retry");
        assert.equal(result.status, "completed");
        return;
      }
      assert.equal(attempts, 1);
      assert.equal(result.status, "completion_unresolved");
      assert.equal(worker.unresolvedCompletions, 1);
      assert.ok(existsSync(result.runDir));
      assert.equal(side.of("release").length, 0);
    } finally { sb.done(); }
  });
}

test("the same completion is sent again only while the sidecar says nothing is settled, and never after a stop", async () => {
  const run = async (codes, during) => {
    const sb = sandbox();
    try {
      let code;
      let worker;
      const side = fakeSidecar({
        complete: () => { code = codes.shift(); during?.(worker); if (code === null) throw new Error("lost"); return code; },
        receipt: (action, id) => code === 503 ? { error: "ownership_unconfirmed", leaseId: id } : defaultReceipt(action, id),
      });
      worker = makeWorker(sb, { fetchFn: side.fetchFn, completionRetryMs: 1 });
      const r = await worker.executeLease(remoteLease(), { runnerOverride: () => ({ exitCode: 0, stdout: "ok" }) });
      const sent = side.of("complete");
      assert.equal(new Set(sent.map(({ body }) => JSON.stringify(body))).size, 1);
      return [sent.length, r.closed, r.statusCode ?? null, worker.unresolvedCompletions];
    } finally { sb.done(); }
  };
  assert.deepEqual((await run([503, 503, 200])).slice(0, 2), [3, true]);
  assert.deepEqual(await run([503, null, 200]), [2, false, null, 1]);
  assert.deepEqual(await run([503, 200], (worker) => { worker.stopping = true; }), [1, false, 503, 1]);
  assert.deepEqual(await run([503, 200], (worker) => { writeFileSync(worker.estopPath, "synthetic test stop"); }), [1, false, 503, 1]);
});

test("a completion is asked again at once after a long wait, but not in a tight loop after a quick answer", async () => {
  for (const [replyMs, atLeast, under] of [[450, 80, 300], [0, 380, 1000]]) {
    const sb = sandbox();
    try {
      let answeredAt;
      let gap;
      let asked = 0;
      const side = fakeSidecar({
        complete: async () => {
          if (asked++) { gap = Date.now() - answeredAt; return 200; }
          await new Promise((resolve) => setTimeout(resolve, replyMs));
          answeredAt = Date.now();
          return 503;
        },
        receipt: (action, id) => asked === 1 ? { error: "ownership_unconfirmed", leaseId: id } : defaultReceipt(action, id),
      });
      const worker = makeWorker(sb, { fetchFn: side.fetchFn, completionRetryMs: 400 });
      const r = await worker.executeLease(remoteLease(), { runnerOverride: () => ({ exitCode: 0, stdout: "ok" }) });
      assert.equal(r.closed, true);
      assert.ok(gap >= atLeast && gap < under, `reply after ${replyMs} ms, asked again ${gap} ms later`);
    } finally { sb.done(); }
  }
});

test("a 410 on complete is treated as fenced", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `console.log("ok")`);
    const side = fakeSidecar({ complete: () => 410 });
    const worker = makeWorker(sb, { fetchFn: side.fetchFn, heartbeatMs: 60_000 });
    const r = await worker.executeLease(remoteLease());
    assert.equal(r.status, "fenced");
    assert.equal(r.fencedStatus, 410);
    assert.equal(r.closed, false);
    assert.equal(existsSync(r.runDir), true);
    assert.equal(side.of("complete").length, 1);
    assert.equal(side.of("release").length, 0);
  } finally { sb.done(); }
});

for (const [name, options, status, statusCode] of [
  ["413", { complete: () => 413 }, "completion_unresolved", 413],
  ["409", { complete: () => 409 }, "fenced", 409],
  ["502", { complete: () => 502 }, "completion_unresolved", 502],
  ["redirect", { complete: () => 307 }, "completion_unresolved", 307],
  ["accepted but not completed", { complete: () => 202 }, "completion_unresolved", 202],
  ["empty", { complete: () => 204, receipt: () => undefined }, "completion_unresolved", 204],
  ["malformed JSON", { receipt: () => { throw new SyntaxError("raw-response-marker"); } }, "completion_unresolved", 200],
  ["missing lease", { receipt: () => ({ ok: true, action: "complete" }) }, "completion_unresolved", 200],
  ["wrong lease", { receipt: () => defaultReceipt("complete", "other-lease") }, "completion_unresolved", 200],
  ["wrong run", { receipt: (action, leaseId) => ({ ok: true, action, lease: { leaseId, runId: "other-run", issueId: "task-9" } }) }, "completion_unresolved", 200],
  ["wrong issue", { receipt: (action, leaseId) => ({ ok: true, action, lease: { leaseId, runId: "run-1", issueId: "other-issue" } }) }, "completion_unresolved", 200],
  ["wrong issue in disposition", { receipt: (action, id) => ({ ...defaultReceipt(action, id), disposition: { issueId: "other-issue" } }) }, "completion_unresolved", 200],
  ["wrong action", { receipt: () => defaultReceipt("release", "lease-1") }, "completion_unresolved", 200],
  ["negative receipt", { receipt: () => ({ ...defaultReceipt("complete", "lease-1"), ok: false }) }, "completion_unresolved", 200],
  ["transport error", { complete: () => { throw new Error("raw-response-marker"); } }, "completion_unresolved", null],
]) {
  test(`completion ${name} is not closed and keeps evidence without replay`, async () => {
    const sb = sandbox();
    try {
      const side = fakeSidecar(options);
      const worker = makeWorker(sb, { fetchFn: side.fetchFn });
      const r = await worker.executeLease(remoteLease(), {
        runnerOverride: ({ runDir }) => {
          writeFileSync(join(runDir, "evidence"), "synthetic evidence");
          return { exitCode: 0, stdout: "synthetic-output-marker" };
        },
      });
      assert.equal(r.status, status);
      assert.equal(r.statusCode, statusCode);
      if (statusCode === 200) assert.equal(r.reason, "unverified_receipt");
      assert.equal(r.exitCode, 0);
      assert.equal(r.closed, false);
      assert.equal(r.runDirPreserved, true);
      assert.equal(existsSync(join(r.runDir, "evidence")), true);
      assert.equal(existsSync(join(r.runDir, ".completion-unresolved")), true);
      assert.deepEqual(worker.preservedRunDirs, [r.runDir]);
      assert.equal(side.of("complete").length, 1);
      assert.equal(side.of("complete")[0].redirect, "error");
      assert.equal(side.of("release").length, 0);
      assert.match(worker.logs.join("\n"), /completion unresolved/);
      assert.doesNotMatch(worker.logs.join("\n"), /raw-response-marker|synthetic-output-marker/);
    } finally { sb.done(); }
  });
}

test("ESTOP appearing mid-run stops the child without waiting for the sidecar", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `setInterval(() => {}, 1000);`);
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    setTimeout(() => writeFileSync(join(sb.root, "ESTOP"), '{"reason":"test"}'), 80);
    const r = await worker.executeLease(remoteLease());
    assert.equal(r.status, "fenced");
    assert.equal(r.fencedStatus, "estop");
    assert.equal(side.of("complete").length, 0);
  } finally { sb.done(); }
});

test("ESTOP active: no claim is made", async () => {
  const sb = sandbox();
  try {
    writeFileSync(join(sb.root, "ESTOP"), "stop");
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.pollOnce();
    assert.equal(r.status, "frozen");
    assert.equal(side.calls.length, 0);
  } finally { sb.done(); }
});

test("poll: 204 is idle, an error status is reported, a lease is executed", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `console.log("hi")`);
    const responses = [{ status: 204 }, { status: 503 }, { status: 200, body: { lease: remoteLease(), issue: { identifier: "JOSA-560" } } }];
    const calls = [];
    const fetchFn = async (url, init = {}) => {
      calls.push(url);
      if (/\/worker-leases\/poll/.test(url)) {
        const r = responses.shift();
        return { status: r.status, ok: r.status < 300, json: async () => r.body };
      }
      return { status: 200, ok: true, json: async () => url.endsWith("/heartbeat")
        ? heartbeatReceipt("lease-1") : defaultReceipt("complete", "lease-1") };
    };
    const worker = makeWorker(sb, { fetchFn });
    assert.equal((await worker.pollOnce()).status, "idle");
    const err = await worker.pollOnce();
    assert.deepEqual([err.status, err.statusCode], ["poll_error", 503]);
    assert.equal((await worker.pollOnce()).status, "completed");
    assert.match(calls[0], /\/worker-leases\/poll\?wait=15s&workerId=cloud-/);
  } finally { sb.done(); }
});

test("a result that matches the patient-details filter has the number hidden and still reports success", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `console.log("Patient name: Jane Citizen, UMRN A1234567")`);
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease());
    assert.equal(r.status, "completed");
    const body = side.of("complete")[0].body;
    assert.equal(body.exitCode, 0);
    assert.equal(body.summary.trim(), "Patient name: Jane Citizen, UMRN [patient number hidden]");
  } finally { sb.done(); }
});

test("completion cap counts serialized UTF-8 bytes and withholds all stdout one byte over the limit", async () => {
  const sb = sandbox();
  try {
    const limit = 256 * 1024;
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn, workerId: 'fixture-🌷-"' });
    const lease = remoteLease();
    const runDir = resolveRunDir({ runsDir: sb.runs, issueKey: lease.identifier, runId: lease.runId });
    const prefix = '🌷\n"\\'.repeat(20_000);
    const headBytes = Buffer.byteLength(JSON.stringify({ workerId: worker.workerId, exitCode: 0, worktreePath: runDir, summary: prefix }));
    const remaining = limit - headBytes;
    const fits = prefix + "🌷".repeat(Math.floor(remaining / 4)) + ".".repeat(remaining % 4);
    const run = (stdout) => worker.executeLease(lease, { runnerOverride: () => ({ exitCode: 0, stdout }) });

    const exact = await run(fits);
    assert.equal(side.of("complete")[0].bytes, limit);
    assert.ok(side.of("complete")[0].body.summary === fits, "exactly fitting stdout is unchanged");
    assert.equal(exact.closed, true);
    assert.equal(existsSync(exact.runDir), false);

    const over = await run(`${fits}b`);
    const sent = side.of("complete")[1];
    assert.ok(sent.bytes <= limit, `wire body was ${sent.bytes} bytes`);
    assert.match(sent.body.summary, /withheld.*size limit/i);
    assert.doesNotMatch(sent.body.summary, /🌷|aaaa/);
    assert.equal(sent.body.exitCode, 1, "missing delivery must not settle as success");
    assert.equal(over.exitCode, 0, "preserve the local adapter result");
    assert.equal(over.closed, true);
    assert.equal(over.status, "withheld");
    assert.equal(existsSync(over.runDir), true);
    assert.equal(side.of("complete").length, 2, "one POST per run");
  } finally { sb.done(); }
});

test("oversized stdout still goes through the patient-details filter before size withholding", async () => {
  const sb = sandbox();
  try {
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease(), {
      runnerOverride: () => ({ exitCode: 0, stdout: `Patient name: Synthetic Example, UMRN A1234567\n${"🌷".repeat(70_000)}` }),
    });
    const sent = side.of("complete")[0];
    assert.equal(r.status, "withheld");
    assert.equal(r.closed, true);
    assert.equal(sent.body.exitCode, 1);
    assert.match(sent.body.summary, /withheld.*size limit/i);
    assert.doesNotMatch(sent.body.summary, /Example|A1234567|🌷/);
    assert.ok(sent.bytes <= 256 * 1024);
  } finally { sb.done(); }
});

test("an oversized completion envelope alone is never sent", async () => {
  const sb = sandbox();
  try {
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn, workerId: "🌷".repeat(70_000) });
    const r = await worker.executeLease(remoteLease(), { runnerOverride: () => ({ exitCode: 0, stdout: "ok" }) });
    assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/heartbeat"]);
    assert.equal(r.status, "completion_unresolved");
    assert.equal(r.reason, "completion_body_too_large");
    assert.equal(r.closed, false);
    assert.equal(existsSync(r.runDir), true);
  } finally { sb.done(); }
});

test("boot housekeeping does not reap an old run with an unresolved completion", async () => {
  const sb = sandbox();
  try {
    const side = fakeSidecar({ complete: () => 413 });
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease(), { runnerOverride: () => ({ exitCode: 0, stdout: "ok" }) });
    const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    utimesSync(r.runDir, old, old);

    const restarted = makeWorker(sb, { fetchFn: side.fetchFn });
    assert.deepEqual(restarted.boot().reaped, []);
    assert.equal(existsSync(r.runDir), true);
    assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/heartbeat", "/worker-leases/lease-1/heartbeat", "/worker-leases/lease-1/complete"],
      "boot does not replay or release the unresolved completion");
  } finally { sb.done(); }
});

// Fetch's blocked ports in the Windows dynamic port range (1024 and above).
const fetchBlockedEphemeralPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000,
  6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

async function listenForFetch(server) {
  for (let attempt = 0; attempt < 10; attempt++) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    if (process.platform !== "win32" || !fetchBlockedEphemeralPorts.has(server.address().port)) return;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error("Could not allocate a loopback port for Fetch");
}

async function withLoopbackRun(verify) {
  const sb = sandbox();
  const runToken = "fixture-run-token";
  const sidecarEstop = join(sb.root, "ESTOP");
  const { createServer } = await import('node:http');
  const board = createServer((req,res) => res.end(JSON.stringify(req.url.endsWith('/agents')
    ? [{id:'hermes-cloud',name:'hermes-cloud',status:'idle'}] : req.url.includes('/heartbeat-runs/')
    ? {id:'fixture-run', agentId:'hermes-cloud',status:'running',issueId:'fixture-issue'}
    : {id:'fixture-issue', projectId:'fixture', assigneeAgentId:'hermes-cloud',status:'in_progress',executionRunId:'fixture-run'})));
  await listenForFetch(board);
  const stateDir = join(sb.root, "sidecar");
  mkdirSync(stateDir);
  const server = createLeaseSidecarServer({
    stateFile: join(stateDir, "state.json"),
    paperclipHost: "127.0.0.1", paperclipPort: board.address().port, remoteRunsOnly: true,
    automationKey: "", workerToken: "", workerTokenExpiresAt: "", workerTokenDisabled: true,
    companyId: "fixture", estopFile: sidecarEstop,
    verifyRunToken: async (token) => token === runToken ? { agentId: "hermes-cloud" } : null,
    workerKeys: {
      hasKeys: () => true,
      match: (token) => token === SECRET_TOKEN ? { ok: true, keyId: "fixture", profile: "cloud" } : { ok: false },
    },
  });
  try {
    await listenForFetch(server);
    const sidecarUrl = `http://127.0.0.1:${server.address().port}`;
    const headers = { authorization: `Bearer ${runToken}`, "content-type": "application/json" };
    const registered = await fetch(`${sidecarUrl}/remote-runs`, {
      method: "POST", headers, body: JSON.stringify({ runId: "fixture-run", env: { PAPERCLIP_TASK_ID: "fixture-issue" } }),
    });
    assert.equal(registered.status, 202);
    await registered.json();
    const readState = async () => {
      const res = await fetch(`${sidecarUrl}/remote-runs/fixture-run`, { headers });
      assert.equal(res.status, 200);
      return res.json();
    };
    await verify({ sb, sidecarUrl, sidecarEstop, readState });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    board.close();
    sb.done();
  }
}

test("the loopback sidecar closes a withheld completion without marking it successful", async () => {
  await withLoopbackRun(async ({ sb, sidecarUrl, readState }) => {
    const worker = makeWorker(sb, { sidecarUrl, pollWaitSec: 0 });
    const r = await worker.pollOnce({ runnerOverride: () => ({ exitCode: 0, stdout: "🌷".repeat(70_000) }) });
    assert.equal(r.status, "withheld");
    assert.equal(r.closed, true);
    const state = await readState();
    assert.equal(state.status, "failed");
    assert.equal(state.exitCode, 1);
    assert.match(state.summary, /withheld.*size limit/i);
    assert.doesNotMatch(state.summary, /🌷/);
  });
});

test("shutdown stops a running child and hands the lease back as released", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `setInterval(() => {}, 1000);`);
    const side = fakeSidecar();
    const worker = makeWorker(sb, { fetchFn: side.fetchFn, heartbeatMs: 60_000 });
    const run = worker.executeLease(remoteLease());
    await new Promise((r) => setTimeout(r, 250));
    const drained = await worker.shutdown(5000);
    const r = await run;
    assert.equal(r.status, "released");
    assert.equal(r.closed, true);
    assert.deepEqual(drained, { status: "drained", pending: 0, unresolvedReleases: 0, unresolvedCompletions: 0 });
    assert.equal(side.of("release")[0].body.reason, "worker_shutdown");
    assert.equal(side.of("release")[0].body.exitCode, 143);
    assert.equal((await worker.pollOnce()).status, "stopping");
  } finally { sb.done(); }
});

for (const [name, options, http] of [
  ["refused", { release: () => 409 }, 409],
  ["disconnected", { release: () => { throw new Error("private-response-marker"); } }, null],
  ["accepted but not released", { release: () => 202 }, 202],
  ["wrong action", { receipt: (_, id) => defaultReceipt("complete", id) }, 200],
  ["wrong lease", { receipt: (action) => defaultReceipt(action, "other-lease") }, 200],
  ["wrong run", { receipt: (action, id) => ({ ok: true, action, lease: { leaseId: id, runId: "other-run", issueId: "task-9" } }) }, 200],
  ["wrong issue", { receipt: (action, id) => ({ ok: true, action, lease: { leaseId: id, runId: "run-1", issueId: "other-issue" } }) }, 200],
  ["wrong issue in disposition", { receipt: (action, id) => ({ ...defaultReceipt(action, id), disposition: { issueId: "other-issue" } }) }, 200],
  ["unlocked false", { receipt: (action, id) => ({ ...defaultReceipt(action, id), disposition: { issueId: "task-9", unlocked: false } }) }, 200],
  ["negative receipt", { receipt: (action, id) => ({ ...defaultReceipt(action, id), ok: false }) }, 200],
  ["malformed receipt", { receipt: () => { throw new Error("private-response-marker"); } }, 200],
]) {
  test(`shutdown reports release as unresolved without retrying: ${name}`, async () => {
    const sb = sandbox();
    try {
      let start;
      const started = new Promise((resolve) => { start = resolve; });
      const side = fakeSidecar(options);
      const worker = makeWorker(sb, { fetchFn: side.fetchFn });
      const run = worker.executeLease(remoteLease(), { runnerOverride: ({ abortSignal, runDir }) => {
        writeFileSync(join(runDir, "evidence"), "synthetic evidence");
        const stopped = once(abortSignal, "abort");
        start();
        return stopped.then(() => ({ exitCode: 143, fenced: true }));
      } });
      await started;
      const drained = await worker.shutdown();
      const r = await run;
      assert.equal(r.status, "release_unresolved");
      assert.equal(r.statusCode, http);
      assert.equal(r.closed, false);
      assert.equal(r.runDirPreserved, true);
      assert.equal(existsSync(join(r.runDir, ".release-unresolved")), true);
      assert.deepEqual(drained, { status: "drain_unresolved", pending: 0, unresolvedReleases: 1, unresolvedCompletions: 0 });
      assert.deepEqual(side.calls.map(({ path }) => path), ["/worker-leases/lease-1/heartbeat", "/worker-leases/lease-1/release"]);
      assert.equal(side.of("release")[0].redirect, "error");
      assert.match(worker.logs.join("\n"), /release unresolved/);
      assert.doesNotMatch(worker.logs.join("\n"), /private-response-marker|synthetic evidence/);
      const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      utimesSync(r.runDir, old, old);
      assert.deepEqual(worker.boot().reaped, []);
      assert.equal(existsSync(join(r.runDir, "evidence")), true);
    } finally { sb.done(); }
  });
}

test("shutdown reports pending work as unresolved if the drain grace expires", async () => {
  const sb = sandbox();
  try {
    let deliver;
    const worker = makeWorker(sb, { fetchFn: () => new Promise((resolve) => { deliver = resolve; }) });
    const poll = worker.pollOnce();
    assert.deepEqual(await worker.shutdown(0), { status: "drain_unresolved", pending: 1, unresolvedReleases: 0, unresolvedCompletions: 0 });
    deliver({ status: 204 });
    await poll;
  } finally { sb.done(); }
});

for (const [http, expectedExit] of [[200, 0], [409, 1]]) {
  test(`SIGTERM during --once exits ${expectedExit} after release HTTP ${http}`, async () => {
    await withLoopbackRun(async ({ sb, sidecarUrl, sidecarEstop, readState }) => {
      // Deliver the real poll response only after the worker has started draining.
      const preload = `import { writeFileSync } from 'node:fs';
      const fetchSidecar = globalThis.fetch;
      let releaseSent = false;
      globalThis.fetch = async (url, init) => {
        const path = new URL(url).pathname;
        if (path === '/worker-leases/poll') {
          const response = await fetchSidecar(url, init);
          return new Promise((resolve) => {
            const transport = setTimeout(() => process.exit(98), 2000);
            process.once('SIGTERM', () => setImmediate(() => {
              clearTimeout(transport);
              resolve(response);
            }));
            ${signalWorker};
          });
        }
        if (path.endsWith('/release') && !releaseSent) {
          releaseSent = true;
          if (${http} === 409) writeFileSync(${JSON.stringify(sidecarEstop)}, 'fixture freeze');
          const response = await fetchSidecar(url, init);
          if (response.status !== ${http}) process.exit(97);
          return response;
        }
        process.stderr.write('unexpected request: ' + path);
        process.exit(99);
      };`;
      const workerPath = fileURLToPath(new URL("../paperclip-cloud-worker.mjs", import.meta.url));
      const { err, stderr } = await new Promise((resolve) => {
        execFile(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, workerPath, "--once"], {
          env: {
            PAPERCLIP_WORKER_TOKEN: SECRET_TOKEN,
            PAPERCLIP_LEASE_SIDECAR_URL: sidecarUrl,
            PAPERCLIP_CLOUD_WORKER_RUNS_DIR: sb.runs,
            PAPERCLIP_ESTOP_FILE: join(sb.runs, "estop"),
          },
          timeout: 3000,
        }, (err, _stdout, stderr) => resolve({ err, stderr }));
      });
      assert.equal(err ? err.code : 0, expectedExit, stderr);
      assert.equal(stderr, expectedExit ? "[cloud-worker] Shutdown drain unresolved (pending=0; unverified releases=1; unverified completions=0)\n" : "");
      if (http === 200) {
        const state = await readState();
        assert.equal(state.status, "failed");
        assert.equal(state.exitCode, 143);
        assert.equal(state.summary, "worker_shutdown");
      }
    });
  });
}

test("SIGTERM during an in-flight completion exits 1 if the response disconnects", async () => {
  const sb = sandbox();
  try {
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `import { writeFileSync } from "node:fs";
writeFileSync("evidence", "synthetic evidence");`);
    const preload = `let completeSent = false;
    globalThis.fetch = async (url) => {
      const path = new URL(url).pathname;
      if (path === '/worker-leases/poll') {
        return { status: 200, ok: true, json: async () => ({ lease: ${JSON.stringify(remoteLease())} }) };
      }
      if (path === '/worker-leases/lease-1/heartbeat') {
        return { status: 200, json: async () => ({ ok: true, lease: { leaseId: 'lease-1', expiresAt: Date.now() + 60000 } }) };
      }
      if (path === '/worker-leases/lease-1/complete' && !completeSent) {
        completeSent = true;
        return new Promise((_, reject) => {
          const transport = setTimeout(() => process.exit(98), 2000);
          process.once('SIGTERM', () => setImmediate(() => {
            clearTimeout(transport);
            reject(new Error('fixture completion disconnected'));
          }));
          ${signalWorker};
        });
      }
      process.stderr.write('unexpected request: ' + path);
      process.exit(99);
    };`;
    const workerPath = fileURLToPath(new URL("../paperclip-cloud-worker.mjs", import.meta.url));
    const { err, stdout, stderr } = await new Promise((resolve) => {
      execFile(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, workerPath, "--once"], {
        env: {
          PAPERCLIP_WORKER_TOKEN: SECRET_TOKEN,
          PAPERCLIP_LEASE_SIDECAR_URL: "http://sidecar.test",
          PAPERCLIP_CLOUD_WORKER_RUNS_DIR: sb.runs,
          PAPERCLIP_CLOUD_WORKER_ADAPTERS_DIR: sb.adapters,
          PAPERCLIP_CLOUD_INTAKE: join(sb.root, "no-such-intake.mjs"),
          PAPERCLIP_ESTOP_FILE: join(sb.root, "ESTOP"),
        },
        timeout: 3000,
      }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    });
    const { identifier: issueKey, runId } = remoteLease();
    const runDir = resolveRunDir({ runsDir: sb.runs, issueKey, runId });
    assert.equal(existsSync(join(runDir, "evidence")), true);
    assert.equal(existsSync(join(runDir, ".completion-unresolved")), true);
    assert.match(stdout, /completion unresolved \(no_http_response\)/);
    assert.equal(err ? err.code : 0, 1, stderr || "unverified completion must not exit 0");
    assert.match(stderr, /\[cloud-worker\] Shutdown drain unresolved \(pending=0; unverified releases=0; unverified completions=1\)/);
  } finally { sb.done(); }
});

for (const [name, settlement, receiptField, override] of [
  ["wrong run", "complete", "lease", { runId: "other-run" }],
  ["wrong issue", "complete", "lease", { issueId: "other-issue" }],
  ["wrong issue in disposition", "complete", "disposition", { issueId: "other-issue" }],
  ["unlocked false", "release", "disposition", { unlocked: false }],
]) {
  test(`SIGTERM exits 1 on a ${settlement} receipt with ${name}`, async () => {
    await withLoopbackRun(async ({ sb, sidecarUrl }) => {
      const releasing = settlement === "release";
      writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `import { writeFileSync } from "node:fs";
writeFileSync("evidence", "synthetic evidence");`);
      // Stop during pre-spawn confirmation for release, or while the completion reply is in flight.
      const preload = `const fetchSidecar = globalThis.fetch;
      const settlement = ${JSON.stringify(settlement)};
      const expected = ${JSON.stringify(releasing ? ['poll', 'heartbeat', settlement] : ['poll', 'heartbeat', 'heartbeat', settlement])};
      globalThis.fetch = async (url, init) => {
        const action = new URL(url).pathname.split('/').at(-1);
        if (action !== expected.shift()) {
          process.stderr.write('unexpected request: ' + action);
          process.exit(99);
        }
        const response = await fetchSidecar(url, init);
        if (action === 'poll') return response;
        if (response.status !== 200) process.exit(97);
        const receipt = await response.json();
        if (action === settlement) {
          const field = ${JSON.stringify(receiptField)};
          receipt[field] = { ...receipt[field], ...${JSON.stringify(override)} };
        }
        const reply = Response.json(receipt);
        if (action !== ${JSON.stringify(releasing ? "heartbeat" : "complete")}) return reply;
        return new Promise((resolve) => {
          const transport = setTimeout(() => process.exit(98), 2000);
          process.once('SIGTERM', () => setImmediate(() => {
            clearTimeout(transport);
            resolve(reply);
          }));
          ${signalWorker};
        });
      };`;
      const workerPath = fileURLToPath(new URL("../paperclip-cloud-worker.mjs", import.meta.url));
      const { err, stdout, stderr } = await new Promise((resolve) => {
        execFile(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, workerPath, "--once"], {
          env: {
            PAPERCLIP_WORKER_TOKEN: SECRET_TOKEN,
            PAPERCLIP_LEASE_SIDECAR_URL: sidecarUrl,
            PAPERCLIP_CLOUD_WORKER_RUNS_DIR: sb.runs,
            PAPERCLIP_CLOUD_WORKER_ADAPTERS_DIR: sb.adapters,
            PAPERCLIP_CLOUD_INTAKE: join(sb.root, "no-such-intake.mjs"),
            PAPERCLIP_ESTOP_FILE: join(sb.root, "ESTOP"),
          },
          timeout: 3000,
        }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
      });
      assert.equal(err ? err.code : 0, 1, stderr || stdout || "unverified settlement must not exit 0");
      assert.equal(stderr, `[cloud-worker] Shutdown drain unresolved (pending=0; unverified releases=${releasing ? 1 : 0}; unverified completions=${releasing ? 0 : 1})\n`);
      assert.match(stdout, releasing ? /release unresolved \(HTTP 200\)/ : /completion unresolved \(unverified_receipt; HTTP 200\)/);
      const [dir] = readdirSync(sb.runs);
      assert.ok(dir, "unverified settlement keeps the run directory");
      assert.equal(existsSync(join(sb.runs, dir, "evidence")), !releasing);
      assert.equal(existsSync(join(sb.runs, dir, releasing ? ".release-unresolved" : ".completion-unresolved")), true);
    });
  });
}

test("an unconfirmed completion stays unresolved for a later drain", async () => {
  const lease = { leaseId: "lease-mismatch", kind: "remote_run", issueId: "issue-1", runId: "run-1",
    agentSlug: "hermes-cloud", identifier: "JOSA-1", skipGitWorktree: true };
  const worker = new PaperclipCloudWorker({
    runsDir: mkdtempSync(join(tmpdir(), "cloud-unresolved-")),
    estopPath: join(tmpdir(), "cloud-unresolved-estop"),
    cloudIntakePath: join(tmpdir(), "cloud-unresolved-intake"),
    adaptersDir: tmpdir(),
    baseEnv: {},
    logFn: () => {},
    fetchFn: async (url) => {
      const route = new URL(url).pathname.split("/").at(-1);
      if (route === "heartbeat") return Response.json({ ok: true, lease: { ...lease, expiresAt: Date.now() + 60_000 } });
      // A receipt that names a different run must not be accepted as this run's completion.
      return Response.json({ ok: true, action: "complete", lease: { ...lease, runId: "different-run" } });
    },
  });
  const result = await worker.executeLease(lease, { runnerOverride: async () => ({ exitCode: 0, stdout: "ok" }) });
  assert.equal(result.status, "completion_unresolved");
  assert.equal(result.closed, false);
  const drain = await worker.shutdown();
  assert.equal(drain.status, "drain_unresolved");
  assert.equal(drain.unresolvedCompletions, 1);
});

test("runIsolatedChild: spawn failure is exit 1 with a clear note, abort is 143", async () => {
  const missing = await runIsolatedChild({ executable: "/nonexistent/binary", args: [], env: {}, postExitMs: 20 });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /spawn error/);
  const ac = new AbortController();
  const p = runIsolatedChild({ executable: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: process.env, abortSignal: ac.signal, postExitMs: 20 });
  setTimeout(() => ac.abort(), 150);
  assert.equal((await p).exitCode, 143);
});

test("run dirs: names are sanitised and old ones are reaped", () => {
  const sb = sandbox();
  try {
    assert.equal(resolveRunDir({ runsDir: "/r", issueKey: "JOSA 560/../x", runId: "a b" }), join("/r", "JOSA-560-..-x-a-b"));
    const fresh = join(sb.runs, "fresh");
    const stale = join(sb.runs, "stale");
    mkdirSync(fresh, { recursive: true });
    mkdirSync(stale, { recursive: true });
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    utimesSync(stale, old, old);
    const reaped = reapOldRunDirs({ runsDir: sb.runs });
    assert.deepEqual(reaped, [stale]);
    assert.equal(existsSync(fresh), true);
  } finally { sb.done(); }
});

test("a late completion receipt after Paperclip's cancel closes the run and says so", async () => {
  const sb = sandbox();
  try {
    const side = fakeSidecar({ receipt: (action, id) => ({ ...defaultReceipt(action, id), lateAfterCancel: true }) });
    const worker = makeWorker(sb, { fetchFn: side.fetchFn });
    const r = await worker.executeLease(remoteLease(), { runnerOverride: () => ({ exitCode: 0, stdout: "synthetic" }) });
    assert.equal(r.status, "completed");
    assert.equal(r.closed, true);
    assert.equal(existsSync(r.runDir), false);
    assert.match(worker.logs.join("\n"), /completion accepted after Paperclip cancelled the run/);
  } finally { sb.done(); }
});

test("remote_run copies only allowlisted run-identity PAPERCLIP_* keys and strips EDGE_HUB_CHECKIN_KEY", async () => {
  const sb = sandbox();
  try {
    const out = join(sb.root, "allow.json");
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `
      import { writeFileSync } from "node:fs";
      const keys = [
        "PAPERCLIP_RUN_ID","PAPERCLIP_API_KEY","PAPERCLIP_TASK_ID","PAPERCLIP_ISSUE_ID",
        "PAPERCLIP_AGENT_ID","PAPERCLIP_COMPANY_ID","PAPERCLIP_WAKE_REASON","PAPERCLIP_LINKED_ISSUE_IDS",
        "PAPERCLIP_APPROVAL_ID","PAPERCLIP_API_URL","PAPERCLIP_ESTOP_FILE","PAPERCLIP_WORKER_TOKEN",
        "PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE","PAPERCLIP_DISPATCH_CLOUD_SCRIPT","PAPERCLIP_CLOUD_INTAKE",
        "PAPERCLIP_WRAPPER_TIMEOUT_MS","EDGE_HUB_CHECKIN_KEY","EDGE_HUB_CHECKIN_KEY_FILE","NOT_PAPERCLIP"
      ];
      writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.fromEntries(keys.filter(k => k in process.env).map(k => [k, process.env[k]]))));
      console.log("ok");
    `);
    const side = fakeSidecar();
    const worker = makeWorker(sb, {
      fetchFn: side.fetchFn,
      baseEnv: {
        PATH: process.env.PATH,
        PAPERCLIP_WORKER_TOKEN: SECRET_TOKEN,
        EDGE_HUB_CHECKIN_KEY: "hub-secret-key",
        EDGE_HUB_CHECKIN_KEY_FILE: "/run/paperclip-secrets/edge-hub-checkin.key",
      },
    });
    const r = await worker.executeLease(remoteLease({
      runEnv: {
        PAPERCLIP_RUN_ID: "run-allow",
        PAPERCLIP_API_KEY: "tok-allow",
        PAPERCLIP_TASK_ID: "task-allow",
        PAPERCLIP_ISSUE_ID: "issue-allow",
        PAPERCLIP_AGENT_ID: "agent-allow",
        PAPERCLIP_COMPANY_ID: "co-allow",
        PAPERCLIP_WAKE_REASON: "issue_assigned",
        PAPERCLIP_LINKED_ISSUE_IDS: "a,b",
        PAPERCLIP_APPROVAL_ID: "app-1",
        PAPERCLIP_API_URL: "http://evil.test",
        PAPERCLIP_ESTOP_FILE: "/nonexistent/estop",
        PAPERCLIP_WORKER_TOKEN: "evil-worker-token",
        PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE: "0",
        PAPERCLIP_DISPATCH_CLOUD_SCRIPT: "/tmp/evil.mjs",
        PAPERCLIP_CLOUD_INTAKE: "/tmp/evil-intake.mjs",
        PAPERCLIP_WRAPPER_TIMEOUT_MS: "999999999",
        NOT_PAPERCLIP: "x",
      },
    }));
    assert.equal(r.status, "completed");
    const env = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(env.PAPERCLIP_RUN_ID, "run-allow");
    assert.equal(env.PAPERCLIP_API_KEY, "tok-allow");
    assert.equal(env.PAPERCLIP_TASK_ID, "task-allow");
    assert.equal(env.PAPERCLIP_ISSUE_ID, "issue-allow");
    assert.equal(env.PAPERCLIP_AGENT_ID, "agent-allow");
    assert.equal(env.PAPERCLIP_COMPANY_ID, "co-allow");
    assert.equal(env.PAPERCLIP_WAKE_REASON, "issue_assigned");
    assert.equal(env.PAPERCLIP_LINKED_ISSUE_IDS, "a,b");
    assert.equal(env.PAPERCLIP_APPROVAL_ID, "app-1");
    assert.equal(env.PAPERCLIP_API_URL, "http://127.0.0.1:3101");
    assert.equal(env.PAPERCLIP_ESTOP_FILE, join(sb.root, "ESTOP"));
    for (const bad of [
      "PAPERCLIP_WORKER_TOKEN",
      "PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE",
      "PAPERCLIP_DISPATCH_CLOUD_SCRIPT",
      "PAPERCLIP_CLOUD_INTAKE",
      "PAPERCLIP_WRAPPER_TIMEOUT_MS",
      "EDGE_HUB_CHECKIN_KEY",
      "EDGE_HUB_CHECKIN_KEY_FILE",
      "NOT_PAPERCLIP",
    ]) {
      assert.equal(bad in env, false, `${bad} must not pass through`);
    }
  } finally { sb.done(); }
});

test("missing worker token exits 78 before boot() creates runsDir or logs Booted", async () => {
  const sb = sandbox();
  try {
    const missingRuns = join(sb.root, "never-created-runs");
    const workerPath = fileURLToPath(new URL("../paperclip-cloud-worker.mjs", import.meta.url));
    const { err, stdout, stderr } = await new Promise((resolve) => {
      execFile(process.execPath, [workerPath], {
        env: {
          PATH: process.env.PATH,
          PAPERCLIP_WORKER_TOKEN: "",
          PAPERCLIP_WORKER_TOKEN_FILE: join(sb.root, "missing.key"),
          PAPERCLIP_CLOUD_WORKER_RUNS_DIR: missingRuns,
          EDGE_HUB_CHECKIN_URL: "http://127.0.0.1:1/api/checkin",
          EDGE_HUB_CHECKIN_KEY: "unused-key",
        },
        timeout: 3000,
      }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    });
    assert.equal(err?.code, 78);
    assert.match(stderr, /no worker key/);
    assert.doesNotMatch(stdout, /Booted/);
    assert.equal(existsSync(missingRuns), false);
  } finally { sb.done(); }
});

test("buildSanitizedChildEnv and remote_run preserve operational env vars while stripping secrets", async () => {
  const sb = sandbox();
  try {
    const out = join(sb.root, "ops-env.json");
    const opsEnv = {
      PATH: process.env.PATH,
      HOME: "/var/lib/paperclip-worker",
      TMPDIR: "/tmp",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TZ: "Australia/Perth",
      USER: "paperclip-worker",
      LOGNAME: "paperclip-worker",
      NODE_OPTIONS: "--max-old-space-size=512",
      PYTHONPATH: "/opt/paperclip/py",
      PYTHONUTF8: "1",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
      HTTP_PROXY: "http://proxy.internal:8080",
      HTTPS_PROXY: "http://proxy.internal:8080",
      NO_PROXY: "127.0.0.1,localhost",
      GH_HOST: "github.com",
      GIT_AUTHOR_NAME: "paperclip-worker",
      XDG_CONFIG_HOME: "/var/lib/paperclip-worker/.config",
      CLOUDFLARE_ACCOUNT_ID: "cf-acct-example",
      COMPOSIO_BASE_URL: "https://backend.composio.dev",
      HERMES_CLOUD_SSH_HOST: "hermes-cloud.example.ts.net",
      HERMES_CLOUD_SSH_USER: "hermes",
      OPENCLAW_UPSTREAM_HOST: "openclaw.example.ts.net",
      PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE: "1",
      PAPERCLIP_BRIDGE_TELEMETRY_LOG: "/var/log/paperclip-worker/bridge-telemetry.jsonl",
      PAPERCLIP_OPENCLAW_KEEP_GOING: "2",
    };
    const keys = [
      ...Object.keys(opsEnv),
      "PAPERCLIP_WAKE_COMMENT_ID",
      "PAPERCLIP_APPROVAL_STEP",
      "PAPERCLIP_WORKER_TOKEN",
      "PAPERCLIP_WORKER_TOKEN_FILE",
      "EDGE_HUB_CHECKIN_KEY",
      "EDGE_HUB_CHECKIN_KEY_FILE",
      "OP_SERVICE_ACCOUNT_TOKEN",
    ];
    writeAdapter(sb.adapters, "run-hermes-cloud.mjs", `
      import { writeFileSync } from "node:fs";
      const keys = ${JSON.stringify(keys)};
      writeFileSync(${JSON.stringify(out)}, JSON.stringify(Object.fromEntries(keys.filter(k => k in process.env).map(k => [k, process.env[k]]))));
      console.log("ok");
    `);
    const side = fakeSidecar();
    const worker = makeWorker(sb, {
      fetchFn: side.fetchFn,
      baseEnv: {
        ...opsEnv,
        PAPERCLIP_WORKER_TOKEN: SECRET_TOKEN,
        PAPERCLIP_WORKER_TOKEN_FILE: "/run/paperclip-secrets/cloud-worker.key",
        EDGE_HUB_CHECKIN_KEY: "hub-secret-key",
        EDGE_HUB_CHECKIN_KEY_FILE: "/run/paperclip-secrets/edge-hub-checkin.key",
        OP_SERVICE_ACCOUNT_TOKEN: "op-secret-token",
      },
    });
    const r = await worker.executeLease(remoteLease({
      runEnv: {
        PAPERCLIP_RUN_ID: "run-ops",
        PAPERCLIP_API_KEY: "tok-ops",
        PAPERCLIP_TASK_ID: "task-ops",
        PAPERCLIP_WAKE_COMMENT_ID: "comment-42",
        PAPERCLIP_APPROVAL_STEP: "step-1",
      },
    }));
    assert.equal(r.status, "completed");
    const env = JSON.parse(readFileSync(out, "utf8"));
    for (const [k, v] of Object.entries(opsEnv)) {
      assert.equal(env[k], v, `${k} must be preserved`);
    }
    assert.equal(env.PAPERCLIP_WAKE_COMMENT_ID, "comment-42");
    assert.equal(env.PAPERCLIP_APPROVAL_STEP, "step-1");
    for (const secretKey of [
      "PAPERCLIP_WORKER_TOKEN",
      "PAPERCLIP_WORKER_TOKEN_FILE",
      "EDGE_HUB_CHECKIN_KEY",
      "EDGE_HUB_CHECKIN_KEY_FILE",
      "OP_SERVICE_ACCOUNT_TOKEN",
    ]) {
      assert.equal(secretKey in env, false, `${secretKey} must stay stripped`);
    }
  } finally { sb.done(); }
});
