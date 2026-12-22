import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "mcp-portal-proof.mjs");

const TEST_CLIENT_ID = "cf-test-client-id-9f8e7d6c5b4a";
const TEST_CLIENT_SECRET = "cf-test-client-secret-1a2b3c4d5e6f7a8b";

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function makeDefaultTools({ dropServers = [] } = {}) {
  const drop = new Set(dropServers);
  const tools = [];
  if (!drop.has("a13-control")) {
    tools.push(
      { name: "a13-control_ping", description: "Read-only ping" },
      { name: "a13-control_status", description: "Read-only status" }
    );
  }
  if (!drop.has("a13-comms")) {
    tools.push(
      { name: "a13-comms__health", description: "Read-only comms health" },
      { name: "a13-comms__channels", description: "Read-only channel list" }
    );
  }
  if (!drop.has("a13-broker")) {
    tools.push(
      { name: "broker_status", description: "Read-only broker status", _meta: { server: "a13-broker" } }
    );
  }
  return tools;
}

async function startFakeMcpServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const rawBody = await readRequestBody(req);
    let parsedBody = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = null;
    }
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: parsedBody,
      rawBody
    };
    requests.push(record);
    await handler(record, res, requests);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/mcp`;

  return {
    url,
    requests,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}

function sendJsonRpc(res, id, result, { status = 200, headers = {}, sse = false } = {}) {
  const payload = JSON.stringify({ jsonrpc: "2.0", id, result });
  if (sse) {
    res.writeHead(status, {
      "Content-Type": "text/event-stream",
      ...headers
    });
    res.end(`event: message\ndata: ${payload}\n\n`);
    return;
  }
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...headers
  });
  res.end(payload);
}

function sendJsonRpcError(res, id, code, message, { status = 200, headers = {} } = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    ...headers
  });
  res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }));
}

function runProofCli(args, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const env = {
      PATH: process.env.PATH,
      CF_ACCESS_CLIENT_ID: TEST_CLIENT_ID,
      CF_ACCESS_CLIENT_SECRET: TEST_CLIENT_SECRET,
      ...envOverrides
    };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete env[k];
    }
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function assertNoSecretLeak(text, label) {
  assert.equal(text.includes(TEST_CLIENT_ID), false, `${label} leaked CF_ACCESS_CLIENT_ID`);
  assert.equal(text.includes(TEST_CLIENT_SECRET), false, `${label} leaked CF_ACCESS_CLIENT_SECRET`);
}

test("passes 12 rounds with expected upstreams, probe args, SSE/JSON, session header, report, and zero secret leak", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-pass-"));
  const outPath = join(tmpDir, "report.json");
  let initRound = 0;
  const seenProbeArgs = [];
  const seenSessionIds = [];

  const fake = await startFakeMcpServer((req, res) => {
    assert.equal(req.headers["cf-access-client-id"], TEST_CLIENT_ID);
    assert.equal(req.headers["cf-access-client-secret"], TEST_CLIENT_SECRET);

    const { id, method, params } = req.body;
    if (method === "initialize") {
      initRound += 1;
      const useSse = initRound % 2 === 0;
      sendJsonRpc(
        res,
        id,
        { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-portal", version: "1.0" } },
        { headers: { "Mcp-Session-Id": `sess-${initRound}` }, sse: useSse }
      );
      return;
    }

    seenSessionIds.push({ method, sessionId: req.headers["mcp-session-id"] });

    if (method === "tools/list") {
      const useSse = initRound % 2 === 0;
      sendJsonRpc(res, id, { tools: makeDefaultTools() }, { sse: useSse });
      return;
    }

    if (method === "tools/call") {
      seenProbeArgs.push({ name: params.name, arguments: params.arguments });
      sendJsonRpc(res, id, {
        content: [{ type: "text", text: JSON.stringify({ ok: true, tool: params.name }) }],
        isError: false
      });
      return;
    }

    sendJsonRpcError(res, id, -32601, `Unknown method: ${method}`);
  });

  try {
    const res = await runProofCli([
      "--url", fake.url,
      "--interval-sec", "0.005",
      "--duration-min", "0.001",
      "--probe-tools", "a13-control_ping,a13-comms__health",
      "--probe-args", JSON.stringify({ "a13-control_ping": { echo: "hi" }, "a13-comms__health": { shallow: true } }),
      "--expect-servers", "a13-control,a13-comms,a13-broker",
      "--out", outPath
    ]);

    assert.equal(res.code, 0, `expected exit 0, got ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
    assert.match(res.stdout, /\[PROOF\]/);
    assert.match(res.stdout, /status=PASS/);

    const rawReport = readFileSync(outPath, "utf8");
    assertNoSecretLeak(res.stdout, "stdout");
    assertNoSecretLeak(res.stderr, "stderr");
    assertNoSecretLeak(rawReport, "report");

    const report = JSON.parse(rawReport);
    assert.equal(report.passed, true);
    assert.equal(report.rounds.length, 12);
    assert.equal(report.checks.initializeAllPassed.passed, true);
    assert.equal(report.checks.initializeAllPassed.succeeded, 12);
    assert.equal(report.checks.toolsListAllPassed.passed, true);
    assert.equal(report.checks.toolsListAllPassed.succeeded, 12);
    assert.equal(report.checks.probeToolsThreshold.passed, true);
    assert.equal(report.checks.p95LatencyUnderThreshold.passed, true);
    assert.equal(report.checks.expectedServersPresentEveryRound.passed, true);

    for (const round of report.rounds) {
      assert.equal(round.httpStatus, 200);
      assert.equal(typeof round.latencyMs, "number");
      assert.equal(round.toolCount, 5);
      assert.deepEqual(round.serversPresent, ["a13-broker", "a13-comms", "a13-control"]);
      assert.deepEqual(round.missingServers, []);
      assert.deepEqual(round.errors, []);
    }

    assert.equal(seenProbeArgs.length, 24);
    assert.deepEqual(seenProbeArgs[0], { name: "a13-control_ping", arguments: { echo: "hi" } });
    assert.deepEqual(seenProbeArgs[1], { name: "a13-comms__health", arguments: { shallow: true } });
    assert.equal(seenSessionIds[0].sessionId, "sess-1");
  } finally {
    await fake.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("probe tool 11-of-12 boundary: passes with 1 failure in 12 rounds, fails with 2 failures in 12 rounds", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-probe-boundary-"));

  for (const [label, failRounds, expectedCode, expectedPassed] of [
    ["11-of-12-pass", new Set([4]), 0, true],
    ["10-of-12-fail", new Set([4, 9]), 1, false]
  ]) {
    const outPath = join(tmpDir, `${label}.json`);
    let roundNum = 0;

    const fake = await startFakeMcpServer((req, res) => {
      const { id, method } = req.body;
      if (method === "initialize") {
        roundNum += 1;
        sendJsonRpc(res, id, { protocolVersion: "2025-03-26", capabilities: {} });
        return;
      }
      if (method === "tools/list") {
        sendJsonRpc(res, id, { tools: makeDefaultTools() });
        return;
      }
      if (method === "tools/call") {
        if (failRounds.has(roundNum)) {
          sendJsonRpc(res, id, { content: [{ type: "text", text: "transient tool error" }], isError: true });
          return;
        }
        sendJsonRpc(res, id, { content: [{ type: "text", text: "ok" }], isError: false });
        return;
      }
      sendJsonRpcError(res, id, -32601, "unknown");
    });

    try {
      const res = await runProofCli([
        "--url", fake.url,
        "--interval-sec", "0.005",
        "--duration-min", "0.001",
        "--probe-tools", "a13-control_ping",
        "--probe-args", JSON.stringify({ check: "ready" }),
        "--expect-servers", "a13-control,a13-comms,a13-broker",
        "--out", outPath
      ]);
      assert.equal(res.code, expectedCode, `${label}: expected exit ${expectedCode}, got ${res.code}\n${res.stdout}\n${res.stderr}`);
      const report = JSON.parse(readFileSync(outPath, "utf8"));
      assert.equal(report.passed, expectedPassed, `${label}: expected passed=${expectedPassed}`);
      assert.equal(report.checks.probeToolsThreshold.passed, expectedPassed);
      assert.equal(report.checks.probeToolsThreshold.perTool["a13-control_ping"].succeeded, 12 - failRounds.size);
    } finally {
      await fake.close();
    }
  }

  rmSync(tmpDir, { recursive: true, force: true });
});

test("fails when an expected upstream server is silently dropped in any round", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-drop-"));
  const outPath = join(tmpDir, "report.json");
  let roundNum = 0;

  const fake = await startFakeMcpServer((req, res) => {
    const { id, method } = req.body;
    if (method === "initialize") {
      roundNum += 1;
      sendJsonRpc(res, id, { protocolVersion: "2025-03-26", capabilities: {} });
      return;
    }
    if (method === "tools/list") {
      const dropServers = roundNum === 7 ? ["a13-broker"] : [];
      sendJsonRpc(res, id, { tools: makeDefaultTools({ dropServers }) });
      return;
    }
    if (method === "tools/call") {
      sendJsonRpc(res, id, { content: [{ type: "text", text: "ok" }], isError: false });
      return;
    }
    sendJsonRpcError(res, id, -32601, "unknown");
  });

  try {
    const res = await runProofCli([
      "--url", fake.url,
      "--interval-sec", "0.005",
      "--duration-min", "0.001",
      "--probe-tools", "a13-control_ping",
      "--expect-servers", "a13-control,a13-comms,a13-broker",
      "--out", outPath
    ]);

    assert.equal(res.code, 1, `expected exit 1 on dropped upstream, got ${res.code}\n${res.stdout}`);
    assert.match(res.stdout, /\[PROOF\]/);
    assert.match(res.stdout, /status=FAIL/);

    const report = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(report.passed, false);
    assert.equal(report.checks.expectedServersPresentEveryRound.passed, false);
    assert.deepEqual(report.rounds[6].missingServers, ["a13-broker"]);
    assert.ok(report.rounds[6].errors.some((e) => e.includes("a13-broker")));
  } finally {
    await fake.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fails when a slow round pushes p95 latency to 5 seconds or above", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-slow-"));
  const outPath = join(tmpDir, "report.json");
  let roundNum = 0;

  const fake = await startFakeMcpServer(async (req, res) => {
    const { id, method } = req.body;
    if (method === "initialize") {
      roundNum += 1;
      if (roundNum === 6) {
        await new Promise((r) => setTimeout(r, 5150));
      }
      sendJsonRpc(res, id, { protocolVersion: "2025-03-26", capabilities: {} });
      return;
    }
    if (method === "tools/list") {
      sendJsonRpc(res, id, { tools: makeDefaultTools() });
      return;
    }
    if (method === "tools/call") {
      sendJsonRpc(res, id, { content: [{ type: "text", text: "ok" }], isError: false });
      return;
    }
    sendJsonRpcError(res, id, -32601, "unknown");
  });

  try {
    const res = await runProofCli([
      "--url", fake.url,
      "--interval-sec", "0.005",
      "--duration-min", "0.001",
      "--probe-tools", "a13-control_ping",
      "--expect-servers", "a13-control,a13-comms,a13-broker",
      "--out", outPath
    ]);

    assert.equal(res.code, 1, `expected exit 1 on slow round, got ${res.code}\n${res.stdout}`);
    assert.match(res.stdout, /\[PROOF\]/);
    assert.match(res.stdout, /status=FAIL/);

    const report = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(report.passed, false);
    assert.equal(report.checks.p95LatencyUnderThreshold.passed, false);
    assert.equal(report.checks.p95LatencyUnderThreshold.thresholdMs, 5000);
    assert.ok(report.checks.p95LatencyUnderThreshold.p95Ms >= 5000);
    assert.ok(report.rounds[5].latencyMs >= 5000);
    // The breakdown names the slow request and leaves the others fast.
    const steps = Object.fromEntries(report.summary.steps.map((s) => [s.step, s]));
    assert.deepEqual(Object.keys(steps), ["initialize", "tools/list", "tools/call a13-control_ping"]);
    assert.ok(steps.initialize.maxMs >= 5000);
    assert.ok(steps.initialize.medianMs < 5000);
    assert.ok(steps["tools/list"].maxMs < 5000);
    assert.equal(steps.initialize.count, 12);
    assert.match(res.stdout, /request_p95_ms=[0-9.]+/);
    assert.match(res.stdout, /timing step="initialize" count=12 /);
  } finally {
    await fake.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("fails fast on auth refusal (401 and 403) and never leaks service token values", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-auth-"));

  for (const status of [401, 403]) {
    const outPath = join(tmpDir, `auth-${status}.json`);
    const fake = await startFakeMcpServer((req, res) => {
      // Deliberately echo secret in error body to verify redaction
      res.writeHead(status, { "Content-Type": "text/plain" });
      res.end(
        `Access denied (${status}) for id=${req.headers["cf-access-client-id"]} secret=${req.headers["cf-access-client-secret"]}`
      );
    });

    try {
      const res = await runProofCli([
        "--url", fake.url,
        "--interval-sec", "30",
        "--duration-min", "6",
        "--probe-tools", "a13-control_ping",
        "--expect-servers", "a13-control",
        "--out", outPath
      ]);

      assert.equal(res.code, 1, `HTTP ${status}: expected exit 1, got ${res.code}`);
      assert.equal(fake.requests.length, 1, `HTTP ${status}: should fail fast on round 1 without sleeping 30s`);
      assert.match(res.stdout, /\[PROOF\]/);
      assert.match(res.stdout, /status=FAIL/);

      const rawReport = readFileSync(outPath, "utf8");
      assertNoSecretLeak(res.stdout, `HTTP ${status} stdout`);
      assertNoSecretLeak(res.stderr, `HTTP ${status} stderr`);
      assertNoSecretLeak(rawReport, `HTTP ${status} report`);

      const report = JSON.parse(rawReport);
      assert.equal(report.passed, false);
      assert.equal(report.summary.authRefused, true);
      assert.equal(report.rounds[0].httpStatus, status);
      assert.equal(report.rounds[0].initialize.ok, false);
    } finally {
      await fake.close();
    }
  }

  rmSync(tmpDir, { recursive: true, force: true });
});

test("refuses to run if any --probe-tools name starts with mail_ (or server-prefixed mail_) before any network call", async () => {
  const fake = await startFakeMcpServer((_req, res) => {
    res.writeHead(500);
    res.end("should never be called");
  });

  try {
    const cases = [
      ["mail_list"],
      ["a13-control_ping,mail_send"],
      ["MAIL_READ"],
      ["a13-comms__mail_list"],
      ["a13-comms_mail_inbox"]
    ];

    for (const [probeTools] of cases) {
      const res = await runProofCli([
        "--url", fake.url,
        "--interval-sec", "0.005",
        "--duration-min", "0.001",
        "--probe-tools", probeTools,
        "--expect-servers", "a13-control,a13-comms"
      ]);

      assert.notEqual(res.code, 0, `expected non-zero refusal for --probe-tools ${probeTools}`);
      assert.match(res.stderr + res.stdout, /mail_/i);
      assert.equal(fake.requests.length, 0, `must make zero HTTP requests when refusing ${probeTools}`);
    }
  } finally {
    await fake.close();
  }
});

test("refuses to run when CF Access auth env vars are missing or CLI args are invalid", async () => {
  const fake = await startFakeMcpServer((_req, res) => {
    res.writeHead(500);
    res.end("should never be called");
  });

  try {
    const missingAuth = await runProofCli(
      ["--url", fake.url, "--interval-sec", "0.005", "--duration-min", "0.001"],
      { CF_ACCESS_CLIENT_ID: undefined, CF_ACCESS_CLIENT_SECRET: undefined }
    );
    assert.notEqual(missingAuth.code, 0);
    assert.match(missingAuth.stderr + missingAuth.stdout, /CF_ACCESS_CLIENT_ID/);
    assert.equal(fake.requests.length, 0);

    const unknownArg = await runProofCli(["--url", fake.url, "--bogus-flag", "1"]);
    assert.notEqual(unknownArg.code, 0);
    assert.equal(fake.requests.length, 0);

    const badJson = await runProofCli(["--url", fake.url, "--probe-args", "{not-json"]);
    assert.notEqual(badJson.code, 0);
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});

test("fails when tools/list returns a JSON-RPC error in any round", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-tools-err-"));
  const outPath = join(tmpDir, "report.json");
  let roundNum = 0;

  const fake = await startFakeMcpServer((req, res) => {
    const { id, method } = req.body;
    if (method === "initialize") {
      roundNum += 1;
      sendJsonRpc(res, id, { protocolVersion: "2025-03-26", capabilities: {} });
      return;
    }
    if (method === "tools/list") {
      if (roundNum === 3) {
        sendJsonRpcError(res, id, -32000, "upstream catalog unavailable");
        return;
      }
      sendJsonRpc(res, id, { tools: makeDefaultTools() });
      return;
    }
    if (method === "tools/call") {
      sendJsonRpc(res, id, { content: [{ type: "text", text: "ok" }], isError: false });
      return;
    }
    sendJsonRpcError(res, id, -32601, "unknown");
  });

  try {
    const res = await runProofCli([
      "--url", fake.url,
      "--interval-sec", "0.005",
      "--duration-min", "0.001",
      "--probe-tools", "a13-control_ping",
      "--expect-servers", "a13-control,a13-comms,a13-broker",
      "--out", outPath
    ]);

    assert.equal(res.code, 1);
    const report = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(report.passed, false);
    assert.equal(report.checks.toolsListAllPassed.passed, false);
    assert.equal(report.checks.toolsListAllPassed.succeeded, 11);
  } finally {
    await fake.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("supports paginated tools/list across pages and --help exits 0 without auth env", async () => {
  const helpRes = await runProofCli(["--help"], {
    CF_ACCESS_CLIENT_ID: undefined,
    CF_ACCESS_CLIENT_SECRET: undefined
  });
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /--url/);
  assert.match(helpRes.stdout, /--expect-servers/);

  const tmpDir = mkdtempSync(join(tmpdir(), "mcp-portal-proof-pages-"));
  const outPath = join(tmpDir, "report.json");
  const fake = await startFakeMcpServer((req, res) => {
    const { id, method, params } = req.body;
    if (method === "initialize") {
      sendJsonRpc(res, id, { protocolVersion: "2025-03-26", capabilities: {} });
      return;
    }
    if (method === "tools/list") {
      if (!params?.cursor) {
        sendJsonRpc(res, id, {
          tools: [{ name: "a13-control_ping" }],
          nextCursor: "page-2"
        });
      } else {
        sendJsonRpc(res, id, {
          tools: [{ name: "a13-broker_status" }]
        });
      }
      return;
    }
    sendJsonRpcError(res, id, -32601, "unknown");
  });

  try {
    const res = await runProofCli([
      "--url", fake.url,
      "--interval-sec", "0.01",
      "--duration-min", "0.0005",
      "--expect-servers", "a13-control,a13-broker",
      "--out", outPath
    ]);
    assert.equal(res.code, 0, res.stdout + res.stderr);
    const report = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(report.passed, true);
    assert.equal(report.rounds.length, 3);
    assert.equal(report.rounds[0].toolCount, 2);
    assert.deepEqual(report.rounds[0].serversPresent, ["a13-broker", "a13-control"]);
  } finally {
    await fake.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
