import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assessPendingProgress,
  classifyRewait,
  clearPendingRun,
  evaluateOpenClawOutput,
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

test("re-waker bounces only a task parked by this flow, and resumes a stranded backlog bounce", async () => {
  assert.deepEqual(parseRewakeArgs(["--issue", "i1", "--after", "30", "--pending-file", "f"]), { issue: "i1", after: 30, pendingFile: "f" });
  const parked = { status: "blocked", unblockDescriptor: { action: PENDING_UNBLOCK_ACTION } };
  assert.equal(shouldRewake(parked).wake, true);
  assert.equal(shouldRewake({ status: "blocked", unblockDescriptor: { action: "Needs Josh's approval" } }).wake, false);
  assert.equal(shouldRewake({ status: "blocked" }).wake, false);
  assert.equal(shouldRewake({ status: "backlog" }).fromBacklog, true);
  assert.equal(shouldRewake({ status: "done" }).wake, false);
  assert.equal(shouldRewake({ status: "in_progress" }).wake, false);
  assert.equal(shouldRewake(parked, { pendingFileExists: false }).wake, false);
  assert.equal(shouldRewake(null).wake, false);

  const run = async (issue, failures = {}) => {
    const seen = [];
    const left = { ...failures };
    const fetchImpl = async (route, opts = {}) => {
      seen.push(opts.method ? `${opts.method} ${opts.body.status}` : "GET");
      if (!opts.method) return { ok: true, status: 200, body: issue };
      const f = left[opts.body.status];
      if (f && f.times > 0) { f.times -= 1; return { ok: false, status: f.status, body: null }; }
      return { ok: true, status: 200, body: {} };
    };
    return { result: await rewakeOnce({ issue: "i1", fetchImpl, delayMs: 0 }), seen };
  };
  let r = await run(parked);
  assert.deepEqual(r.seen, ["GET", "PATCH backlog", "PATCH todo"]);
  assert.equal(r.result.woke, true);
  r = await run({ status: "done" });
  assert.deepEqual(r.seen, ["GET"]);
  r = await run(parked, { todo: { times: 1, status: 502 } });
  assert.deepEqual(r.seen, ["GET", "PATCH backlog", "PATCH todo", "PATCH todo"]);
  assert.equal(r.result.woke, true);
  r = await run(parked, { todo: { times: 9, status: 403 } });
  assert.equal(r.result.reason, "todo_http_403");
  r = await run({ status: "backlog" });
  assert.deepEqual(r.seen, ["GET", "PATCH todo"]);
  assert.equal(r.result.woke, true);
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
