import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execNode = promisify(execFile);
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
async function run(wrapper, { child = success, brief = {}, patch = "verified", reattached = false, pending = {}, tray = false, args = [] } = {}) {
  let snapshot = issue;
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const entry = new URL(`./run-${wrapper}.mjs`, import.meta.url);
    const helper = dataModule(`
      export * from ${JSON.stringify(new URL("./paperclip-run-helper.mjs", import.meta.url).href)};
      export const recordBridgeTelemetry = () => {};
      export const cleanupStaleActiveRuns = () => {};
      export const checkAndAdvanceRoute = () => ({ allowed: true, routePresent: false });
      export const resolvePaperclipTaskBrief = async () => (${JSON.stringify({ issue, prompt: "Synthetic job", ...brief })});
      export const execChecked = async ({ args }) => {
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
      export const existsSync = (path) => /^[A-Z]:/i.test(path);
      export const readFileSync = (path) => {
        ${reattached ? `if (path.endsWith("local-fixture.json")) return JSON.stringify({ token: "synthetic", sessionSlug: "fixture-r2", startedAt: new Date().toISOString(), ...${JSON.stringify(pending)} });` : ""}
        throw Object.assign(new Error("No fixture for " + path), { code: "ENOENT" });
      };
      export const mkdirSync = () => {};
      export const readdirSync = () => [];
      export const renameSync = () => {};
      export const rmSync = (path) => { if (String(path).endsWith("local-fixture.json")) process.stderr.write("fixture: cleared run receipt\\n"); };
      export const unlinkSync = () => {};
      export const writeFileSync = (_path, text) => {
        if (${reattached}) {
          const { token, sessionSlug } = JSON.parse(text);
          if (token !== "synthetic" || sessionSlug !== "fixture-r2") throw new Error("replaced run receipt");
        }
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
      PAPERCLIP_OPENCLAW_NO_RETRY: "1", PAPERCLIP_OPENCLAW_PENDING_DIR: "synthetic-pending",
      ...(tray ? { PAPERCLIP_OPENCLAW_ROUTE: "tray" } : {}),
    };
    const result = await execNode(process.execPath, ["--input-type=module", "--eval", source], {
      env, timeout: 5000, windowsHide: true,
    }).then((out) => ({ ...out, code: 0 }), (err) => {
      if (err.killed || typeof err.code !== "number") throw err;
      return { code: err.code, stdout: err.stdout, stderr: err.stderr };
    });
    return { ...result, requests, writes: requests.filter(({ method }) => method !== "GET") };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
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
