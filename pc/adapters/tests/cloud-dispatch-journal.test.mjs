import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { pendingCloudDispatchFromComments } from "../run-hermes-cloud.mjs";

const wrapper = fileURLToPath(new URL("../run-hermes-cloud.mjs", import.meta.url));
const runner = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const dispatch = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\dispatch-cloud.ps1";
const fallback = "C:\\Users\\joshs\\AppData\\Local\\hermes\\pc-control\\ask-cloud.ps1";
const telemetry = "C:\\Users\\joshs\\.paperclip\\logs\\bridge-telemetry.jsonl";
const issuePath = "/api/issues/synthetic-issue";
const cloudRun = "run_" + "a".repeat(32);
// The inbox fallback (ask-cloud.ps1) exists only on the Windows PC; on Linux (JOSA-560) the adapter reports it as
// unavailable. To keep exercising that Windows path here, this preload reports win32 to run-hermes-cloud.mjs's own
// platform check only. Every other module, including the shared helper and the journal, still sees the real platform.
const windowsAdapter = `data:text/javascript,${encodeURIComponent(`
  const real = process.platform;
  Object.defineProperty(process, "platform", { configurable: true, get() {
    const caller = new Error().stack.split("\\n")[2] || "";
    return /run-hermes-cloud\\.mjs:/.test(caller) ? "win32" : real;
  } });
`)}`;

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "cloud-journal-test-"));
  const cwd = join(root, "child");
  mkdirSync(cwd);
  // Isolated stand-in for the external PC ESTOP library, not a production guard change.
  writeFileSync(join(root, "protect-ward-flow.mjs"), `import { existsSync } from "node:fs";
export const estopStatus = ({ estopPath }) => ({ blocked: existsSync(estopPath) });\n`);
  writeFileSync(join(cwd, dispatch), "synthetic");
  writeFileSync(join(cwd, fallback), "synthetic");
  writeFileSync(join(cwd, runner), `#!${process.execPath}
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes('-Health') ? 'health' : args.includes('-Status') ? 'status' :
    args.includes('-ReceiptFile') ? 'submit' : 'fallback';
  const res = await fetch(process.env.PAPERCLIP_API_URL + '/fixture/' + kind, {
    method: 'POST', body: JSON.stringify({ plan: args[args.indexOf('-PlanId') + 1] })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  const issue = { id: "synthetic-issue", identifier: "TEST-1", title: "Synthetic assignment", description: "Synthetic task body",
    status: "in_progress", statusVersion: 9, companyId: "synthetic-company", assigneeAgentId: "synthetic-agent", executionRunId: "wake-1" };
  const cloud = [];
  const writes = [];
  const comments = [];
  const reply = (res, body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  const state = {
    cwd, issue, cloud, writes, comments, health: true,
    journal: join(cwd, ".paperclip", "cloud-dispatch-journal"),
    latestTelemetry: () => JSON.parse(readFileSync(join(cwd, telemetry), "utf8").trimEnd().split("\n").at(-1)),
    status: () => ({ exitCode: 1 }),
    send: ({ plan }) => ({ ok: true, status: "completed", run_id: cloudRun, plan_id: plan, reply: "Synthetic diagnostic" }),
  };
  const server = createServer(async (req, res) => {
    if (req.url.startsWith("/fixture/")) {
      const kind = req.url.split("/").at(-1);
      let data = "";
      for await (const chunk of req) data += chunk;
      const args = JSON.parse(data);
      cloud.push({ kind, ...args });
      const body = kind === "health" ? { ok: state.onHealth ? state.onHealth() : state.health } :
        kind === "status" ? state.status(args) : await state.send({ kind, ...args });
      return reply(res, body);
    }
    if (req.method === "GET") {
      if (req.url === "/api/agents/me") return reply(res, { status: "running" });
      if (req.url === `${issuePath}/activity`) return reply(res, state.activity ?? []);
      return reply(res, req.url === issuePath ? issue : req.url.startsWith(`${issuePath}/comments?`) ? comments : []);
    }
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    writes.push({ method: req.method, body });
    state.onWrite?.(req.method);
    if (state.rejectWrites === true || state.rejectWrites === req.method) return res.writeHead(503).end();
    if (req.url === '/api/companies/synthetic-company/issues' && body.idempotencyKey) {
      state.escalations ??= new Map();
      if (!state.escalations.has(body.idempotencyKey)) state.escalations.set(body.idempotencyKey, { id: 'follow-up-1' });
      return reply(res, state.escalations.get(body.idempotencyKey));
    }
    if (body.comment || body.body) comments.unshift({ id: `c${writes.length}`, authorAgentId: issue.assigneeAgentId, body: body.comment || body.body });
    return reply(res, {});
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  const children = new Set();
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  state.start = (reason = "issue_assigned", envOverrides = {}) => {
    const child = spawn(process.execPath, [...(state.windows ? ["--import", windowsAdapter] : []), wrapper], { cwd, env: {
      PATH: `${cwd}${delimiter}/usr/bin${delimiter}/bin`, HOME: cwd, LOCALAPPDATA: cwd, TMPDIR: cwd,
      PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_API_KEY: "synthetic-key",
      // Linux route (JOSA-560): node runs the dispatch script directly, so point it at the same fixture runner.
      PAPERCLIP_DISPATCH_CLOUD_SCRIPT: join(cwd, runner), PAPERCLIP_BRIDGE_TELEMETRY_LOG: join(cwd, telemetry),
      PAPERCLIP_TASK_ID: issue.id, PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_AGENT_ID: issue.assigneeAgentId,
      PAPERCLIP_RUN_ID: issue.executionRunId, PAPERCLIP_WAKE_REASON: reason, PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1", ...state.env, ...envOverrides,
    } });
    children.add(child);
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const result = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal, stderr }); });
    });
    return { child, result };
  };
  return state;
}

test('fourteen wakes against a refusing dispatcher yield three tries and one follow-up', { skip: process.platform === 'win32', timeout: 45_000 }, async t => {
  const f = await fixture(t);
  f.send = () => ({ transport: 'guard', blocked: true, reason: 'synthetic_refusal', exitCode: 2 });
  for (let i = 1; i <= 14; i++) {
    f.issue.statusVersion += 1;
    f.issue.executionRunId = `wake-${i}`;
    const result = await f.start().result;
    assert.equal(result.code, 0, result.stderr);
    if (i > 3) assert.equal(result.stderr, '');
  }
  assert.equal(f.cloud.filter(({ kind }) => kind === 'submit').length, 3);
  assert.equal(f.escalations?.size, 1);
  assert.equal(f.writes.filter(({ body }) => body.idempotencyKey).length, 1);
});

for (const kind of ["submit", "fallback"]) {
  test(`a crash after ${kind} acceptance parks the next wake across issue versions`, { timeout: 45_000, skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    f.health = kind === "submit";
    f.windows = kind === "fallback";
    let accept, release;
    const accepted = new Promise(resolve => { accept = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const normalSend = f.send;
    f.send = async args => { accept(); await gate; return normalSend(args); };
    const original = f.start();
    await Promise.race([accepted, original.result.then(result => assert.fail(`exited before send: ${JSON.stringify(result)}`))]);
    const [reservation, ...others] = readdirSync(f.journal);
    assert.deepEqual(others, []);
    assert.match(reservation, /^[0-9a-f]{64}\.json$/);
    const metadata = JSON.parse(readFileSync(join(f.journal, reservation), "utf8"));
    assert.deepEqual(Object.keys(metadata).sort(), ["issueVersion", "planHash", "reservationId", "reservedAt", "role", "transport"]);
    assert.equal(metadata.role, "execution");
    assert.equal(metadata.transport, kind === "submit" ? "api" : "inbox");
    assert.equal(metadata.issueVersion, 9);
    assert.match(metadata.planHash, /^[0-9a-f]{64}$/);
    assert.match(metadata.reservationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    const overlap = await f.start().result;
    assert.equal(overlap.code, 1);
    assert.match(overlap.stderr, /parked/);
    original.child.kill("SIGKILL");
    release();
    assert.equal((await original.result).signal, "SIGKILL");
    assert.equal(f.writes.length, 0);
    assert.equal(f.cloud.filter(call => call.kind === kind).length, 1);
    f.issue.statusVersion += 1;
    f.issue.executionRunId = "wake-2";
    const restart = await f.start().result;
    assert.equal(f.cloud.filter(call => call.kind === kind).length, 1, "restart must not send again");
    assert.notEqual(restart.code, 0);
    assert.match(restart.stderr, /parked|reconcil/i);
    if (kind === "submit") {
      const oldPlan = f.cloud.find(call => call.kind === "submit").plan;
      f.issue.status = "in_review";
      f.issue.executionState = { status: "pending", currentStageType: "review",
        currentParticipant: { type: "agent", agentId: f.issue.assigneeAgentId },
        returnAssignee: { agentId: "synthetic-other-executor" } };
      f.comments.push({ id: "old-executor", authorAgentId: f.issue.assigneeAgentId,
        body: `[hermes-cloud] Cloud run ${cloudRun} is still running.\n[hermes-cloud-dispatch] plan=${oldPlan} issueVersion=9` });
      f.send = args => ({ ...normalSend(args), run_id: "run_" + "b".repeat(32) });
      const review = await f.start("execution_review_requested").result;
      assert.equal(review.code, 0, review.stderr);
      const reviewPlan = f.cloud.filter(call => call.kind === "submit").at(-1).plan;
      assert.match(reviewPlan, /^PAPERCLIP-REVIEW-/);
      assert.notEqual(reviewPlan, oldPlan);
      assert.equal(f.cloud.some(call => call.kind === "status"), false);
      assert.equal(f.writes.length, 0, "transport output is not a review decision");
      assert.deepEqual(readdirSync(f.journal), [reservation]);
    }
  });
}

for (const kind of ["submit", "fallback"]) {
  test(`failed ${kind} exits nonzero after a successful blocked write`, { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    f.health = kind === "submit";
    f.windows = kind === "fallback";
    f.send = () => ({ exitCode: 7 });
    const result = await f.start().result;
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(f.writes.map(({ method, body }) => [method, body.status]), [["PATCH", "blocked"]]);
    assert.equal(f.cloud.filter(call => call.kind === kind).length, 1);
    assert.equal(readdirSync(f.journal).length, 1);
  });
}

test("a correlated completed receipt releases the reservation after reporting", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const result = await f.start().result;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(readdirSync(f.journal), []);
});

for (const [scenario, status, samePlan, expected] of [
  ["a correlated success", "completed", true, 0],
  ["a correlated Cloud failure", "failed", true, 1],
  // The submitted run is still running and is parked on a monitor, so the wrapper succeeds (PR 265 review).
  ["a different plan's completion", "completed", false, 0],
]) {
  test(`failed submit followed by ${scenario} on status poll exits ${expected}`, { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    let submittedPlan;
    f.send = ({ plan }) => {
      submittedPlan = plan;
      return { exitCode: 7, ok: true, status: "running", run_id: cloudRun, plan_id: plan };
    };
    f.status = () => ({ ok: status === "completed", status, run_id: cloudRun,
      plan_id: samePlan ? submittedPlan : "different-plan", reply: "Synthetic result" });
    const result = await f.start().result;
    assert.equal(result.code, expected, result.stderr);
    const recorded = f.latestTelemetry();
    assert.equal(recorded.exit_code, expected);
    assert.equal(recorded.outcome, !samePlan ? "unverified" : expected ? "transport_failed" : "result_received");
    assert.equal(f.cloud.filter(call => call.kind === "submit").length, 1);
    assert.equal(f.cloud.some(call => call.kind === "status"), true);
    assert.equal(f.cloud.some(call => call.kind === "fallback"), false);
    assert.equal(f.writes.length, 1);
    if (!samePlan) assert.match(f.comments[0].body, /still running on Hermes Cloud/);
    else if (!expected) {
      assert.match(f.comments[0].body, /diagnostic receipt/);
      assert.deepEqual(readdirSync(f.journal), []);
    }
  });
}

test("a refused board write retains the reservation and parks the next wake", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.rejectWrites = true;
  assert.equal((await f.start().result).code, 1);
  // The refused status change, then the attempt to keep the result as a comment.
  assert.deepEqual(f.writes.map(({ method }) => method), ["PATCH", "POST"]);
  // Even a fast completed receipt persists runId before reporting fails so recovery can poll -Status.
  const [resFile] = readdirSync(f.journal);
  assert.equal(JSON.parse(readFileSync(join(f.journal, resFile), "utf8")).runId, cloudRun);
  f.issue.statusVersion += 1;
  f.issue.executionRunId = "wake-2";
  const restart = await f.start().result;
  assert.match(restart.stderr, /parked/);
  assert.equal(f.cloud.filter(call => call.kind === "submit").length, 1);
});

test("a refused status change still leaves the finished run on the task, and nothing is sent again", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.rejectWrites = "PATCH";
  assert.equal((await f.start().result).code, 1);
  assert.equal(f.comments.length, 1);
  assert.match(f.comments[0].body, new RegExp(`Cloud run ${cloudRun} returned a diagnostic receipt[^\\n]* for plan `));
  assert.match(f.comments[0].body, /Synthetic diagnostic/);
  assert.equal(readdirSync(f.journal).length, 1);
  for (const [version, wake] of [[9, "wake-2"], [10, "wake-3"]]) {
    f.issue.statusVersion = version;
    f.issue.executionRunId = wake;
    assert.match((await f.start().result).stderr, /parked/);
  }
  assert.equal(f.comments.length, 1);
  assert.equal(f.cloud.filter(call => call.kind === "submit").length, 1);
});

const ageReservation = (f, minutes) => {
  const [name] = readdirSync(f.journal);
  const then = new Date(Date.now() - minutes * 60_000);
  utimesSync(join(f.journal, name), then, then);
};

test("an old unsettled reservation blocks the task once instead of failing every retry", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.rejectWrites = true;
  assert.equal((await f.start().result).code, 1);
  f.rejectWrites = false;
  f.writes.length = 0;
  f.issue.executionRunId = "wake-2";
  // A recent reservation may still have a live sender: park, write nothing.
  assert.equal((await f.start().result).code, 1);
  assert.deepEqual(f.writes, []);
  ageReservation(f, 21);
  f.issue.executionRunId = "wake-3";
  const result = await f.start().result;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.writes.map(({ method, body }) => [method, body.status]), [["PATCH", "blocked"]]);
  assert.match(f.writes[0].body.comment, /Not sent again/);
  assert.equal(readdirSync(f.journal).length, 1, "the reservation stays");
  assert.equal(f.cloud.filter(call => call.kind === "submit").length, 1);
});

for (const [name, reason, reject] of [
  ["a refused block", "issue_assigned", true],
  ["a mention", "issue_comment_mentioned", false],
]) {
  test(`${name} on an old reservation still parks and sends nothing`, { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    f.rejectWrites = true;
    assert.equal((await f.start().result).code, 1);
    ageReservation(f, 21);
    f.rejectWrites = reject;
    f.writes.length = 0;
    f.issue.executionRunId = "wake-2";
    const result = await f.start(reason).result;
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /parked/);
    assert.deepEqual(f.writes.map(({ method }) => method), reject ? ["PATCH"] : []);
    assert.equal(f.cloud.filter(call => call.kind === "submit").length, 1);
  });
}

for (const [edit, change] of [
  ["made tracking-only", { description: "Tracking only, no automatic dispatch, retry or closure" }],
  ["labelled tracking-only", { kvLabels: { "tracking-only": "true" } }],
  ["given another description", { description: "A different synthetic task" }],
  ["retitled", { title: "A different synthetic assignment" }],
]) {
  test(`a task ${edit} during the refused status change does not get the old result`, { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    f.rejectWrites = "PATCH";
    f.onWrite = method => { if (method === "PATCH") Object.assign(f.issue, change); };
    assert.equal((await f.start().result).code, 1);
    assert.deepEqual(f.writes.map(({ method }) => method), ["PATCH"]);
    assert.deepEqual(f.comments, []);
    assert.equal(readdirSync(f.journal).length, 1);
    assert.equal(f.cloud.filter(call => call.kind === "submit").length, 1);
  });
}

test("a pending marker that appears during health check prevents a fresh send", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.onHealth = () => {
    f.comments.push({ id: "c1", authorAgentId: f.issue.assigneeAgentId,
      body: `[hermes-cloud] Cloud run ${cloudRun} is still running.\n[hermes-cloud-dispatch] plan=ORIGINAL issueVersion=9` });
    return true;
  };
  const result = await f.start().result;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /parked/);
  assert.deepEqual(f.cloud.map(call => call.kind), ["health"]);
  assert.deepEqual(readdirSync(f.journal), []);
});

test("a logical API failure with process exit zero still exits nonzero after recording", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.send = () => ({ ok: false, http: 503 });
  const result = await f.start().result;
  assert.equal(result.code, 1);
  assert.equal(f.writes[0].body.status, "blocked");
  assert.equal(readdirSync(f.journal).length, 1);
});

test("a readable pending marker hands off to status-only reconciliation", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  let originalPlan;
  f.send = ({ plan }) => {
    originalPlan = plan;
    return { ok: true, status: "running", run_id: cloudRun, plan_id: plan };
  };
  let completed = false;
  f.status = () => ({ ok: true, status: completed ? "completed" : "running", run_id: cloudRun,
    plan_id: originalPlan, reply: completed ? "Synthetic diagnostic" : "" });
  const first = await f.start().result;
  assert.equal(first.code, 0, first.stderr);
  assert.match(f.comments[0].body, /still running/);
  assert.deepEqual(readdirSync(f.journal), []);
  const before = f.cloud.length;
  f.issue.statusVersion += 1;
  f.issue.executionRunId = "wake-2";
  completed = true;
  const second = await f.start().result;
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(f.cloud.slice(before).map(call => call.kind), ["status"]);
  assert.match(f.comments[0].body, /diagnostic receipt/);
});

test("a reassigned seat cannot dispatch or collect the previous seat's unresolved run", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const seatA = f.issue.assigneeAgentId;
  f.send = ({ plan }) => ({ ok: true, status: "running", run_id: cloudRun, plan_id: plan });
  f.status = () => ({ ok: true, status: "running", run_id: cloudRun });
  assert.equal((await f.start().result).code, 0);
  assert.match(f.comments[0].body, /still running/);
  assert.deepEqual(readdirSync(f.journal), []);
  f.issue.assigneeAgentId = "synthetic-seat-b";
  f.issue.statusVersion += 1;
  f.issue.executionRunId = "wake-2";
  const terminal = `[hermes-cloud] Cloud run ${cloudRun} returned a diagnostic receipt via ssh-api-8642:\nSynthetic diagnostic`;
  f.comments.unshift({ id: "wrong-author", authorAgentId: f.issue.assigneeAgentId, body: terminal });
  const priorCalls = f.cloud.length;
  const priorWrites = f.writes.length;
  const blocked = await f.start().result;
  assert.equal(f.cloud.length, priorCalls, "seat B must neither submit nor query A's run");
  assert.equal(f.writes.length, priorWrites);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /parked/);

  f.send = ({ plan }) => ({ ok: true, status: "completed", run_id: "run_" + "b".repeat(32), plan_id: plan, reply: "New diagnostic" });
  f.issue.status = "in_review";
  f.issue.executionState = { status: "pending", currentStageType: "review",
    currentParticipant: { type: "agent", agentId: f.issue.assigneeAgentId },
    returnAssignee: { agentId: seatA } };
  const review = await f.start("execution_review_requested").result;
  assert.equal(review.code, 0, review.stderr);
  assert.deepEqual(f.cloud.slice(priorCalls).map(call => call.kind), ["health", "submit"]);
  assert.match(f.cloud.at(-1).plan, /^PAPERCLIP-REVIEW-/);
  assert.equal(f.writes.length, priorWrites);

  f.issue.status = "in_progress";
  delete f.issue.executionState;
  f.comments.unshift({ id: "own-terminal", authorAgentId: seatA, body: terminal });
  const beforeRetry = f.cloud.length;
  assert.equal((await f.start().result).code, 0);
  assert.deepEqual(f.cloud.slice(beforeRetry).map(call => call.kind), ["health", "submit"]);
});

test("a prior seat's marker arriving during preflight prevents submission", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  f.onHealth = () => {
    f.comments.unshift({ id: "late-marker", authorAgentId: "synthetic-prior-seat",
      body: `[hermes-cloud] Cloud run ${cloudRun} is still running.\n[hermes-cloud-dispatch] plan=prior-plan issueVersion=8` });
    return true;
  };
  const result = await f.start().result;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /parked/);
  assert.deepEqual(f.cloud.map(call => call.kind), ["health"]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(readdirSync(f.journal), []);
});

// Paperclip's assigned-work check lifts a block set during the task's own live run (JOSA-1883).
const patches = f => f.writes.filter(({ method }) => method === "PATCH").map(({ body }) => body);
for (const [name, after, blocks] of [
  ["lifted once is set once more, without a second comment", { status: "in_progress", versions: 2 }, 2],
  ["that held is left alone", { status: "blocked", versions: 1 }, 1],
  ["followed by any other change is left alone", { status: "in_progress", versions: 3 }, 1],
  ["the task moved to someone else is left alone", { status: "in_progress", versions: 2, assigneeAgentId: "other" }, 1],
  ["reopened by a person is left alone", { status: "in_progress", versions: 2, human: true }, 1],
]) {
  test(`a block ${name}`, { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    f.send = () => ({ exitCode: 7 });
    f.onWrite = method => {
      if (method !== "PATCH" || patches(f).length > 1) return;
      const { versions, human, ...fields } = after;
      Object.assign(f.issue, fields, { statusVersion: f.issue.statusVersion + versions, executionRunId: null });
      if (human) f.activity = [{ action: "issue.updated", actorType: "user", createdAt: new Date(Date.now() + 1000).toISOString(),
        details: { status: "in_progress", _previous: { status: "blocked" } } }];
    };
    await f.start().result;
    assert.equal(patches(f).length, blocks);
    assert.ok(patches(f).every(({ status, unblockDescriptor }) => status === "blocked" && unblockDescriptor.action));
    assert.equal(patches(f).filter(({ comment }) => comment).length, 1);
  });
}

for (const [name, reason, setUp, code, status] of [
  ["text the safety guard refuses", "issue_assigned", f => { f.issue.description = ["-----BEGIN", "PRIVATE KEY-----"].join(" "); }, 0, "blocked"],
  ["a task passed on too often", "issue_assigned", f => { f.env = { HERMES_ROUTE_HOPS: "9", HERMES_ROUTE_VISITED: "codex" }; }, 0, "blocked"],
  ["a mention the safety guard refuses", "issue_comment_mentioned", f => { f.issue.description = ["-----BEGIN", "PRIVATE KEY-----"].join(" "); }, 2, undefined],
  ["an emergency stop", "issue_assigned", f => { writeFileSync(join(f.cwd, "ESTOP"), "stop"); f.env = { HERMES_FREEZE_DIR: f.cwd }; }, 2, undefined],
]) {
  test(`${name} ${status ? "blocks the task instead of failing every retry" : "leaves the status alone"}`,
    { skip: process.platform === "win32" }, async t => {
      const f = await fixture(t);
      setUp(f);
      const result = await f.start(reason).result;
      assert.equal(result.code, code, result.stderr);
      assert.deepEqual(f.cloud, [], "nothing is sent");
      assert.equal(f.writes.length, 1);
      assert.equal(f.writes[0].body.status, status);
      assert.match(f.writes[0].body.comment ?? f.writes[0].body.body, /Dispatch blocked by/);
    });
}

const gaveUp = { id: "gave-up", authorType: "system", body: "Paperclip exhausted the repair", createdAt: "2026-12-21T17:15:22Z",
  metadata: { recovery: { kind: "disposition_repair_escalated" } } };
const ownReceipt = { id: "own", authorAgentId: "synthetic-agent", body: "Still waiting for a decision.", createdAt: "2026-12-21T17:16:00Z" };
for (const [name, comments, expected] of [
  ["the second time Paperclip gives up blocks the task", [ownReceipt, gaveUp], ["blocked"]],
  ["the first repair without a result blocks the task", [ownReceipt], ["blocked"]],
  ["a person's later comment gives it a fresh try", [{ id: "p", authorUserId: "person", body: "Go on", createdAt: "2026-12-21T17:20:00Z" }, ownReceipt, gaveUp], []],
]) {
  test(`repair wake: ${name}, and never sends work`, { skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    f.comments.push(...comments);
    const result = await f.start("issue_disposition_repair").result;
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(f.writes.map(({ body }) => body.status), expected);
    assert.deepEqual(f.cloud, []);
  });
}

test("persisted accepted run_id in journal makes next wake poll -Status without resubmitting and releases on completion", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(cloudRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  let accept, release;
  const accepted = new Promise(resolve => { accept = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.send = async () => { accept(); await gate; return { ok: false, status: "running", run_id: cloudRun }; };
  const first = f.start();
  await accepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  const [reservation] = readdirSync(f.journal);
  const meta = JSON.parse(readFileSync(join(f.journal, reservation), "utf8"));
  assert.equal(meta.runId, cloudRun);
  first.child.kill("SIGKILL");
  release();
  await first.result;

  // Next wake recovers via -Status <run_id>, never resubmits.
  f.status = () => ({ exitCode: 1 });
  const retryFail = await f.start().result;
  assert.equal(retryFail.code, 1);
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 1);
  assert.equal(readdirSync(f.journal).length, 1);

  f.status = () => ({ ok: true, status: "completed", run_id: cloudRun, plan_id: meta.planId, reply: "Recovered result" });
  const recovered = await f.start().result;
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 1);
  assert.equal(f.cloud.filter(({ kind }) => kind === "status").at(-1).statusRunId, cloudRun);
  assert.deepEqual(readdirSync(f.journal), []);
  assert.match(f.comments[0].body, /Recovered result/);
});

test("crashed mention reservation with runId does not reconcile onto an assignment wake", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(cloudRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  let accept, release;
  const accepted = new Promise(resolve => { accept = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.send = async () => { accept(); await gate; return { ok: false, status: "running", run_id: cloudRun }; };
  const mentionRun = f.start("issue_comment_mentioned");
  await accepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  const [reservation] = readdirSync(f.journal);
  const meta = JSON.parse(readFileSync(join(f.journal, reservation), "utf8"));
  assert.equal(meta.runId, cloudRun);
  assert.equal(meta.mentionWake, true);
  mentionRun.child.kill("SIGKILL");
  release();
  await mentionRun.result;

  // Subsequent assignment wake performs one bounded status check while live/in-flight and parks without mutating task status or stealing mention work.
  const assignWake = await f.start("issue_assigned").result;
  assert.equal(assignWake.code, 1);
  assert.match(assignWake.stderr, /parked/);
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 1);
  assert.equal(f.cloud.filter(({ kind }) => kind === "status").length, 1);
  assert.equal(f.writes.length, 0);
});

test("pending mention comment handoff (wake=mention) parks while running, then settles comment-only and unblocks assignment when completed or expired", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  f.comments.push({
    id: "mention-pending-1",
    authorAgentId: f.issue.assigneeAgentId,
    body: `[hermes-cloud] Cloud run ${cloudRun} is still running on Hermes Cloud.\n` +
      `[hermes-cloud-dispatch] plan=PAPERCLIP-MENTION-1 issueVersion=9 wake=mention\nCollect the existing run before retrying.`,
  });
  const parsed = pendingCloudDispatchFromComments(f.comments, f.issue.assigneeAgentId);
  assert.equal(parsed?.mentionWake, true);
  // 1) Mention still running -> assignment does one bounded status poll and parks without touching task status.
  const assignWhileRunning = await f.start("issue_assigned").result;
  assert.equal(assignWhileRunning.code, 1);
  assert.match(assignWhileRunning.stderr, /parked/);
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 0);
  assert.equal(f.cloud.filter(({ kind }) => kind === "status").length, 1);
  assert.equal(f.writes.length, 0);

  // 2) Mention B arriving while mention A is still running must park (never collect A and exit 0).
  const mentionBWhileARunning = await f.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "comment-b" }).result;
  assert.equal(mentionBWhileARunning.code, 1);
  assert.match(mentionBWhileARunning.stderr, /parked/);

  // 3) Once mention A finishes on Hermes Cloud, an assignment wake reconciles A comment-only ([wake=mention]) and executes the assignment.
  f.status = () => ({ ok: true, status: "completed", run_id: cloudRun, plan_id: "PAPERCLIP-MENTION-1", reply: "Mention A done" });
  f.send = ({ plan }) => ({ ok: true, status: "completed", run_id: "run_" + "c".repeat(32), plan_id: plan, reply: "Assignment work done" });
  const assignAfterMentionDone = await f.start("issue_assigned").result;
  assert.equal(assignAfterMentionDone.code, 0, assignAfterMentionDone.stderr);
  assert.ok(f.comments.some(c => c.body.includes(`Cloud run ${cloudRun} returned a result`) && c.body.includes("[wake=mention]")));
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 1);
  assert.match(f.cloud.find(({ kind }) => kind === "submit").plan, /^PAPERCLIP-synthetic-issue-9$/);
  assert.ok(!f.writes.some(w => w.method === "PATCH" && String(w.body?.comment || "").includes("Mention A done")));
});

test("terminally failed mention (exit 1 with ok:false receipt) and sensitive recovered mention reply are handled safely", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  const failedRun = "run_" + "e".repeat(32);
  f.comments.push({
    id: "mention-fail-1",
    authorAgentId: f.issue.assigneeAgentId,
    body: `[hermes-cloud] Cloud run ${failedRun} is still running on Hermes Cloud.\n` +
      `[hermes-cloud-dispatch] plan=PAPERCLIP-MENTION-FAIL issueVersion=9 wake=mention\nCollect the existing run before retrying.`,
  });
  // Production dispatch-cloud returns exitCode 1 when ok === false; assignment wake must settle it immediately.
  f.status = () => ({ exitCode: 1, ok: false, status: "failed", run_id: failedRun, plan_id: "PAPERCLIP-MENTION-FAIL" });
  f.send = ({ plan }) => ({ ok: true, status: "completed", run_id: "run_" + "f".repeat(32), plan_id: plan, reply: "Assignment ok" });
  const afterFail = await f.start("issue_assigned").result;
  assert.equal(afterFail.code, 0, afterFail.stderr);
  assert.ok(f.comments.some(c => c.body.includes(`Cloud run ${failedRun} returned a diagnostic receipt`) && c.body.includes("ended with status failed")));

  // Sensitive mention reply recovered during assignment wake must be redacted before posting.
  const secretRun = "run_" + "1".repeat(32);
  f.issue.statusVersion += 1;
  f.comments.unshift({
    id: "mention-secret-1",
    authorAgentId: f.issue.assigneeAgentId,
    body: `[hermes-cloud] Cloud run ${secretRun} is still running on Hermes Cloud.\n` +
      `[hermes-cloud-dispatch] plan=PAPERCLIP-MENTION-SEC issueVersion=${f.issue.statusVersion} wake=mention\nCollect the existing run before retrying.`,
  });
  f.status = () => ({ ok: true, status: "completed", run_id: secretRun, plan_id: "PAPERCLIP-MENTION-SEC", reply: "Leak ghp_1234567890abcdef1234567890abcdef1234" });
  const afterSecret = await f.start("issue_assigned").result;
  assert.equal(afterSecret.code, 0, afterSecret.stderr);
  const postedSecretComment = f.comments.find(c => c.body.includes(`Cloud run ${secretRun} returned a result`));
  assert.ok(postedSecretComment);
  assert.match(postedSecretComment.body, /redacted by the secret\/PHI guard/);
  assert.ok(!postedSecretComment.body.includes("ghp_1234567890abcdef"));
});

test("stale pending mention expires after STALE_RESERVATION_MS as comment-only diagnostic and unblocks assignment, while confirmed running mentions stay parked", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  const aged25MinIso = new Date(Date.now() - 25 * 60_000).toISOString();
  f.comments.push({
    id: "mention-live-1",
    authorAgentId: f.issue.assigneeAgentId,
    body: `[hermes-cloud] Cloud run ${cloudRun} is still running on Hermes Cloud.\n` +
      `[hermes-cloud-dispatch] plan=PAPERCLIP-MENTION-LIVE issueVersion=9 parkedSince=${aged25MinIso} wake=mention\nCollect the existing run before retrying.`,
  });
  // 1) Confirmed running mention aged 25 min (< 4h park limit) must NOT be abandoned.
  f.status = () => ({ ok: true, status: "running", run_id: cloudRun, plan_id: "PAPERCLIP-MENTION-LIVE" });
  const whileConfirmedLive = await f.start("issue_assigned").result;
  assert.equal(whileConfirmedLive.code, 1);
  assert.match(whileConfirmedLive.stderr, /parked/);

  // 1b) Unreadable/unknown status (ok:false without live status) still expires after 20 min (must not wait 48h).
  f.status = () => ({ exitCode: 1, ok: false, status: "unknown", run_id: cloudRun, plan_id: "PAPERCLIP-MENTION-LIVE" });
  f.send = ({ plan }) => ({ ok: true, status: "completed", run_id: "run_" + "d".repeat(32), plan_id: plan, reply: "Fresh assignment" });
  const res = await f.start("issue_assigned").result;
  assert.equal(res.code, 0, res.stderr);
  assert.ok(f.comments.some(c => c.body.includes("timed out without a verified result") && c.body.includes("[wake=mention]")));
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 1);

  // 3) Same-mention retry receiving exitCode 1 with ok:false terminal failure settles and clears journal.
  const f2 = await fixture(t);
  const failedRetryRun = "run_" + "2".repeat(32);
  let rAccept, rRelease;
  const rAccepted = new Promise(resolve => { rAccept = resolve; });
  const rGate = new Promise(resolve => { rRelease = resolve; });
  writeFileSync(join(f2.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(failedRetryRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  f2.send = async () => { rAccept(); await rGate; return { ok: false, status: "running", run_id: failedRetryRun }; };
  const crashedSameMention = f2.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "retry-c1" });
  await rAccepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  crashedSameMention.child.kill("SIGKILL");
  rRelease();
  await crashedSameMention.result;
  f2.status = () => ({ exitCode: 1, ok: false, status: "failed", run_id: failedRetryRun });
  const retryFailed = await f2.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "retry-c1" }).result;
  assert.equal(retryFailed.code, 1);
  assert.ok(f2.comments.some(c => c.body.includes(`Cloud run ${failedRetryRun} returned a diagnostic receipt`) && c.body.includes("ended with status failed")));
  assert.deepEqual(readdirSync(f2.journal).filter(name => !name.startsWith(".")), []);
});

test("cross-seat reassignment after journal recordAccepted does not collect prior seat's run", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(cloudRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  let accept, release;
  const accepted = new Promise(resolve => { accept = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.send = async () => { accept(); await gate; return { ok: false, status: "running", run_id: cloudRun }; };
  const firstSeatRun = f.start();
  await accepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  const [reservation] = readdirSync(f.journal);
  const meta = JSON.parse(readFileSync(join(f.journal, reservation), "utf8"));
  assert.equal(meta.runId, cloudRun);
  assert.equal(meta.seat, f.issue.assigneeAgentId);
  firstSeatRun.child.kill("SIGKILL");
  release();
  await firstSeatRun.result;

  // Move issue to seat B; seat B must park instead of collecting seat A's run.
  f.issue.assigneeAgentId = "synthetic-seat-b";
  const seatBWake = await f.start("issue_assigned", { PAPERCLIP_AGENT_ID: "synthetic-seat-b" }).result;
  assert.equal(seatBWake.code, 1);
  assert.match(seatBWake.stderr, /parked/);
  assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 1);
  assert.equal(f.cloud.filter(({ kind }) => kind === "status").length, 0);
  assert.equal(f.writes.length, 0);
});

test("overlapping wake parks while accepted run dispatcher is still alive, and reviewer reassignment enforces seat check", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(cloudRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  let accept, release;
  const accepted = new Promise(resolve => { accept = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.send = async () => { accept(); await gate; return { ok: true, status: "completed", run_id: cloudRun, reply: "Live reply" }; };
  const liveRun = f.start();
  await accepted;
  await new Promise(resolve => setTimeout(resolve, 400));

  // While liveRun is still waiting with pid recorded in journal, an overlapping wake must park (never poll/report).
  const overlapWake = await f.start().result;
  assert.equal(overlapWake.code, 1);
  assert.match(overlapWake.stderr, /parked/);
  assert.equal(f.cloud.filter(({ kind }) => kind === "status").length, 0);

  release();
  const done = await liveRun.result;
  assert.equal(done.code, 0, done.stderr);

  // Reviewer reassignment must also isolate accepted journal runs by seat.
  f.issue.status = "in_review";
  f.issue.assigneeAgentId = "reviewer-seat-a";
  f.issue.executionState = {
    status: "pending",
    currentStageType: "review",
    currentParticipant: { type: "agent", agentId: "reviewer-seat-a" },
    returnAssignee: { agentId: "executor-seat" },
  };
  let revAccept, revRelease;
  const revAccepted = new Promise(resolve => { revAccept = resolve; });
  const revGate = new Promise(resolve => { revRelease = resolve; });
  f.send = async () => { revAccept(); await revGate; return { ok: false, status: "running", run_id: cloudRun }; };
  const revRun = f.start("execution_review_requested", { PAPERCLIP_AGENT_ID: "reviewer-seat-a" });
  await revAccepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  revRun.child.kill("SIGKILL");
  revRelease();
  await revRun.result;

  f.issue.assigneeAgentId = "reviewer-seat-b";
  f.issue.executionState.currentParticipant.agentId = "reviewer-seat-b";
  const revBWake = await f.start("execution_review_requested", { PAPERCLIP_AGENT_ID: "reviewer-seat-b" }).result;
  assert.equal(revBWake.code, 1);
  assert.match(revBWake.stderr, /parked/);
});

test("claimAccepted preserves reservation age so repeated failed status polls block after STALE_RESERVATION_MS", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(cloudRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  let accept, release;
  const accepted = new Promise(resolve => { accept = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.send = async () => { accept(); await gate; return { ok: false, status: "running", run_id: cloudRun }; };
  const orig = f.start();
  await accepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  orig.child.kill("SIGKILL");
  release();
  await orig.result;

  // Age the reservation past STALE_RESERVATION_MS, then run a failed -Status reconciliation:
  // claimAccepted must preserve mtime/age so parkOccupied() blocks instead of retrying indefinitely.
  ageReservation(f, 21);
  f.status = () => ({ exitCode: 1 });
  const settled = await f.start().result;
  assert.equal(settled.code, 0, settled.stderr);
  assert.deepEqual(f.writes.map(({ method, body }) => [method, body.status]), [["PATCH", "blocked"]]);
});

test("mention wake uses distinct planId and settled work-evidence reservation unblocks cleanly on next wake", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  const f = await fixture(t);
  // First mention wake with comment-1 completes cleanly.
  const mentionRes = await f.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "comment-1" }).result;
  assert.equal(mentionRes.code, 0, mentionRes.stderr);
  const mentionPlan = f.cloud.find(({ kind }) => kind === "submit")?.plan;
  assert.match(mentionPlan, /^PAPERCLIP-MENTION-/);

  // Second distinct mention on the same issue statusVersion gets a distinct planId so 409 won't reuse mention 1.
  const mention2Res = await f.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "comment-2" }).result;
  assert.equal(mention2Res.code, 0, mention2Res.stderr);
  const mention2Plan = f.cloud.filter(({ kind }) => kind === "submit").at(-1)?.plan;
  assert.match(mention2Plan, /^PAPERCLIP-MENTION-/);
  assert.notEqual(mention2Plan, mentionPlan);

  // Subsequent assignment wake at the same unchanged issue statusVersion gets a distinct assignment planId (not MENTION).
  const assignRes = await f.start("issue_assigned").result;
  assert.equal(assignRes.code, 0, assignRes.stderr);
  const assignPlan = f.cloud.filter(({ kind }) => kind === "submit").at(-1)?.plan;
  assert.match(assignPlan, /^PAPERCLIP-/);
  assert.doesNotMatch(assignPlan, /^PAPERCLIP-MENTION-/);
  assert.notEqual(assignPlan, mentionPlan);

  // If a mention posts its terminal result and crashes before releasing its journal entry, assignment still releases and proceeds.
  const crashedMentionRun = "run_" + "b".repeat(32);
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(crashedMentionRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  let mAccept, mRelease;
  const mAccepted = new Promise(resolve => { mAccept = resolve; });
  const mGate = new Promise(resolve => { mRelease = resolve; });
  f.send = async () => { mAccept(); await mGate; return { ok: false, status: "running", run_id: crashedMentionRun }; };
  const crashedMentionChild = f.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "comment-3" });
  await mAccepted;
  await new Promise(resolve => setTimeout(resolve, 400));
  crashedMentionChild.child.kill("SIGKILL");
  mRelease();
  await crashedMentionChild.result;
  f.comments.unshift({
    id: "mention-res-crash",
    authorAgentId: f.issue.assigneeAgentId,
    body: `[hermes-cloud] Cloud run ${crashedMentionRun} returned a result via ssh-api-8642 for plan ${mentionPlan} [wake=mention]:\nMention answer.`,
  });
  f.send = ({ plan }) => ({ ok: true, status: "completed", run_id: cloudRun, plan_id: plan, reply: "Assignment reply" });
  const assignAfterSettledMention = await f.start("issue_assigned").result;
  assert.equal(assignAfterSettledMention.code, 0, assignAfterSettledMention.stderr);
  assert.deepEqual(readdirSync(f.journal).filter(name => !name.startsWith(".")), []);
});

test("bad recorded evidence refuses once with sanitized failure class and blocks the task", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const sshBin = join(f.cwd, "ssh");
  const badEvidence = `issueVersion: ${f.issue.statusVersion}\npassword=super-secret-value-never-log`;
  const frame = "PAPERCLIP_EVIDENCE_V1 " + Buffer.from(badEvidence).toString("base64");
  writeFileSync(sshBin, `#!/bin/sh\nprintf '%s\\n' '${frame}'\n`, { mode: 0o700 });
  f.env = { HERMES_CLOUD_SSH_HOST: "fixture.ts.net", HERMES_CLOUD_SSH_EXE: sshBin };
  const result = await f.start().result;
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.cloud, []);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].body.status, "blocked");
  assert.match(f.writes[0].body.comment, /failed output checks \(unsafe_pattern\)/);
  assert.doesNotMatch(f.writes[0].body.comment, /super-secret-value-never-log/);
});

test("Linux --check reports dispatch-cloud.mjs as preferredTransport", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wrapper, "--check"], {
      cwd: f.cwd,
      env: { PATH: `${f.cwd}${delimiter}/usr/bin${delimiter}/bin`, PAPERCLIP_DISPATCH_CLOUD_SCRIPT: join(f.cwd, runner) },
    });
    let stdout = "";
    child.stdout.on("data", c => { stdout += c; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout }));
  });
  assert.equal(out.code, 0);
  assert.equal(JSON.parse(out.stdout).preferredTransport, "dispatch-cloud.mjs");
});

test("waiting_for_approval monitor delay is capped at 120 seconds", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t);
  const { reportCloudResult } = await import("../run-hermes-cloud.mjs");
  const prevUrl = process.env.PAPERCLIP_API_URL;
  const prevKey = process.env.PAPERCLIP_API_KEY;
  const prevAgent = process.env.PAPERCLIP_AGENT_ID;
  let capturedNextCheckAt = null;
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", c => { data += c; });
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      capturedNextCheckAt = body?.executionPolicy?.monitor?.nextCheckAt ?? capturedNextCheckAt;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.method === "GET" ? f.issue : {}));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.PAPERCLIP_API_KEY = "synthetic-key";
  process.env.PAPERCLIP_AGENT_ID = "synthetic-agent";
  try {
    const before = Date.now();
    await reportCloudResult({ issue: f.issue, wakeReason: "issue_assigned" }, {
      useApi: true, acceptedRunId: cloudRun, planId: "plan-1", res: { exitCode: 0 }, recentComments: [],
      receipt: { ok: true, status: "waiting_for_approval", run_id: cloudRun, plan_id: "plan-1", approval: { request_id: "req-1", kind: "approval", tool: "srv/tool" } },
    });
    assert.ok(capturedNextCheckAt);
    const delaySec = (Date.parse(capturedNextCheckAt) - before) / 1000;
    assert.ok(delaySec >= 25 && delaySec <= 125, `expected <= 120s delay, got ${delaySec}s`);
  } finally {
    if (prevUrl === undefined) delete process.env.PAPERCLIP_API_URL; else process.env.PAPERCLIP_API_URL = prevUrl;
    if (prevKey === undefined) delete process.env.PAPERCLIP_API_KEY; else process.env.PAPERCLIP_API_KEY = prevKey;
    if (prevAgent === undefined) delete process.env.PAPERCLIP_AGENT_ID; else process.env.PAPERCLIP_AGENT_ID = prevAgent;
  }
});

test("atomic journal locking prevents an older settlement or stale release from removing a newer reservation", async t => {
  const home = mkdtempSync(join(tmpdir(), "cloud-journal-conc-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { cloudDispatchJournal } = await import("../cloud-dispatch-journal.mjs");
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const issue = { id: "issue-conc-1", companyId: "company-conc-1", statusVersion: 1 };
    const j = cloudDispatchJournal(issue, false);
    const oldRun = "run_11111111111111111111111111111111";
    const newRun = "run_22222222222222222222222222222222";

    // 1. Create reservation #1, persist oldRun with ownership binding, then settle it cleanly.
    const releaseOld = j.reserve("dispatch-cloud.mjs", "plan-old");
    assert.equal(typeof releaseOld, "function");
    assert.match(releaseOld.planHash, /^[0-9a-f]{64}$/);
    assert.equal(typeof releaseOld.reservedAt, "string");
    assert.match(releaseOld.reservationId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(j.recordAccepted(oldRun, "plan-old", releaseOld.planHash, releaseOld.reservedAt, releaseOld.reservationId), true);
    assert.equal(j.read()?.reservationId, releaseOld.reservationId);
    assert.equal(j.releaseAccepted(oldRun), true);
    assert.equal(j.occupied(), false);

    // 2. Create reservation #2 WITHOUT recording newRun yet; stale dispatcher must not attach oldRun to it.
    const releaseNew = j.reserve("dispatch-cloud.mjs", "plan-new");
    assert.equal(typeof releaseNew, "function");
    assert.notEqual(releaseNew.reservationId, releaseOld.reservationId);
    assert.equal(j.read()?.runId, null);
    assert.equal(j.recordAccepted(oldRun, "plan-old", releaseOld.planHash, releaseOld.reservedAt, releaseOld.reservationId), false);
    assert.equal(j.read()?.runId, null);

    // 3. Record newRun under reservation #2's own ownership; verify journal file lives under shared temp home.
    assert.equal(j.recordAccepted(newRun, "plan-new", releaseNew.planHash, releaseNew.reservedAt, releaseNew.reservationId), true);
    const journalFiles = readdirSync(join(home, ".paperclip", "cloud-dispatch-journal")).filter(n => n.endsWith(".json"));
    assert.equal(journalFiles.length, 1);

    // 4. Stale settlement for oldRun and stale releaseOld() callback must BOTH fail and keep newRun intact.
    assert.equal(j.releaseAccepted(oldRun), false);
    assert.equal(releaseOld(), false);
    assert.equal(j.recordAccepted(oldRun, "plan-old", releaseOld.planHash, releaseOld.reservedAt, releaseOld.reservationId), false);
    assert.equal(j.occupied(), true);
    assert.equal(j.read()?.runId, newRun);

    // 5. Concurrent child processes sharing the exact same temp HOME observe newRun and cannot clobber/release it.
    const helper = `
      import { cloudDispatchJournal } from ${JSON.stringify(new URL("../cloud-dispatch-journal.mjs", import.meta.url).href)};
      const j = cloudDispatchJournal({ id: "issue-conc-1", companyId: "company-conc-1", statusVersion: 1 }, false);
      const sawRunId = j.read()?.runId ?? null;
      const releaseOk = j.releaseAccepted(${JSON.stringify(oldRun)});
      const recordOk = j.recordAccepted(${JSON.stringify(oldRun)}, "plan-old", ${JSON.stringify(releaseOld.planHash)}, ${JSON.stringify(releaseOld.reservedAt)}, ${JSON.stringify(releaseOld.reservationId)});
      process.stdout.write(JSON.stringify({ sawRunId, releaseOk, recordOk }));
    `;
    const workers = Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", helper], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
      let out = "";
      child.stdout.on("data", c => { out += c; });
      child.on("error", reject);
      child.on("close", code => resolve({ code, out }));
    }));
    const results = await Promise.all(workers);
    for (const r of results) {
      assert.equal(r.code, 0);
      assert.deepEqual(JSON.parse(r.out), { sawRunId: newRun, releaseOk: false, recordOk: false });
    }
    assert.equal(j.occupied(), true);
    assert.equal(j.read()?.runId, newRun);

    // 6. Only matching newRun settlement removes reservation #2.
    assert.equal(j.releaseAccepted(newRun), true);
    assert.equal(j.occupied(), false);
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  }
});

test("same-millisecond lock contention and identical reservedAt cannot hijack recordAccepted or unlink a newer reservation", async t => {
  const home = mkdtempSync(join(tmpdir(), "cloud-journal-samems-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { Worker } = await import("node:worker_threads");
  const { cloudDispatchJournal } = await import("../cloud-dispatch-journal.mjs");
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const issue = { id: "issue-samems-1", companyId: "company-samems-1", statusVersion: 1 };
    const j = cloudDispatchJournal(issue, false);
    const oldRun = "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const newRun = "run_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    // Part A: deterministic identical-millisecond collision (same planId, identical reservedAt timestamp).
    const fixedIso = "2026-12-28T15:00:00.000Z";
    const origToIso = Date.prototype.toISOString;
    Date.prototype.toISOString = function () { return fixedIso; };
    let relA;
    let relB;
    try {
      relA = j.reserve("dispatch-cloud.mjs", "plan-SAME");
      assert.equal(typeof relA, "function");
      assert.equal(relA.reservedAt, fixedIso);
      assert.equal(relA(), true);
      assert.equal(j.occupied(), false);

      relB = j.reserve("dispatch-cloud.mjs", "plan-SAME");
      assert.equal(typeof relB, "function");
      assert.equal(relB.planHash, relA.planHash);
      assert.equal(relB.reservedAt, relA.reservedAt);
      assert.notEqual(relB.reservationId, relA.reservationId);
    } finally {
      Date.prototype.toISOString = origToIso;
    }

    // Stale Dispatcher A must NOT hijack B's runId:null reservation or unlink it via relA().
    assert.equal(j.recordAccepted(oldRun, "plan-SAME", relA.planHash, relA.reservedAt, relA.reservationId), false);
    assert.equal(j.read()?.runId, null);
    assert.equal(relA(), false);
    assert.equal(j.occupied(), true);

    // After Dispatcher B records newRun, stale relA() and stale recordAccepted() must STILL fail; B's relB() succeeds.
    assert.equal(j.recordAccepted(newRun, "plan-SAME", relB.planHash, relB.reservedAt, relB.reservationId), true);
    assert.equal(relA(), false);
    assert.equal(j.recordAccepted(oldRun, "plan-SAME", relA.planHash, relA.reservedAt, relA.reservationId), false);
    assert.equal(j.occupied(), true);
    assert.equal(j.read()?.runId, newRun);
    assert.equal(relB(), true);
    assert.equal(j.occupied(), false);

    // Part B: real concurrent Worker thread lock-contention race with same planId.
    const journalUrl = new URL("../cloud-dispatch-journal.mjs", import.meta.url).href;
    const sab = new SharedArrayBuffer(16);
    const sync = new Int32Array(sab);
    const workerCode = `
      import { parentPort, workerData } from "node:worker_threads";
      import { cloudDispatchJournal } from ${JSON.stringify(journalUrl)};
      const sync = new Int32Array(workerData.sab);
      const j = cloudDispatchJournal(workerData.issue, false);
      Atomics.store(sync, 0, 1);
      Atomics.notify(sync, 0, 1);
      Atomics.wait(sync, 1, 0);
      let rel = null;
      const deadline = Date.now() + 2000;
      while (!rel && Date.now() < deadline) {
        rel = j.reserve("dispatch-cloud.mjs", "plan-SAME");
      }
      const okRec = rel ? j.recordAccepted(workerData.newRun, "plan-SAME", rel.planHash, rel.reservedAt, rel.reservationId) : false;
      parentPort.postMessage({
        acquired: Boolean(rel),
        reservationId: rel?.reservationId ?? null,
        reservedAt: rel?.reservedAt ?? null,
        okRec,
      });
    `;
    const worker = new Worker(workerCode, {
      eval: true,
      workerData: { sab, issue, newRun },
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    const workerDone = new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
    Atomics.wait(sync, 0, 0);
    const relMain = j.reserve("dispatch-cloud.mjs", "plan-SAME");
    assert.equal(typeof relMain, "function");
    Atomics.store(sync, 1, 1);
    Atomics.notify(sync, 1, 1);
    assert.equal(relMain(), true);
    const bInfo = await workerDone;
    await worker.terminate();
    assert.equal(bInfo.acquired, true);
    assert.equal(bInfo.okRec, true);
    assert.notEqual(bInfo.reservationId, relMain.reservationId);
    assert.equal(j.recordAccepted(oldRun, "plan-SAME", relMain.planHash, relMain.reservedAt, relMain.reservationId), false);
    assert.equal(relMain(), false);
    assert.equal(j.occupied(), true);
    assert.equal(j.read()?.runId, newRun);
    assert.equal(j.releaseAccepted(newRun), true);
    assert.equal(j.occupied(), false);
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  }
});

test("owner-aware crash recovery reclaims orphaned locks after SIGKILL without breaking live mutual exclusion or ownership checks", async t => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, utimesSync, writeFileSync } = await import("node:fs");
  const { hostname } = await import("node:os");
  const home = mkdtempSync(join(tmpdir(), "cloud-journal-crash-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { cloudDispatchJournal } = await import("../cloud-dispatch-journal.mjs");
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const issue = { id: "issue-crash-1", companyId: "company-crash-1", statusVersion: 1 };
    const key = createHash("sha256").update(JSON.stringify([issue.companyId, issue.id, "execution"])).digest("hex");
    const journalDir = join(home, ".paperclip", "cloud-dispatch-journal");
    const lockDir = join(journalDir, `${key}.json.lock`);
    const j = cloudDispatchJournal(issue, false);

    const spawnLocker = (writeOwner) => new Promise((resolve, reject) => {
      const script = `
        import { mkdirSync, writeFileSync } from "node:fs";
        import { hostname } from "node:os";
        import { join } from "node:path";
        const lockDir = ${JSON.stringify(lockDir)};
        mkdirSync(lockDir, { recursive: true, mode: 0o700 });
        if (${JSON.stringify(writeOwner)}) {
          writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
            pid: process.pid,
            hostname: hostname(),
            token: "child-tok-" + process.pid,
            acquiredAt: new Date().toISOString(),
          }) + "\\n", { mode: 0o600 });
        }
        process.stdout.write("LOCKED\\n");
        setInterval(() => {}, 1000);
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
      });
      let buf = "";
      child.stdout.on("data", chunk => {
        buf += chunk;
        if (buf.includes("LOCKED")) resolve(child);
      });
      child.on("error", reject);
    });

    // Part A: live process holds lockDir with owner.json — even when aged 60s (> 30s staleLockMs),
    // reserve MUST NOT steal a confirmed-live same-boot owner's lock.
    const liveHolder = await spawnLocker(true);
    try {
      const agedLive = new Date(Date.now() - 60_000);
      utimesSync(lockDir, agedLive, agedLive);
      const shortJournal = cloudDispatchJournal(issue, false, { timeoutMs: 250 });
      assert.equal(shortJournal.reserve("dispatch-cloud.mjs", "plan-blocked-by-live"), null);
      assert.equal(j.occupied(), false);
    } finally {
      liveHolder.kill("SIGKILL");
      await new Promise(resolve => liveHolder.once("close", resolve));
    }

    // Part B: killed process left orphaned lockDir + owner.json (no .json record yet) -> reserve recovers immediately.
    assert.equal(j.occupied(), false);
    const relAfterKill = j.reserve("dispatch-cloud.mjs", "plan-after-kill");
    assert.equal(typeof relAfterKill, "function");
    assert.equal(j.occupied(), true);
    const runId = "run_cccccccccccccccccccccccccccccccc";
    assert.equal(j.recordAccepted(runId, "plan-after-kill", relAfterKill.planHash, relAfterKill.reservedAt, relAfterKill.reservationId), true);
    assert.equal(j.recordAccepted("run_dddddddddddddddddddddddddddddddd", "plan-wrong", "wrong-hash", relAfterKill.reservedAt, "wrong-id"), false);
    assert.equal(j.releaseAccepted(runId), true);
    assert.equal(j.occupied(), false);

    // Part C: process killed right after mkdirSync(lockDir) BEFORE owner.json is written ->
    // protected within the default 5000ms orphan grace window and recovered cleanly once past orphanGraceMs.
    const bareHolder = await spawnLocker(false);
    bareHolder.kill("SIGKILL");
    await new Promise(resolve => bareHolder.once("close", resolve));
    assert.equal(j.occupied(), false);
    const withinDefaultGrace = cloudDispatchJournal(issue, false, { timeoutMs: 250 });
    assert.equal(withinDefaultGrace.reserve("dispatch-cloud.mjs", "plan-within-default-grace"), null);
    const fastGraceJournal = cloudDispatchJournal(issue, false, { orphanGraceMs: 100, timeoutMs: 1000 });
    const relAfterBare = fastGraceJournal.reserve("dispatch-cloud.mjs", "plan-after-bare");
    assert.equal(typeof relAfterBare, "function");
    assert.equal(relAfterBare(), true);
    assert.equal(j.occupied(), false);

    // Part D: foreign-hostname lock older than staleLockMs is also recovered cleanly.
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid: process.pid,
      hostname: `${hostname()}-other-host`,
      token: "foreign-tok",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    }) + "\n", { mode: 0o600 });
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(lockDir, oldTime, oldTime);
    const relAfterForeign = j.reserve("dispatch-cloud.mjs", "plan-after-foreign");
    assert.equal(typeof relAfterForeign, "function");
    assert.equal(relAfterForeign(), true);
    assert.equal(j.occupied(), false);

    // Part E: on Linux, a same-PID owner whose recorded pidStartTime no longer matches (PID recycled) IS recovered.
    if (process.platform === "linux") {
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
        pid: process.pid,
        hostname: hostname(),
        pidStartTime: "1",
        token: "recycled-pid-tok",
        acquiredAt: new Date().toISOString(),
      }) + "\n", { mode: 0o600 });
      const relAfterRecycled = j.reserve("dispatch-cloud.mjs", "plan-after-recycled");
      assert.equal(typeof relAfterRecycled, "function");
      assert.equal(relAfterRecycled(), true);
      assert.equal(j.occupied(), false);
    }

    // Part F: stalled or aborted acquirer after a contender reclaims lockDir NEVER deletes or overwrites
    // the contender's live lockDir or owner.json (both replaced-directory and same-directory EEXIST cases).
    const contenderToken = "contender-live-token-" + process.pid;
    const contenderOwner = () => JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      token: contenderToken,
      acquiredAt: new Date().toISOString(),
    }) + "\n";

    // F1: Contender reclaims bare lockDir and creates a fresh live lockDir + owner.json while Acquirer A is stalled.
    let f1Triggered = false;
    const stalledReplaceJournal = cloudDispatchJournal(issue, false, {
      timeoutMs: 120,
      orphanGraceMs: 50,
      onAfterMkdir({ lockDir: dirPath }) {
        if (f1Triggered) return;
        f1Triggered = true;
        rmSync(dirPath, { recursive: true, force: true });
        mkdirSync(dirPath, { mode: 0o700 });
        writeFileSync(join(dirPath, "owner.json"), contenderOwner(), { mode: 0o600 });
      },
    });
    assert.equal(stalledReplaceJournal.reserve("dispatch-cloud.mjs", "plan-stalled-replace"), null);
    assert.equal(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")).token, contenderToken);
    rmSync(lockDir, { recursive: true, force: true });

    // F2: Same-directory EEXIST (Windows ino === 0 scenario): owner.json already belongs to contender -> never overwritten.
    let f2Triggered = false;
    const stalledSameDirJournal = cloudDispatchJournal(issue, false, {
      timeoutMs: 120,
      orphanGraceMs: 50,
      onAfterMkdir({ ownerFile: ownerPath }) {
        if (f2Triggered) return;
        f2Triggered = true;
        writeFileSync(ownerPath, contenderOwner(), { mode: 0o600 });
      },
    });
    assert.equal(stalledSameDirJournal.reserve("dispatch-cloud.mjs", "plan-stalled-eexist"), null);
    assert.equal(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")).token, contenderToken);
    rmSync(lockDir, { recursive: true, force: true });

    // F3: Aborted acquirer throwing after contender replaced lockDir MUST NOT abort-delete contender's live lockDir.
    const abortAfterReplaceJournal = cloudDispatchJournal(issue, false, {
      timeoutMs: 120,
      orphanGraceMs: 50,
      onAfterMkdir({ lockDir: dirPath }) {
        rmSync(dirPath, { recursive: true, force: true });
        mkdirSync(dirPath, { mode: 0o700 });
        writeFileSync(join(dirPath, "owner.json"), contenderOwner(), { mode: 0o600 });
        throw new Error("simulated write abort after contender takeover");
      },
    });
    assert.throws(
      () => abortAfterReplaceJournal.reserve("dispatch-cloud.mjs", "plan-abort-after-replace"),
      /simulated write abort/,
    );
    assert.equal(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")).token, contenderToken);
    rmSync(lockDir, { recursive: true, force: true });

    // Part G: a confirmed-live same-boot recoverer's .reclaim marker aged beyond orphanGraceMs is NEVER stolen.
    const liveRecoverer = await spawnLocker(false);
    try {
      const deadOwner = {
        pid: 999999999,
        hostname: hostname(),
        token: "dead-lock-owner",
        acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      };
      writeFileSync(join(lockDir, "owner.json"), JSON.stringify(deadOwner) + "\n", { mode: 0o600 });
      const reclaimPath = join(lockDir, ".reclaim");
      const liveRecToken = "live-reclaim-tok-" + liveRecoverer.pid;
      writeFileSync(reclaimPath, JSON.stringify({
        pid: liveRecoverer.pid,
        hostname: hostname(),
        token: liveRecToken,
      }) + "\n", { mode: 0o600 });
      const agedReclaim = new Date(Date.now() - 10_000);
      utimesSync(lockDir, agedReclaim, agedReclaim);
      utimesSync(reclaimPath, agedReclaim, agedReclaim);

      const contender = cloudDispatchJournal(issue, false, { orphanGraceMs: 50, timeoutMs: 200 });
      assert.equal(contender.reserve("dispatch-cloud.mjs", "plan-must-not-steal-live-reclaim"), null);
      assert.equal(JSON.parse(readFileSync(reclaimPath, "utf8")).token, liveRecToken);
    } finally {
      liveRecoverer.kill("SIGKILL");
      await new Promise(resolve => liveRecoverer.once("close", resolve));
      rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  }
});

test("tryRecoverStaleLock claims owner.json exclusively before deleting stalled ownerless lockDir", async t => {
  const { createHash } = await import("node:crypto");
  const { hostname } = await import("node:os");
  const { cloudDispatchJournal } = await import("../cloud-dispatch-journal.mjs");
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  const fakeHome = mkdtempSync(join(tmpdir(), "cdj-stale-claim-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  const issue = { id: "issue-stale-claim", companyId: "company-stale-claim", statusVersion: 1 };
  const key = createHash("sha256").update(JSON.stringify([issue.companyId, issue.id, "execution"])).digest("hex");
  const lockDir = join(fakeHome, ".paperclip", "cloud-dispatch-journal", `${key}.json.lock`);
  try {
    let intercepted = false;
    const first = cloudDispatchJournal(issue, false, {
      orphanGraceMs: 0,
      timeoutMs: 500,
      onAfterMkdir: ({ lockDir: ld }) => {
        if (intercepted) return;
        intercepted = true;
        // Simulate a concurrent recoverer winning stale recovery after mkdirSync but before owner.json.
        const past = new Date(Date.now() - 10_000);
        utimesSync(ld, past, past);
        const contender = cloudDispatchJournal(issue, false, { orphanGraceMs: 1000, timeoutMs: 500 });
        const rel = contender.reserve("dispatch-cloud.mjs", "plan-recoverer-won");
        assert.equal(typeof rel, "function");
        const wonHash = createHash("sha256").update("plan-recoverer-won").digest("hex");
        assert.equal(contender.read()?.planHash, wonHash);
        assert.equal(rel(), true);
      },
    });
    // First acquirer aborted/retried cleanly after losing the lock during onAfterMkdir, then succeeded serially.
    const rel2 = first.reserve("dispatch-cloud.mjs", "plan-stalled-retried");
    assert.equal(typeof rel2, "function");
    const retriedHash = createHash("sha256").update("plan-stalled-retried").digest("hex");
    assert.equal(first.read()?.planHash, retriedHash);
    assert.equal(rel2(), true);
    assert.equal(existsSync(lockDir), false);

    // If a recoverer leaves behind a pid:0 reclaimed sentinel in owner.json + .reclaim and exits, next caller recovers it cleanly.
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid: 0,
      hostname: "dead-host",
      token: "dead-sentinel-tok",
      reclaimed: true,
    }) + "\n", { mode: 0o600 });
    writeFileSync(join(lockDir, ".reclaim"), JSON.stringify({
      pid: 0,
      hostname: "dead-host",
      token: "dead-sentinel-tok",
    }) + "\n", { mode: 0o600 });
    const past = new Date(Date.now() - 10_000);
    utimesSync(lockDir, past, past);
    utimesSync(join(lockDir, ".reclaim"), past, past);
    const recovered = cloudDispatchJournal(issue, false, { orphanGraceMs: 50, timeoutMs: 500 });
    const rel3 = recovered.reserve("dispatch-cloud.mjs", "plan-after-dead-sentinel");
    assert.equal(typeof rel3, "function");
    assert.equal(rel3(), true);
    assert.equal(existsSync(lockDir), false);

    // Empty or truncated owner.json left after a crash between openSync("wx") and writeFileSync recovers once orphanGraceMs passes.
    for (const [label, payload] of [["empty", ""], ["truncated", '{"pid":']]) {
      mkdirSync(lockDir, { recursive: true, mode: 0o700 });
      const ownerPath = join(lockDir, "owner.json");
      writeFileSync(ownerPath, payload, { mode: 0o600 });
      utimesSync(lockDir, past, past);
      utimesSync(ownerPath, past, past);
      const orphanJournal = cloudDispatchJournal(issue, false, { orphanGraceMs: 50, timeoutMs: 500 });
      const relOrphan = orphanJournal.reserve("dispatch-cloud.mjs", `plan-after-${label}-owner`);
      assert.equal(typeof relOrphan, "function", label);
      assert.equal(relOrphan(), true, label);
      assert.equal(existsSync(lockDir), false, label);
    }

    // Empty-owner race: if acquirer pauses between openSync("wx") and writeFileSync, and a recoverer writes .reclaim
    // after orphanGraceMs, acquirer's post-write .reclaim check aborts cleanly without entering fn() concurrently.
    let raceIntercepted = false;
    const staleOwnerRace = cloudDispatchJournal(issue, false, {
      orphanGraceMs: 0,
      timeoutMs: 500,
      onAfterOwnerOpen: () => {
        if (raceIntercepted) return;
        raceIntercepted = true;
        const pastTime = new Date(Date.now() - 10_000);
        utimesSync(lockDir, pastTime, pastTime);
        utimesSync(join(lockDir, "owner.json"), pastTime, pastTime);
        const recoverer = cloudDispatchJournal(issue, false, { orphanGraceMs: 0, timeoutMs: 500 });
        const relWin = recoverer.reserve("dispatch-cloud.mjs", "plan-empty-owner-recoverer");
        assert.equal(typeof relWin, "function");
        assert.equal(relWin(), true);
      },
    });
    const relRace = staleOwnerRace.reserve("dispatch-cloud.mjs", "plan-empty-owner-resumed");
    assert.equal(typeof relRace, "function");
    assert.equal(relRace(), true);
    assert.equal(existsSync(lockDir), false);

    // Overlapping-recoverer race: Recoverer A opens .reclaim and pauses before writing its token;
    // Recoverer B removes the stale empty .reclaim, cleans lockDir, and holds a fresh live lock with owner.json;
    // A resumes, writes its detached token, sees reclaim ownership is lost, and never deletes B's live lock.
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid: 999_999,
      hostname: "dead-host",
      token: "dead-orig-tok",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    }) + "\n", { mode: 0o600 });
    utimesSync(lockDir, past, past);
    let reclaimRaceTriggered = false;
    const recovererA = cloudDispatchJournal(issue, false, {
      orphanGraceMs: 0,
      staleLockMs: 0,
      timeoutMs: 120,
      onAfterReclaimOpen: () => {
        if (reclaimRaceTriggered) return;
        reclaimRaceTriggered = true;
        // B unlinks A's empty .reclaim, replaces lockDir, and holds an active live lock (process.pid).
        rmSync(lockDir, { recursive: true, force: true });
        mkdirSync(lockDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          token: "live-successor-b-tok",
          acquiredAt: new Date().toISOString(),
        }) + "\n", { mode: 0o600 });
      },
    });
    // Because B still holds live-successor-b-tok, A times out without deleting B's live lockDir or owner.json.
    assert.equal(recovererA.reserve("dispatch-cloud.mjs", "plan-must-not-steal-b"), null);
    assert.equal(reclaimRaceTriggered, true);
    assert.equal(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")).token, "live-successor-b-tok");
    rmSync(lockDir, { recursive: true, force: true });

    // Monotonic write-once .reclaim.<seq> race: B observes dead .reclaim (seq=0) and selects seq=1, then pauses;
    // A also claims seq=1 (.reclaim.1) with live PID; C sees live .reclaim.1 and backs off;
    // B resumes and loses linkSync(".reclaim.1") with EEXIST without unlinking or vacating A's marker.
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid: 999_999,
      hostname: "dead-host",
      token: "dead-orig-tok-2",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    }) + "\n", { mode: 0o600 });
    writeFileSync(join(lockDir, ".reclaim"), "", { mode: 0o600 });
    utimesSync(lockDir, past, past);
    utimesSync(join(lockDir, ".reclaim"), past, past);
    let monotonicHookRan = false;
    const delayedCleanerB = cloudDispatchJournal(issue, false, {
      orphanGraceMs: 0,
      staleLockMs: 0,
      timeoutMs: 120,
      onBeforeReclaimLink: ({ reclaimFile }) => {
        if (monotonicHookRan) return;
        monotonicHookRan = true;
        // Recoverer A wins .reclaim.1 with live PID, and Contender C sees live .reclaim.1 and stays blocked.
        writeFileSync(reclaimFile, JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          token: "live-seq1-a-tok",
        }) + "\n", { mode: 0o600 });
        const contenderC = cloudDispatchJournal(issue, false, { orphanGraceMs: 0, staleLockMs: 0, timeoutMs: 30 });
        assert.equal(contenderC.reserve("dispatch-cloud.mjs", "plan-contender-c-blocked"), null);
      },
    });
    assert.equal(delayedCleanerB.reserve("dispatch-cloud.mjs", "plan-delayed-b-blocked"), null);
    assert.equal(monotonicHookRan, true);
    assert.equal(JSON.parse(readFileSync(join(lockDir, ".reclaim.1"), "utf8")).token, "live-seq1-a-tok");
    rmSync(lockDir, { recursive: true, force: true });

    // Cross-generation higher .done marker cannot mask an earlier unfinished live .reclaim marker:
    // if delayed gen-0 left .reclaim.1 + .reclaim.1.done while gen-1 has live .reclaim (seq=0),
    // a third reclaimer must see active .reclaim and back off instead of creating .reclaim.2.
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
      pid: 999_999,
      hostname: "dead-host",
      token: "dead-orig-tok-3",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    }) + "\n", { mode: 0o600 });
    writeFileSync(join(lockDir, ".reclaim"), JSON.stringify({
      pid: process.pid,
      hostname: hostname(),
      token: "live-seq0-gen1-tok",
    }) + "\n", { mode: 0o600 });
    writeFileSync(join(lockDir, ".reclaim.1"), JSON.stringify({
      pid: 999_999,
      hostname: "dead-host",
      token: "delayed-gen0-tok",
    }) + "\n", { mode: 0o600 });
    writeFileSync(join(lockDir, ".reclaim.1.done"), "delayed-gen0-tok\n", { mode: 0o600 });
    utimesSync(lockDir, past, past);
    const crossGenCaller = cloudDispatchJournal(issue, false, { orphanGraceMs: 0, staleLockMs: 0, timeoutMs: 80 });
    assert.equal(crossGenCaller.reserve("dispatch-cloud.mjs", "plan-must-not-supersede-seq0"), null);
    assert.equal(existsSync(join(lockDir, ".reclaim.2")), false);
    assert.equal(JSON.parse(readFileSync(join(lockDir, ".reclaim"), "utf8")).token, "live-seq0-gen1-tok");
    rmSync(lockDir, { recursive: true, force: true });

    // Stale acquirer abort-cleanup race: A loses check because .reclaim appeared, then pauses right
    // before abort cleanup; B removes old lockDir and acquires a new live lockDir + owner.json;
    // A resumes its FD-bound abort write without corrupting or unlinking B's successor owner.json.
    let abortCleanupHookRan = false;
    const delayedAcquirerA = cloudDispatchJournal(issue, false, {
      orphanGraceMs: 0,
      staleLockMs: 0,
      timeoutMs: 80,
      onAfterOwnerOpen: () => {
        if (!abortCleanupHookRan) {
          writeFileSync(join(lockDir, ".reclaim"), JSON.stringify({
            pid: process.pid,
            hostname: hostname(),
            token: "live-reclaim-triggers-abort",
          }) + "\n", { mode: 0o600 });
        }
      },
      onBeforeAbortOwnerCleanup: () => {
        if (abortCleanupHookRan) return;
        abortCleanupHookRan = true;
        // Replace lockDir cleanly (trash + new live owner.json) before A's abort FD write runs.
        const trashDir = `${lockDir}.replaced.${Date.now()}`;
        renameSync(lockDir, trashDir);
        rmSync(trashDir, { recursive: true, force: true });
        mkdirSync(lockDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(lockDir, "owner.json"), JSON.stringify({
          pid: process.pid,
          hostname: hostname(),
          token: "live-successor-after-abort",
          acquiredAt: new Date().toISOString(),
        }) + "\n", { mode: 0o600 });
      },
    });
    assert.equal(delayedAcquirerA.reserve("dispatch-cloud.mjs", "plan-must-not-unlink-successor-owner"), null);
    assert.equal(abortCleanupHookRan, true);
    assert.equal(JSON.parse(readFileSync(join(lockDir, "owner.json"), "utf8")).token, "live-successor-after-abort");
    rmSync(lockDir, { recursive: true, force: true });
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  }
});

test("same-mention retry keeps planId across statusVersion bumps, expires after STALE_RESERVATION_MS, and settles fast terminal failures", { skip: process.platform === "win32", timeout: 45_000 }, async t => {
  // 1) StatusVersion bump with identical PAPERCLIP_WAKE_COMMENT_ID keeps the same mention planId and reconciles once.
  const f = await fixture(t);
  const runVer = "run_" + "3".repeat(32);
  let acceptV, releaseV;
  const acceptedV = new Promise(resolve => { acceptV = resolve; });
  const gateV = new Promise(resolve => { releaseV = resolve; });
  writeFileSync(join(f.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(runVer)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  f.send = async () => { acceptV(); await gateV; return { ok: false, status: "running", run_id: runVer }; };
  const crashedV = f.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "same-wc-id" });
  await acceptedV;
  await new Promise(resolve => setTimeout(resolve, 400));
  crashedV.child.kill("SIGKILL");
  releaseV();
  await crashedV.result;

  // Age past 20 min with unknown status (including exitCode 0 correlated unknown receipt):
  // same-mention retry MUST expire and release journal instead of staying parked forever.
  f.issue.statusVersion += 5;
  ageReservation(f, 25);
  f.status = () => ({ exitCode: 0, ok: false, status: "unknown", run_id: runVer });
  const expiredSame = await f.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "same-wc-id" }).result;
  assert.equal(expiredSame.code, 1);
  assert.equal(f.cloud.filter(c => c.kind === "submit").length, 1);
  assert.ok(f.comments.some(c => c.body.includes(`Cloud run ${runVer}`) && c.body.includes("timed out without a verified result")));
  assert.deepEqual(readdirSync(f.journal).filter(name => !name.startsWith(".")), []);

  // 2) Fast (<250ms) terminal failure writes receiptFile then exits with terminal stdout before watcher fires:
  //    runId must still be recovered before cleanup, temp dir cleaned up before exit, and mention reservation settled cleanly.
  const fFast = await fixture(t);
  const fastRun = "run_" + "4".repeat(32);
  const tmpSpy = join(fFast.cwd, "fast-tmp");
  mkdirSync(tmpSpy, { recursive: true });
  writeFileSync(join(fFast.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(fastRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  fFast.send = () => ({ exitCode: 1, ok: false, status: "failed" });
  const fastRes = await fFast.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "fast-fail-wc", TMPDIR: tmpSpy }).result;
  assert.equal(fastRes.code, 1);
  assert.ok(fFast.comments.some(c => c.body.includes(`Cloud run ${fastRun} returned a diagnostic receipt`) && c.body.includes("ended with status failed")));
  assert.deepEqual(readdirSync(fFast.journal).filter(name => !name.startsWith(".")), []);
  assert.deepEqual(readdirSync(tmpSpy), []);

  // 3) Version bump between accepted run and completed status retry still collects completed run without resubmitting.
  const fVer = await fixture(t);
  const verRun = "run_" + "5".repeat(32);
  let accept2, release2;
  const accepted2 = new Promise(resolve => { accept2 = resolve; });
  const gate2 = new Promise(resolve => { release2 = resolve; });
  writeFileSync(join(fVer.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(verRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  fVer.send = async () => { accept2(); await gate2; return { ok: false, status: "running", run_id: verRun }; };
  const crashedVer = fVer.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "ver-wc-id" });
  await accepted2;
  await new Promise(resolve => setTimeout(resolve, 400));
  crashedVer.child.kill("SIGKILL");
  release2();
  await crashedVer.result;
  fVer.issue.statusVersion += 3;
  fVer.status = () => ({ ok: true, status: "completed", run_id: verRun, reply: "Reconciled after version bump" });
  const collectedVer = await fVer.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "ver-wc-id" }).result;
  assert.equal(collectedVer.code, 0, collectedVer.stderr);
  assert.equal(fVer.cloud.filter(c => c.kind === "submit").length, 1);
  assert.ok(fVer.comments.some(c => c.body.includes("Reconciled after version bump")));

  // 4) Expired journal-backed mention with missing dispatch script still expires and releases journal instead of parking forever.
  fVer.issue.statusVersion += 1;
  let acceptM, releaseM;
  const acceptedM = new Promise(resolve => { acceptM = resolve; });
  const gateM = new Promise(resolve => { releaseM = resolve; });
  const missingRun = "run_" + "6".repeat(32);
  writeFileSync(join(fVer.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(missingRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
  fVer.send = async () => { acceptM(); await gateM; return { ok: false, status: "running", run_id: missingRun }; };
  const crashedMissing = fVer.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "missing-script-wc" });
  await acceptedM;
  await new Promise(resolve => setTimeout(resolve, 400));
  crashedMissing.child.kill("SIGKILL");
  releaseM();
  await crashedMissing.result;
  rmSync(join(fVer.cwd, runner), { force: true });
  ageReservation(fVer, 25);
  const expiredMissing = await fVer.start("issue_comment_mentioned", { PAPERCLIP_WAKE_COMMENT_ID: "missing-script-wc" }).result;
  assert.equal(expiredMissing.code, 1);
  assert.ok(fVer.comments.some(c => c.body.includes(`Cloud run ${missingRun}`) && c.body.includes("timed out without a verified result")));
  assert.deepEqual(readdirSync(fVer.journal).filter(name => !name.startsWith(".")), []);

  // 5) Recovered assignment run whose -Status returns failed/cancelled settles immediately as diagnostic and releases journal.
  for (const termStatus of ["failed", "cancelled"]) {
    const fTerm = await fixture(t);
    const termRun = "run_" + (termStatus === "failed" ? "7" : "8").repeat(32);
    let acceptT, releaseT;
    const acceptedT = new Promise(resolve => { acceptT = resolve; });
    const gateT = new Promise(resolve => { releaseT = resolve; });
    writeFileSync(join(fTerm.cwd, runner), `#!${process.execPath}
const fs = require("node:fs");
(async () => {
  const args = process.argv.slice(2);
  const kind = args.includes("-Health") ? "health" : args.includes("-Status") ? "status" : "submit";
  const plan = args[args.indexOf("-PlanId") + 1];
  const rfileIdx = args.indexOf("-ReceiptFile");
  const rfile = rfileIdx >= 0 ? args[rfileIdx + 1] : null;
  if (kind === "submit" && rfile) {
    fs.writeFileSync(rfile, JSON.stringify({ ok: false, status: "running", run_id: ${JSON.stringify(termRun)} }));
  }
  const res = await fetch(process.env.PAPERCLIP_API_URL + "/fixture/" + kind, {
    method: "POST", body: JSON.stringify({ plan, statusRunId: args[args.indexOf("-Status") + 1] || null })
  });
  const reply = await res.json();
  process.stdout.write(reply.output || JSON.stringify(reply));
  process.exitCode = reply.exitCode || 0;
})().catch(() => { process.exitCode = 1; });
`, { mode: 0o700 });
    fTerm.send = async () => { acceptT(); await gateT; return { ok: false, status: "running", run_id: termRun }; };
    const crashedAssign = fTerm.start("issue_assigned");
    await acceptedT;
    await new Promise(resolve => setTimeout(resolve, 400));
    crashedAssign.child.kill("SIGKILL");
    releaseT();
    await crashedAssign.result;
    fTerm.status = () => ({ exitCode: 1, ok: false, status: termStatus, run_id: termRun });
    const settledAssign = await fTerm.start("issue_assigned").result;
    assert.equal(settledAssign.code, 1);
    assert.equal(fTerm.writes.at(-1)?.body?.status, "blocked");
    assert.match(String(fTerm.writes.at(-1)?.body?.comment || ""), new RegExp(`Cloud run ${termRun} returned a diagnostic receipt`));
    assert.doesNotMatch(String(fTerm.writes.at(-1)?.body?.comment || ""), /\[hermes-cloud-dispatch\]/);
    assert.deepEqual(readdirSync(fTerm.journal).filter(name => !name.startsWith(".")), []);
  }

  // 6) Running assignment whose retry polling loop gets exitCode 1 + correlated failed/cancelled status settles cleanly.
  const fPollTerm = await fixture(t);
  const pollTermRun = "run_" + "9".repeat(32);
  fPollTerm.send = ({ plan }) => ({ exitCode: 1, ok: false, status: "running", run_id: pollTermRun, plan_id: plan });
  fPollTerm.status = () => ({ exitCode: 1, ok: false, status: "failed", run_id: pollTermRun });
  const pollSettled = await fPollTerm.start("issue_assigned").result;
  assert.equal(pollSettled.code, 1);
  assert.equal(fPollTerm.writes.at(-1)?.body?.status, "blocked");
  assert.match(String(fPollTerm.writes.at(-1)?.body?.comment || ""), new RegExp(`Cloud run ${pollTermRun} returned a diagnostic receipt`));
  assert.doesNotMatch(String(fPollTerm.writes.at(-1)?.body?.comment || ""), /\[hermes-cloud-dispatch\]/);
  assert.deepEqual(readdirSync(fPollTerm.journal).filter(name => !name.startsWith(".")), []);
});
