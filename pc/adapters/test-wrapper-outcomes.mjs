import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execNode = promisify(execFile);
const CHILD_TIMEOUT_MS = 5000;
const LISTEN_TIMEOUT_MS = 2000;
const issue = {
  id: "fixture", identifier: "TEST-1", companyId: "company", assigneeAgentId: "agent", assigneeUserId: null,
  status: "in_progress", statusVersion: 7, executionRunId: "run", checkoutRunId: "run",
  executionLockedAt: "2026-01-01T00:00:00Z", blockedBy: [],
};
const completed = {
  ...issue, status: "done", statusVersion: 8, executionRunId: null, checkoutRunId: null,
  executionLockedAt: null,
};
const success = {
  exitCode: 0, timedOut: false, stderr: "",
  stdout: "Verified fixture.\n[PROOF] command=node --test fixture.mjs exit_code=0 scope=assignment",
};
const guardsLoaded = { exitCode: 0, timedOut: false, stderr: "", stdout: JSON.stringify({ ok: true, guardsOk: true, guardsMissing: [] }) };
const dataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

// Run the actual wrapper entrypoint and reporter. Replace only brief, provider execution,
// local I/O and telemetry in the subprocess; the reporter talks to the loopback fixture.
// `child` and `guards` take one result, or a list with one per call (the last repeats).
async function run(wrapper, { child = success, brief = {}, patch = "verified", reattached = false, pending = {}, tray = false, args = [], scenario,
  currentIssue = brief.issue ?? issue, context = {}, lateIssue, guards = guardsLoaded } = {}) {
  let snapshot = currentIssue;
  const requests = [];
  const dir = scenario?.dir || mkdtempSync(path.join(os.tmpdir(), "wrapper-outcomes-"));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      // A timed-out child or fixture teardown can abort an unfinished request.
      res.destroy();
      return;
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const { method, url } = req;
    requests.push({ method, url, body });
    res.setHeader("Content-Type", "application/json");
    let response = [];
    if (url === "/api/agents/me") response = { status: "running" };
    else if (url === "/api/issues/fixture") {
      if (method === "PATCH") {
        res.statusCode = patch === "refused" ? 403 : 200;
        if (body.status === "done" && patch === "verified") snapshot = completed;
        if (body.status === "done" && patch === "locked") snapshot = { ...completed, executionRunId: "run" };
        if (body.status === "in_review" && patch !== "refused") snapshot = { ...issue, status: "in_review" };
      }
      response = snapshot;
      if (scenario?.rotateAfterPreflight) snapshot = { ...snapshot, statusVersion: 8 };
    } else if (scenario?.realResolver && url.startsWith('/api/issues/fixture/comments?')) {
      response = [{ id: 'receipt', authorAgentId: 'agent', createdByRunId: 'run',
        createdAt: '2026-01-02T00:00:00Z', body: '[openclaw-local] Completed run:\n' + success.stdout }];
    } else if (method === "GET" && /^\/api\/heartbeat-runs\//.test(url)) {
      response = { contextSnapshot: { issueId: currentIssue?.id } };
    } else if (url === "/fixture/late-issue") {
      snapshot = lateIssue;
    } else if (method === "POST" && url === "/api/issues/fixture/comments") {
      res.statusCode = patch === "refused" ? 403 : 201;
    }
    res.end(JSON.stringify(response));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: AbortSignal.timeout(LISTEN_TIMEOUT_MS) });
    const entry = new URL(`./run-${wrapper}.mjs`, import.meta.url);
    const helper = dataModule(`
      import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
      import path from "node:path";
      export * from ${JSON.stringify(new URL("./paperclip-run-helper.mjs", import.meta.url).href)};
      export const recordBridgeTelemetry = () => {};
      export const recordAdapterFinish = ({ cliExitCode = 0, reported = true } = {}) => cliExitCode || (reported ? 0 : 1);
      export const cleanupStaleActiveRuns = () => {};
      export const checkAndAdvanceRoute = () => ({ allowed: true, routePresent: false });
      export const ${scenario?.realResolver ? "unusedBrief" : "resolvePaperclipTaskBrief"} = async () => {
        ${scenario?.recoverReceipt ? `await fetch(new URL("/api/issues/fixture", process.env.PAPERCLIP_API_URL), {
          method: "PATCH", body: JSON.stringify({ status: "done", comment: "recovered earlier receipt" }),
        });` : ""}
        return ${JSON.stringify({ issue, prompt: "Synthetic job", ...brief })};
      };
      const next = (list) => (list.length > 1 ? list.shift() : list[0]);
      const guardReplies = ${JSON.stringify([guards].flat())}, childReplies = ${JSON.stringify([child].flat())};
      export const execChecked = async ({ args }) => {
        if (args[2] === "guards") {
          process.stderr.write("fixture: guard check\\n");
          if (process.env.FIXTURE_STOP_DURING_CHECK) writeFileSync(process.env.PAPERCLIP_ESTOP_FILE, "{}");
          return next(guardReplies);
        }
        process.stderr.write("fixture: transport " + args[${tray ? 1 : 2}] + "\\n");
        ${scenario ? `
          const log = ${JSON.stringify(path.join(dir, "calls.ndjson"))};
          const value = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
          const current = { mode: args[${tray ? 1 : 2}], token: value("--token"), slug: value("--session"), from: value("--from") };
          if (current.mode === "wait") {
            const first = JSON.parse(readFileSync(log, "utf8").split("\\n")[0]);
            if (first.token !== current.token || (first.acceptedSlug || first.slug) !== current.slug || first.from !== current.from) {
              throw new Error("wait did not use the accepted run identity");
            }
          } else if (current.mode !== "send") {
            throw new Error("unexpected transport action");
          } else {
            const directory = path.join(path.dirname(log), "dispatch");
            const files = readdirSync(directory).filter((name) => name.endsWith(".json"));
            const claim = JSON.parse(readFileSync(path.join(directory, files[0]), "utf8"));
            if (files.length !== 1 || (!${tray} && (claim.token !== current.token || claim.sessionSlug !== current.slug)) ||
                claim.route !== ${JSON.stringify(tray ? "tray" : "dpapi")} || JSON.stringify(claim).includes("Synthetic job")) {
              throw new Error("reservation not present at first send or contains unexpected fields");
            }
          }
          if (current.mode === "send" && ${Boolean(scenario.followOn)} && value("--session-out")) {
            current.acceptedSlug = "fixture-r2";
            writeFileSync(value("--session-out"), current.acceptedSlug);
          }
          appendFileSync(log, JSON.stringify(current) + "\\n");
          if (current.mode === "send" && ${Boolean(scenario.crash)}) process.exit(73);
          if (current.mode === "send" && ${Boolean(scenario.delay)}) await new Promise((r) => setTimeout(r, 800));
        ` : ""}
        ${reattached ? `
          if (args[2] !== "wait" || args[args.indexOf("--token") + 1] !== "synthetic" ||
              args[args.indexOf("--session") + 1] !== "fixture-r2") {
            throw new Error("must reattach to the same run without resending");
          }
          process.stderr.write("fixture: waited on original run\\n");` : ""}
        ${lateIssue ? 'await fetch(new URL("/fixture/late-issue", process.env.PAPERCLIP_API_URL));' : ''}
        return next(childReplies);
      };
    `);
    const fs = dataModule(`
      import * as fs from "node:fs";
      export * from "node:fs";
      // Windows install paths, and on Linux the cloud-worker route files (JOSA-560), exist only in this fixture.
      export const existsSync = (path) => /^[A-Z]:/i.test(path) || /\.unavailable$/.test(path) || fs.existsSync(path);
      export const readFileSync = (path) => {
        ${reattached ? `if (path.endsWith("local-fixture.json")) return JSON.stringify({
          token: "synthetic", sessionSlug: "fixture-r2", startedAt: new Date().toISOString(),
          origin: { issueId: "fixture", companyId: "company", agentId: "agent", statusVersion: 7,
            runId: "run", executionRunId: "run", checkoutRunId: "run" },
          ...${JSON.stringify(pending)}
        });` : ""}
        return fs.readFileSync(path, "utf8");
      };
      export const rmSync = (path, opts) => {
        if (String(path).endsWith("local-fixture.json")) process.stderr.write("fixture: cleared run receipt\\n");
        return fs.rmSync(path, opts);
      };
      export const writeFileSync = (path, text, ...args) => {
        if (${reattached} && typeof path === "string" && path.includes("local-fixture.json")) {
          const { token, sessionSlug } = JSON.parse(text);
          if (token !== "synthetic" || sessionSlug !== "fixture-r2") throw new Error("replaced run receipt");
        }
        return fs.writeFileSync(path, text, ...args);
      };
    `);
    const source = `
      import { registerHooks } from "node:module";
      const entry = ${JSON.stringify(entry.href)};
      registerHooks({ resolve(specifier, context, next) {
        if (context.parentURL === entry) {
          if (specifier === "node:fs") return { url: ${JSON.stringify(fs)}, shortCircuit: true };
          if (specifier === "./paperclip-run-helper.mjs") return { url: ${JSON.stringify(helper)}, shortCircuit: true };
        }
        return next(specifier, context);
      } });
      process.argv.splice(1, Infinity, ${JSON.stringify(fileURLToPath(entry))}, ...${JSON.stringify(args)});
      await import(entry);
    `;
    const env = {
      PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`,
      PAPERCLIP_API_KEY: "synthetic",
      PAPERCLIP_AGENT_ID: "agent", PAPERCLIP_COMPANY_ID: "company", PAPERCLIP_RUN_ID: "run",
      PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1", PAPERCLIP_OPENCLAW_NO_REWAKE: "1",
      PAPERCLIP_OPENCLAW_NO_RETRY: scenario ? "0" : "1", PAPERCLIP_OPENCLAW_PENDING_DIR: dir,
      PAPERCLIP_OPENCLAW_GUARDS_FILE: path.join(dir, "openclaw-guards.json"),
      // Off Windows, Codex comes from here; the stubbed existsSync reports it present.
      PAPERCLIP_CODEX_JS: "C:\\fixture\\codex.js",
      // Linux route (JOSA-560): fixture-only key and token paths that the stubbed existsSync reports present.
      OPENCLAW_DEVICE_KEY_FILE: "C:\\fixture\\openclaw-device.key", OPENCLAW_CLOUD_TOKEN_FILE: "C:\\fixture\\openclaw-cloud.token",
      ...(tray ? { PAPERCLIP_OPENCLAW_ROUTE: "tray" } : {}),
      ...context,
    };
    const result = await execNode(process.execPath, ["--input-type=module", "--eval", source], {
      env, timeout: CHILD_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true,
    }).then((out) => ({ ...out, code: 0 }), (err) => {
      if (err.killed) throw new Error(`${wrapper} fixture child terminated (${err.code ?? err.signal}; timeout ${CHILD_TIMEOUT_MS} ms)`);
      if (typeof err.code !== "number") throw err;
      return { code: err.code, stdout: err.stdout, stderr: err.stderr };
    });
    return { ...result, requests, writes: requests.filter(({ method }) => method !== "GET") };
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    if (!scenario) rmSync(dir, { recursive: true, force: true });
  }
}

const calls = (dir) => readFileSync(path.join(dir, "calls.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
const finalReply = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: `Status: done\n${success.stdout}` }) };
const pendingReply = { ...success, stdout: JSON.stringify({ pending: true }) };
const reassigned = { ...issue, assigneeAgentId: "agent-b", executionRunId: "run-b", checkoutRunId: "run-b", statusVersion: 8 };
const reopened = { ...issue, executionRunId: "run-b", checkoutRunId: "run-b", statusVersion: 10 };
const newRun = { ...issue, executionRunId: "run-b", checkoutRunId: "run-b" };

for (const [name, newer, context, legacy] of [
  ["reassignment", reassigned, { PAPERCLIP_AGENT_ID: "agent-b", PAPERCLIP_RUN_ID: "run-b" }],
  ["same-seat reopen", reopened, { PAPERCLIP_RUN_ID: "run-b" }],
  ["monitor label without run lineage", newRun, { PAPERCLIP_RUN_ID: "run-b" }],
  ["version change within the same run", { ...issue, statusVersion: 9 }],
  ["legacy reservation", issue, {}, "reservation"],
  ["legacy pending record", issue, {}, "pending"],
]) {
  test(`OpenClaw never consumes or clears an original receipt after ${name}`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-stale-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = await run("openclaw", { child: pendingReply, scenario: { dir } });
    assert.match(first.stdout, /"pending":true/, first.stderr);
    const dispatchDir = path.join(dir, "dispatch");
    const reservation = path.join(dispatchDir, readdirSync(dispatchDir).find((name) => name.endsWith(".json")));
    const pending = path.join(dir, "local-fixture.json");
    if (legacy) {
      const { token, sessionSlug, startedAt, target, route } = JSON.parse(readFileSync(reservation, "utf8"));
      writeFileSync(pending, JSON.stringify({ token, sessionSlug, startedAt }));
      if (legacy === "reservation") writeFileSync(reservation, JSON.stringify({ token, sessionSlug, startedAt, target, route }));
      else rmSync(reservation);
    }
    const receipt = readFileSync(pending, "utf8");
    const reserved = legacy === "pending" ? null : readFileSync(reservation, "utf8");
    const next = await run("openclaw", { child: finalReply, scenario: { dir },
      brief: { issue: newer, wakeReason: "issue_monitor_due" }, context });
    assert.deepEqual(next.writes, [], next.stderr);
    assert.deepEqual(calls(dir).map(({ mode }) => mode), ["send"]);
    assert.equal(readFileSync(pending, "utf8"), receipt);
    if (reserved !== null) assert.equal(readFileSync(reservation, "utf8"), reserved);
    assert.match(next.stderr, /reconcil/i);
  });
}

for (const [name, newer] of [["ownership", reassigned], ["version", { ...issue, statusVersion: 9 }]]) {
  test(`OpenClaw retains the receipt when ${name} changes during wait`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-late-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = await run("openclaw", { child: pendingReply, scenario: { dir } });
    assert.match(first.stdout, /"pending":true/, first.stderr);
    const pending = path.join(dir, "local-fixture.json");
    const receipt = readFileSync(pending, "utf8");
    const next = await run("openclaw", { child: finalReply, scenario: { dir }, lateIssue: newer });
    assert.deepEqual(calls(dir).map(({ mode }) => mode), ["send", "wait"]);
    assert.deepEqual(next.writes, [], next.stderr);
    assert.equal(readFileSync(pending, "utf8"), receipt);
    assert.match(next.stderr, /reconcil/i);
  });
}

test("OpenClaw safely reattaches a monitor wake with an unchanged original dispatch", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-bound-monitor-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await run("openclaw", { child: pendingReply, scenario: { dir } });
  assert.match(first.stdout, /"pending":true/, first.stderr);
  const pending = path.join(dir, "local-fixture.json");
  const { token } = JSON.parse(readFileSync(pending, "utf8"));
  const next = await run("openclaw", { child: finalReply, scenario: { dir },
    brief: { wakeReason: "issue_monitor_due" } });
  assert.deepEqual(calls(dir).map(({ mode, token }) => [mode, token]), [["send", token], ["wait", token]]);
  assert.deepEqual(next.writes.map(({ body }) => body.status), ["done"], next.stderr);
  assert.match(next.writes[0].body.comment, /\[PROOF\] command=node --test fixture\.mjs/);
  assert.throws(() => readFileSync(pending), { code: "ENOENT" });
  assert.equal(next.code, 0, next.stderr);
});

for (const [name, child] of [["pending", pendingReply], ["final", finalReply]]) {
  test(`OpenClaw does not publish or park a late ${name} fresh send after a same-seat reopen`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-late-send-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = await run("openclaw", { child, scenario: { dir }, lateIssue: reopened });
    assert.deepEqual(calls(dir).map(({ mode }) => mode), ["send"]);
    assert.deepEqual(first.writes, [], first.stderr);
    assert.equal(readdirSync(path.join(dir, "dispatch")).filter((name) => name.endsWith(".json")).length, 1);
    assert.doesNotMatch(first.stdout, /Verified fixture|"pending":true/);
    assert.match(first.stderr, /reconcil/i);
  });
}

for (const rotateAfterPreflight of [false, true]) {
  test(`OpenClaw real receipt recovery: version changed after preflight=${rotateAfterPreflight}`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'openclaw-real-recovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = await run('openclaw', { child: pendingReply, scenario: { dir } });
    assert.match(first.stdout, /"pending":true/, first.stderr);
    const next = await run('openclaw', { scenario: { dir, realResolver: true, rotateAfterPreflight },
      context: { PAPERCLIP_TASK_ID: issue.id } });
    assert.deepEqual(next.writes.map(r => r.method), rotateAfterPreflight ? [] : ['PATCH'], next.stderr);
    if (rotateAfterPreflight) assert.match(next.stderr, /needs reconciliation/);
    else assert.equal(next.writes[0].body.status, 'done');
    assert.deepEqual(calls(dir).map(({ mode }) => mode), ['send']);
  });
}

test("OpenClaw fences a stale reservation before brief resolution can recover an earlier receipt", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-stale-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await run("openclaw", { child: pendingReply, scenario: { dir } });
  assert.match(first.stdout, /"pending":true/, first.stderr);
  const next = await run("openclaw", { child: finalReply, scenario: { dir, recoverReceipt: true },
    brief: { issue: reopened, wakeReason: "issue_disposition_repair" },
    context: { PAPERCLIP_TASK_ID: issue.id, PAPERCLIP_RUN_ID: "run-b" } });
  assert.deepEqual(next.writes, [], next.stderr);
  assert.deepEqual(calls(dir).map(({ mode }) => mode), ["send"]);
  assert.match(next.stderr, /needs reconciliation/);
});

for (const mode of ["no JSON/nonzero", "crash after admission", "tray ambiguous result", "overlapping wakes"]) {
  test(`OpenClaw never resends after ${mode}`, async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-reservation-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const crash = mode === "crash after admission";
    const tray = mode === "tray ambiguous result";
    const delay = mode === "overlapping wakes";
    const firstRun = run("openclaw", {
      tray, scenario: { dir, crash, followOn: crash, delay },
      child: delay ? finalReply : { ...success, stdout: "", exitCode: 1 },
    });
    const otherWake = () => run("openclaw", {
      tray, child: finalReply, scenario: { dir }, args: mode === "no JSON/nonzero" ? ["--target", "cloud"] : [],
    });
    const otherRun = delay ? otherWake() : firstRun.then(otherWake);
    // Do not let the directory cleanup race a sibling wake on failure.
    const [first, next] = await Promise.all([firstRun, otherRun]).finally(
      () => Promise.allSettled([firstRun, otherRun]),
    );
    assert.equal(calls(dir).filter(({ mode }) => mode === "send").length, 1);
    if (crash) assert.equal(first.code, 73, first.stderr);
    if (delay) {
      assert.ok([first, next].some(({ writes }) => writes.some(({ body }) => body.status === "done")));
    } else {
      assert.deepEqual(calls(dir).map(({ mode }) => mode), tray ? ["send"] : ["send", "wait"]);
      assert.deepEqual(next.writes.map(({ body }) => body.status), tray ? ["blocked"] : ["done"], next.stderr);
      if (!tray) assert.match(next.writes[0].body.comment, /\[PROOF\] command=node --test fixture\.mjs/);
    }
  });
}

const notLoaded = (missing) => ({ ...success, exitCode: 1, stdout: JSON.stringify({ ok: false, guardsOk: missing.length ? false : null, guardsMissing: missing }) });
const proofOf = (text) => text.match(/^\[PROOF\] command=openclaw-gateway.*$/m)?.[0].replace(/ verified_at=\S+/, "");
for (const [name, guards, warning] of [
  ["one guard is not loaded", notLoaded(["vital-path-guard"]), /without its safety guard\(s\): vital-path-guard\./],
  ["OpenClaw cannot list its guards", notLoaded([]), /Could not confirm/],
  ["the check times out", { ...success, exitCode: 124, timedOut: true, stdout: "" }, /Could not confirm/],
  ["the check crashes", { ...success, exitCode: 1, stdout: "{broken" }, /Could not confirm/],
  ["an older helper answers without guard details", { ...success, stdout: JSON.stringify({ ok: true }) }, /Could not confirm/],
]) {
  for (const tray of [false, true]) {
    test(`OpenClaw still runs and finishes the job, with a warning, when ${name} (${tray ? "tray" : "direct"} route)`, async (t) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-guards-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = path.join(dir, "openclaw-guards.json");
      const context = { PAPERCLIP_OPENCLAW_GUARDS_FILE: file };
      const ran = await run("openclaw", { guards, tray, child: finalReply, context });
      const clean = await run("openclaw", { tray, child: finalReply });
      assert.equal(ran.code, 0, ran.stderr);
      assert.match(ran.stderr, /guard check[^]*fixture: transport/);
      const [write, ...more] = ran.writes.map(({ body }) => body);
      assert.deepEqual([write.status, more], ["done", []], ran.stderr);
      const lines = write.comment.split("\n");
      assert.match(lines[0], /^\[openclaw-local\] Completed/);
      assert.match(lines[1], /^> Safety alert: .*The job still ran\.$/);
      assert.match(lines[1], warning);
      // The same report without that line is what a run with every guard loaded sends.
      assert.equal(proofOf(write.comment), proofOf(clean.writes[0].body.comment));
      assert.equal([lines[0], ...lines.slice(3)].join("\n").replace(/ verified_at=\S+/g, ""), clean.writes[0].body.comment.replace(/ verified_at=\S+/g, ""));
      const saved = JSON.parse(readFileSync(file, "utf8"));
      assert.match(saved.alert, warning);
      assert.deepEqual(Object.keys(saved), ["alert", "since", "at"]);
      if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o644);
      // The next job in the same outage keeps the start time; a good check clears the alert.
      await run("openclaw", { guards, tray, child: finalReply, context });
      const again = JSON.parse(readFileSync(file, "utf8"));
      assert.deepEqual([again.alert, again.since], [saved.alert, saved.since]);
      assert.ok(again.at > saved.at);
      const good = await run("openclaw", { tray, child: finalReply, context });
      assert.doesNotMatch(good.writes[0].body.comment, /Safety alert/);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).alert, null);
    });
  }
}

test("OpenClaw sends nothing when the emergency stop is pressed during the guard check", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { code, stderr, writes } = await run("openclaw", { child: finalReply, context: {
    FIXTURE_STOP_DURING_CHECK: "1", PAPERCLIP_ESTOP_FILE: path.join(dir, "ESTOP"),
  } });
  assert.equal(code, 2, stderr);
  assert.match(stderr, /guard check[^]*Blocked dispatch by route guard: estop_freeze_active/);
  assert.doesNotMatch(stderr, /fixture: transport/);
  assert.deepEqual(writes.map(({ body }) => body.status), [undefined]);
});

test("OpenClaw runs the job when the check result cannot be saved, and replaces a damaged file", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "openclaw-guards.json");
  const context = { PAPERCLIP_OPENCLAW_GUARDS_FILE: file };
  mkdirSync(file); // a folder in the way: the save fails whichever account runs the tests
  const blocked = await run("openclaw", { child: finalReply, context });
  assert.match(blocked.stderr, /guard state not saved/);
  assert.deepEqual(blocked.writes.map(({ body }) => body.status), ["done"], blocked.stderr);
  assert.deepEqual(readdirSync(dir), ["openclaw-guards.json"]);
  rmSync(file, { recursive: true });
  writeFileSync(file, "{broken");
  await run("openclaw", { child: finalReply, context });
  assert.equal(JSON.parse(readFileSync(file, "utf8")).alert, null);
});

test("OpenClaw's version is saved beside the check, and a check without a usable one keeps the last", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "openclaw-guards.json");
  const job = async (guards) => {
    await run("openclaw", { ...(guards ? { guards } : {}), child: finalReply, context: { PAPERCLIP_OPENCLAW_GUARDS_FILE: file } });
    return JSON.parse(readFileSync(file, "utf8")).version;
  };
  const loadedOn = (serverVersion) => ({ ...success, stdout: JSON.stringify({ ok: true, guardsOk: true, guardsMissing: [], serverVersion }) });
  assert.equal(await job(), undefined); // an older helper
  assert.equal(await job(loadedOn("2026.12.12")), "2026.12.12");
  for (const bad of [undefined, "", 7, "latest build", "1".repeat(41)]) assert.equal(await job(loadedOn(bad)), "2026.12.12");
  assert.equal(await job(loadedOn("2026.12.20")), "2026.12.20");
});

test("OpenClaw jobs finishing together leave one whole result, and only known-safe guard names are kept", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "openclaw-guards.json");
  const guards = notLoaded(["shared-guard", "Bad name\nhere", "x".repeat(61)]);
  const job = () => run("openclaw", { guards, child: finalReply, context: { PAPERCLIP_OPENCLAW_GUARDS_FILE: file } });
  await job();
  const { since } = JSON.parse(readFileSync(file, "utf8"));
  await Promise.all(Array.from({ length: 4 }, job));
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([saved.alert, saved.since], ["OpenClaw is running without its safety guard(s): shared-guard.", since]);
  assert.deepEqual(readdirSync(dir), ["openclaw-guards.json"]);
});

const partial = { ...success, stdout: JSON.stringify({ ok: true, status: "partial", reply: "Working through step 2" }) };
test("OpenClaw asks a stopped run to continue while a guard is missing, checking and warning once", async () => {
  const { stderr, writes } = await run("openclaw", { child: [partial, finalReply], guards: notLoaded(["shared-guard"]) });
  assert.equal(stderr.match(/fixture: transport send/g).length, 2, stderr);
  assert.equal(stderr.match(/fixture: guard check/g).length, 1, stderr);
  assert.deepEqual(writes.map(({ body }) => body.status), ["done"], stderr);
  assert.equal(writes[0].body.comment.match(/Safety alert/g).length, 1);
});

test("OpenClaw reports a run that is out of time as out of time, not as a guard fault", async () => {
  const { code, stderr } = await run("openclaw", { guards: notLoaded([]), brief: { runStartedAtMs: Date.now() - 24 * 3600_000 } });
  assert.equal(code, 124, stderr);
  assert.doesNotMatch(stderr, /safety guards|fixture: transport/);
});

test("OpenClaw still collects an answer already sent when a guard is missing", async () => {
  const { stderr, writes } = await run("openclaw", { reattached: true, child: finalReply, guards: notLoaded(["shared-guard"]) });
  assert.match(stderr, /waited on original run/);
  assert.doesNotMatch(stderr, /guard check/);
  assert.deepEqual(writes.map(({ body }) => body.status), ["done"], stderr);
});

const codexDone = { ...success, stdout: `Status: done\n${success.stdout}` };

for (const wrapper of ["agy", "claude", "codex", "grok", "hermes-local"]) {
  test(`${wrapper}: child success cannot mask an accepted close with a retained run lock`, async () => {
    const child = wrapper === "hermes-local" ? {
      ...success,
      stdout: "Status: done\n[PROOF] command=node --test fixture.mjs exit_code=0 scope=issue issue=fixture",
    } : codexDone;
    const { code, requests, writes, stderr } = await run(wrapper, { patch: "locked", child });
    assert.deepEqual(writes.map(({ body }) => body.status), ["done"], stderr);
    assert.equal(requests.at(-1).method, "GET");
    assert.match(stderr, /Completion readback unverified: still locked/);
    assert.equal(code, 1);
  });
}

test("Codex reports task disposition independently of successful process exit", async () => {
  for (const [child, expected, method] of [
    [codexDone, "done", "PATCH"],
    [{ ...success, stdout: "Status: in_review\nThe draft is ready for the assigned reviewer." }, "in_review", "PATCH"],
    [{ ...success, stdout: "Status: blocked\nWaiting for a required decision." }, "blocked", "PATCH"],
    [{ ...success, stdout: "JOSA-871 remains in progress.\n[PROOF] command=paperclipGetComment exit_code=0" }, "comment", "POST"],
    [{ ...success, stdout: "Status: done\nThis is a fixture response without proof." }, "comment", "POST"],
  ]) {
    const { code, writes, stderr } = await run("codex", { child });
    assert.deepEqual(writes.map(({ body }) => body.status ?? "comment"), [expected], stderr);
    assert.deepEqual(writes.map((write) => write.method), [method], stderr);
    assert.equal(code, 0, stderr);
  }
});

test("Codex preserves reviewer, no issue and child failure exits", async () => {
  for (const options of [{ brief: { wakeReason: "execution_review_requested" } }, { brief: { issue: null } }]) {
    const { code, requests, stderr } = await run("codex", options);
    assert.equal(code, 0, stderr);
    assert.deepEqual(requests, []);
  }
  const { code, writes } = await run("codex", { child: { ...success, exitCode: 17 }, patch: "refused" });
  assert.deepEqual(writes.map(({ method }) => method), ["POST"]);
  assert.equal(code, 17);
});

for (const reattached of [false, true]) {
  test(`OpenClaw ${reattached ? "reattached" : "fresh"} final result: refused report fails the wrapper`, async () => {
    const child = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: codexDone.stdout }) };
    const { code, writes, stderr } = await run("openclaw", { child, patch: "refused", reattached });
    assert.deepEqual(writes.map(({ method, body }) => body.status ?? method), ["done", "POST", "done", "blocked"], stderr);
    if (reattached) assert.doesNotMatch(stderr, /cleared run receipt/);
    assert.equal(code, 1, stderr);
  });
}

test("OpenClaw exits successfully after parking an actual pending run", async () => {
  const child = { ...success, stdout: JSON.stringify({ pending: true }) };
  const { code, writes, stdout, stderr } = await run("openclaw", { child });
  assert.equal(writes.length, 1, stderr);
  assert.ok(writes[0].body.executionPolicy.monitor.nextCheckAt);
  assert.equal(writes[0].body.status, undefined);
  assert.match(stdout, /"pending":true/);
  assert.equal(code, 0, stderr);
});

for (const [name, output, pending, tray] of [
  ["quiet", { pending: true, lastSig: "quiet" }, { lastSig: "quiet", unchangedSince: Date.now() - 20 * 60_000 }],
  ["yield without a known deadline", { pending: true, lastSig: "yield", lastYielded: true, yieldDeadline: null }, { lastSig: "yield", unchangedSince: Date.now() - 20 * 60_000 }],
  ["token missing from history", { lost: true }],
  ["ambiguous wait failure", { ok: false, error: "gateway connect failed" }],
  ["tray route cannot reattach", {}, {}, true],
]) {
  test(`OpenClaw parks ${name} without discarding the original run`, async () => {
    const child = { ...success, exitCode: 1, stdout: JSON.stringify(output) };
    const { code, writes, stdout, stderr } = await run("openclaw", { child, reattached: true, pending, tray });
    assert.doesNotMatch(stderr, /cleared run receipt|must reattach/);
    if (!tray) assert.match(stderr, /waited on original run/);
    assert.equal(writes.length, 1, stderr);
    assert.ok(writes[0].body.executionPolicy.monitor.nextCheckAt);
    assert.equal(writes[0].body.status, undefined);
    assert.match(stdout, /"pending":true/);
    assert.equal(code, 0, stderr);
  });
}

for (const [name, output, pending] of [
  ["stalled progress with no deadline",
    { pending: true, lastSig: "unchanged", lastYielded: true, yieldDeadline: null },
    { lastSig: "unchanged", unchangedSince: Date.now() - 3 * 3600_000,
      startedAt: new Date(Date.now() - 4 * 3600_000).toISOString() }],
  ["past the yielded deadline and grace", { pending: true, lastSig: "yield", lastYielded: true, yieldDeadline: Math.floor(Date.now() / 1000) - 700 }, { lastSig: "yield", unchangedSince: Date.now() - 900_000 }],
  ["gateway restarted", { lost: true, reason: "gateway_restarted" }],
  ["gateway error", { gatewayError: true, ok: false }],
  ["pending age limit exceeded", {}, { startedAt: "2000-01-01T00:00:00Z" }],
]) {
  test(`OpenClaw escalates ${name} without resending`, async () => {
    const child = { ...success, exitCode: 1, stdout: JSON.stringify(output) };
    const { code, writes, stderr } = await run("openclaw", { child, reattached: true, pending });
    assert.doesNotMatch(stderr, /cleared run receipt|must reattach/);
    assert.deepEqual(writes.map(({ body }) => body.status), ["blocked"], stderr);
    assert.match(writes[0].body.unblockDescriptor.action, /reconcil|inspect/i);
    assert.doesNotMatch(writes[0].body.unblockDescriptor.action, /automatically/i);
    assert.equal(code, 0, stderr);
  });
}

test("OpenClaw leaves an unreadable receipt for manual reconciliation", async () => {
  const { writes, stderr } = await run("openclaw", { reattached: true, pending: { token: null } });
  assert.deepEqual(writes, []);
  assert.match(stderr, /needs reconciliation/);
  assert.doesNotMatch(stderr, /waited on original run|cleared run receipt/);
});

test("OpenClaw records a proven final reply from the original token", async () => {
  const child = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: codexDone.stdout }) };
  const { code, writes, stderr } = await run("openclaw", { child, reattached: true });
  assert.match(stderr, /waited on original run/);
  assert.match(stderr, /cleared run receipt/);
  assert.deepEqual(writes.map(({ body }) => body.status), ["done"], stderr);
  assert.match(writes[0].body.comment, /\[PROOF\] command=node --test fixture\.mjs exit_code=0 scope=assignment/);
  assert.equal(code, 0, stderr);
});

test("OpenClaw's gateway receipt alone does not prove task completion", async () => {
  const child = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: "Verified fixture result." }) };
  const { code, writes, stderr } = await run("openclaw", { child, reattached: true });
  assert.match(stderr, /waited on original run/);
  assert.deepEqual(writes.map(({ body }) => body.status), ["in_review"], stderr);
  assert.equal(code, 0, stderr);
});

test("OpenClaw preserves accepted nonterminal progress", async () => {
  const child = { ...success, stdout: JSON.stringify({ ok: true, status: "in_progress", reply: "Still working on the fixture." }) };
  for (const reattached of [false, true]) {
    const { code, writes, stderr } = await run("openclaw", { child, reattached });
    if (reattached) assert.match(stderr, /waited on original run/);
    assert.deepEqual(writes.map(({ method, body }) => [method, body.status]), [["POST", undefined]], stderr);
    assert.equal(code, 0, stderr);
  }
});

test("OpenClaw does not claim a parked run when both writes are refused", async () => {
  const child = { ...success, stdout: JSON.stringify({ pending: true }) };
  const { code, writes, stderr } = await run("openclaw", { child, patch: "refused" });
  assert.deepEqual(writes.map(({ body }) => body.status), [undefined, "blocked"], stderr);
  assert.equal(code, 1, stderr);
});

for (const wrapper of ["agy", "claude", "grok", "openclaw"]) {
  test(`${wrapper}: proof without a plain Status: done, or an empty reply, leaves the job open`, async () => {
    for (const [stdout, note] of [[success.stdout, /does not say "Status: done"/], [codexDone.stdout.replace("done", "in_review"), /Waiting for review/], [`> ${codexDone.stdout}`, /does not say "Status: done"/], ["", null]]) {
      const child = { ...success, stdout: wrapper === "openclaw" ? JSON.stringify({ ok: true, status: "done", reply: stdout }) : stdout };
      const { writes } = await run(wrapper, { child });
      assert.ok(writes.length > 0);
      assert.equal(writes.some(({ body }) => body.status === "done"), false, stdout);
      if (note) assert.match(writes.at(-1).body.comment, note);
    }
  });
}

test("OpenClaw's backup route sends no second message when the keep-going step is on", async (t) => {
  for (const [on, reply, sends] of [
    ["0", "Status: incomplete\nStill working on it.", 2],
    ["2", "Status: incomplete\nStill working on it.", 1],
    ["2", "Status: incomplete\nThe operator pressed pause.", 1],
    ["2", "Status: incomplete\nNothing is in the way.", 1],
    ["2", "", 1],
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "openclaw-tray-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const child = { ...success, stdout: JSON.stringify({ ok: true, stopReason: "stop", reply }) };
    await run("openclaw", { tray: true, child, scenario: { dir }, context: { PAPERCLIP_OPENCLAW_KEEP_GOING: on } });
    assert.equal(calls(dir).filter(({ mode }) => mode === "send").length, sends, `${on}: ${reply}`);
  }
});

test("a guard warning on a usage refusal stays out of the line the server reads", async () => {
  const limit = { ...finalReply, stdout: JSON.stringify({ ...JSON.parse(finalReply.stdout), reply: "You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min." }) };
  const ran = await run("openclaw", { guards: notLoaded([]), child: limit });
  const lines = ran.writes[0].body.comment.split("\n");
  assert.equal(ran.code, 1);
  assert.match(lines[1], /^Usage limit reached\./);
  assert.match(lines.at(-1), /^> Safety alert: /);
});
