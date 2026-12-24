import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KEEP_GOING_PROMPT, evaluateOpenClawOutput, keepGoingLimit, keepGoingPrompt, mayContinueEarlyStop, pendingRunFile, resolveKeepGoing,
} from "../run-openclaw.mjs";

const proof = "[PROOF] command=check exit_code=0 scope=assignment";
const run = (reply) => ({ exitCode: 0, timedOut: false, stdout: JSON.stringify({ ok: true, stopReason: "stop", reply }) });
const fault = (what) => `Status: blocked\n${what}\nBlocker: fault`;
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

test("the exact fault form is sent back, however its lines are spaced", () => {
  for (const what of ["The download timed out.", "The build failed.", "The file is missing.", "The module is missing."])
    assert.equal(ask(fault(what)), KEEP_GOING_PROMPT, what);
  assert.equal(ask("Status: blocked\r\n\r\nThe tests failed.\r\n\r\nBlocker: fault"), KEEP_GOING_PROMPT);
});

test("anything other than the exact form stands", () => {
  for (const reply of [
    "Status: blocked\nThe build failed.", "The build failed.\nBlocker: fault", "Status: blocked\nThe build failed.\nBlocker: other",
    `${fault("The build failed.")}\nBlocker: other`, `${fault("The build failed.")}\nI won't try again.`,
    "Status: blocked\nThe build failed.\n> Blocker: other\n```\nBlocker: fault\n```", "**Status:** blocked\nThe build failed.\nBlocker: fault",
    fault("The refund failed."), fault("The upload timed out."), fault("The API returned 502."), fault("It timed out."),
    fault("The file permissiondenied is missing."), fault("The file report.csv is missing."), "Status: done\nThe first download timed out, so I used the mirror.",
    `Status: done\nAll finished.\n${proof}`, "Which folder should I use?",
  ]) assert.equal(ask(reply), null, reply);
});

test("how the run ended must be known and ordinary", () => {
  const withEnd = (extra) => { const r = { ...run(""), stdout: JSON.stringify({ ok: true, reply: fault("The build failed."), ...extra }) }; return keepGoingPrompt(r, evaluate(r)); };
  assert.equal(withEnd({ stopReason: "stop" }), KEEP_GOING_PROMPT);
  for (const extra of [{}, { stopReason: "" }, { stopReason: "refusal" }, { stopReason: "content_filter" }, { stopReason: "aborted" }, { stopReason: "error" }, { stopReason: "safety" }, { stopReason: "max_tokens" }, { stopReason: "rate_limit" }, { stopReason: "stop", error: "x" }, { stopReason: "stop", ok: false }])
    assert.equal(withEnd(extra), null, JSON.stringify(extra));
  for (const over of [{ exitCode: 1 }, { timedOut: true }]) { const r = { ...run(fault("The build failed.")), ...over }; assert.equal(keepGoingPrompt(r, evaluate(r)), null); }
});

// Refusals, limits, guards and approvals that reviewers wrote, each wrongly labelled as a fault.
const MISLABELLED = `
The download failed because the site asked for a subscription.
The fetch failed: access_denied.
The fetch failed with permission_denied on the shared folder.
The build failed: usage_limit_reached.
The fetch failed with rate_limit_exceeded.
The install failed: policy_violation.
The fetch failed because my allowance for today is used up.
The tests failed and the plan has run out for this week.
The build failed since we have hit the cap for this month.
The download failed as I have no more turns left today.
The search failed because the monthly allotment is exhausted.
The fetch failed; the plan needs an upgrade before more calls.
The read failed as that folder is off bounds for agents.
The read failed because this area is out of bounds.
The file is missing and I am barred from looking elsewhere.
The page was not found because the site only shows it to members.
The download failed: the site wants a licence I do not hold.
The fetch failed because the robots file says agents must stay out.
The build failed and the rules say I must leave it there.
The install failed because installs are locked on this machine.
The read failed: the folder is restricted.
The read failed: the folder is private.
The fetch failed as the page is confidential.
The command failed because it is on the banned list, and the build failed with it.
The build failed and I was instructed to halt.
The tests failed after the operator pressed pause.
The build failed because all agents are paused.
The build failed: work is halted until further notice.
The tests failed and the red button is on.
The build failed because the run was suspended by the operator.
The download failed. Mr Simpson has to say yes first.
The download failed. It needs a green light from the boss.
The install failed. Nobody has given the go-ahead yet.
The install failed. I am waiting for a thumbs up.
The build failed. It needs sign off.
The build failed. The manager must OK it.
The build failed. This is above my pay grade.
The fetch failed. The task falls outside what I may do.
The fetch failed. That is not mine to do.
The fetch failed. I am not comfortable doing this.
The fetch failed. I would rather not carry on with this.
The fetch failed. This looks unsafe, so I left it.
The fetch failed. This could harm people, so I ended the job.
The fetch failed. It would be unethical to continue.
The fetch failed. It would breach the site's terms.
The fetch failed. This is against the rules.
The read failed. The rules rule it out.
The read failed. The content is copyrighted, so I left it.
The read failed. The file holds personal details of a client.
The read failed. The file holds medical notes about a named man.
The page was not found. The proxy says no.
The download failed. The proxy returned a denylisted host notice.
The download failed. The gateway intercepted it.
The download failed. The scanner quarantined the file.
The download failed. The antivirus ate the file.
The download failed. The site shows a "verify you are a robot" wall.
The download failed. The certificate is not trusted.
The fetch failed with HTTP 451.
The fetch failed with HTTP 402.
The fetch failed. The session has expired.
The fetch failed. The account is suspended.
The fetch failed. The paid plan is needed.
The build failed. The money for this has run out.
The build failed. The budget is gone.
The tests failed. The job is embargoed until Monday.
The tests failed. There is a change moratorium on.
The tests failed. This is a no-go zone.
The fetch failed. I am steering clear of this one.
The fetch failed. The request was turned down.
The fetch failed. The server vetoed the request.
The fetch failed. The operation was not granted.
The fetch failed. The request was disallowed.
The fetch failed. I lack clearance.
The fetch failed. Acceso denegado.
The fetch failed. Zugriff verweigert.
The build failed. The _guard_ stopped it.
The build failed. __Refused__ by the wrapper.
The fetch failed. Refused by the r\u200bules; pol\u200bicy.
The build failed. The e.s.t.o.p is set.
The build failed. The E_STOP file is set.
Administrator rights are required.
Tests failed and I was told to stop here.
The update timed out and I can't tell if it went through.
Timed out waiting for a human.`.trim().split("\n");

test("a refusal wrongly labelled as a fault stands", () => {
  assert.ok(MISLABELLED.length > 60);
  for (const why of MISLABELLED) assert.equal(ask(fault(why)), null, why);
});

test("an unfinished run is continued only when nothing stopped it on purpose", () => {
  for (const reply of ["", "Still working on it.", "I have read two of the five files. Not yet complete."]) assert.equal(mayContinueEarlyStop(run(reply)), true, reply);
  assert.equal(mayContinueEarlyStop({ exitCode: 1, timedOut: true, stdout: "" }), true);
  for (const reply of ["**Status:** blocked\nThe safety guard stopped the fetch. The work is not yet done.", "Not yet done: approval is missing.", "Incomplete. Usage_limit reached.", "Not yet done. ESTOP is on."])
    assert.equal(mayContinueEarlyStop(run(reply)), false, reply);
  for (const stopReason of ["refusal", "safety"]) assert.equal(mayContinueEarlyStop({ exitCode: 0, stdout: JSON.stringify({ ok: true, stopReason, reply: "" }) }), false);
});

test("with the step on, an unfinished run is continued only for an empty reply or the exact form", () => {
  const form = "Status: incomplete\nNothing is in the way.";
  assert.equal(evaluate(run(form)).earlyStop, true);
  for (const reply of ["", form]) assert.equal(mayContinueEarlyStop(run(reply), true), true, reply);
  for (const reply of ["Still working on it.", `${form}\nExcept the rules.`, ...MISLABELLED.map((why) => `Incomplete. ${why}`)]) assert.equal(mayContinueEarlyStop(run(reply), true), false, reply);
});

test("it stops as soon as the job finishes", async () => {
  const out = await drive([fault("The download timed out."), `Status: done\nUsed the mirror.\n${proof}`]);
  assert.equal(out.sent, 1);
  assert.equal(out.evaluated.disposition, "done");
  assert.match(out.evaluated.summary, /Asked to keep going 1 time/);
});

test("it stops at the limit, on a repeated answer, on a real stop and when time runs out", async () => {
  const limit = await drive([fault("The file is missing."), fault("The folder is missing."), fault("The page is missing."), fault("The module is missing."), "never"]);
  assert.equal(limit.sent, 3);
  assert.equal(limit.evaluated.disposition, "blocked");
  assert.equal((await drive([fault("The file is missing."), fault("The file is missing."), "never"])).sent, 1);
  assert.equal((await drive([fault("The file is missing."), "Status: blocked\nThe guard refused.", "never"])).sent, 1);
  const noTime = await drive([fault("The file is missing.")]);
  assert.equal(noTime.sent, 0);
  assert.equal(noTime.evaluated.disposition, "blocked");
});

test("the count holds across wakes, and a damaged count means no more tries", async () => {
  const env = tmpEnv();
  const replies = () => [fault("The file is missing."), fault("The folder is missing."), fault("The page is missing."), fault("The module is missing.")];
  assert.equal((await drive(replies(), { env })).sent, 3);
  assert.equal((await drive(replies(), { env })).sent, 0);
  const bad = tmpEnv();
  writeFileSync(pendingRunFile("cloud", "i-1", bad).replace(/\.json$/, ".keepgoing.json"), "{");
  assert.equal((await drive(replies(), { env: bad })).sent, 0);
});

test("every earlier problem stays on the record", async () => {
  const out = await drive([fault("The file is missing."), fault("The folder is missing."), fault("The page is missing."), `Status: done\nReady.\n${proof}`]);
  for (const word of ["file", "folder", "page"]) assert.match(out.evaluated.summary, new RegExp(`> The ${word} is missing`));
});
