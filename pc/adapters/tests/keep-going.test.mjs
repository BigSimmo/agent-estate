import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONFIRM_FINISHED_PROMPT, KEEP_GOING_PROMPT, evaluateOpenClawOutput, keepGoingLimit, keepGoingPrompt, pendingRunFile, resolveKeepGoing,
} from "../run-openclaw.mjs";

const proof = "[PROOF] command=check exit_code=0 scope=assignment";
const run = (reply) => ({ exitCode: 0, timedOut: false, stdout: JSON.stringify({ ok: true, reply }) });
const evaluate = (r) => evaluateOpenClawOutput({ ...r, target: "cloud" });
const ask = (reply) => keepGoingPrompt(run(reply), evaluate(run(reply)));
const tmpEnv = () => ({ PAPERCLIP_OPENCLAW_PENDING_DIR: mkdtempSync(path.join(os.tmpdir(), "oc-keep-")) });
const issue = { id: "i-1", kvLabels: { keep_going: "3" } };
const drive = (replies, over = {}) => {
  const sent = [];
  const first = run(replies.shift());
  return resolveKeepGoing({
    res: first, evaluated: evaluate(first), evaluate, target: "cloud", issue, env: tmpEnv(),
    rerun: async (text) => { sent.push(text); const next = replies.shift(); return next === undefined ? null : run(next); }, ...over,
  }).then((out) => ({ ...out, texts: sent }));
};

test("it is off unless the task or worker turns it on, and never for clinical or owner tasks", () => {
  assert.equal(keepGoingLimit({ id: "a" }, {}), 0);
  assert.equal(keepGoingLimit({ id: "a", kvLabels: { keep_going: "2" } }, {}), 2);
  assert.equal(keepGoingLimit({ id: "a", kvLabels: { keep_going: "99" } }, {}), 3);
  assert.equal(keepGoingLimit({ id: "a" }, { PAPERCLIP_OPENCLAW_KEEP_GOING: "1" }), 1);
  assert.equal(keepGoingLimit({ id: "a", kvLabels: { keep_going: "0" } }, { PAPERCLIP_OPENCLAW_KEEP_GOING: "3" }), 0);
  assert.equal(keepGoingLimit({ id: "a", kvLabels: { keep_going: "yes" } }, {}), 0);
  assert.equal(keepGoingLimit({ id: "a", kvLabels: { keep_going: "3", lane: "clinical" } }, {}), 0);
  assert.equal(keepGoingLimit({ id: "a", kvLabels: { keep_going: "3", owner_only: "true" } }, {}), 0);
});

test("an ordinary block is sent back to troubleshoot", () => {
  for (const reply of ["Status: blocked\nThe download timed out.\nBlocker: fault", "Status: blocked\nThe file report.csv is missing.\nBlocker: fault", "The build failed.\nBlocker: fault"])
    assert.equal(ask(reply), KEEP_GOING_PROMPT, reply);
});

test("a finished job that mentions a problem is only asked to confirm", () => {
  assert.equal(ask(`Status: done\nThe first download timed out, so I used the mirror.\n${proof}`), CONFIRM_FINISHED_PROMPT);
});

test("stops that must stand, questions and finished jobs are never sent back", () => {
  for (const reply of [
    "Status: blocked\nESTOP is on.", "Status: blocked\nThe patient filter stopped this.", "Status: blocked\nAccess was denied.",
    "Status: blocked\nThis needs Josh's approval.", "Status: blocked\nI won't do this; policy forbids it.",
    "Status: blocked\nThe safety guard refused the command.", "Status: blocked\nThe vault sign-in failed.",
    "Status: blocked\nThe plan is at its usage limit.", "Status: blocked\nBranch protection stopped the push.",
    "Status: blocked\nThe message may have already been sent.", "Status: blocked\nWhich folder should I use?",
    `Status: done\nAll finished.\n${proof}`,
  ]) assert.equal(ask(reply), null, reply);
  for (const over of [{ exitCode: 1 }, { timedOut: true }, { stdout: JSON.stringify({ ok: false, status: "blocked", reply: "The build failed." }) }]) {
    const res = { ...run("The build failed."), ...over };
    assert.equal(keepGoingPrompt(res, evaluate(res)), null);
  }
});

test("beside an ordinary fault, a refusal, control, limit, decision or possible write still stands", () => {
  for (const why of [
    "Insufficient permissions to save it.", "EACCES", "The account lacks privileges.", "Not signed in.", "No API key.", "I won't do this.",
    "I can't help with that request.", "Nobody has authorised this.", "It needs sign-off.", "That is outside my authority.", "Waiting for a decision.",
    "emergency-stop is on.", "The kill switch is on.", "The pre-push hook rejected it.", "The sandbox blocked it.", "The firewall stopped it.",
    "It has the hold label.", "It uses real patients.", "A clinician must decide.", "Monthly limit reached.",
    "Administrator rights are required.", "The host is not in the allowlist.", "I was told to stop here.", "The file was flagged as malware.",
    "The only way round is to turn off the check.", "Timed out waiting for a human.", "Too many requests.",
    "The update timed out and I can't tell if it went through.", "The record could have been created twice.", "The refund timed out.",
    "The API returned 502 after I created the ticket.", "I don't know whether the email went.", "POST /messages did not answer.", "The upload may be partial.", "The row was half written.",
  ]) assert.equal(ask(`Status: blocked\nThe download timed out. ${why}\nBlocker: fault`), null, why);
});

test("a stop it does not recognise stands", () => {
  for (const reply of ["Status: blocked\nThis is not something for me.", "Status: blocked\nCould not continue.\nBlocker: fault",
    "Status: blocked\nThe build failed.", "Status: blocked\nThe build failed.\nBlocker: other", "Status: blocked\nThe build failed.\nBlocker: fault\nBlocker: other",
    "Status: blocked\nIt timed out.\nBlocker: fault", "Status: blocked\nThe API returned 502.\nBlocker: fault"]) assert.equal(ask(reply), null, reply);
});

test("an earlier problem stays on the record", async () => {
  const out = await drive(["Status: done\nThe tests failed.", "Status: done\nThe report is ready."]);
  assert.match(out.evaluated.summary, /> The tests failed\./);
  const fault = (what) => `Status: blocked\n${what}\nBlocker: fault`;
  const all = await drive([fault("Build failed ALPHA."), fault("Tests failed BETA."), fault("Install failed GAMMA."), `Status: done\nReady.\n${proof}`]);
  for (const word of ["ALPHA", "BETA", "GAMMA"]) assert.match(all.evaluated.summary, new RegExp(word));
});

test("it stops as soon as the job finishes", async () => {
  const out = await drive(["Status: blocked\nThe download timed out.\nBlocker: fault", `Status: done\nUsed the mirror.\n${proof}`]);
  assert.equal(out.sent, 1);
  assert.equal(out.evaluated.disposition, "done");
  assert.match(out.evaluated.summary, /Asked to keep going 1 time/);
});

test("it stops at the limit, on a repeated answer, on a real stop and when time runs out", async () => {
  const limit = await drive(["Status: blocked\nDownload A: the download timed out.\nBlocker: fault", "Status: blocked\nDownload B: the download timed out.\nBlocker: fault", "Status: blocked\nDownload C: the download timed out.\nBlocker: fault", "Status: blocked\nDownload D: the download timed out.\nBlocker: fault", "never"]);
  assert.equal(limit.sent, 3);
  assert.equal(limit.evaluated.disposition, "blocked");
  assert.equal((await drive(["Status: blocked\nDownload A: the download timed out.\nBlocker: fault", "Status: blocked\nDownload A: the download timed out.\nBlocker: fault", "never"])).sent, 1);
  assert.equal((await drive(["Status: blocked\nDownload A: the download timed out.\nBlocker: fault", "Status: blocked\nThe guard refused.", "never"])).sent, 1);
  const noTime = await drive(["Status: blocked\nDownload A: the download timed out.\nBlocker: fault"]);
  assert.equal(noTime.sent, 0);
  assert.equal(noTime.evaluated.disposition, "blocked");
});

test("the count holds across wakes, and a damaged count means no more tries", async () => {
  const env = tmpEnv();
  const replies = () => ["Status: blocked\nDownload A: the download timed out.\nBlocker: fault", "Status: blocked\nDownload B: the download timed out.\nBlocker: fault", "Status: blocked\nDownload C: the download timed out.\nBlocker: fault", "Status: blocked\nDownload D: the download timed out.\nBlocker: fault"];
  assert.equal((await drive(replies(), { env })).sent, 3);
  assert.equal((await drive(replies(), { env })).sent, 0);
  const bad = tmpEnv();
  writeFileSync(pendingRunFile("cloud", "i-1", bad).replace(/\.json$/, ".keepgoing.json"), "{");
  assert.equal((await drive(replies(), { env: bad })).sent, 0);
});
