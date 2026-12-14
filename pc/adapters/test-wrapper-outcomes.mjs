import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
const dataModule = (source) => `data:text/javascript,${encodeURIComponent(source)}`;

// Run the actual wrapper entrypoint and reporter. Replace only brief, provider execution,
// local I/O and telemetry in the subprocess; the reporter talks to the loopback fixture.
async function run(wrapper, { child = success, brief = {}, patch = "verified", reattached = false, pending = {}, tray = false, args = [], scenario } = {}) {
  let snapshot = issue;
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
    if (url === "/api/issues/fixture") {
      if (method === "PATCH") {
        res.statusCode = patch === "refused" ? 403 : 200;
        if (body.status === "done" && patch === "verified") snapshot = completed;
        if (body.status === "done" && patch === "locked") snapshot = { ...completed, executionRunId: "run" };
        if (body.status === "in_review" && patch !== "refused") snapshot = { ...issue, status: "in_review" };
      }
      response = snapshot;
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
      export const cleanupStaleActiveRuns = () => {};
      export const checkAndAdvanceRoute = () => ({ allowed: true, routePresent: false });
      export const resolvePaperclipTaskBrief = async () => (${JSON.stringify({ issue, prompt: "Synthetic job", ...brief })});
      export const execChecked = async ({ args }) => {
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
        return ${JSON.stringify(child)};
      };
    `);
    const fs = dataModule(`
      import * as fs from "node:fs";
      export * from "node:fs";
      export const existsSync = (path) => /^[A-Z]:/i.test(path) || fs.existsSync(path);
      export const readFileSync = (path) => {
        ${reattached ? `if (path.endsWith("local-fixture.json")) return JSON.stringify({ token: "synthetic", sessionSlug: "fixture-r2", startedAt: new Date().toISOString(), ...${JSON.stringify(pending)} });` : ""}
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
      ...(tray ? { PAPERCLIP_OPENCLAW_ROUTE: "tray" } : {}),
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
const finalReply = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: success.stdout }) };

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

for (const wrapper of ["agy", "claude", "codex", "grok", "hermes-local"]) {
  test(`${wrapper}: child success cannot mask an accepted close with a retained run lock`, async () => {
    const { code, requests, writes, stderr } = await run(wrapper, { patch: "locked" });
    assert.deepEqual(writes.map(({ body }) => body.status), ["done"], stderr);
    assert.equal(requests.at(-1).method, "GET");
    assert.match(stderr, /Completion readback unverified: still locked/);
    assert.equal(code, 1);
  });
}

test("Codex preserves verified completion and accepted review", async () => {
  for (const [child, expected] of [
    [success, "done"],
    [{ ...success, stdout: "This is a fixture response without proof." }, "in_review"],

  ]) {
    const { code, writes, stderr } = await run("codex", { child });
    assert.deepEqual(writes.map(({ body }) => body.status ?? "comment"), [expected], stderr);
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
    const child = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: success.stdout }) };
    const { code, writes, stderr } = await run("openclaw", { child, patch: "refused", reattached });
    assert.deepEqual(writes.map(({ method }) => method), ["PATCH"], stderr);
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
  ["past the yielded deadline and grace", { pending: true, lastSig: "yield", lastYielded: true, yieldDeadline: Math.floor(Date.now() / 1000) - 700 }, { lastSig: "yield", unchangedSince: Date.now() - 900_000 }],
  ["gateway restarted", { lost: true, reason: "gateway_restarted" }],
  ["gateway error", { gatewayError: true, ok: false }],
  ["pending age limit exceeded", {}, { startedAt: "2000-01-01T00:00:00Z" }],
  ["unusable receipt", {}, { token: null }],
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

test("OpenClaw records a proven final reply from the original token", async () => {
  const child = { ...success, stdout: JSON.stringify({ ok: true, status: "done", reply: success.stdout }) };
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
