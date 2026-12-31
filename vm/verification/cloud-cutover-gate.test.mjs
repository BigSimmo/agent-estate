import { test, before, after } from "node:test";
import { runGate, parseArgs, PROBE_DESCRIPTION, cloudTelemetryMatch, strictIsoMs } from "./cloud-cutover-gate.mjs";
import { assignmentEvidencePlan, assignmentCompletionEvidence } from "../services/paperclip-completion-evidence.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = fileURLToPath(new URL("./cloud-cutover-gate.mjs", import.meta.url));
const KEY = "pcl_SECRET_KEY_do_not_print_123";
const WORKER_TOKEN = "wrk_SECRET_TOKEN_456";
const HUB_TOKEN = "hub_SECRET_TOKEN_789";
const COMPANY = "11111111-1111-4111-8111-111111111111";
const AGENTS = [
  { id: "a-hermes", name: "hermes-cloud" },
  { id: "a-openclaw", name: "openclaw-cloud" },
];

// Local fixture of the Paperclip board. `cfg` is replaced per test.
let server, base, cfg, issues, seen, activeLeaseOverride = null, activeLeaseListOverride = null;
function json(res, code, body) { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); }
function readBody(req) { return new Promise((r) => { let s = ""; req.on("data", (c) => (s += c)); req.on("end", () => r(s ? JSON.parse(s) : {})); }); }

function resetFixture(over = {}) {
  cfg = { doneAfterMs: 0, gateOk: true, origin: "hermes-cloud", exposeOrigin: true, createFails: false,
          sidecarAt: Date.now(), pcClaims: false, pcCheckin: null, ...over };
  issues = new Map(); seen = [];
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    seen.push(`${req.method} ${url.pathname}`);
    const auth = req.headers.authorization || "";
    if (url.pathname === "/sidecar/status") {
      if (auth !== `Bearer ${WORKER_TOKEN}`) return json(res, 401, {});
      return json(res, 200, { ok: true, pcClaimsCloudAgents: cfg.pcClaims,
        activeLeases: activeLeaseListOverride ? activeLeaseListOverride([...issues.keys()]) : activeLeaseOverride ? [...issues.keys()].map(activeLeaseOverride)
          : cfg.leaseProfile ? [...issues.keys()].map((issueId) => ({ issueId, agentSlug: "hermes-cloud", workerProfile: cfg.leaseProfile, lastHeartbeatAt: Date.now() })) : [],
        lastPoll: cfg.sidecarAt == null ? { pc: { at: Date.now() } } : { pc: { at: Date.now() }, "cloud:cloud": { at: cfg.sidecarAt ?? Date.now() } } });
    }
    if (url.pathname === "/pc/checkin") {
      if (auth !== `Bearer ${HUB_TOKEN}`) return json(res, 401, {}); // the board key / worker token must never reach the hub
      return json(res, 200, { lastSeen: cfg.pcCheckin });
    }
    if (auth !== `Bearer ${KEY}`) return json(res, 401, { error: "bad key" });
    if (req.method === "GET" && url.pathname === `/api/companies/${COMPANY}/agents`) return json(res, 200, AGENTS);
    if (req.method === "POST" && url.pathname === `/api/companies/${COMPANY}/issues`) {
      // A misbehaving server that echoes the request header back in its error.
      if (cfg.createFails) return json(res, 500, { error: `upstream failed, headers: authorization=${auth}` });
      const b = await readBody(req);
      const id = `iss-${issues.size + 1}`;
      issues.set(id, { id, identifier: `TEST-${issues.size + 1}`, ...b, status: "todo", createdAt: new Date().toISOString(), born: Date.now() });
      cfg.onCreate?.();
      return json(res, 201, issues.get(id));
    }
    let m;
    if ((m = url.pathname.match(/^\/api\/issues\/([^/]+)$/)) && req.method === "PATCH") {
      const b = await readBody(req);
      const i = issues.get(m[1]);
      if (!i) return json(res, 404, {});
      i.patched = b.status;
      return json(res, 200, { ...i, status: b.status });
    }
    if ((m = url.pathname.match(/^\/api\/issues\/([^/]+)$/)) && req.method === "GET") {
      const i = issues.get(m[1]);
      if (!i) return json(res, 404, {});
      cfg.onPoll?.();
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
  // Unfinished probes are cancelled on the board (Duet JOSA-1252 #12).
  assert.ok([...issues.values()].length > 0 && [...issues.values()].every((i) => i.patched === "cancelled"));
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
  assert.match(r.stdout, /older than 120s/);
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
  const r = await run(["--pc-checkin-url", `${base}/pc/checkin`], { PAPERCLIP_PC_CHECKIN_TOKEN: HUB_TOKEN });
  assert.equal(r.code, 1);
  assert.equal(summary(r.stdout).pcAsleepProof, false);
});

test("PC asleep proof true when last check-in is earlier than every probe", async () => {
  resetFixture({ doneAfterMs: 100, pcCheckin: new Date(Date.now() - 3600_000).toISOString() });
  const r = await run(["--pc-checkin-url", `${base}/pc/checkin`], { PAPERCLIP_PC_CHECKIN_TOKEN: HUB_TOKEN });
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

// ---- soak mode, loopback, timeouts, per-poll sidecar checks ----

const baseFlags = (over = {}) => ({
  seats: ["hermes-cloud", "openclaw-cloud"], companyId: COMPANY, timeoutMin: 5, pollSec: 60, minDurationMin: 0,
  probeIntervalMin: 60, sidecarMaxAgeSec: 120, httpTimeoutSec: 15, apiUrl: "http://board.test", apiKey: KEY,
  workerToken: WORKER_TOKEN, pcCheckinToken: "", sidecarUrl: "http://127.0.0.1:3102/worker-leases/status", ...over,
});

// In-memory board + sidecar on a fake clock; sleeping advances the clock instantly.
function fakeWorld({ sidecar = () => ({}) } = {}) {
  const w = { t: Date.parse("2026-12-20T00:00:00Z"), issues: 0, sidecarCalls: 0, creates: 0, seenAuth: [] };
  w.now = () => w.t;
  w.sleepFn = async (ms) => { w.t += ms; };
  w.fetchFn = async (url, init) => {
    w.seenAuth.push([String(url), init.headers.authorization]);
    const u = new URL(url);
    const ok = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
    if (u.hostname === "127.0.0.1") {
      w.sidecarCalls++;
      return ok({ ok: true, pcClaimsCloudAgents: false, lastPoll: { "cloud:cloud": { at: w.t - 5000 } }, ...sidecar(w) });
    }
    if (u.pathname.endsWith("/agents")) return ok(AGENTS);
    if (init.method === "POST") { w.creates++; return ok({ id: `i${++w.issues}`, createdAt: new Date(w.t).toISOString() }); }
    if (u.pathname.endsWith("/comments")) return ok([{ body: "GATE-OK" }]);
    if (u.pathname.endsWith("/runs")) return ok([{ contextSnapshot: { env: { PC_TASK_ORIGIN: "hermes-cloud" } } }]);
    return ok({ status: "done", completedAt: new Date(w.t).toISOString() });
  };
  return w;
}

test("non-loopback sidecar URL is refused at startup (exit 2)", async () => {
  resetFixture();
  for (const url of ["http://10.0.0.5:3102/worker-leases/status", "https://evil.example.com/status", "http://127.0.0.1.evil.com/s", "ftp://127.0.0.1/s"]) {
    const r = await run(["--sidecar-status-url", url], { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN });
    assert.equal(r.code, 2, url);
    assert.match(r.stderr, /loopback|http\(s\)/);
  }
  assert.equal(seen.length, 0);
  for (const url of ["http://127.0.0.1:1/s", "http://localhost:1/s", "http://[::1]:1/s"]) {
    assert.doesNotThrow(() => parseArgs(["--company-id", COMPANY, "--sidecar-status-url", url],
      { PAPERCLIP_API_URL: base, PAPERCLIP_API_KEY: KEY, PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN }), url);
  }
});

test("missing worker token fails clearly and never prints tokens", async () => {
  resetFixture();
  const r = await run(["--sidecar-status-url", `${base}/sidecar/status`]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /PAPERCLIP_WORKER_TOKEN/);
  assert.ok(!(r.stdout + r.stderr).includes(KEY));
  assert.equal(seen.length, 0);
});

test("hub check-in needs its own token and never receives the board key or worker token", async () => {
  resetFixture({ doneAfterMs: 50, pcCheckin: new Date(Date.now() - 3600_000).toISOString() });
  let r = await run(["--pc-checkin-url", `${base}/pc/checkin`]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /PAPERCLIP_PC_CHECKIN_TOKEN/);
  r = await run(["--pc-checkin-url", `${base}/pc/checkin`], { PAPERCLIP_PC_CHECKIN_TOKEN: KEY });
  assert.equal(r.code, 2);
  r = await run(["--pc-checkin-url", `${base}/pc/checkin`], { PAPERCLIP_PC_CHECKIN_TOKEN: HUB_TOKEN });
  assert.equal(r.code, 0, r.stdout + r.stderr); // fixture 401s the hub unless the hub token was sent
  assert.ok(!r.stdout.includes(HUB_TOKEN));
});

test("min-duration not yet elapsed => no PASS; passes only once elapsed, with hourly re-probes", async () => {
  const w = fakeWorld();
  const rep = await runGate(baseFlags({ minDurationMin: 240 }), { fetchFn: w.fetchFn, now: w.now, sleepFn: w.sleepFn, log() {} });
  assert.equal(rep.pass, true, JSON.stringify(rep));
  assert.ok(w.t - Date.parse("2026-12-20T00:00:00Z") >= 240 * 60000);
  assert.equal(rep.minDurationMet, true);
  assert.equal(rep.rounds, 5); // t=0,60,120,180,240 minutes
  assert.equal(w.creates, 10);
  assert.ok(w.sidecarCalls >= 240); // checked on every 60 s poll
  // Same run with the clock frozen out of reach of the minimum: an early stop must not pass.
  const w2 = fakeWorld();
  const flags = baseFlags({ minDurationMin: 240 });
  let calls = 0;
  const rep2 = await runGate(flags, { fetchFn: async (...a) => { if (++calls > 60) throw new Error("killed early"); return w2.fetchFn(...a); },
    now: w2.now, sleepFn: w2.sleepFn, log() {} });
  assert.equal(rep2.pass, false);
  assert.equal(rep2.minDurationMet, false);
});

test("pcClaimsCloudAgents true => FAIL immediately", async () => {
  const w = fakeWorld({ sidecar: (x) => (x.t > Date.parse("2026-12-20T00:30:00Z") ? { pcClaimsCloudAgents: true } : {}) });
  const rep = await runGate(baseFlags({ minDurationMin: 240 }), { fetchFn: w.fetchFn, now: w.now, sleepFn: w.sleepFn, log() {} });
  assert.equal(rep.pass, false);
  assert.match(rep.abortReason, /pcClaimsCloudAgents is true/);
  assert.ok(w.t - Date.parse("2026-12-20T00:00:00Z") < 60 * 60000, "must stop promptly, not wait for the full duration");
  // also missing / non-boolean value is a FAIL
  const w2 = fakeWorld({ sidecar: () => ({ pcClaimsCloudAgents: undefined }) });
  const rep2 = await runGate(baseFlags(), { fetchFn: w2.fetchFn, now: w2.now, sleepFn: w2.sleepFn, log() {} });
  assert.equal(rep2.pass, false);
});

test("stale cloud lastPoll mid-run => FAIL; stale limit is configurable", async () => {
  const w = fakeWorld({ sidecar: (x) => (x.t > Date.parse("2026-12-20T00:10:00Z") ? { lastPoll: { "cloud:cloud": { at: x.t - 200_000 } } } : {}) });
  const rep = await runGate(baseFlags({ minDurationMin: 240 }), { fetchFn: w.fetchFn, now: w.now, sleepFn: w.sleepFn, log() {} });
  assert.equal(rep.pass, false);
  assert.match(rep.abortReason, /older than 120s/);
  const w2 = fakeWorld({ sidecar: (x) => ({ lastPoll: { "cloud:cloud": { at: x.t - 200_000 } } }) });
  const ok = await runGate(baseFlags({ sidecarMaxAgeSec: 300 }), { fetchFn: w2.fetchFn, now: w2.now, sleepFn: w2.sleepFn, log() {} });
  assert.equal(ok.pass, true, JSON.stringify(ok));
  // only a cloud entry counts: a fresh 'pc' poll must not satisfy the check
  const w3 = fakeWorld({ sidecar: (x) => ({ lastPoll: { pc: { at: x.t } } }) });
  const none = await runGate(baseFlags(), { fetchFn: w3.fetchFn, now: w3.now, sleepFn: w3.sleepFn, log() {} });
  assert.equal(none.pass, false);
  assert.match(none.abortReason, /cloud lastPoll missing/);
});

test("sidecar tokens go only to the sidecar; board key only to the board", async () => {
  const w = fakeWorld();
  await runGate(baseFlags(), { fetchFn: w.fetchFn, now: w.now, sleepFn: w.sleepFn, log() {} });
  for (const [url, auth] of w.seenAuth) {
    assert.equal(auth, url.includes("127.0.0.1") ? `Bearer ${WORKER_TOKEN}` : `Bearer ${KEY}`, url);
  }
});

test("fetch timeout => FAIL promptly and in-flight requests are cancelled", async () => {
  let aborted = 0;
  const hang = (url, init) => new Promise((_, rej) => {
    init.signal.addEventListener("abort", () => { aborted++; const e = new Error("x"); e.name = init.signal.reason?.name || "AbortError"; rej(e); });
  });
  const t0 = Date.now();
  const rep = await runGate(baseFlags({ httpTimeoutSec: 0.15 }), { fetchFn: hang, log() {} });
  assert.equal(rep.pass, false);
  assert.ok(Date.now() - t0 < 3000, "should fail within ~timeout, not hang");
  assert.ok(aborted >= 1);
  assert.match(JSON.stringify(rep), /timed out after 0\.15s/);
});

test("CLI: a hung server fails promptly with exit 1 and the process exits", async () => {
  const hung = http.createServer(() => { /* never respond */ });
  await new Promise((r) => hung.listen(0, "127.0.0.1", r));
  const t0 = Date.now();
  try {
    const r = await new Promise((resolve) => execFile(process.execPath,
      [SCRIPT, "--company-id", COMPANY, "--http-timeout-sec", "0.3", "--poll-sec", "0.05"], {
        env: { PATH: process.env.PATH, PAPERCLIP_API_URL: `http://127.0.0.1:${hung.address().port}`, PAPERCLIP_API_KEY: KEY },
        timeout: 20000,
      }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr })));
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.ok(Date.now() - t0 < 10000);
    assert.ok(!(r.stdout + r.stderr).includes(KEY));
  } finally { hung.closeAllConnections(); hung.close(); }
});

test("option validation: probe interval <= 60, min-duration needs the sidecar URL", async () => {
  const env = { PAPERCLIP_API_URL: base, PAPERCLIP_API_KEY: KEY, PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  assert.throws(() => parseArgs(["--company-id", COMPANY, "--min-duration-min", "240"], env), /sidecar-status-url/);
  assert.throws(() => parseArgs(["--company-id", COMPANY, "--probe-interval-min", "90"], env), /<= 60/);
  const f = parseArgs(["--company-id", COMPANY], env);
  assert.deepEqual([f.minDurationMin, f.probeIntervalMin, f.sidecarMaxAgeSec, f.httpTimeoutSec], [0, 60, 120, 15]);
});

test("cloudLastPoll ignores the PC worker's cloud-lane poll", async () => {
  const { cloudLastPoll } = await import("./cloud-cutover-gate.mjs");
  assert.equal(cloudLastPoll({ lastPoll: { "pc:cloud": { at: 1766190000000 } } }), null);
  assert.equal(cloudLastPoll({ lastPoll: { "pc:cloud": { at: 1766190009000 }, "cloud:cloud": { at: 1766190000000 } } }), 1766190000000);
});

test("cloudLeaseHeartbeat counts only cloud seats' leases", async () => {
  const { cloudLeaseHeartbeat } = await import("./cloud-cutover-gate.mjs");
  const t = 1766190000000;
  const st = { activeLeases: [{ agentSlug: "codex", lastHeartbeatAt: t + 9000 }, { agentSlug: "hermes-cloud", lastHeartbeatAt: t }] };
  assert.equal(cloudLeaseHeartbeat(st, ["hermes-cloud", "openclaw-cloud"]), t);
  assert.equal(cloudLeaseHeartbeat({ activeLeases: [{ agentSlug: "codex", lastHeartbeatAt: t }] }, ["hermes-cloud"]), null);
});

test("a probe leased to the PC worker profile fails even with a cloud origin marking (JOSA-1258)", async () => {
  const args = ["--sidecar-status-url", `${base}/sidecar/status`];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  resetFixture({ leaseProfile: "pc", doneAfterMs: 1500 });
  let r = await run([...args, "--poll-sec", "1"], env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /leased to the PC worker profile/);
  resetFixture({ leaseProfile: "", doneAfterMs: 1500 }); // a lease with no profile counts as PC, as in the sidecar
  activeLeaseOverride = (id) => ({ issueId: id, agentSlug: "hermes-cloud", lastHeartbeatAt: Date.now() });
  r = await run([...args, "--poll-sec", "1"], env);
  activeLeaseOverride = null;
  assert.equal(r.code, 1, r.stdout);
  resetFixture({ leaseProfile: "cloud", doneAfterMs: 1500 });
  r = await run([...args, "--poll-sec", "1"], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(summary(r.stdout).seats.every((e) => e.checks.locationObserved === true));
});

test("no origin marking passes only when the sidecar saw a cloud lease on the probe (B6 21 Dec)", async () => {
  const args = ["--sidecar-status-url", `${base}/sidecar/status`, "--poll-sec", "1"];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  // Live board: no env in the run record, lease seen with profile cloud -> pass via the sidecar.
  resetFixture({ exposeOrigin: false, leaseProfile: "cloud", doneAfterMs: 1500 });
  let r = await run(args, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(summary(r.stdout).seats.every((e) => e.checks.origin === true && e.originSource === "sidecar-lease"));
  // Lease never seen (finished between polls) and no marking -> still a fail.
  resetFixture({ exposeOrigin: false, leaseProfile: "cloud", doneAfterMs: 0 });
  activeLeaseOverride = () => null;
  r = await run(args, env);
  activeLeaseOverride = null;
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /origin marking not observable and no cloud lease seen/);
  // Lease seen on the PC profile and no marking -> fail.
  resetFixture({ exposeOrigin: false, leaseProfile: "pc", doneAfterMs: 1500 });
  r = await run(args, env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /leased to the PC worker profile/);
});

test("a fast probe with no lease seen passes only on a matching cloud worker log line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-tel-"));
  const tel = join(dir, "bridge-telemetry.jsonl");
  const args = ["--sidecar-status-url", `${base}/sidecar/status`, "--poll-sec", "1", "--worker-telemetry-file", tel];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  const write = () => writeFileSync(tel, [...issues.values()].map((i) => JSON.stringify({
    ts: new Date().toISOString(), issue: i.identifier, worker: i.title.includes("openclaw") ? "openclaw-cloud" : "hermes-cloud",
    outcome: "ok" })).join("\n") + "\n");
  resetFixture({ exposeOrigin: false, leaseProfile: "cloud", doneAfterMs: 0 });
  activeLeaseOverride = () => null;
  const orig = cfg.onCreate; cfg.onCreate = write;
  let r = await run(args, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(summary(r.stdout).seats.every((e) => e.originSource === "cloud-worker-log"));
  // A log line written after the issue shows done (adapter order) is still picked up by the retry.
  rmSync(tel, { force: true });
  cfg.onCreate = () => setTimeout(write, 2500);
  r = await run(args, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // Missing file fails closed (short deadline so the retry ends).
  rmSync(tel, { force: true }); cfg.onCreate = orig;
  r = await run([...args, "--timeout-min", "0.1"], env);
  activeLeaseOverride = null;
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no matching cloud worker log line/);
  assert.throws(() => parseArgs(["--company-id", "c", "--worker-telemetry-file", tel]), /needs --sidecar-status-url/);
});

test("cloudTelemetryMatch needs identifier, seat, good outcome and a time after creation", () => {
  const created = "2026-12-20T18:30:03Z";
  const line = (o) => JSON.stringify({ ts: "2026-12-20T18:30:27Z", issue: "JOSA-1495", worker: "hermes-cloud", outcome: "result_received", ...o });
  const p = { identifier: "JOSA-1495", seat: "hermes-cloud", createdAt: created };
  assert.equal(cloudTelemetryMatch(line({}), p), true);
  assert.equal(cloudTelemetryMatch(line({ worker: "openclaw-cloud" }), p), false);
  assert.equal(cloudTelemetryMatch(line({ issue: "JOSA-1496" }), p), false);
  assert.equal(cloudTelemetryMatch(line({ outcome: "report_failed" }), p), false);
  assert.equal(cloudTelemetryMatch(line({ ts: "2026-12-20T18:00:00Z" }), p), false);
  assert.equal(cloudTelemetryMatch("not json\n" + line({}), p), true);
  assert.equal(cloudTelemetryMatch(line({}), { ...p, identifier: null }), false);
  assert.equal(cloudTelemetryMatch(line({}), { ...p, createdAt: null }), false); // Hermes Cloud review JOSA-1500
  assert.equal(cloudTelemetryMatch(line({ ts: undefined }), p), false);
  // Hermes Cloud review JOSA-1501: impossible dates, numbers and overflow never match.
  assert.equal(cloudTelemetryMatch(line({ ts: "2026-02-30T18:30:27Z" }), p), false);
  assert.equal(cloudTelemetryMatch(line({ ts: 1e999 }), p), false);
  assert.equal(cloudTelemetryMatch(line({ ts: 1797791427 }), p), false);
  assert.equal(cloudTelemetryMatch(line({}), { ...p, createdAt: "2026-13-01T00:00:00Z" }), false);
  assert.equal(strictIsoMs("2026-12-20T18:30:27.123Z"), Date.parse("2026-12-20T18:30:27.123Z"));
  assert.equal(strictIsoMs("+275760-09-13T00:00:00.000Z"), null);
});

test("a cloud lease listed before a PC lease on the same probe still fails (Hermes Cloud review JOSA-1500)", async () => {
  const args = ["--sidecar-status-url", `${base}/sidecar/status`, "--poll-sec", "1"];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  resetFixture({ leaseProfile: "cloud", doneAfterMs: 1500 });
  const both = (id) => [{ issueId: id, agentSlug: "hermes-cloud", workerProfile: "cloud", lastHeartbeatAt: Date.now() },
    { issueId: id, agentSlug: "hermes-cloud", workerProfile: "pc", lastHeartbeatAt: Date.now() }];
  activeLeaseListOverride = (ids) => ids.flatMap(both);
  const r = await run(args, env);
  activeLeaseListOverride = null;
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /leased to the PC worker profile/);
});

test("a PC claim that appears while waiting for the worker log still fails the gate (Hermes Cloud review JOSA-1501)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-tel2-"));
  const tel = join(dir, "bridge-telemetry.jsonl");
  const args = ["--sidecar-status-url", `${base}/sidecar/status`, "--poll-sec", "1", "--worker-telemetry-file", tel];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  resetFixture({ exposeOrigin: false, leaseProfile: "cloud", doneAfterMs: 0 });
  activeLeaseOverride = () => null;
  const write = () => writeFileSync(tel, [...issues.values()].map((i) => JSON.stringify({
    ts: new Date().toISOString(), issue: i.identifier, worker: i.title.includes("openclaw") ? "openclaw-cloud" : "hermes-cloud",
    outcome: "ok" })).join("\n") + "\n");
  cfg.onCreate = () => { setTimeout(() => { cfg.pcClaims = true; }, 1500); setTimeout(write, 7000); };
  const r = await run(args, env);
  activeLeaseOverride = null; cfg.onCreate = undefined;
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout + r.stderr, /pcClaimsCloudAgents/);
});

test("a PC lease seen on another done probe during the log wait fails the round (Codex review on PR 326)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-tel3-"));
  const tel = join(dir, "bridge-telemetry.jsonl");
  const args = ["--sidecar-status-url", `${base}/sidecar/status`, "--poll-sec", "1", "--worker-telemetry-file", tel];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  resetFixture({ exposeOrigin: false, leaseProfile: "cloud", doneAfterMs: 0 });
  const write = () => writeFileSync(tel, [...issues.values()].map((i) => JSON.stringify({
    ts: new Date().toISOString(), issue: i.identifier, worker: i.title.includes("openclaw") ? "openclaw-cloud" : "hermes-cloud",
    outcome: "ok" })).join("\n") + "\n");
  // The 2nd sidecar poll after both probes exist (the first one made while waiting for the log, when the board
  // already shows both done) shows a PC lease on the openclaw probe; every other poll shows no leases.
  let polls = 0;
  activeLeaseListOverride = (ids) => {
    if (ids.length < 2 || ++polls !== 2) return [];
    return ids.filter((id) => issues.get(id)?.title.includes("openclaw"))
      .map((issueId) => ({ issueId, agentSlug: "openclaw-cloud", workerProfile: "pc", lastHeartbeatAt: Date.now() }));
  };
  cfg.onCreate = () => setTimeout(write, 6000);
  const r = await run(args, env);
  activeLeaseListOverride = null; cfg.onCreate = undefined;
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /leased to the PC worker profile/);
});

test("a worker log line written after the probe deadline never counts (Codex review on PR 326)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate-tel4-"));
  const tel = join(dir, "bridge-telemetry.jsonl");
  const args = ["--sidecar-status-url", `${base}/sidecar/status`, "--poll-sec", "1", "--worker-telemetry-file", tel, "--timeout-min", "0.05"];
  const env = { PAPERCLIP_WORKER_TOKEN: WORKER_TOKEN };
  resetFixture({ exposeOrigin: false, leaseProfile: "cloud", doneAfterMs: 0 });
  activeLeaseOverride = () => null;
  const write = () => writeFileSync(tel, [...issues.values()].map((i) => JSON.stringify({
    ts: new Date().toISOString(), issue: i.identifier, worker: i.title.includes("openclaw") ? "openclaw-cloud" : "hermes-cloud",
    outcome: "ok" })).join("\n") + "\n");
  cfg.onCreate = () => setTimeout(write, 6000);
  const r = await run(args, env);
  activeLeaseOverride = null; cfg.onCreate = undefined;
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stdout, /no matching cloud worker log line/);
});

test("SIGTERM writes a partial report naming live probes", { timeout: 10000 }, async (t) => {
  resetFixture({ doneAfterMs: 1e9 });
  const dir = mkdtempSync(join(tmpdir(), "gate-sig-"));
  const out = join(dir, "r.json");
  const windows = process.platform === "win32";
  // Windows terminates the child without delivering SIGTERM. Use IPC to invoke the same registered handler.
  const signalRelay = 'process.once("message", () => process.emit("SIGTERM"));';
  const child = fork(SCRIPT, ["--company-id", COMPANY, "--poll-sec", "0.05", "--out", out], {
    env: { PATH: process.env.PATH, PAPERCLIP_API_URL: base, PAPERCLIP_API_KEY: KEY },
    execArgv: windows ? ["--import", `data:text/javascript,${encodeURIComponent(signalRelay)}`] : [],
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  t.after(() => {
    cfg.onPoll = undefined;
    if (child.exitCode === null && child.signalCode === null) child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  // Polling starts after the gate has recorded both probe IDs in its partial report.
  cfg.onPoll = () => {
    cfg.onPoll = undefined;
    if (windows) child.send("SIGTERM");
    else child.kill("SIGTERM");
  };
  const [code] = await once(child, "exit");
  assert.equal(code, 1);
  const rep = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(rep.pass, false);
  assert.match(rep.abortReason, /SIGTERM/);
  assert.equal(rep.liveProbeIssues.length, 2);
  assert.ok(!readFileSync(out, "utf8").includes(KEY));
});

test("the probe closes on the one proof line it asks for", async () => {
  resetFixture();
  const r = await run();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const proof = PROBE_DESCRIPTION.split("\n").find((l) => l.startsWith("[PROOF]"));
  assert.equal(issues.size, 2);
  for (const i of issues.values()) {
    assert.equal(i.description, PROBE_DESCRIPTION);
    const issue = { ...i, checkoutRunId: "run-1", startedAt: i.createdAt };
    const plan = assignmentEvidencePlan(issue);
    assert.equal(plan.criteria.length, 1);
    assert.ok(!plan.ambiguous);
    assert.equal(assignmentCompletionEvidence(`Sun Dec 20 13:59:13 UTC 2026\nGATE-OK\n${proof}`, issue), proof);
    assert.equal(assignmentCompletionEvidence("GATE-OK", issue), undefined);
  }
});
