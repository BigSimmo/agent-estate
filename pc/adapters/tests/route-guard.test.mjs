import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkAndAdvanceRoute,
  checkFreezeMarker,
  cloudEstopExpired,
  cloudStopHoldExpired,
  formatRouteEnvelope,
  parseRouteEnvelope,
  parseStrictIsoTimestampMs,
} from "../paperclip-run-helper.mjs";
import { tryRouteLocalCodingSpecialist } from "../run-hermes-cloud.mjs";

function withTempFreezeDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), "route-guard-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("fresh dispatch with no route header/env preserves routePresent=false and allows cleanly", () => {
  withTempFreezeDir((dir) => {
    const res = checkAndAdvanceRoute({
      caller: "paperclip",
      target: "codex",
      env: {},
      prompt: "Run unit tests on the scratch folder",
      freezeDir: dir,
    });
    assert.equal(res.allowed, true);
    assert.equal(res.routePresent, false);
    assert.equal(res.hops, 1);
    assert.deepEqual(res.visited, ["paperclip"]);
    assert.match(res.correlationId, /^corr_[0-9a-f]{16}$/);
  });
});

test("blocks self-route and bounce-back loops", () => {
  withTempFreezeDir((dir) => {
    const selfRes = checkAndAdvanceRoute({
      caller: "codex",
      target: "codex",
      env: {},
      freezeDir: dir,
    });
    assert.equal(selfRes.allowed, false);
    assert.equal(selfRes.reason, "self_route_blocked");

    const cloudLoop = checkAndAdvanceRoute({
      caller: "paperclip",
      target: "hermes-cloud",
      env: {
        HERMES_CORRELATION_ID: "corr_0011223344556677",
        HERMES_ROUTE_HOPS: "1",
        HERMES_ROUTE_VISITED: "hermes-cloud,hermes-local",
      },
      freezeDir: dir,
    });
    assert.equal(cloudLoop.allowed, false);
    assert.equal(cloudLoop.reason, "route_loop_blocked");

    const codexLoop = checkAndAdvanceRoute({
      caller: "paperclip",
      target: "codex",
      env: {},
      prompt: "[HERMES_ROUTE cid=corr_aabbccdd11223344 hops=1 visited=hermes-local,codex mode=dispatch]\nCheck diff",
      freezeDir: dir,
    });
    assert.equal(codexLoop.allowed, false);
    assert.equal(codexLoop.reason, "route_loop_blocked");
    assert.equal(codexLoop.routePresent, true);
  });
});

test("enforces max hops <= 3 and allows result_return once then blocks nested dispatch", () => {
  withTempFreezeDir((dir) => {
    const maxRes = checkAndAdvanceRoute({
      caller: "paperclip",
      target: "antigravity",
      env: {
        HERMES_CORRELATION_ID: "corr_maxhops00001111",
        HERMES_ROUTE_HOPS: "3",
        HERMES_ROUTE_VISITED: "hermes-cloud,hermes-local,codex",
      },
      freezeDir: dir,
    });
    assert.equal(maxRes.allowed, false);
    assert.equal(maxRes.reason, "max_hops_exceeded");

    const retRes = checkAndAdvanceRoute({
      caller: "codex",
      target: "hermes-cloud",
      mode: "result_return",
      env: {
        HERMES_CORRELATION_ID: "corr_maxhops00001111",
        HERMES_ROUTE_HOPS: "3",
        HERMES_ROUTE_VISITED: "hermes-cloud,hermes-local,codex",
      },
      freezeDir: dir,
    });
    assert.equal(retRes.allowed, true);
    assert.equal(retRes.nextEnv.HERMES_NO_FURTHER_DISPATCH, "1");
    assert.equal(retRes.nextEnv.HERMES_ROUTE_MODE, "result_return");

    const nestedDispatch = checkAndAdvanceRoute({
      caller: "hermes-cloud",
      target: "grokbot",
      mode: "dispatch",
      env: retRes.nextEnv,
      freezeDir: dir,
    });
    assert.equal(nestedDispatch.allowed, false);
    assert.equal(nestedDispatch.reason, "nested_dispatch_in_result_return");

    const secondReturn = checkAndAdvanceRoute({
      caller: "hermes-cloud",
      target: "hermes-local",
      mode: "result_return",
      env: retRes.nextEnv,
      freezeDir: dir,
    });
    assert.equal(secondReturn.allowed, false);
    assert.equal(secondReturn.reason, "nested_dispatch_in_result_return");
  });
});

test("parseRouteEnvelope supports env, X-Hermes-* headers, and Paperclip-wrapped prompt envelope", () => {
  const fromHeaders = parseRouteEnvelope({
    env: {},
    headers: {
      "X-Hermes-Correlation-Id": "corr_hdr111122223333",
      "X-Hermes-Route-Hops": "2",
      "X-Hermes-Route-Visited": "hermes-cloud,hermes-local",
      "X-Hermes-Route-Mode": "dispatch",
    },
  });
  assert.equal(fromHeaders.present, true);
  assert.equal(fromHeaders.correlationId, "corr_hdr111122223333");
  assert.equal(fromHeaders.hops, 2);
  assert.deepEqual(fromHeaders.visited, ["hermes-cloud", "hermes-local"]);

  const envLine = formatRouteEnvelope({
    correlationId: "corr_prm111122223333",
    hops: 1,
    visited: ["hermes-cloud"],
    mode: "dispatch",
  });
  const wrappedPrompt = `Paperclip Task JOSA-777: Synthetic\nStatus: todo\n\n${envLine}\nDo work.`;
  const fromPrompt = parseRouteEnvelope({ env: {}, prompt: wrappedPrompt });
  assert.equal(fromPrompt.present, true);
  assert.equal(fromPrompt.correlationId, "corr_prm111122223333");
  assert.equal(fromPrompt.hops, 1);
  assert.deepEqual(fromPrompt.visited, ["hermes-cloud"]);
});

test("a stop file that can't be read is a stop, and only one that is certainly missing is not", { skip: process.platform === "win32" }, () => {
  withTempFreezeDir((dir) => {
    const look = (env = {}, freezeDir = dir) => checkFreezeMarker({ freezeDir, env });
    const estop = path.join(dir, "ESTOP");
    const stateDir = path.join(dir, "scripts", "state");
    mkdirSync(stateDir, { recursive: true });
    const hold = path.join(stateDir, "stop-all-agents.json");
    assert.equal(look().frozen, false);
    assert.equal(look({ PAPERCLIP_ESTOP_FILE: path.join(dir, "no-such-folder", "ESTOP") }).frozen, false);
    for (const [file, reason] of [[estop, "estop_freeze_active"], [`${estop}.releasing`, "estop_freeze_active"], [hold, "stop_all_agents_freeze_active"]]) {
      symlinkSync(path.join(dir, "gone"), file); // broken link
      assert.deepEqual([look().frozen, look().reason], [true, reason], file);
      rmSync(file);
      symlinkSync(file, file); // a link to itself: there, but it can't be opened
      assert.deepEqual([look().frozen, look().reason], [true, reason], file);
      rmSync(file);
    }
    const ended = JSON.stringify({ reason: "made-up", expires_at: "2020-01-01T00:00:00Z" });
    writeFileSync(estop, ended);
    assert.equal(look().frozen, false); // a timed stop still ends
    rmSync(estop);
    writeFileSync(path.join(dir, "ended"), ended);
    symlinkSync(path.join(dir, "ended"), estop);
    assert.equal(look().frozen, true); // a link can't say that a stop has ended
    rmSync(estop);
    assert.equal(look().frozen, false);
    writeFileSync(path.join(dir, "blocked"), ""); // a folder that can't be entered
    assert.equal(look({ PAPERCLIP_ESTOP_FILE: path.join(dir, "blocked", "ESTOP") }).frozen, true);
    rmSync(path.join(dir, "scripts"), { recursive: true });
    writeFileSync(path.join(dir, "scripts"), "");
    assert.equal(look().reason, "stop_all_agents_freeze_active");
    rmSync(path.join(dir, "scripts"));
    const link = path.join(dir, "link"); // the folder is a link: fine while it works, a stop once it is broken
    symlinkSync(dir, link);
    for (const inside of [["ESTOP"], ["not-made", "ESTOP"]]) {
      assert.equal(look({ PAPERCLIP_ESTOP_FILE: path.join(link, ...inside) }).frozen, false);
    }
    rmSync(link);
    symlinkSync(path.join(dir, "gone"), link);
    for (const inside of [["ESTOP"], ["not-made", "ESTOP"]]) {
      assert.equal(look({ PAPERCLIP_ESTOP_FILE: path.join(link, ...inside) }).frozen, true);
    }
  });
});

test("checkFreezeMarker blocks on ESTOP and active stop-all-agents.json and ignores expired hold", () => {
  withTempFreezeDir((dir) => {
    assert.equal(checkFreezeMarker({ freezeDir: dir, env: {} }).frozen, false);

    const estop = path.join(dir, "ESTOP");
    writeFileSync(estop, "manual stop", "utf8");
    assert.equal(checkFreezeMarker({ freezeDir: dir, env: {} }).frozen, true);
    const blockedEstop = checkAndAdvanceRoute({ caller: "paperclip", target: "codex", env: {}, freezeDir: dir });
    assert.equal(blockedEstop.allowed, false);
    assert.equal(blockedEstop.reason, "estop_freeze_active");
    rmSync(estop);

    if (process.platform !== "win32") {
      writeFileSync(`${estop}.releasing`, "manual stop", "utf8"); // the relay is part-way through clearing it
      assert.equal(checkFreezeMarker({ freezeDir: dir, env: {} }).frozen, true);
      rmSync(`${estop}.releasing`);
      assert.equal(checkFreezeMarker({ freezeDir: dir, env: {} }).frozen, false);
    }

    const stateDir = path.join(dir, "scripts", "state");
    mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, "stop-all-agents.json");

    const futureIso = new Date(Date.now() + 20 * 60_000).toISOString();
    writeFileSync(stateFile, JSON.stringify({ active: true, expires_at: futureIso }), "utf8");
    const blockedHold = checkAndAdvanceRoute({ caller: "paperclip", target: "codex", env: {}, freezeDir: dir });
    assert.equal(blockedHold.allowed, false);
    assert.equal(blockedHold.reason, "stop_all_agents_freeze_active");

    const pastIso = new Date(Date.now() - 5 * 60_000).toISOString();
    writeFileSync(stateFile, JSON.stringify({ active: true, expires_at: pastIso }), "utf8");
    const allowedExpired = checkAndAdvanceRoute({ caller: "paperclip", target: "codex", env: {}, freezeDir: dir });
    assert.equal(allowedExpired.allowed, true);
  });
});

// Cloud (non-Windows) branch: same expiry rule as vm/services/paperclip-ops-common.mjs readEstop.
test("cloud checkFreezeMarker honours an expired JSON ESTOP marker and fails closed otherwise", { skip: process.platform === "win32" }, () => {
  withTempFreezeDir((dir) => {
    const estop = path.join(dir, "ESTOP");
    const env = { PAPERCLIP_ESTOP_FILE: estop };
    const now = Date.parse("2026-12-22T01:40:00Z");
    const frozen = (body) => {
      writeFileSync(estop, body, "utf8");
      return checkFreezeMarker({ freezeDir: dir, env, nowMs: now }).frozen;
    };
    assert.equal(frozen(JSON.stringify({ reason: "test", expires_at: "2026-12-22T01:31:26Z" })), false, "expired => clear");
    assert.equal(frozen(JSON.stringify({ reason: "test", expires_at: "2026-12-22T01:40:00Z" })), false, "expiry == now => clear (readEstop uses >=)");
    assert.equal(frozen(JSON.stringify({ reason: "test", expires_at: "2026-12-22T02:00:00Z" })), true, "future expiry => stop");
    assert.equal(frozen(JSON.stringify({ reason: "test" })), true, "no expiry => permanent stop");
    assert.equal(frozen(JSON.stringify({ reason: "test", expires_at: "not a date" })), true, "invalid expiry => stop");
    assert.equal(frozen("{not json"), true, "unparsable => stop");
    assert.equal(frozen("manual stop"), true, "plain text => stop");
    assert.equal(frozen(""), true, "empty file => stop");
    const blocked = checkAndAdvanceRoute({ caller: "paperclip", target: "codex", env, freezeDir: dir });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "estop_freeze_active");
    rmSync(estop);
    mkdirSync(estop);
    assert.equal(checkFreezeMarker({ freezeDir: dir, env, nowMs: now }).frozen, true, "unreadable (directory) => stop");
  });
});

// Cross-platform (runs on win32 too): strict ISO-8601 parsing prevents V8 Date.parse fail-open bugs.
test("cloud checkFreezeMarker treats an ESTOP.releasing marker as a stop", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "freeze-releasing-"));
  try {
    const estop = path.join(dir, "ESTOP");
    const env = { PAPERCLIP_ESTOP_FILE: estop };
    assert.equal(checkFreezeMarker({ freezeDir: dir, env }).frozen, false);
    writeFileSync(`${estop}.releasing`, JSON.stringify({ by: "hub-relay" }));
    assert.equal(checkFreezeMarker({ freezeDir: dir, env }).frozen, true, "mid-move marker => stop");
    writeFileSync(`${estop}.releasing`, JSON.stringify({ by: "hub-relay", expires_at: "2000-01-01T00:00:00.000Z" }));
    assert.equal(checkFreezeMarker({ freezeDir: dir, env }).frozen, true, "expiry on a releasing marker does not lift it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseStrictIsoTimestampMs, cloudEstopExpired, and cloudStopHoldExpired fail closed on non-ISO or invalid timestamps", () => {
  const now = Date.parse("2026-12-22T01:40:00Z");
  const badValues = [
    "1",
    1,
    "0",
    0,
    "2",
    "100",
    [1],
    ["2020-01-01T00:00:00Z"],
    { toString: () => "2020-01-01T00:00:00Z" },
    "test 1",
    "foo 2020",
    "2020-02-30T00:00:00Z",
    "2021-02-29T00:00:00Z",
    "2020-04-31T00:00:00Z",
    "2020-13-01T00:00:00Z",
    "2020-00-01T00:00:00Z",
    "2020-01-32T00:00:00Z",
    "2020-01-01T24:00:00Z",
    "2020-01-01T00:60:00Z",
    "2020-01-01T00:00:60Z",
    "2020-01-01T00:00:00+24:00",
    "2020-01-01T00:00:00-25:00",
    "2020-01-01T00:00:00+08:60",
    "2020-01-01T00:00:00.0001Z",
    "2026-12-22T01:40:00.0001Z",
    "2020-01-01T00:00:00.123456Z",
    "9999-12-31T23:59:59-01:00",
    "0000-01-01T00:00:00+01:00",
    "2020-01-01T00:00:00",
    "2020-01-01t00:00:00z",
    " 2020-01-01T00:00:00Z",
    "2020-01-01T00:00:00Z ",
    "",
    null,
    undefined,
    true,
    false,
  ];
  withTempFreezeDir((dir) => {
    const estop = path.join(dir, "ESTOP");
    for (const v of badValues) {
      assert.equal(Number.isNaN(parseStrictIsoTimestampMs(v)), true, `parseStrictIsoTimestampMs should reject ${JSON.stringify(v)}`);
      assert.equal(cloudStopHoldExpired({ active: true, expires_at: v }, now), false, `hold should stay active for ${JSON.stringify(v)}`);
      writeFileSync(estop, JSON.stringify({ reason: "test", expires_at: v }), "utf8");
      assert.equal(cloudEstopExpired(estop, now), false, `cloud ESTOP should stay active for ${JSON.stringify(v)}`);
    }
    assert.equal(cloudStopHoldExpired(null, now), false);
    assert.equal(cloudStopHoldExpired([], now), false);
    assert.equal(cloudStopHoldExpired({ active: true }, now), false);
    writeFileSync(estop, "[]", "utf8");
    assert.equal(cloudEstopExpired(estop, now), false);

    // Valid past/present ISO-8601 UTC and offset timestamps expire; future stays active.
    const validPast = [
      "2026-12-22T01:31:26Z",
      "2026-12-22T01:40:00Z",
      "2026-12-22T01:39:59.999Z",
      "2026-12-22T09:30:00+08:00",
      "2026-12-21T20:10:00-05:30",
      "2020-02-29T00:00:00Z",
    ];
    for (const v of validPast) {
      assert.equal(Number.isFinite(parseStrictIsoTimestampMs(v)), true, `parseStrictIsoTimestampMs should accept ${v}`);
      assert.equal(cloudStopHoldExpired({ active: true, expires_at: v }, now), true, `hold should expire for ${v}`);
      writeFileSync(estop, JSON.stringify({ reason: "test", expires_at: v }), "utf8");
      assert.equal(cloudEstopExpired(estop, now), true, `cloud ESTOP should expire for ${v}`);
    }
    const validFuture = [
      "2026-12-22T01:40:01Z",
      "2026-12-22T09:40:01+08:00",
      "2026-12-21T20:10:01-05:30",
    ];
    for (const v of validFuture) {
      assert.equal(Number.isFinite(parseStrictIsoTimestampMs(v)), true, `parseStrictIsoTimestampMs should accept ${v}`);
      assert.equal(cloudStopHoldExpired({ active: true, expires_at: v }, now), false, `hold should stay active for future ${v}`);
      writeFileSync(estop, JSON.stringify({ reason: "test", expires_at: v }), "utf8");
      assert.equal(cloudEstopExpired(estop, now), false, `cloud ESTOP should stay active for future ${v}`);
    }
  });
});

// Drives the deployed Windows adapters by their C:\ paths, so it runs on the PC only.
test("run-codex.mjs and run-hermes-cloud.mjs exit 2 on route loop without spawning downstream CLI", { skip: process.platform !== "win32" }, () => {
  withTempFreezeDir((dir) => {
    const codexScript = "C:\\Users\\joshs\\.paperclip\\adapters\\run-codex.mjs";
    const cloudScript = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-cloud.mjs";

    const codexProc = spawnSync(
      process.execPath,
      [
        codexScript,
        "--prompt",
        "[HERMES_ROUTE cid=corr_e2e000011112222 hops=1 visited=hermes-local,codex mode=dispatch]\nHello",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HERMES_FREEZE_DIR: dir },
        windowsHide: true,
      },
    );
    assert.equal(codexProc.status, 2);
    assert.match(codexProc.stderr, /route_loop_blocked/);

    const cloudProc = spawnSync(
      process.execPath,
      [
        cloudScript,
        "--prompt",
        "[HERMES_ROUTE cid=corr_e2e000011112222 hops=1 visited=hermes-cloud,hermes-local mode=dispatch]\nHello",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HERMES_FREEZE_DIR: dir },
        windowsHide: true,
      },
    );
    assert.equal(cloudProc.status, 2);
    assert.match(cloudProc.stderr, /route_loop_blocked/);
  });
});

async function withMockPaperclipRouteServer(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body });
      const reply = handler(req.method, req.url, body);
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply.body ?? null));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const prevEnv = {
    PAPERCLIP_API_URL: process.env.PAPERCLIP_API_URL,
    PAPERCLIP_API_KEY: process.env.PAPERCLIP_API_KEY,
    PAPERCLIP_COMPANY_ID: process.env.PAPERCLIP_COMPANY_ID,
    PAPERCLIP_RUN_ID: process.env.PAPERCLIP_RUN_ID,
  };
  process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${addr.port}`;
  process.env.PAPERCLIP_API_KEY = "mock-route-key";
  process.env.PAPERCLIP_COMPANY_ID = "comp-1";
  process.env.PAPERCLIP_RUN_ID = "run-cloud-1";
  try {
    await fn(requests);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

test("tryRouteLocalCodingSpecialist posts comment before reassignment PATCH and skips admin/force-release and manual wakeup", async () => {
  const issue = {
    id: "issue-123",
    companyId: "comp-1",
    title: "Fix typescript unit test in psychsift",
    description: "Run unit test and fix regression",
    checkoutRunId: "run-cloud-1",
    executionRunId: "run-cloud-1",
  };
  await withMockPaperclipRouteServer((method, url) => {
    if (method === "GET" && url === "/api/companies/comp-1/agents") {
      return { body: [{ id: "agent-codex", name: "codex" }] };
    }
    if (method === "POST" && url === "/api/issues/issue-123/comments") {
      return { body: { id: "cmt-route" } };
    }
    if (method === "PATCH" && url === "/api/issues/issue-123") {
      return { body: { ...issue, assigneeAgentId: "agent-codex", status: "todo" } };
    }
    return { status: 403, body: { error: "forbidden_or_unexpected" } };
  }, async (requests) => {
    const res = await tryRouteLocalCodingSpecialist({
      issue,
      prompt: issue.description,
      comments: [],
    });
    assert.deepEqual(res, { worker: "codex", resumed: false });
    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      [
        "GET /api/companies/comp-1/agents",
        "POST /api/issues/issue-123/comments",
        "PATCH /api/issues/issue-123",
      ],
    );
    const patchReq = requests[2];
    assert.deepEqual(patchReq.body, { assigneeAgentId: "agent-codex", status: "todo" });
    assert.equal(requests.some((r) => r.url.includes("/admin/force-release")), false);
    assert.equal(requests.some((r) => r.url.includes("/live-runs")), false);
    assert.equal(requests.some((r) => r.url.includes("/wakeup")), false);
  });
});

test("tryRouteLocalCodingSpecialist returns failed status when reassignment PATCH fails", async () => {
  const issue = {
    id: "issue-456",
    companyId: "comp-1",
    title: "Fix bug fix in local repo",
    description: "Run unit test in local repo",
    checkoutRunId: "run-cloud-1",
  };
  await withMockPaperclipRouteServer((method, url) => {
    if (method === "GET" && url === "/api/companies/comp-1/agents") {
      return { body: [{ id: "agent-codex", name: "codex" }] };
    }
    if (method === "POST" && url === "/api/issues/issue-456/comments") {
      return { body: { id: "cmt-route" } };
    }
    if (method === "PATCH" && url === "/api/issues/issue-456") {
      return { status: 409, body: { error: "conflict" } };
    }
    return { status: 404, body: { error: "unexpected" } };
  }, async () => {
    const res = await tryRouteLocalCodingSpecialist({
      issue,
      prompt: issue.description,
      comments: [],
    });
    assert.deepEqual(res, { failed: true, worker: "codex", status: 409 });
  });
});
