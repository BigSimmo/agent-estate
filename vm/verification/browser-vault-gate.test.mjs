import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    skipFill: options.skipFill || false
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
    getState: () => ({
      ...engine.getState(),
      deleteCalled,
      missingSessionHeaders,
      seenCfHeaders: [...seenCfHeaders]
    })
  }));
}

function runGate(args, env = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { PATH: process.env.PATH, ...env };
    const child = spawn(process.execPath, [gateScript, ...args], { env: childEnv });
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
    assert.equal(report.cleanupOk, true);
    assert.equal(mcp.getState().cleanupCalled, true);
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

test("18. sign-in snippet has no literal daemon lifecycle calls (wrapper would reset active session)", () => {
  const code = buildVaultSignInCode(VAULT_REF_OK, "http://127.0.0.1:8080/login");
  assert.ok(!code.includes("stop_remote_daemon("), "stop_remote_daemon( literal present");
  assert.ok(!code.includes("start_remote_daemon("), "start_remote_daemon( literal present");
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
