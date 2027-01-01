import { FILTER_SAMPLES, setPaperclipFilters } from "./fixtures/paperclip-filters.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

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
  state.start = (reason = "issue_assigned") => {
    const child = spawn(process.execPath, [...(state.windows ? ["--import", windowsAdapter] : []), wrapper], { cwd, env: {
      JOSH_FILTER_SWITCHES_PATH: process.env.JOSH_FILTER_SWITCHES_PATH,
      PATH: `${cwd}${delimiter}/usr/bin${delimiter}/bin`, HOME: cwd, LOCALAPPDATA: cwd, TMPDIR: cwd,
      PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_API_KEY: "synthetic-key",
      // Linux route (JOSA-560): node runs the dispatch script directly, so point it at the same fixture runner.
      PAPERCLIP_DISPATCH_CLOUD_SCRIPT: join(cwd, runner), PAPERCLIP_BRIDGE_TELEMETRY_LOG: join(cwd, telemetry),
      PAPERCLIP_TASK_ID: issue.id, PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_AGENT_ID: issue.assigneeAgentId,
      PAPERCLIP_RUN_ID: issue.executionRunId, PAPERCLIP_WAKE_REASON: reason, PAPERCLIP_SKIP_APPROVAL_NOTIFY: "1", ...state.env,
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
    assert.deepEqual(Object.keys(metadata).sort(), ["issueVersion", "planHash", "reservedAt", "role", "transport"]);
    assert.equal(metadata.role, "execution");
    assert.equal(metadata.transport, kind === "submit" ? "api" : "inbox");
    assert.equal(metadata.issueVersion, 9);
    assert.match(metadata.planHash, /^[0-9a-f]{64}$/);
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

test("with the Paperclip switches off, nothing private goes to Hermes Cloud", { skip: process.platform === "win32" }, async t => {
  t.after(() => setPaperclipFilters({ secret: true, privacy: true }));
  setPaperclipFilters({ secret: false, privacy: false });
  const { waitingNote } = await import("../run-hermes-cloud.mjs");
  for (const [, sample] of FILTER_SAMPLES) assert.match(waitingNote({ command: `echo ${sample}` }, "TEST-1"), /command redacted by the secret/);
  await Promise.all(FILTER_SAMPLES.map(async ([, sample]) => {
    const f = await fixture(t);
    f.issue.description = sample;
    assert.match((await f.start().result).stderr, /Blocked dispatch due to sensitive marker/);
    assert.equal(f.cloud.filter(({ kind }) => kind !== "health" && kind !== "status").length, 0);
  }));
});

for (const [label, usage, code, parked] of [["nothing was done", { output_tokens: 0 }, 1, true], ["it stopped part way", { output_tokens: 90 }, 0, false], ["it can't be told", undefined, 0, false]]) {
  test(`usage ran out on Hermes Cloud and ${label}`, { timeout: 45_000, skip: process.platform === "win32" }, async t => {
    const f = await fixture(t);
    const refused = plan => ({ ok: false, status: "failed", run_id: cloudRun, plan_id: plan, usage, exitCode: 1,
      reply: "The model is rate limited after 3 attempts. To avoid this in future, add a backup provider.\n\nProvider said: HTTP 429: ChatGPT plan sharing limit reached. Manage usage at https://chatgpt.com/#settings/Usage" });
    let plan;
    f.send = args => { plan = args.plan; return refused(plan); };
    f.status = () => ({ ...refused(plan), exitCode: 0 });
    const result = await f.start().result;
    assert.equal(result.code, code, result.stderr);
    const written = JSON.stringify(f.writes);
    assert.match(written, parked ? /\[hermes-cloud\] Run exited 1:\\n+Usage limit reached\./ : /ran out of usage part way through/);
    assert.equal(/Hermes Cloud has run out of usage\. This restarts by itself/.test(written), parked);
    assert.doesNotMatch(written, /pending reconciliation|did not return a verified result/);
    // The next wake may send the work again, because the refused run has ended.
    f.send = args => ({ ok: true, status: "completed", run_id: "run_" + "b".repeat(32), plan_id: args.plan, reply: "Synthetic diagnostic" });
    f.issue.statusVersion += 1; f.issue.executionRunId = "wake-2";
    await f.start().result;
    assert.equal(f.cloud.filter(({ kind }) => kind === "submit").length, 2);
  });
}
