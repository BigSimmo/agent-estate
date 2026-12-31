import "./tests/fixtures/paperclip-filters.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assessPendingProgress,
  buildFollowUpArgs,
  classifyRewait,
  clearPendingRun,
  evaluateOpenClawOutput,
  isDefiniteNotSent,
  MISSING_TOKEN_MIN_MS,
  redactGatewayError,
  resolveEarlyStop,
  planEarlyStop,
  isEarlyStop,
  readEarlyStopState,
  DEFAULT_MAX_CONTINUATIONS_PER_ISSUE as PC_CAP,
  planPendingAction,
  PENDING_UNBLOCK_ACTION,
  pendingRunFile,
  readPendingRun,
  rewakeDelaySeconds,
  readSessionChoice,
  sessionSlugFromKey,
  setLongRunMonitor,
  LONG_RUN_MONITOR_NOTES,
  startRewaker,
  writePendingRun,
} from "./run-openclaw.mjs";
import { parseRewakeArgs, rewakeOnce, shouldRewake } from "./openclaw-rewake.mjs";

const answer = "The report is available in the requested folder.";

test("a successful plain OpenClaw answer completes the issue without a completion marker", () => {
  const evaluated = evaluateOpenClawOutput({ exitCode: 0, stdout: answer });
  assert.equal(evaluated.disposition, "done");
  assert.match(evaluated.summary, /Completed/);
  assert.ok(evaluated.summary.includes(answer));
});

test("a successful structured OpenClaw answer needs no explicit status", () => {
  const evaluated = evaluateOpenClawOutput({ exitCode: 0, stdout: JSON.stringify({ ok: true, reply: answer }) });
  assert.equal(evaluated.disposition, "done");
});

test("preserves proof after a long OpenClaw answer for the run helper", () => {
  const proof = "[PROOF] command=node --test fixture.mjs exit_code=0";
  const reply = `${answer.repeat(100)}\n${proof}`;
  for (const stdout of [reply, JSON.stringify({ ok: true, reply })]) {
    const evaluated = evaluateOpenClawOutput({ exitCode: 0, stdout });
    assert.equal(evaluated.disposition, "done");
    assert.equal(evaluated.summary.split("\n").at(-1), proof);
  }
});

test("plain OpenClaw output keeps empty, pending, clarification, blocked, failed and timed-out replies open", () => {
  for (const [result, expected] of [
    [{ stdout: " " }, undefined],
    [{ stdout: "Pending a reply" }, undefined],
    [{ stdout: "Please clarify which folder to use." }, undefined],
    [{ stdout: "Status: blocked" }, "blocked"],
    [{ stdout: answer, exitCode: 1 }, undefined],
    [{ stdout: answer, timedOut: true }, undefined],
    [{ stdout: JSON.stringify({ ok: true, pending: true, reply: answer }) }, undefined],
    [{ stdout: JSON.stringify({ ok: true, status: "done", reply: '{"status":"waiting"}' }) }, undefined],
  ]) {
    assert.equal(evaluateOpenClawOutput({ exitCode: 0, ...result }).disposition, expected, result.stdout);
  }
});

test("remembers, reads and clears a pending long run per target and task", () => {
  const env = { PAPERCLIP_OPENCLAW_PENDING_DIR: mkdtempSync(path.join(os.tmpdir(), "oc-pending-")) };
  assert.equal(readPendingRun("cloud", "issue-1", env), null);
  writePendingRun("cloud", "issue-1", { token: "abc123", sessionSlug: "josa-1", startedAt: "2026-12-13T00:00:00Z" }, env);
  assert.equal(readPendingRun("cloud", "issue-1", env).token, "abc123");
  assert.equal(readPendingRun("local", "issue-1", env), null);
  clearPendingRun("cloud", "issue-1", env);
  assert.equal(readPendingRun("cloud", "issue-1", env), null);
});

test("a pending run is re-attached until it is older than the limit", () => {
  const now = Date.parse("2026-12-14T00:00:00Z");
  assert.equal(planPendingAction(null, now), "none");
  assert.equal(planPendingAction({ startedAt: "2026-12-13T12:00:00Z" }, now, 48), "rewait");
  assert.equal(planPendingAction({ startedAt: "2026-12-11T00:00:00Z" }, now, 48), "expired");
  assert.equal(planPendingAction({ startedAt: "not a date" }, now, 48), "expired");
});

test("re-attach results distinguish pending, uncertain, reconciliation and final replies", () => {
  const j = (o) => JSON.stringify(o);
  assert.equal(classifyRewait({ exitCode: 1, timedOut: true, stdout: "" }), "retry_later");
  for (const upstreamStatus of [401, 403, 429]) {
    assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, upstreamStatus }) }), "reconcile");
  }
  for (const upstreamStatus of [503, "403", null]) {
    assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, upstreamStatus, error: "HTTP 403" }) }), "retry_later");
  }
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, pending: true }) }), "pending");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, error: "gateway connect failed" }) }), "retry_later");
  assert.equal(classifyRewait({ exitCode: 1, stdout: "" }), "retry_later");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, lost: true }) }), "retry_later");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, lost: true, reason: "gateway_restarted" }) }), "reconcile");
  assert.equal(classifyRewait({ exitCode: 0, stdout: j({ ok: true, reply: " " }) }), "retry_later");
  assert.equal(classifyRewait({ exitCode: 0, stdout: j({ ok: true, reply: "done" }) }), "final");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, gatewayError: true, error: "x" }) }), "reconcile");
});

test("a parked long run starts one detached re-waker with the configured delay", () => {
  const calls = [];
  const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() { calls.at(-1).unref = true; } }; };
  const env = { PAPERCLIP_OPENCLAW_REWAKE_SEC: "120" };
  assert.equal(startRewaker("issue-1", "C:/p/cloud-issue-1.json", { env, spawnImpl }), true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].args[0], /openclaw-rewake\.mjs$/);
  assert.deepEqual(calls[0].args.slice(1), ["--issue", "issue-1", "--after", "120", "--pending-file", "C:/p/cloud-issue-1.json"]);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].unref, true);
  assert.equal(startRewaker("", "x", { env, spawnImpl }), false);
  assert.equal(startRewaker("i", "x", { env: { PAPERCLIP_OPENCLAW_NO_REWAKE: "1" }, spawnImpl }), false);
  assert.equal(rewakeDelaySeconds({}), 600);
  assert.equal(rewakeDelaySeconds({ PAPERCLIP_OPENCLAW_REWAKE_SEC: "5" }), 600);
  assert.equal(rewakeDelaySeconds({ PAPERCLIP_OPENCLAW_REWAKE_SEC: "99999" }), 3600);
  assert.match(PENDING_UNBLOCK_ACTION, /re-attaches automatically/);
  const dir = mkdtempSync(path.join(os.tmpdir(), "oc-pf-"));
  assert.equal(pendingRunFile("cloud", "abc", { PAPERCLIP_OPENCLAW_PENDING_DIR: dir }), path.join(dir, "cloud-abc.json"));
});

test("re-waker retries only its own unchanged backlog revision", async (t) => {
  assert.deepEqual(parseRewakeArgs(["--issue", "i1", "--after", "30", "--pending-file", "f"]), { issue: "i1", after: 30, pendingFile: "f" });
  const agentId = "agent";
  const parked = { id: "i1", assigneeAgentId: agentId, status: "blocked",
    unblockDescriptor: { owner: { agentId }, action: PENDING_UNBLOCK_ACTION } };
  const backlog = { ...parked, status: "backlog", updatedAt: "2026-01-01T00:00:00Z", unblockDescriptor: null };
  for (const changed of [backlog, { ...parked, assigneeAgentId: "other" }, { ...parked, status: "done" },
      { ...parked, unblockDescriptor: { owner: "board", action: PENDING_UNBLOCK_ACTION } }, { ...parked, blockedByIssueIds: ["x"] }])
    assert.equal(shouldRewake(changed, { agentId }).wake, false);
  const dir = mkdtempSync(path.join(os.tmpdir(), "rewake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PAPERCLIP_OPENCLAW_PENDING_DIR: dir };
  const pendingFile = pendingRunFile("cloud", "i1", env);
  writePendingRun("cloud", "i1", { token: "fixture", sessionSlug: "test" }, env);
  async function run(reads, failure, token = "fixture") {
    const writes = [];
    const fetchImpl = async (route, opts) => {
      if (!opts) return { ok: true, body: reads.shift() };
      writes.push(opts.body.status);
      if (writes.length === 2 && failure) return { ok: false, status: failure };
      return { ok: true, body: backlog };
    };
    await rewakeOnce({ issue: "i1", pendingFile, token, agentId, fetchImpl, delayMs: 0 });
    return writes;
  }
  assert.deepEqual(await run([backlog]), []);
  assert.deepEqual(await run([parked], undefined, "superseded"), []);
  assert.deepEqual(await run([parked, backlog]), ["backlog", "todo"]);
  assert.deepEqual(await run([parked, backlog, backlog], 502), ["backlog", "todo", "todo"]);
  assert.deepEqual(await run([parked, backlog], 403), ["backlog", "todo"]);
  assert.deepEqual(await run([parked, { ...backlog, updatedAt: "2026-01-01T00:01:00Z" }]), ["backlog"]);
  assert.deepEqual(await run([parked, backlog, { ...backlog, status: "done" }], 502), ["backlog", "todo"]);
});

test("pending runs remember the follow-on chat used when the task chat was archived", () => {
  assert.equal(sessionSlugFromKey("agent:main:peer-josa-449-r2"), "josa-449-r2");
  assert.equal(sessionSlugFromKey("agent:main:peer-josa-449"), "josa-449");
  assert.equal(sessionSlugFromKey("agent:other:peer-x"), null);
  assert.equal(sessionSlugFromKey(undefined), null);
});

test("the chat recorded on admission is read once and validated", async () => {
  const { writeFileSync, existsSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "oc-sess-"));
  const f = path.join(dir, "s.txt");
  writeFileSync(f, "josa-525-r2\n");
  assert.equal(readSessionChoice(f), "josa-525-r2");
  assert.equal(existsSync(f), false);
  writeFileSync(f, "../../evil");
  assert.equal(readSessionChoice(f), null);
  assert.equal(readSessionChoice(path.join(dir, "missing.txt")), null);
});

test("a long run is parked with a Paperclip monitor that keeps other policy fields", async () => {
  const calls = [];
  const fetchImpl = async (route, opts = {}) => {
    calls.push({ route, ...opts });
    if (!opts.method) return { ok: true, body: { assigneeAgentId: "me", status: "in_progress", executionPolicy: { review: { stage: "x" }, monitor: null } } };
    return { ok: true, body: {} };
  };
  const r = await setLongRunMonitor("iss-1", "still working", 600, { fetchImpl, now: Date.parse("2026-12-14T00:00:00Z"), agentId: "me" });
  assert.equal(r.ok, true);
  assert.equal(r.nextCheckAt, "2026-12-14T00:10:00.000Z");
  const patch = calls[1];
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.includeRunId, true);
  assert.deepEqual(patch.body.executionPolicy.review, { stage: "x" });
  assert.equal(patch.body.executionPolicy.monitor.nextCheckAt, "2026-12-14T00:10:00.000Z");
  assert.equal(patch.body.executionPolicy.monitor.notes, LONG_RUN_MONITOR_NOTES);
  assert.equal(patch.body.executionPolicy.monitor.scheduledBy, "assignee");
  assert.equal(patch.body.comment, "still working");
  assert.equal("status" in patch.body, false);
});

test("a refused monitor reports why so the adapter can fall back", async () => {
  const owned = { assigneeAgentId: "me", status: "in_progress" };
  const fetchImpl = async (_route, opts = {}) => (opts.method ? { ok: false, status: 403 } : { ok: true, body: owned });
  assert.deepEqual(await setLongRunMonitor("iss-1", "", 600, { fetchImpl, agentId: "me" }), { ok: false, reason: "patch_http_403" });
  const unreadable = async () => ({ ok: false, status: 0 });
  assert.deepEqual(await setLongRunMonitor("iss-1", "", 600, { fetchImpl: unreadable }), { ok: false, reason: "read_http_0" });
  assert.deepEqual(await setLongRunMonitor(null, "", 600), { ok: false, reason: "no_issue" });
});

test("the monitor is never set on a task this agent does not own", async () => {
  let patched = false;
  const mk = (body) => async (_route, opts = {}) => {
    if (opts.method) patched = true;
    return { ok: true, body };
  };
  for (const body of [
    { assigneeAgentId: "someone-else", status: "in_progress" },
    { assigneeAgentId: "me", status: "in_review" },
  ]) {
    assert.deepEqual(await setLongRunMonitor("iss-1", "", 600, { fetchImpl: mk(body), agentId: "me" }), { ok: false, reason: "not_owner" });
  }
  assert.deepEqual(await setLongRunMonitor("iss-1", "", 600, { fetchImpl: mk({ assigneeAgentId: "me", status: "in_progress" }), agentId: "" }), { ok: false, reason: "not_owner" });
  assert.equal(patched, false);
});

test("a yielded chat counts as stalled only after its command deadline has passed", () => {
  const t0 = Date.parse("2026-12-14T05:00:00Z");
  const deadline = Math.floor((t0 + 27 * 60 * 1000) / 1000);
  let rec = { token: "t" };
  let r = assessPendingProgress(rec, { lastSig: "aaa", lastYielded: true, yieldDeadline: deadline }, t0);
  assert.equal(r.stalled, false);
  rec = { ...rec, ...r.fields };
  // unchanged but before deadline + grace: keep waiting (short leg settings cannot rush it)
  r = assessPendingProgress(rec, { lastSig: "aaa", lastYielded: true, yieldDeadline: deadline }, t0 + 30 * 60 * 1000);
  assert.equal(r.stalled, false);
  assert.equal(r.fields.unchangedSince, t0);
  // past deadline + grace and still unchanged: stalled
  r = assessPendingProgress(rec, { lastSig: "aaa", lastYielded: true, yieldDeadline: deadline }, t0 + 38 * 60 * 1000);
  assert.equal(r.stalled, true);
  // any change resets the clock
  r = assessPendingProgress(rec, { lastSig: "bbb", lastYielded: true, yieldDeadline: deadline }, t0 + 60 * 60 * 1000);
  assert.equal(r.stalled, false);
  assert.equal(r.fields.unchangedSince, t0 + 60 * 60 * 1000);
});

test("without a stated deadline a quiet chat waits longer than OpenClaw's longest command", () => {
  const t0 = Date.parse("2026-12-14T05:00:00Z");
  const rec = { lastSig: "x", unchangedSince: t0 };
  assert.equal(assessPendingProgress(rec, { lastSig: "x", lastYielded: true }, t0 + 2 * 3600 * 1000).stalled, false);
  assert.equal(assessPendingProgress(rec, { lastSig: "x", lastYielded: false }, t0 + 2 * 3600 * 1000 + 21 * 60 * 1000).stalled, true);
  // no signature (old helper or empty window): never stalled
  assert.equal(assessPendingProgress({ lastSig: null, unchangedSince: 0 }, { pending: true }, t0).stalled, false);
});

// JOSA-1140 (I57): early stops are "incomplete", continue once, then escalate once.
const fakeRuns = {
  exit1: { exitCode: 1, stdout: "", stderr: "gateway closed" },
  timeout: { exitCode: 1, timedOut: true, stdout: "" },
  empty: { exitCode: 0, stdout: "" },
  noReply: { exitCode: 0, stdout: JSON.stringify({ ok: true, reply: " " }) },
  partial: { exitCode: 0, stdout: JSON.stringify({ ok: true, status: "partial", reply: "Working through step 2" }) },
  final: { exitCode: 0, stdout: JSON.stringify({ ok: true, reply: answer }) },
};
const evaluate = (r) => evaluateOpenClawOutput({ ...r, issueIdentifier: "JOSA-1" });
const tmpEnv = () => ({ PAPERCLIP_OPENCLAW_PENDING_DIR: mkdtempSync(path.join(os.tmpdir(), "oc-early-")) });

test("early-stopped runs are incomplete: not done, not failed", () => {
  for (const key of ["exit1", "timeout", "empty", "noReply", "partial"]) {
    const ev = evaluate(fakeRuns[key]);
    assert.equal(ev.outcome, "incomplete", key);
    assert.equal(ev.earlyStop, true, key);
    assert.equal(ev.disposition, undefined, key);
  }
  assert.equal(evaluate(fakeRuns.final).outcome, "done");
  assert.equal(evaluate(fakeRuns.final).earlyStop, false);
});

test("pending, clarification and blocked replies are not early stops", () => {
  assert.equal(isEarlyStop({ exitCode: 0, stdout: JSON.stringify({ ok: true, pending: true, reply: "x" }) }), false);
  assert.equal(isEarlyStop({ exitCode: 0, stdout: "Please clarify which folder to use." }), false);
  assert.equal(evaluate({ exitCode: 0, stdout: "Status: blocked" }).outcome, "blocked");
});

test("an early stop gets exactly one automatic continuation, then completes", async () => {
  const env = tmpEnv();
  let reruns = 0;
  const out = await resolveEarlyStop({
    res: fakeRuns.timeout, evaluate, target: "cloud", issueId: "i-1", env,
    rerun: async () => { reruns += 1; return fakeRuns.final; },
  });
  assert.equal(reruns, 1);
  assert.equal(out.action, "continued");
  assert.equal(out.evaluated.disposition, "done");
  assert.deepEqual(readEarlyStopState("cloud", "i-1", env), { continuations: 0, escalated: false });
});

test("a second early stop escalates once and does not loop", async () => {
  const env = tmpEnv();
  let reruns = 0;
  const rerun = async () => { reruns += 1; return fakeRuns.exit1; };
  const first = await resolveEarlyStop({ res: fakeRuns.empty, evaluate, target: "local", issueId: "i-2", env, rerun });
  assert.equal(reruns, 1);
  assert.equal(first.action, "escalated");
  assert.equal(first.evaluated.disposition, "blocked");
  assert.match(first.evaluated.summary, /stopped early twice/);
  // A later wake that stops early again must not continue or escalate again.
  const again = await resolveEarlyStop({ res: fakeRuns.empty, evaluate, target: "local", issueId: "i-2", env, rerun });
  assert.equal(reruns, 1);
  assert.equal(again.action, "none");
  assert.equal(again.evaluated.disposition, undefined);
});

test("continuation across wakes: stop, continue once, next wake's stop escalates", () => {
  assert.equal(planEarlyStop({ continuations: 0, escalated: false }), "continue");
  assert.equal(planEarlyStop({ continuations: 1, escalated: false }), "escalate");
  assert.equal(planEarlyStop({ continuations: 1, escalated: true }), "none");
  assert.equal(planEarlyStop({ continuations: 0 }, 0), "escalate");
});

test("the continuation cap mirrors the sweeper's DEFAULT_MAX_CONTINUATIONS_PER_ISSUE", async () => {
  const { DEFAULT_MAX_CONTINUATIONS_PER_ISSUE } = await import("../../vm/services/paperclip-sweeper.mjs");
  assert.equal(PC_CAP, DEFAULT_MAX_CONTINUATIONS_PER_ISSUE);
});

test("missing-token waits reconcile after repeated inactive misses and reset when token returns or run is active", () => {
  const t0 = Date.parse("2026-12-27T00:00:00Z");
  let rec = { token: "t" };
  // Active run does not increment missing cycles.
  let r = assessPendingProgress(rec, { pending: true, tokenMissing: true, hasActiveRun: true }, t0);
  assert.equal(r.tokenLost, false);
  assert.equal(r.fields.missingTokenCycles, undefined);
  // First inactive miss records cycle 1.
  r = assessPendingProgress(rec, { pending: true, tokenMissing: true, hasActiveRun: false }, t0);
  assert.equal(r.tokenLost, false);
  assert.equal(r.fields.missingTokenCycles, 1);
  assert.equal(r.fields.missingTokenSince, t0);
  rec = { ...rec, ...r.fields };
  // Too soon on second miss: still waits.
  r = assessPendingProgress(rec, { pending: true, tokenMissing: true, hasActiveRun: false }, t0 + 60_000);
  assert.equal(r.tokenLost, false);
  // Second inactive miss past minimum window triggers reconciliation.
  r = assessPendingProgress(rec, { pending: true, tokenMissing: true, hasActiveRun: false }, t0 + MISSING_TOKEN_MIN_MS);
  assert.equal(r.tokenLost, true);
  assert.equal(r.fields.missingTokenCycles, 2);
  // Token reappearing resets missing cycles.
  r = assessPendingProgress({ ...rec, ...r.fields }, { pending: true, lastSig: "abc" }, t0 + MISSING_TOKEN_MIN_MS + 1000);
  assert.equal(r.tokenLost, false);
  assert.equal(r.fields.missingTokenCycles, 0);
  assert.equal(r.fields.missingTokenSince, null);
});

test("isDefiniteNotSent, redactGatewayError, and buildFollowUpArgs behave safely", () => {
  assert.equal(isDefiniteNotSent({ timedOut: false }, { ok: false, notSent: true }, "tok1"), true);
  assert.equal(isDefiniteNotSent({ timedOut: true }, { ok: false, notSent: true }, "tok1"), false);
  assert.equal(isDefiniteNotSent({ timedOut: false }, { ok: false, notSent: true, pending: true }, "tok1"), false);
  assert.equal(isDefiniteNotSent({ timedOut: false }, { ok: false, notSent: true, gatewayError: true }, "tok1"), false);
  assert.equal(isDefiniteNotSent({ timedOut: false }, { ok: false, notSent: true, runToken: "other" }, "tok1"), false);
  assert.equal(isDefiniteNotSent({ timedOut: false }, { ok: false }, "tok1"), false);

  assert.equal(redactGatewayError("insufficient_balance: add credits"), "insufficient_balance: add credits");
  assert.match(redactGatewayError("bad key sk-1234567890abcdefghijklmnop"), /^\[redacted by safety guard \(/);
  // Secret and PHI crossing the 600-char truncation boundary must be scanned before slicing.
  assert.match(
    redactGatewayError(`err: ${"a".repeat(580)} Patient: Jane Citizen, UMRN 1234567`),
    /^\[redacted by safety guard \(/,
  );
  assert.match(
    redactGatewayError(`err: ${"a".repeat(580)} sk-ant-1234567890abcdefghijklmnop`),
    /^\[redacted by safety guard \(/,
  );
  assert.equal(redactGatewayError("a".repeat(700)).length, 600);
  assert.equal(redactGatewayError("   "), "");

  // Index-based replacement must not touch forwardedArgs even when values collide with prompt/token/session.
  const sendArgs = [
    "-B", "openclaw-dpapi-task.py", "send", "same-token",
    "--from", "paperclip-cloud", "--session", "same-token", "--wait", "780", "--token", "same-token",
    "--extra", "same-token", "--session", "forwarded-session",
  ];
  const fixedEnd = sendArgs.length - 4;
  const contArgs = buildFollowUpArgs(
    sendArgs,
    2,
    { text: "follow-up", usedSlug: "new-slug", waitSeconds: 300, contToken: "new-token" },
    fixedEnd,
  );
  assert.deepEqual(contArgs, [
    "-B", "openclaw-dpapi-task.py", "send", "follow-up",
    "--from", "paperclip-cloud", "--session", "new-slug", "--wait", "300", "--token", "new-token",
    "--extra", "same-token", "--session", "forwarded-session",
  ]);
});
