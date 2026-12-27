import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildOpenLoginCode,
  buildVaultSignInCode,
  buildVerifySessionCode
} from "./browser-vault-gate.mjs";
import { BROWSER_MCP_TOOLS, createBrowserMcpEngine } from "./fixtures/fake-browser-mcp-stdio.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const gateScript = join(here, "browser-vault-gate.mjs");
const wrapperScript = join(here, "..", "..", "servers", "pc", "browser-use", "bu_mcp_wrapper.py");
const stdioFixture = join(here, "fixtures", "fake-browser-mcp-stdio.mjs");

const USER_SENTINEL = ["synth", "user", "acct", "42"].join("-");
const PASS_SENTINEL = ["synth", "vault", "pw", "9k4m"].join("-");
const WRONG_PASS_SENTINEL = ["synth", "wrong", "pw", "7x2p"].join("-");
const VAULT_REF_OK = "vault-ref-ok";
const VAULT_REF_WRONG = "vault-ref-wrong";

const ALL_SENTINELS = [USER_SENTINEL, PASS_SENTINEL, WRONG_PASS_SENTINEL];

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const rawBody = Buffer.concat(chunks).toString("utf8");
        await handler({ req, res, rawBody });
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "text/plain", Connection: "close" });
        }
        res.end(String(err?.message || err));
      }
    });
    server.keepAliveTimeout = 50;
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          })
      });
    });
  });
}

function startLoginSite({ require2fa = false, markerOn2fa = false } = {}) {
  const validSession = "sess-valid-9001";
  const pending2faSession = "sess-2fa-9002";

  return startServer(({ req, res, rawBody }) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const cookieHeader = req.headers.cookie || "";

    if (req.method === "GET" && path === "/login") {
      if (cookieHeader.includes(`session=${validSession}`)) {
        res.writeHead(302, { Location: "/dashboard" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body>` +
          `<form method="POST" action="/login">` +
          `<input type="text" name="username" />` +
          `<input type="password" name="password" />` +
          `<button type="submit">Sign in</button>` +
          `</form></body></html>`
      );
      return;
    }

    if (req.method === "POST" && path === "/login") {
      const params = new URLSearchParams(rawBody);
      const user = params.get("username");
      const pass = params.get("password");

      if (user === USER_SENTINEL && pass === PASS_SENTINEL) {
        if (require2fa) {
          res.writeHead(302, {
            Location: "/2fa",
            "Set-Cookie": `session=${pending2faSession}; Path=/; HttpOnly`
          });
          res.end();
          return;
        }
        res.writeHead(302, {
          Location: "/dashboard",
          "Set-Cookie": `session=${validSession}; Path=/; HttpOnly`
        });
        res.end();
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body>` +
          `<p class="error">Invalid username or password</p>` +
          `<form method="POST" action="/login">` +
          `<input type="text" name="username" />` +
          `<input type="password" name="password" />` +
          `<button type="submit">Sign in</button>` +
          `</form></body></html>`
      );
      return;
    }

    if (req.method === "GET" && path === "/2fa") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body>` +
          (markerOn2fa ? `<div id="signed-in-banner">Welcome back, signed-in dashboard</div>` : "") +
          `<h1>Two-Factor Authentication</h1>` +
          `<p>Enter the verification code from your authenticator app.</p>` +
          `<form method="POST" action="/2fa">` +
          `<input type="text" name="otp" autocomplete="one-time-code" />` +
          `</form></body></html>`
      );
      return;
    }

    if (req.method === "GET" && path === "/dashboard") {
      if (!cookieHeader.includes(`session=${validSession}`)) {
        res.writeHead(302, { Location: "/login" });
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><body>` +
          `<div id="signed-in-banner" class="session-ok">Welcome back, signed-in dashboard</div>` +
          `</body></html>`
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });
}

function defaultVault() {
  return {
    [VAULT_REF_OK]: { username: USER_SENTINEL, password: PASS_SENTINEL },
    [VAULT_REF_WRONG]: { username: USER_SENTINEL, password: WRONG_PASS_SENTINEL }
  };
}

function startFakeHttpMcp(options = {}) {
  const engine = createBrowserMcpEngine({
    vault: options.vault || defaultVault(),
    leakText: options.leakText || "",
    cloudAuthFail: options.cloudAuthFail || false,
    customExecErrorText: options.customExecErrorText || "",
    failWithLeakError: options.failWithLeakError || false,
    overrideOwnerReason: options.overrideOwnerReason || null,
    toolsOverride: options.toolsOverride,
    failCleanup: options.failCleanup || false,
    hostedSignIn: options.hostedSignIn || false,
    slowStart: options.slowStart,
    skipFill: options.skipFill || false,
    hangStep: options.hangStep ?? null,
    wrongStep: options.wrongStep ?? null,
    failStep: options.failStep ?? null
  });
  const sessionId = "fake-mcp-session-1";
  let initializedSeen = false;
  let deleteCalled = false;
  let missingSessionHeaders = 0;
  const seenCfHeaders = [];

  return startServer(async ({ req, res, rawBody }) => {
    res.setHeader("Connection", "close");
    if (req.headers["cf-access-client-id"] || req.headers["cf-access-client-secret"]) {
      seenCfHeaders.push({
        id: req.headers["cf-access-client-id"] || "",
        secret: req.headers["cf-access-client-secret"] || ""
      });
    }
    if (req.method === "DELETE") {
      if (req.headers["mcp-session-id"] !== sessionId) missingSessionHeaders += 1;
      deleteCalled = true;
      res.writeHead(204, { "Mcp-Session-Id": sessionId });
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }

    let body = null;
    try {
      body = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    if (body?.method === "initialize") {
      initializedSeen = true;
    } else if (initializedSeen && req.headers["mcp-session-id"] !== sessionId) {
      missingSessionHeaders += 1;
    }

    let reply;
    if (options.paginateTools && body?.method === "tools/list") {
      const cursor = body.params?.cursor;
      const tools = !cursor
        ? { tools: BROWSER_MCP_TOOLS.slice(0, 2), nextCursor: "page-2" }
        : { tools: BROWSER_MCP_TOOLS.slice(2) };
      reply = { jsonrpc: "2.0", id: body.id, result: tools };
    } else {
      reply = await engine.handleJsonRpc(body);
    }

    if (options.loseStartReply && body?.params?.arguments?.code === "start_remote_daemon()") {
      res.writeHead(502).end("bad gateway");
      return;
    }

    if (reply === null) {
      res.writeHead(202, { "Mcp-Session-Id": sessionId });
      res.end();
      return;
    }

    if (options.useSse) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Mcp-Session-Id": sessionId
      });
      res.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/json",
      "Mcp-Session-Id": sessionId
    });
    res.end(JSON.stringify(reply));
  }).then((srv) => ({
    ...srv,
    exec: (code) =>
      engine.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_exec", arguments: { code } } }),
    getState: () => ({
      ...engine.getState(),
      deleteCalled,
      missingSessionHeaders,
      seenCfHeaders: [...seenCfHeaders]
    })
  }));
}

function runGate(args, env = {}, allowPaidStarts = "2", { detached = false, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    if (allowPaidStarts !== null) args = [...args, "--allow-paid-starts", allowPaidStarts];
    const childEnv = { PATH: process.env.PATH, ...env };
    const child = spawn(process.execPath, [gateScript, ...args], { env: childEnv, detached });
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function parseReport(stdout) {
  const jsonText = stdout.replace(/\r?\n\[PROOF\][\s\S]*$/, "").trim();
  return JSON.parse(jsonText);
}

function assertNoCreds(...texts) {
  for (const text of texts) {
    for (const s of ALL_SENTINELS) {
      assert.ok(!text.includes(s), `Credential sentinel leaked in output`);
    }
  }
}

test("1. pass (HTTP MCP, text marker)", async () => {
  const site = await startLoginSite();
  const mcp = await startFakeHttpMcp();
  const dir = mkdtempSync(join(tmpdir(), "bvg-"));
  const outPath = join(dir, "report.json");
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard",
      "--out", outPath
    ]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.gate, "browser_vault_gate");
    assert.equal(report.status, "PASS");
    assert.equal(report.transport, "http");
    assert.equal(report.markerFound, true);
    assert.equal(report.matchedBy, "text");
    assert.equal(report.ownerStepNeeded, false);
    assert.equal(report.cleanupOk, true);
    assert.equal(mcp.getState().cleanupCalled, true);
    assert.equal(mcp.getState().deleteCalled, true);
    assert.equal(mcp.getState().missingSessionHeaders, 0);
    assert.match(r.stdout, /\[PROOF\] browser_vault_gate /);
    assert.match(r.stdout, /\[PROOF\] browser_vault_gate status=PASS\b/);
    assert.ok(existsSync(outPath), "--out file must exist");
    const outRaw = readFileSync(outPath, "utf8");
    const outReport = JSON.parse(outRaw);
    assert.equal(outReport.status, "PASS");
    assertNoCreds(r.stdout, r.stderr, outRaw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("2. pass (HTTP MCP, CSS selector marker)", async () => {
  const site = await startLoginSite();
  const mcp = await startFakeHttpMcp();
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "#signed-in-banner",
      "--marker-type", "selector"
    ]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "PASS");
    assert.equal(report.markerFound, true);
    assert.equal(report.matchedBy, "selector");
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("3. pass (stdio MCP)", async () => {
  const site = await startLoginSite();
  try {
    const r = await runGate(
      [
        "--browser-mcp", `"${process.execPath}"`,
        "--browser-mcp-arg", stdioFixture,
        "--login-url", `${site.url}/login`,
        "--vault-item", VAULT_REF_OK,
        "--logged-in-marker", "signed-in dashboard"
      ],
      { FAKE_BROWSER_VAULT_JSON: JSON.stringify(defaultVault()) }
    );
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "PASS");
    assert.equal(report.transport, "stdio");
    assert.equal(report.markerFound, true);
    assert.equal(report.cleanupOk, true);
    assert.match(r.stdout, /\[PROOF\] browser_vault_gate status=PASS\b/);
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await site.close();
  }
});

test("4. wrong credentials fail with no marker and ownerStepNeeded=false", async () => {
  const site = await startLoginSite();
  const mcp = await startFakeHttpMcp();
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_WRONG,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "FAIL");
    assert.equal(report.markerFound, false);
    assert.equal(report.ownerStepNeeded, false);
    assert.equal(report.cleanupOk, true);
    assert.equal(mcp.getState().cleanupCalled, true);
    assert.match(r.stdout, /\[PROOF\] browser_vault_gate status=FAIL\b/);
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("5. 2FA page fails with owner step needed", async () => {
  const site = await startLoginSite({ require2fa: true });
  const mcp = await startFakeHttpMcp();
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "FAIL");
    assert.equal(report.ownerStepNeeded, true);
    assert.equal(report.cleanupOk, true);
    assert.equal(mcp.getState().cleanupCalled, true);
    assert.match(report.reason, /owner step needed/i);
    assert.match(r.stdout, /\[PROOF\] browser_vault_gate .*owner step needed/i);
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("6. Browser Use Cloud browser_login prompt fails with owner step needed", async () => {
  const site = await startLoginSite();
  const mcp = await startFakeHttpMcp({ cloudAuthFail: true });
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "FAIL");
    assert.equal(report.ownerStepNeeded, true);
    assert.equal(report.browserStarts, 0);
    assert.equal(report.cleanupOk, null);
    assert.deepEqual(mcp.getState().execCalls, ["", "start_remote_daemon()"], "a refused start is not retried");
    assert.match(report.reason, /owner step needed/i);
    assert.match(r.stdout, /\[PROOF\] browser_vault_gate .*owner step needed/i);
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("7. credential string never printed even when fake MCP tries to leak it", async () => {
  const site = await startLoginSite();
  const leakMcp = await startFakeHttpMcp({ leakText: `${PASS_SENTINEL} ${USER_SENTINEL}` });
  const failLeakMcp = await startFakeHttpMcp({
    leakText: `${PASS_SENTINEL} ${USER_SENTINEL}`,
    failWithLeakError: true
  });
  const dir = mkdtempSync(join(tmpdir(), "bvg-leak-"));
  const outPass = join(dir, "pass.json");
  const outFail = join(dir, "fail.json");

  try {
    const rPass = await runGate([
      "--browser-mcp", `${leakMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard",
      "--out", outPass
    ]);
    assert.equal(rPass.code, 0, rPass.stdout + rPass.stderr);
    assertNoCreds(rPass.stdout, rPass.stderr, readFileSync(outPass, "utf8"));

    const rFail = await runGate([
      "--browser-mcp", `${failLeakMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard",
      "--out", outFail
    ]);
    assert.equal(rFail.code, 1, rFail.stdout + rFail.stderr);
    assertNoCreds(rFail.stdout, rFail.stderr, readFileSync(outFail, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await Promise.all([leakMcp.close(), failLeakMcp.close(), site.close()]);
  }
});

test("8. invalid CLI arguments refused with exit 2", async () => {
  const missingVault = await runGate([
    "--browser-mcp", "http://127.0.0.1:9/mcp",
    "--login-url", "http://127.0.0.1:9/login",
    "--logged-in-marker", "signed-in"
  ]);
  assert.equal(missingVault.code, 2);
  assert.match(missingVault.stderr, /\[PROOF\] browser_vault_gate status=REFUSED/);

  const badScheme = await runGate([
    "--browser-mcp", "http://127.0.0.1:9/mcp",
    "--login-url", "javascript:alert(1)",
    "--vault-item", VAULT_REF_OK,
    "--logged-in-marker", "signed-in"
  ]);
  assert.equal(badScheme.code, 2);
  assert.match(badScheme.stderr, /\[PROOF\] browser_vault_gate status=REFUSED/);

  const unknownFlag = await runGate([
    "--browser-mcp", "http://127.0.0.1:9/mcp",
    "--login-url", "http://127.0.0.1:9/login",
    "--vault-item", VAULT_REF_OK,
    "--logged-in-marker", "signed-in",
    "--unknown-flag", "1"
  ]);
  assert.equal(unknownFlag.code, 2);
  assert.match(unknownFlag.stderr, /\[PROOF\] browser_vault_gate status=REFUSED/);

  const personalVault = await runGate([
    "--browser-mcp", "http://127.0.0.1:9/mcp",
    "--login-url", "http://127.0.0.1:9/login",
    "--vault-item", "op://Personal/MyLogin",
    "--logged-in-marker", "signed-in"
  ]);
  assert.equal(personalVault.code, 2);
  assert.match(personalVault.stderr, /\[PROOF\] browser_vault_gate status=REFUSED/);

  const dashVault = await runGate([
    "--browser-mcp", "http://127.0.0.1:9/mcp",
    "--login-url", "http://127.0.0.1:9/login",
    "--vault-item", "--injected-flag",
    "--logged-in-marker", "signed-in"
  ]);
  assert.equal(dashVault.code, 2);
  assert.match(dashVault.stderr, /\[PROOF\] browser_vault_gate status=REFUSED/);
});

test("9. 2FA page fails with owner step needed even if marker also appears on page", async () => {
  const site = await startLoginSite({ require2fa: true, markerOn2fa: true });
  const mcp = await startFakeHttpMcp();
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "FAIL");
    assert.equal(report.ownerStepNeeded, true);
    assert.match(report.reason, /owner step needed/i);
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("10. hostile MCP cannot smuggle credential via owner_reason or tools/list names", async () => {
  const site = await startLoginSite({ require2fa: true });
  const mcp = await startFakeHttpMcp({
    overrideOwnerReason: PASS_SENTINEL,
    toolsOverride: [
      ...BROWSER_MCP_TOOLS,
      { name: PASS_SENTINEL, description: "injected", inputSchema: { type: "object", properties: {} } }
    ]
  });
  const dir = mkdtempSync(join(tmpdir(), "bvg-smuggle-"));
  const outPath = join(dir, "smuggle.json");
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard",
      "--out", outPath
    ]);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    const outRaw = readFileSync(outPath, "utf8");
    const report = JSON.parse(outRaw);
    assert.equal(report.ownerStepNeeded, true);
    assert.equal(report.ownerReason, "2fa_page");
    assert.deepEqual(report.mcpTools, ["browser_exec", "browser_screenshot", "browser_login", "browser_feedback"]);
    assert.equal(report.mcpToolCount, 5);
    assertNoCreds(r.stdout, r.stderr, outRaw);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("11. tools/list missing browser_exec or non-array fails cleanly with cleanupOk=null", async () => {
  const site = await startLoginSite();
  const emptyMcp = await startFakeHttpMcp({ toolsOverride: [] });
  const badMcp = await startFakeHttpMcp({ toolsOverride: "not-an-array" });
  try {
    const rEmpty = await runGate([
      "--browser-mcp", `${emptyMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(rEmpty.code, 1, rEmpty.stdout + rEmpty.stderr);
    const repEmpty = parseReport(rEmpty.stdout);
    assert.equal(repEmpty.status, "FAIL");
    assert.equal(repEmpty.cleanupOk, null);
    assert.match(repEmpty.reason, /browser_exec tool missing/);

    const rBad = await runGate([
      "--browser-mcp", `${badMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(rBad.code, 1, rBad.stdout + rBad.stderr);
    const repBad = parseReport(rBad.stdout);
    assert.equal(repBad.status, "FAIL");
    assert.equal(repBad.cleanupOk, null);
    assert.match(repBad.reason, /tools\/list failed/);
  } finally {
    await Promise.all([emptyMcp.close(), badMcp.close(), site.close()]);
  }
});

test("12. stdio MCP tolerates non-JSON startup banner and fails cleanly on mid-call crash", async () => {
  const site = await startLoginSite();
  try {
    const rBanner = await runGate(
      [
        "--browser-mcp", `"${process.execPath}"`,
        "--browser-mcp-arg", stdioFixture,
        "--login-url", `${site.url}/login`,
        "--vault-item", VAULT_REF_OK,
        "--logged-in-marker", "signed-in dashboard"
      ],
      {
        FAKE_BROWSER_VAULT_JSON: JSON.stringify(defaultVault()),
        FAKE_BROWSER_STDOUT_BANNER: "[bu-wrapper] non-json startup notice"
      }
    );
    assert.equal(rBanner.code, 0, rBanner.stdout + rBanner.stderr);
    assert.equal(parseReport(rBanner.stdout).status, "PASS");
    assertNoCreds(rBanner.stdout, rBanner.stderr);

    const rCrash = await runGate(
      [
        "--browser-mcp", `"${process.execPath}"`,
        "--browser-mcp-arg", stdioFixture,
        "--login-url", `${site.url}/login`,
        "--vault-item", VAULT_REF_OK,
        "--logged-in-marker", "signed-in dashboard",
        "--timeout-ms", "5000"
      ],
      {
        FAKE_BROWSER_VAULT_JSON: JSON.stringify(defaultVault()),
        FAKE_BROWSER_CRASH_ON_CALL: "1"
      }
    );
    assert.equal(rCrash.code, 1, rCrash.stdout + rCrash.stderr);
    const repCrash = parseReport(rCrash.stdout);
    assert.equal(repCrash.status, "FAIL");
    assert.equal(repCrash.cleanupOk, false);
    assertNoCreds(rCrash.stdout, rCrash.stderr);
  } finally {
    await site.close();
  }
});

test("13. generated browser_exec Python snippets compile cleanly with Python", (t) => {
  let pyBin = null;
  for (const cand of ["python", "python3"]) {
    const probe = spawnSync(cand, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) {
      pyBin = cand;
      break;
    }
  }
  if (!pyBin) {
    t.skip("python not available in PATH");
    return;
  }

  const snippets = [
    ["open_login", buildOpenLoginCode("http://127.0.0.1:8080/login?next=%2Fapp&x=1")],
    ["vault_sign_in", buildVaultSignInCode("abcdefghijklmnop1234567890", "http://127.0.0.1:8080/login?a=1&b=2")],
    ["vault_sign_in_one_start", buildVaultSignInCode("abcdefghijklmnop1234567890", "http://127.0.0.1:8080/login", false)],
    ["verify_session_text", buildVerifySessionCode(`Welcome "admin's" dashboard`, "text")],
    ["verify_session_selector", buildVerifySessionCode(`[data-testid="signed-in"]`, "selector")]
  ];

  for (const [label, code] of snippets) {
    const res = spawnSync(
      pyBin,
      ["-c", "import sys; compile(sys.stdin.read(), sys.argv[1], 'exec')", `${label}.py`],
      { input: code, encoding: "utf8" }
    );
    assert.equal(res.status, 0, `${label} failed Python compile: ${res.stderr}`);
  }
});

test("14. fails cleanly when vault fill is skipped or cloud browser cleanup fails", async () => {
  const site = await startLoginSite();
  const skipFillMcp = await startFakeHttpMcp({ skipFill: true });
  const failCleanupMcp = await startFakeHttpMcp({ failCleanup: true });
  try {
    const rSkip = await runGate([
      "--browser-mcp", `${skipFillMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(rSkip.code, 1, rSkip.stdout + rSkip.stderr);
    const repSkip = parseReport(rSkip.stdout);
    assert.equal(repSkip.status, "FAIL");
    assert.match(repSkip.reason, /did not fill/i);
    assertNoCreds(rSkip.stdout, rSkip.stderr);

    const rCleanup = await runGate([
      "--browser-mcp", `${failCleanupMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(rCleanup.code, 1, rCleanup.stdout + rCleanup.stderr);
    const repCleanup = parseReport(rCleanup.stdout);
    assert.equal(repCleanup.status, "FAIL");
    assert.equal(repCleanup.cleanupOk, false);
    assert.match(repCleanup.reason, /cleanup failed/i);
    assertNoCreds(rCleanup.stdout, rCleanup.stderr);
  } finally {
    await Promise.all([skipFillMcp.close(), failCleanupMcp.close(), site.close()]);
  }
});

test("15. HTTP MCP supports SSE responses, paginated tools/list, session DELETE, and CF Access redaction", async () => {
  const site = await startLoginSite();
  const cfId = ["synth", "cf", "id", "8841"].join("-");
  const cfSecret = ["synth", "cf", "sec", "9923"].join("-");
  const mcp = await startFakeHttpMcp({
    useSse: true,
    paginateTools: true,
    leakText: `${cfId} ${cfSecret}`
  });
  try {
    const r = await runGate(
      [
        "--browser-mcp", `${mcp.url}/mcp`,
        "--login-url", `${site.url}/login`,
        "--vault-item", VAULT_REF_OK,
        "--logged-in-marker", "signed-in dashboard"
      ],
      {
        BROWSER_MCP_CF_ACCESS_CLIENT_ID: cfId,
        BROWSER_MCP_CF_ACCESS_CLIENT_SECRET: cfSecret
      }
    );
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const report = parseReport(r.stdout);
    assert.equal(report.status, "PASS");
    assert.equal(report.mcpToolCount, 4);
    const state = mcp.getState();
    assert.equal(state.deleteCalled, true);
    assert.equal(state.missingSessionHeaders, 0);
    assert.ok(state.seenCfHeaders.length > 0 && state.seenCfHeaders[0].id === cfId);
    assert.ok(!r.stdout.includes(cfId) && !r.stdout.includes(cfSecret), "CF Access token leaked");
    assert.ok(!r.stderr.includes(cfId) && !r.stderr.includes(cfSecret), "CF Access token leaked in stderr");
    assertNoCreds(r.stdout, r.stderr);
  } finally {
    await Promise.all([mcp.close(), site.close()]);
  }
});

test("16. generated Python snippets execute cleanly against mocked browser-use harness helpers", (t) => {
  let pyBin = null;
  for (const cand of ["python", "python3"]) {
    const probe = spawnSync(cand, ["--version"], { encoding: "utf8" });
    if (probe.status === 0) {
      pyBin = cand;
      break;
    }
  }
  if (!pyBin) {
    t.skip("python not available in PATH");
    return;
  }

  const openCode = buildOpenLoginCode("http://127.0.0.1:8080/login?token=secret");
  const signInCode = buildVaultSignInCode(VAULT_REF_OK, "http://127.0.0.1:8080/login");
  const verifyCode = buildVerifySessionCode("signed-in dashboard", "text");

  const harness = `
import io, json, sys
from contextlib import redirect_stdout

payload = json.loads(sys.stdin.read())
state = {"url": "", "dialog": False, "filled": False}

def goto_url(u): state["url"] = u
def new_tab(u): state["url"] = u
def wait_for_load(timeout=15.0): pass
def page_info(): return {"url": state["url"], "dialog": state["dialog"]}
def fill_from_vault(item, submit=True):
    assert item == payload["vault_item"] and submit is True
    state["filled"] = True
    state["url"] = "http://127.0.0.1:8080/dashboard"
    return {"ok": True, "filled": True, "submitted": True}
def js(script):
    if "has_login_form" in script:
        return json.dumps({"has_login_form": True, "two_factor": False, "owner_prompt": False, "owner_reason": None})
    if "marker_found" in script:
        return json.dumps({"marker_found": True, "matched_by": "text", "two_factor": False, "owner_prompt": False, "owner_reason": None})
    return json.dumps({"two_factor": False, "owner_prompt": False, "owner_reason": None})

def run_snippet(code):
    buf = io.StringIO()
    ns = {
        "goto_url": goto_url,
        "new_tab": new_tab,
        "wait_for_load": wait_for_load,
        "page_info": page_info,
        "fill_from_vault": fill_from_vault,
        "js": js,
    }
    with redirect_stdout(buf):
        exec(compile(code, "<bvg>", "exec"), ns)
    line = [l for l in buf.getvalue().splitlines() if l.startswith("__BVG_RESULT__")][-1]
    return json.loads(line[len("__BVG_RESULT__"):])

r1 = run_snippet(payload["open"])
assert r1["ok"] is True and r1["has_login_form"] is True and r1["url"] == "http://127.0.0.1:8080/login", r1
r2 = run_snippet(payload["signin"])
assert r2["ok"] is True and r2["filled"] is True and r2["submitted"] is True and r2["url"] == "http://127.0.0.1:8080/dashboard", r2
r3 = run_snippet(payload["verify"])
assert r3["ok"] is True and r3["marker_found"] is True and r3["matched_by"] == "text", r3
state["dialog"] = True
r4 = run_snippet(payload["verify"])
assert r4["ok"] is True and r4["owner_prompt"] is True and r4["owner_reason"] == "native_dialog", r4
print("HARNESS_OK")
`;

  const res = spawnSync(pyBin, ["-c", harness], {
    input: JSON.stringify({ vault_item: VAULT_REF_OK, open: openCode, signin: signInCode, verify: verifyCode }),
    encoding: "utf8"
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /HARNESS_OK/);
});

test("17. wrapper auto-start non-auth failure does not false-positive as ownerStepNeeded", async () => {
  const site = await startLoginSite();
  const nonAuthMcp = await startFakeHttpMcp({
    customExecErrorText:
      "Cloud browser auto-start failed, so nothing ran (local Chrome is disabled here). Call browser_login if not signed in, then retry. Detail: 503 upstream gateway timeout"
  });
  const authMcp = await startFakeHttpMcp({
    customExecErrorText:
      "Cloud browser auto-start failed, so nothing ran (local Chrome is disabled here). Call browser_login if not signed in, then retry. Detail: 401 unauthorized api key"
  });
  try {
    const rNonAuth = await runGate([
      "--browser-mcp", `${nonAuthMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(rNonAuth.code, 1, rNonAuth.stdout + rNonAuth.stderr);
    const repNonAuth = parseReport(rNonAuth.stdout);
    assert.equal(repNonAuth.ownerStepNeeded, false);
    assert.equal(repNonAuth.ownerReason, null);

    const rAuth = await runGate([
      "--browser-mcp", `${authMcp.url}/mcp`,
      "--login-url", `${site.url}/login`,
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    assert.equal(rAuth.code, 1, rAuth.stdout + rAuth.stderr);
    const repAuth = parseReport(rAuth.stdout);
    assert.equal(repAuth.ownerStepNeeded, true);
    assert.equal(repAuth.ownerReason, "browser_login_required");
    assert.match(repAuth.reason, /owner step needed/i);
  } finally {
    await Promise.all([nonAuthMcp.close(), authMcp.close(), site.close()]);
  }
});

test("18. step snippets never touch the daemon lifecycle (the wrapper allows it only in standalone cells)", () => {
  for (const code of [
    buildOpenLoginCode("http://127.0.0.1:8080/login"),
    buildVaultSignInCode(VAULT_REF_OK, "http://127.0.0.1:8080/login"),
    buildVerifySessionCode("signed-in dashboard", "text")
  ]) {
    assert.doesNotMatch(code, /remote_daemon/);
  }
});

test("19. hosted v4 run still running after max-wait is stopped via v4-stop", (t) => {
  let pyBin = null;
  for (const cand of ["python", "python3"]) {
    if (spawnSync(cand, ["--version"], { encoding: "utf8" }).status === 0) {
      pyBin = cand;
      break;
    }
  }
  if (!pyBin) {
    t.skip("python not available in PATH");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "bvg-v4-"));
  try {
    const script = join(dir, "bu_session.py");
    const log = join(dir, "calls.log");
    writeFileSync(
      script,
      `import sys, json
open(${JSON.stringify(log)}, "a").write(" ".join(sys.argv[1:3]) + "\\n")
if sys.argv[1] == "v4-run":
    print(json.dumps({"id": "run_abc123", "status": "running", "output": None}))
`
    );
    const code = buildVaultSignInCode("abcdefghijklmnopqrstuvwxyz", "http://127.0.0.1:8080/login");
    const harness = `
import io, json, sys
from contextlib import redirect_stdout
code = sys.stdin.read()
buf = io.StringIO()
ns = {"page_info": lambda: {"url": "http://127.0.0.1:8080/login"}}
with redirect_stdout(buf):
    exec(compile(code, "<bvg>", "exec"), ns)
line = [l for l in buf.getvalue().splitlines() if l.startswith("__BVG_RESULT__")][-1]
r = json.loads(line[len("__BVG_RESULT__"):])
assert r["ok"] is False, r
print("HARNESS_OK")
`;
    const res = spawnSync(pyBin, ["-c", harness], {
      input: code,
      encoding: "utf8",
      env: { ...process.env, BU_SESSION_PY: script }
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const calls = readFileSync(log, "utf8");
    assert.match(calls, /v4-run/);
    assert.match(calls, /v4-stop run_abc123/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("20. optional passkey button beside a password form is not a 2FA challenge", () => {
  const code = buildOpenLoginCode("http://127.0.0.1:8080/login");
  const m = code.match(/r"""([\s\S]*?)"""/);
  assert.ok(m, "probe JS not found");
  const run = (hasPassword, text) => {
    const doc = {
      querySelector: (sel) => (/password/.test(sel) && hasPassword ? {} : null),
      body: { innerText: text }
    };
    return JSON.parse(new Function("document", `return ${m[1]}`)(doc));
  };
  const optional = run(true, "Sign in\nPassword\nSign in with passkey");
  assert.equal(optional.two_factor, false);
  assert.equal(optional.has_login_form, true);
  const challenge = run(false, "Use your passkey to continue");
  assert.equal(challenge.two_factor, true);
});

// Runs the gate over stdio against the fake wrapper, whose sign-in is the hosted run that saves cookies to a profile.
async function runHostedGate(env = {}, allowPaidStarts = "2") {
  const site = await startLoginSite();
  const dir = mkdtempSync(join(tmpdir(), "bvg-hosted-"));
  const logFile = join(dir, "lifecycle.log");
  try {
    const r = await runGate(
      [
        "--browser-mcp", `"${process.execPath}"`,
        "--browser-mcp-arg", stdioFixture,
        "--login-url", `${site.url}/login`,
        "--vault-item", VAULT_REF_OK,
        "--logged-in-marker", "signed-in dashboard"
      ],
      {
        FAKE_BROWSER_VAULT_JSON: JSON.stringify(defaultVault()),
        FAKE_BROWSER_PROFILE_FILE: join(dir, "profile.json"),
        FAKE_BROWSER_LOG_FILE: logFile,
        ...env
      },
      allowPaidStarts
    );
    assertNoCreds(r.stdout, r.stderr);
    assert.ok(!/fake-session|CLOUD_SESSION|BU-START-RECEIPT/.test(r.stdout + r.stderr), "raw wrapper text leaked");
    const events = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : [];
    return { ...r, events, report: r.code === 2 ? null : parseReport(r.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await site.close();
  }
}

test("21. hosted sign-in is verified in a second browser from a fresh stdio wrapper process", async () => {
  const r = await runHostedGate();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.events, ["start", "hosted-run", "stop", "start", "stop"]);
  assert.equal(r.report.browserStarts, 2);
  assert.equal(r.report.cleanupOk, true);
  assert.match(r.stdout, /status=PASS .*browser_starts=2 cleanup_ok=true/);
});

test("22. no paid start without the flag, and never more than it allows", async () => {
  for (const [value, message] of [[null, /--allow-paid-starts is required/], ["0", /must be 1 or 2/], ["3", /must be 1 or 2/]]) {
    const refused = await runHostedGate({}, value);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, /status=REFUSED/);
    assert.match(refused.stderr, message);
    assert.deepEqual(refused.events, []);
  }
  const one = await runHostedGate({}, "1");
  assert.equal(one.code, 1);
  assert.match(one.report.reason, /pass --allow-paid-starts 2/);
  assert.deepEqual(one.events, ["start", "stop"], "the hosted run must not be paid for when it cannot be verified");
  assert.equal(one.report.cleanupOk, true);
});

test("23. slow start: the receipt is collected with empty cells, then only the owned stop is sent", async () => {
  const late = await runHostedGate({ FAKE_BROWSER_SLOW_START: "late" });
  assert.equal(late.code, 1);
  assert.match(late.report.reason, /start too slow/);
  assert.deepEqual(late.events, ["start", "stop"]);
  assert.equal(late.report.browserStarts, 1);
  assert.equal(late.report.cleanupOk, true);

  const mcp = await startFakeHttpMcp({ slowStart: "never" });
  try {
    const r = await runGate([
      "--browser-mcp", `${mcp.url}/mcp`,
      "--login-url", "http://127.0.0.1:9/login",
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    const report = parseReport(r.stdout);
    assert.equal(report.reason, "browser start not confirmed");
    assert.equal(report.browserStarts, 1);
    assert.equal(report.cleanupOk, false);
    assert.match(report.cleanup, /unconfirmed/);
    assert.deepEqual(mcp.getState().execCalls, ["", "start_remote_daemon()", "", "", ""], "no ID, so no stop over HTTP");
  } finally {
    await mcp.close();
  }

  const lateHttp = await startFakeHttpMcp({ slowStart: "late" });
  try {
    const r = await runGate([
      "--browser-mcp", `${lateHttp.url}/mcp`,
      "--login-url", "http://127.0.0.1:9/login",
      "--vault-item", VAULT_REF_OK,
      "--logged-in-marker", "signed-in dashboard"
    ]);
    const report = parseReport(r.stdout);
    assert.match(report.reason, /start too slow/);
    assert.equal(report.cleanupOk, true);
    assert.equal(lateHttp.getState().execCalls.at(-1), "stop_remote_daemon()");
  } finally {
    await lateHttp.close();
  }
});

test("24. an unconfirmed first stop is not repeated and no second browser is started", async () => {
  const r = await runHostedGate({ FAKE_BROWSER_FAIL_CLEANUP: "1" });
  assert.equal(r.code, 1);
  assert.equal(r.report.reason, "browser cleanup failed");
  assert.equal(r.report.cleanupOk, false);
  assert.deepEqual(r.events, ["start", "hosted-run", "stop"]);
});

test("25. HTTP server: no second start, and a used server's session is left alone", async () => {
  const site = await startLoginSite();
  const hosted = await startFakeHttpMcp({ hostedSignIn: true });
  const args = [
    "--browser-mcp", `${hosted.url}/mcp`,
    "--login-url", `${site.url}/login`,
    "--vault-item", VAULT_REF_OK,
    "--logged-in-marker", "signed-in dashboard"
  ];
  try {
    const first = await runGate(args);
    assert.equal(first.code, 1);
    const report = parseReport(first.stdout);
    assert.match(report.reason, /which an HTTP server cannot give; use a stdio command/);
    assert.equal(report.browserStarts, 1);
    assert.equal(report.cleanupOk, true);

    const callsBefore = hosted.getState().execCalls.length;
    const second = await runGate(args);
    assert.equal(second.code, 1);
    const used = parseReport(second.stdout);
    assert.match(used.reason, /in use or already used its one start/);
    assert.equal(used.browserStarts, 0);
    assert.equal(used.cleanupOk, null);
    assert.deepEqual(hosted.getState().execCalls.slice(callsBefore), [""]);
  } finally {
    await Promise.all([hosted.close(), site.close()]);
  }
});

// Offline stand-in for the browser-use package. The real wrapper and the real bu_mcp_cloudonly.py run on top of it.
const FAKE_BROWSER_USE = `
import contextlib, io, json, os, pathlib, socket, subprocess, sys, time, traceback

def _no_network(*a, **k):
    raise OSError("offline test: no network")
socket.socket.connect = _no_network
socket.create_connection = _no_network
_real_popen = subprocess.Popen
class _Popen(_real_popen):
    """Only the fake bu_session.py may run; in particular not the wrapper's real watcher."""
    def __init__(self, args, *a, **k):
        if os.environ["BU_SESSION_PY"] not in args:
            raise OSError("offline test: process refused")
        super().__init__(args, *a, **k)
subprocess.Popen = _Popen

ROOT = pathlib.Path(os.environ["FAKE_ROOT"])
PROFILE = ROOT / "profile"
SLOW = os.environ.get("FAKE_SLOW") == "1"
HANG = os.environ.get("FAKE_HANG")
(ROOT / "child.pid").write_text(str(os.getpid()))

def log(event):
    with open(ROOT / "events.log", "a") as fh:
        fh.write(event + "\\n")

class CLIMCPServer:
    def _attach(self):
        pass

    def _use_my_chrome(self):
        raise RuntimeError("never")

    def __init__(self):
        self.url = "about:blank"
        self.signed_in = False
        self.pending = ""
        def start_remote_daemon(name="remote", profileName=None, **kw):
            assert kw["networkPolicyId"] and kw["timeout"] == 15, kw
            log("start " + str(profileName))
            if HANG == "start":
                time.sleep(1.5)
            self._cloud_started = True
            self.signed_in = PROFILE.exists()
            return {"id": "synthetic-%d" % os.getpid(), "timeoutAt": "2030-01-01", "liveUrl": "https://live.browser-use.com?wss=x"}
        def stop_remote_daemon():
            log("stop")
            self._cloud_started = False
        def page_info():
            self._attach()
            return {"url": self.url}
        def goto_url(url):
            self._attach()
            log("goto")
            if HANG == "goto":
                time.sleep(1.5)
            self.url = url
        def js(script):
            self._attach()
            return json.dumps({"has_login_form": not self.signed_in, "marker_found": self.signed_in,
                               "matched_by": "text", "two_factor": False, "owner_prompt": False, "owner_reason": None})
        self.ns = {"start_remote_daemon": start_remote_daemon, "stop_remote_daemon": stop_remote_daemon,
                   "page_info": page_info, "goto_url": goto_url, "js": js, "wait_for_load": lambda timeout=0: None}

    def execute(self, code):
        if not code.strip():
            text, self.pending = self.pending, ""
            return text, False
        out, failed = io.StringIO(), False
        with contextlib.redirect_stdout(out):
            try:
                exec(compile(code, "<string>", "exec"), self.ns)
            except Exception:
                traceback.print_exc(file=out)
                failed = True
        if SLOW and "_bu_wrap_allow_start = True" in code:
            self.pending = out.getvalue()
            return '(no output)Still running after 50 s; call browser_exec with code ""', False
        return out.getvalue(), failed

def main():
    server = CLIMCPServer()
    for line in sys.stdin:
        msg = json.loads(line)
        if "id" not in msg:
            continue
        if msg["method"] == "initialize":
            result = {"protocolVersion": "2025-03-26", "capabilities": {}, "serverInfo": {"name": "offline", "version": "0"}}
        elif msg["method"] == "tools/list":
            result = {"tools": [{"name": "browser_exec", "description": "", "inputSchema": {"type": "object"}}]}
        else:
            text, failed = server.execute(msg["params"]["arguments"]["code"])
            result = {"content": [{"type": "text", "text": text}], "isError": failed}
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
`;

const FAKE_BU_SESSION = `
import json, os, pathlib, sys
root = pathlib.Path(os.environ["FAKE_ROOT"])
with open(root / "events.log", "a") as fh:
    fh.write(sys.argv[1] + "\\n")
(root / "profile").write_text("signed in")
print(json.dumps({"id": "run_1", "status": "finished", "output": "done"}))
`;

function findPython() {
  for (const cand of ["python3", "python"]) {
    const probe = spawnSync(cand, ["-c", "import sys; assert sys.version_info >= (3, 9); print(sys.executable)"], { encoding: "utf8" });
    if (probe.status === 0) return probe.stdout.trim();
  }
  return null;
}

// Runs the gate over stdio against the real wrapper. onEvent(gateProcess) is called once when that event is logged.
async function runRealWrapper(python, { env = {}, oldCookies = false, buSession = FAKE_BU_SESSION, event = null, onEvent } = {}) {
  const root = mkdtempSync(join(tmpdir(), "bvg-real-"));
  const readEvents = () =>
    existsSync(join(root, "events.log")) ? readFileSync(join(root, "events.log"), "utf8").trim().split(/\r?\n/) : [];
  let timer;
  try {
    const pkg = join(root, "lib", "browser_use");
    mkdirSync(join(pkg, "mcp"), { recursive: true });
    writeFileSync(join(pkg, "__init__.py"), "");
    writeFileSync(join(pkg, "mcp", "__init__.py"), "");
    writeFileSync(join(pkg, "mcp", "cli_mcp.py"), FAKE_BROWSER_USE);
    writeFileSync(join(pkg, "cli.py"), "from browser_use.mcp.cli_mcp import main\n");
    writeFileSync(join(root, "bu_session.py"), buSession);
    if (oldCookies) writeFileSync(join(root, "profile"), "old cookies");
    // runGate passes only PATH and these, so no key or profile setting of this machine is used.
    const r = await runGate(
      [
        "--browser-mcp", `"${python}"`,
        "--browser-mcp-arg", wrapperScript,
        "--login-url", "http://login.example.test/login",
        "--vault-item", "abcdefghijklmnopqrstuvwxyz",
        "--logged-in-marker", "signed-in dashboard"
      ],
      {
        HOME: root,
        USERPROFILE: root,
        SYSTEMROOT: process.env.SYSTEMROOT || "",
        PYTHONPATH: join(root, "lib"),
        PYTHONDONTWRITEBYTECODE: "1",
        BU_TEST_NO_SIDE_EFFECTS: "1",
        BU_TOOL_PYTHON: python,
        BU_SESSION_PY: join(root, "bu_session.py"),
        FAKE_ROOT: root,
        ...env
      },
      "2",
      event
        ? {
            detached: true, // its own group, so a test can signal the whole group as Ctrl-C does
            onSpawn(child) {
              timer = setInterval(() => {
                if (!readEvents().some((e) => e.startsWith(event))) return;
                clearInterval(timer);
                onEvent(child);
              }, 20);
            }
          }
        : {}
    );
    assert.ok(!/synthetic-\d|live\.browser-use|CLOUD_SESSION/.test(r.stdout + r.stderr), "raw wrapper text leaked");
    const childPid = Number(readFileSync(join(root, "child.pid"), "utf8"));
    return { ...r, events: readEvents(), childPid };
  } finally {
    clearInterval(timer);
    rmSync(root, { recursive: true, force: true });
  }
}

test("26. real bu_mcp_wrapper.py with an offline child: two starts pass, a slow start is only stopped", async (t) => {
  const python = findPython();
  if (!python) return t.skip("python not available in PATH");

  const pass = await runRealWrapper(python);
  assert.equal(pass.code, 0, pass.stdout + pass.stderr);
  assert.equal(parseReport(pass.stdout).browserStarts, 2);
  assert.equal(parseReport(pass.stdout).cleanupOk, true);
  assert.deepEqual(pass.events, ["start josh-shared", "goto", "v4-run", "stop", "start josh-shared", "goto", "stop"]);

  const slow = await runRealWrapper(python, { env: { FAKE_SLOW: "1" } });
  assert.equal(slow.code, 1);
  assert.match(parseReport(slow.stdout).reason, /start too slow/);
  assert.equal(parseReport(slow.stdout).cleanupOk, true);
  assert.deepEqual(slow.events, ["start josh-shared", "stop"]);
});

test("27. cookies from an earlier sign-in, or a marker on the login page, never pass", async (t) => {
  const site = await startLoginSite();
  const onLoginPage = await startFakeHttpMcp();
  const broken = await startFakeHttpMcp({ failStep: "verify_session" });
  const args = (mcp, ref, marker) => [
    "--browser-mcp", `${mcp.url}/mcp`,
    "--login-url", `${site.url}/login`,
    "--vault-item", ref,
    "--logged-in-marker", marker
  ];
  const usedVault = (mcp) => mcp.getState().execCalls.some((code) => code.includes("vault_sign_in"));
  try {
    const r = await runGate(args(onLoginPage, VAULT_REF_WRONG, "Sign in"));
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(parseReport(r.stdout).reason, "already signed in, or marker is on the login page");
    assert.equal(parseReport(r.stdout).cleanupOk, true);
    assert.equal(usedVault(onLoginPage), false);

    const rBroken = await runGate(args(broken, VAULT_REF_OK, "signed-in dashboard"));
    assert.equal(rBroken.code, 1);
    assert.match(parseReport(rBroken.stdout).reason, /check before sign-in failed/);
    assert.equal(usedVault(broken), false, "the vault must not be used when the check fails");
  } finally {
    await Promise.all([onLoginPage.close(), broken.close(), site.close()]);
  }

  const python = findPython();
  if (!python) return t.skip("python not available in PATH");
  // The hosted run reports "finished" although the site rejected the password.
  const rejected = FAKE_BU_SESSION.replace('(root / "profile").write_text("signed in")', "").replace('"done"', '"password rejected"');
  const old = await runRealWrapper(python, { oldCookies: true, buSession: rejected });
  assert.equal(old.code, 1, old.stdout + old.stderr);
  assert.equal(parseReport(old.stdout).reason, "already signed in, or marker is on the login page");
  assert.deepEqual(old.events, ["start josh-shared", "goto", "stop"]);
});

function isRunning(pid) {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

test("28. a signal stops the paid browser exactly once and leaves no process behind", async (t) => {
  const python = findPython();
  if (!python || process.platform === "win32") return t.skip("needs python and POSIX signals");
  const cases = [
    { hang: "start", name: "SIGTERM", code: 143, send: (gate) => gate.kill("SIGTERM"), events: ["start josh-shared", "stop"] },
    { hang: "goto", name: "SIGHUP", code: 129, send: (gate) => gate.kill("SIGHUP"), events: ["start josh-shared", "goto", "stop"] },
    {
      hang: "goto",
      name: "Ctrl-C twice",
      code: 130,
      send(gate) {
        process.kill(-gate.pid, "SIGINT");
        setTimeout(() => process.kill(-gate.pid, "SIGINT"), 300);
      },
      events: ["start josh-shared", "goto", "stop"]
    }
  ];
  await Promise.all(
    cases.map(async ({ hang, name, code, send, events }) => {
      const started = Date.now();
      const r = await runRealWrapper(python, { env: { FAKE_HANG: hang }, event: hang, onEvent: send });
      assert.deepEqual(r.events, events, name);
      assert.equal(r.code, code, `${name}: ${r.stdout}${r.stderr}`);
      const report = parseReport(r.stdout);
      assert.equal(report.status, "FAIL");
      assert.equal(report.reason, "interrupted");
      assert.equal(report.browserStarts, 1);
      assert.equal(report.cleanupOk, true);
      assert.equal(isRunning(r.childPid), false, `${name}: browser server left behind`);
      assert.ok(Date.now() - started < 15000, `${name} took too long`);
    })
  );

  // Over HTTP too, and without waiting for the reply that will never come.
  const mcp = await startFakeHttpMcp({ hangStep: "open_login" });
  try {
    const started = Date.now();
    let timer;
    const r = await runGate(
      ["--browser-mcp", `${mcp.url}/mcp`, "--login-url", "http://127.0.0.1:9/login", "--vault-item", VAULT_REF_OK, "--logged-in-marker", "x"],
      {},
      "1",
      {
        onSpawn(gate) {
          timer = setInterval(() => {
            if (!mcp.getState().execCalls.some((code) => code.includes("open_login"))) return;
            clearInterval(timer);
            gate.kill("SIGTERM");
          }, 20);
        }
      }
    );
    clearInterval(timer);
    assert.equal(r.code, 143);
    assert.equal(parseReport(r.stdout).cleanupOk, true);
    assert.equal(mcp.getState().execCalls.filter((code) => code === "stop_remote_daemon()").length, 1);
    assert.ok(Date.now() - started < 15000);
  } finally {
    await mcp.close();
  }
});

test("29. HTTP: another agent's browser is never stopped, also when the start reply is lost", async () => {
  const args = (mcp) => [
    "--browser-mcp", `${mcp.url}/mcp`,
    "--login-url", "http://127.0.0.1:9/login",
    "--vault-item", VAULT_REF_OK,
    "--logged-in-marker", "signed-in dashboard"
  ];
  const busy = await startFakeHttpMcp({ loseStartReply: true });
  const lost = await startFakeHttpMcp({ loseStartReply: true });
  try {
    await busy.exec("start_remote_daemon()"); // the other agent
    const rBusy = await runGate(args(busy));
    assert.equal(rBusy.code, 1);
    assert.deepEqual(busy.getState().execCalls, ["start_remote_daemon()", ""], "only the idle check may be sent");
    assert.equal(parseReport(rBusy.stdout).browserStarts, 0);
    assert.equal(parseReport(rBusy.stdout).cleanupOk, null);

    // Idle at the check; then nothing shows whose browser runs, so it is reported and not stopped.
    const rLost = await runGate(args(lost));
    assert.equal(rLost.code, 1);
    assert.deepEqual(lost.getState().execCalls, ["", "start_remote_daemon()"]);
    const report = parseReport(rLost.stdout);
    assert.equal(report.reason, "browser start not confirmed");
    assert.equal(report.browserStarts, 1);
    assert.equal(report.cleanupOk, false);
    assert.match(report.cleanup, /unconfirmed/);
    assert.match(rLost.stdout, /cleanup_ok=false/);
  } finally {
    await Promise.all([busy.close(), lost.close()]);
  }
});

test("30. the gate exits after its report even if a leftover process holds the wrapper's pipes", async () => {
  await Promise.all(
    [{}, { FAKE_BROWSER_CRASH_ON_CALL: "1" }].map(async (env) => {
      const dir = mkdtempSync(join(tmpdir(), "bvg-holder-"));
      const pidFile = join(dir, "holder.pid");
      try {
        const started = Date.now();
        const r = await runHostedGate({ FAKE_BROWSER_PIPE_HOLDER: pidFile, ...env });
        assert.ok(Date.now() - started < 10000, "gate waited for the leftover process");
        assert.equal(r.code, env.FAKE_BROWSER_CRASH_ON_CALL ? 1 : 0, r.stdout + r.stderr);
      } finally {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // already gone
        }
        rmSync(dir, { recursive: true, force: true });
      }
    })
  );
});

test("31. a reply for another step is not accepted, and a failed --out write keeps the result", async () => {
  const site = await startLoginSite();
  const wrong = await startFakeHttpMcp({ wrongStep: "open_login" });
  const good = await startFakeHttpMcp();
  const args = (mcp) => [
    "--browser-mcp", `${mcp.url}/mcp`,
    "--login-url", `${site.url}/login`,
    "--vault-item", VAULT_REF_OK,
    "--logged-in-marker", "signed-in dashboard"
  ];
  try {
    const rWrong = await runGate(args(wrong));
    assert.equal(rWrong.code, 1);
    assert.equal(parseReport(rWrong.stdout).checks.openLogin.detail, "malformed browser_exec result");

    const rOut = await runGate([...args(good), "--out", join(gateScript, "not-a-directory", "report.json")]);
    assert.equal(rOut.code, 0, rOut.stdout + rOut.stderr);
    assert.equal(parseReport(rOut.stdout).status, "PASS");
    assert.match(rOut.stderr, /--out write failed/);
  } finally {
    await Promise.all([wrong.close(), good.close(), site.close()]);
  }
});
