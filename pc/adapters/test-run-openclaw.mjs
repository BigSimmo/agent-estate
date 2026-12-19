import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyRewait,
  clearPendingRun,
  evaluateOpenClawOutput,
  planPendingAction,
  readPendingRun,
  writePendingRun,
} from "./run-openclaw.mjs";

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

test("explicit STATUS: done and [PROOF] markers prevent false blocked/needs_input on diagnostic body text", () => {
  const diagDone = [
    "Checked PC pressure via node_exec (nodes status was unable to run: permission denied; why? DPAPI lacks operator.admin).",
    "Also checked earlier run where command failed to reach stale cache.",
    "STATUS: done",
    "[PROOF] command=node_exec exit_code=0",
  ].join("\n");
  assert.equal(evaluateOpenClawOutput({ exitCode: 0, stdout: diagDone }).disposition, "done");
  assert.equal(evaluateOpenClawOutput({ exitCode: 0, stdout: JSON.stringify({ ok: true, status: "done", reply: diagDone }) }).disposition, "done");

  const proofOnly = "Nodes failed to authorize; fell back to node_exec.\n[PROOF] command=node_exec exit_code=0";
  assert.equal(evaluateOpenClawOutput({ exitCode: 0, stdout: proofOnly }).disposition, "done");

  const codeQuestion = "Checked script:\n```sh\necho \"why?\"\n```\nAll done.";
  assert.equal(evaluateOpenClawOutput({ exitCode: 0, stdout: codeQuestion }).disposition, "done");

  // Explicit Status: blocked still wins even if [PROOF] is present.
  const explicitBlockedWithProof = "Status: blocked\n[PROOF] command=node_exec exit_code=1";
  assert.equal(evaluateOpenClawOutput({ exitCode: 0, stdout: explicitBlockedWithProof }).disposition, "blocked");
});

test("re-attach results: still running waits, transport trouble retries, lost resends, replies report", () => {
  const j = (o) => JSON.stringify(o);
  assert.equal(classifyRewait({ exitCode: 1, timedOut: true, stdout: "" }), "pending");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, pending: true }) }), "pending");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, error: "gateway connect failed" }) }), "retry_later");
  assert.equal(classifyRewait({ exitCode: 1, stdout: "" }), "retry_later");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, lost: true }) }), "lost");
  assert.equal(classifyRewait({ exitCode: 0, stdout: j({ ok: true, reply: "done" }) }), "final");
  assert.equal(classifyRewait({ exitCode: 1, stdout: j({ ok: false, gatewayError: true, error: "x" }) }), "final");
});
