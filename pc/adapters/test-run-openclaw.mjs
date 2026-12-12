import assert from "node:assert/strict";
import test from "node:test";
import { evaluateOpenClawOutput } from "./run-openclaw.mjs";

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
