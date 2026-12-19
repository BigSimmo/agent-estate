import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = fileURLToPath(new URL("./cloud-cutover-gate.mjs", import.meta.url));
const KEY = "pcl_SECRET_KEY_do_not_print_123";
const WORKER_TOKEN = "wrk_SECRET_TOKEN_456";
const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENTS = [
  { id: "a-hermes", name: "hermes-cloud" },
  { id: "a-openclaw", name: "openclaw-cloud" },
];

// Local fixture of the Paperclip board. `cfg` is replaced per test.
let server, base, cfg, issues, seen;
function json(res, code, body) { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
function readBody(req) { return new Promise((r) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => r(s ? JSON.parse(s) : {})); }); }

function resetFixture(over = {}) {
  cfg = { doneAfterMs: 0, gateOk: true, origin: "hermes-cloud", exposeOrigin: true, createFails: false,
          sidecarAt: Date.now(), pcCheckin: null, ...over };
  issues = new Map(); seen = [];
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    seen.push(`${req.method} ${url.pathname}`);
    const auth = req.headers.authorization || "";
    if (url.pathname === "/sidecar/status") {
      if (auth !== `Bearer ${WORKER_TOKEN}`) return json(res, 401, {});
      return json(res, 200, { ok: true, lastPoll: cfg.sidecarAt == null ? {} : { cloud: { at: cfg.sidecarAt } } });
    }
    if (url.pathname === "/pc/checkin") return json(res, 200, { lastSeen: cfg.pcCheckin });
    if (auth !== `Bearer ${KEY}`) return json(res, 401, { error: "bad key" });
    if (req.method === "GET" && url.pathname === `/api/companies/${COMPANY}/agents`) return json(res, 200, AGENTS);
    if (req.method === "POST" && url.pathname === `/api/companies/${COMPANY}/issues`) {
      // A misbehaving server that echoes the request header back in its error.
      if (cfg.createFails) return json(res, 500, { error: `upstream failed, headers: authorization=${auth}` });
      const b = await readBody(req);
      const id = `iss-${issues.size + 1}`;
      issues.set(id, { id, ...b, status: "todo", createdAt: new Date().toISOString(), born: Date.now() });
      return json(res, 201, issues.get(id));
    }
    let m;
    if ((m = url.pathname.match(/^\/api\/issues\/([^/]+)$/)) && req.method === "GET") {
      const i = issues.get(m[1]);
      if (!i) return json(res, 404, {});
      const done = Date.now() - i.born >= cfg.doneAfterMs;
      return json(res, 200, { ...i, status: done ? "done" : "in_progress", completedAt: done ? new Date().toISOString() : null });
    }
    if ((m = url.pathname.match(/^\/api\/issues\/([^/]+)\/comments$/))) {
      return json(res, 200, [{ id: "c1", body: cfg.gateOk ? "all good GATE-OK" : "finished, no marker" }]);
    }
    if ((m = url.pathname.match(/^\/api\/issues\/([^/]+)\/runs$/))) {
      const run = { id: `run-${m[1]}`, status: "succeeded" };
      if (cfg.exposeOrigin) run.contextSnapshot = { env: { PC_TASK_ORIGIN: cfg.origin } };
      return json(res, 200, [run]);
    }
    json(res, 404, { error: "nope" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function run(args = [], env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, "--company-id", COMPANY, "--poll-sec", "0.05", ...args], {
      env: { PATH: process.env.PATH, PAPERCLIP_API_URL: base, PAPERCLIP_API_KEY: KEY, ...env },
      timeout: 30000,
    }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 99) : 0, stdout, stderr }));
  });
}
const summary = (out) => JSON.parse(out.split("\n").filter((l) => !l.startsWith("[PROOF]")).join("\n"));

test("all pass", async () => {
  resetFixture({ doneAfterMs: 100 });
  const r = await run();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const s = summary(r.stdout);
  assert.equal(s.pass, true);
  assert.equal(s.seats.length, 2);
  assert.match(r.stdout, /^\[PROOF\] cloud_cutover_gate seat=hermes-cloud status=PASS/m);
  assert.match(r.stdout, /^\[PROOF\] cloud_cutover_gate seat=openclaw-cloud status=PASS/m);
  assert.ok([...issues.values()].every((i) => /^\[gate\] cloud cutover probe (hermes|openclaw)-cloud \d{4}-/.test(i.title)));
  assert.deepEqual([...issues.values()].map((i) => i.assigneeAgentId).sort(), ["a-hermes", "a-openclaw"]);
});

test("timeout", async () => {
  resetFixture({ doneAfterMs: 1e9 });
  const r = await run(["--timeout-min", "0.01"]);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /seat=hermes-cloud status=FAIL.*timeout/);
});

test("missing GATE-OK", async () => {
  resetFixture({ gateOk: false });
  const r = await run();
  assert.equal(r.code, 1);
  assert.match(r.stdout, /status=FAIL.*GATE-OK/);
});

test("missing origin marking is never a pass", async () => {
  resetFixture({ exposeOrigin: false });
  const r = await run();
  assert.equal(r.code, 1);
  assert.match(r.stdout, /status=FAIL.*origin marking not observable/);
  resetFixture({ origin: "" });
  const r2 = await run();
  assert.equal(r2.code, 1);
});

test("stale lastPoll.cloud fails; fresh passes; missing fails", async () => {
  const args = ["--sidecar-status-url", `${base}/sidecar/status`];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  resetFixture({ sidecarAt: Date.now() - 10 * 60 * 1000 });
  let r = await run(args, env);
  assert.equal(r.code, 1);
  assert.equal(summary(r.stdout).sidecar.pass, false);
  resetFixture({ sidecarAt: null });
  r = await run(args, env);
  assert.equal(r.code, 1);
  resetFixture({});
  r = await run(args, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(summary(r.stdout).sidecar.pass, true);
});

test("PC checked in after the probe started: not asleep, gate fails", async () => {
  resetFixture({ doneAfterMs: 100, pcCheckin: new Date(Date.now() + 60_000).toISOString() });
  const r = await run(["--pc-checkin-url", `${base}/pc/checkin`]);
  assert.equal(r.code, 1);
  assert.equal(summary(r.stdout).pcAsleepProof, false);
});

test("PC asleep proof true when last check-in is earlier than every probe", async () => {
  resetFixture({ doneAfterMs: 100, pcCheckin: new Date(Date.now() - 3600_000).toISOString() });
  const r = await run(["--pc-checkin-url", `${base}/pc/checkin`]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(summary(r.stdout).pcAsleepProof, true);
});

test("API key never appears in stdout or stderr, even when the server echoes it", async () => {
  resetFixture({ createFails: true });
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  try {
    const r = await run(["--out", join(dir, "r.json")]);
    assert.equal(r.code, 1);
    assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY));
    assert.ok(!readFileSync(join(dir, "r.json"), "utf8").includes(KEY));
    assert.match(r.stdout + r.stderr, /REDACTED/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bad input exits 2; dry-run makes no calls", async () => {
  resetFixture();
  let r = await execNoCompany();
  assert.equal(r.code, 2);
  r = await run(["--seats", "bogus-seat"]);
  assert.equal(r.code, 2);
  r = await run([], { PAPERCLIP_API_KEY: "" });
  assert.equal(r.code, 2);
  r = await run(["--dry-run"]);
  assert.equal(r.code, 0);
  assert.equal(seen.length, 0);
  assert.ok(!r.stdout.includes(KEY));
});

function execNoCompany() {
  return new Promise((resolve) => execFile(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH, PAPERCLIP_API_URL: base, PAPERCLIP_API_KEY: KEY },
  }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })));
}
