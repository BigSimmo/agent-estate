import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { keepHermesGoing } from "../run-hermes-local.mjs";

const RUN = "31ac41ce-f6d4-4533-aa82-169fb93a90df";
const issue = { id: "job-1", companyId: "co", status: "in_progress", assigneeAgentId: "me", statusVersion: 4, checkoutRunId: RUN, executionRunId: RUN };
const FAULT = "Status: blocked\nThe download failed.\nBlocker: fault";
const DONE = "Status: done\nUsed the mirror.";
const run = (stdout) => ({ exitCode: 0, timedOut: false, stdout });

const drive = async (replies, { on = { PAPERCLIP_HERMES_KEEP_GOING: "3" }, now = issue, read = { ok: true }, wakeReason, frozen = false, minutesUsed = 0 } = {}) => {
  const sent = [];
  const [first, ...rest] = replies;
  const out = await keepHermesGoing({
    res: run(first), brief: { issue, wakeReason, runStartedAtMs: Date.now() - minutesUsed * 60_000 }, task: "Read two files.",
    env: { PAPERCLIP_OPENCLAW_PENDING_DIR: mkdtempSync(path.join(os.tmpdir(), "hermes-keep-")), ...on },
    frozen: () => frozen, readIssue: async () => ({ ...read, body: now }),
    send: async (text, timeoutMs) => { sent.push({ text, timeoutMs }); return typeof rest[0] === "string" ? run(rest.shift()) : rest.shift(); },
  });
  return { ...out, sent };
};

Object.assign(process.env, { PAPERCLIP_AGENT_ID: "me", PAPERCLIP_COMPANY_ID: "co", PAPERCLIP_RUN_ID: RUN });

test("off by default, and OpenClaw's switch does not turn it on", async () => {
  for (const on of [{}, { PAPERCLIP_OPENCLAW_KEEP_GOING: "3" }]) {
    const out = await drive([FAULT, DONE], { on });
    assert.equal(out.sent.length, 0);
    assert.equal(out.note, "");
    assert.equal(out.res.stdout, FAULT);
  }
});

test("a plain fault goes back with the task and last reply, and the first problem stays in the report", async () => {
  const out = await drive([FAULT, DONE]);
  assert.equal(out.sent.length, 1);
  assert.match(out.sent[0].text, /Read two files\./);
  assert.match(out.sent[0].text, /The download failed/);
  assert.equal(out.res.stdout, DONE);
  assert.match(out.note, /\[hermes-local\] Asked to keep going 1 time/);
  assert.match(out.note, /> The download failed/);
});

test("nothing is sent for a refusal, a stop, a changed or lost task, a mention, private details or too little time", async () => {
  const none = async (name, reply, options) => assert.equal((await drive([reply, DONE], options)).sent.length, 0, name);
  await none("refusal", "Status: blocked\nThe download failed: permission denied.\nBlocker: fault");
  await none("no fault line", "Status: blocked\nThe download failed.");
  await none("emergency stop", FAULT, { frozen: true });
  await none("task changed", FAULT, { now: { ...issue, statusVersion: 5 } });
  await none("another run holds it", FAULT, { now: { ...issue, checkoutRunId: "other" } });
  await none("given to someone else", FAULT, { now: { ...issue, assigneeAgentId: "you" } });
  await none("task unreadable", FAULT, { read: { ok: false } });
  await none("mention", FAULT, { wakeReason: "issue_comment_mentioned" });
  await none("too little time", FAULT, { minutesUsed: 55 });
});

test("a failed follow-up keeps the first answer, and three is the limit", async () => {
  const failed = await drive([FAULT, { exitCode: 1, timedOut: false, stdout: "" }]);
  assert.equal(failed.res.stdout, FAULT);
  assert.match(failed.note, /no confirmed reply/);
  const again = (n) => FAULT.replace("The", `Try ${n}: the`);
  assert.equal((await drive([FAULT, again(1), again(2), again(3), again(4)])).sent.length, 3);
});
