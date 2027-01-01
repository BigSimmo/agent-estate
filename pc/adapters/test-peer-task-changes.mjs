import test from "node:test";
import assert from "node:assert/strict";
import { applyTaskChanges, changesProof, MAX_TASK_CHANGES, notAsked, looksPrivate } from "./peer-task-changes.mjs";
import { completionProof } from "./paperclip-run-helper.mjs";

const job = { id: "j1", identifier: "JOSA-1", companyId: "c1", assigneeAgentId: "me", title: "Tidy", description: "Close JOSA-20. Hand JOSA-21 to codex." };
function fake(target = {}, { patchStatus = 200, jobNow = {}, activity = [], interactions = [], approvals = [] } = {}) {
  const writes = [];
  const task = { id: "t20", identifier: "JOSA-20", companyId: "c1", status: "backlog", priority: "medium", assigneeAgentId: "a1", ...target };
  const fetchImpl = async (route, { method = "GET", body } = {}) => {
    if (route === "/issues/j1") return { ok: true, status: 200, body: { ...job, status: "in_progress", ...jobNow } };
    const woke = route.match(/^\/issues\/j1\/comments\/(.+)$/)?.[1];
    if (woke) {
      const found = [{ id: "c-woke", issueId: "j1", body: "Please close JOSA-20.", authorAgentId: "a9" }, { id: "c-own", issueId: "j1", body: "JOSA-20", derivedAuthorAgentId: "me" }].find((c) => c.id === woke);
      return found ? { ok: true, status: 200, body: found } : { ok: false, status: 404 };
    }
    if (route.endsWith("/interactions")) return { ok: Array.isArray(interactions), status: interactions ? 200 : 500, body: interactions };
    if (route.endsWith("/approvals")) return { ok: Boolean(approvals), status: approvals ? 200 : 404, body: approvals };
    if (route.endsWith("/activity")) return { ok: Array.isArray(activity), status: 200, body: activity };
    if (route.endsWith("/agents")) return { ok: true, status: 200, body: [{ id: "a2", name: "codex" }] };
    if (method === "PATCH") {
      writes.push({ route, body });
      if (patchStatus !== 200) return { ok: false, status: patchStatus, body: { message: "This task needs Josh." } };
      Object.assign(task, body);
    }
    return { ok: true, status: 200, body: { ...task } };
  };
  return { fetchImpl, writes };
}
const apply = (reply, f, extra = {}) => applyTaskChanges(reply, { job, fetchImpl: f.fetchImpl, frozen: () => false, env: {}, ...extra });
const CLOSE = 'TASK-CHANGE: JOSA-20 {"status":"done","priority":"low","comment":"EDIT-CHECK-OK"}';

test("makes the change the job asked for, in one write, and confirms it", async () => {
  const f = fake();
  assert.deepEqual(await apply(`${CLOSE}\nDone.\nStatus: done`, f), { lines: ["JOSA-20: changed"], failed: false });
  assert.deepEqual(f.writes, [{ route: "/issues/t20", body: { status: "done", priority: "low", comment: "EDIT-CHECK-OK" } }]);
});

test("hands a task to a named agent", async () => {
  const f = fake();
  await apply('TASK-CHANGE: JOSA-20 {"assignee":"Codex"}', f);
  assert.deepEqual(f.writes[0].body, { assigneeAgentId: "a2" });
});

test("a reply without the line, or quoting it, changes nothing", async () => {
  const f = fake();
  assert.deepEqual(await apply(`> ${CLOSE}\nStatus: done`, f), { lines: [], failed: false });
  assert.equal(f.writes.length, 0);
});

test("writes nothing to a task that is private, clinical, waiting on Josh, in use, not named or its own", async () => {
  for (const target of [{ visibility: "private" }, { kvLabels: { lane: "clinical" } }, { kvLabels: { needs: "josh" } }, { status: "in_progress" },
    { executionRunId: "r1" }, { companyId: "c2" }]) {
    const f = fake(target);
    assert.equal((await apply(CLOSE, f)).failed, true, JSON.stringify(target));
    assert.equal(f.writes.length, 0, JSON.stringify(target));
  }
  assert.equal((await apply(CLOSE, fake({ kvLabels: { keep_going: "true", paused: "false" } }))).failed, false);
  for (const line of [CLOSE.replace("JOSA-20", "JOSA-2"), CLOSE.replace("JOSA-20", "JOSA-1"), 'TASK-CHANGE: JOSA-20 {"kvLabels":"x"}',
    'TASK-CHANGE: JOSA-20 {"status":"in_review"}', "TASK-CHANGE: JOSA-20 {oops}"]) {
    const f = fake();
    assert.equal((await apply(line, f)).failed, true, line);
    assert.equal(f.writes.length, 0, line);
  }
});

test("changes nothing once the job itself was cancelled or given to another agent", async () => {
  for (const jobNow of [{ status: "cancelled" }, { assigneeAgentId: "someone" }]) {
    const f = fake({}, { jobNow });
    assert.match((await apply(CLOSE, f)).lines[0], /no longer this agent's open task/);
    assert.equal(f.writes.length, 0);
  }
});

test("reports Paperclip's refusal and doesn't retry", async () => {
  const f = fake({}, { patchStatus: 403 });
  assert.deepEqual(await apply(CLOSE, f), { lines: ["JOSA-20: refused by Paperclip (403): This task needs Josh."], failed: true });
  assert.equal(f.writes.length, 1);
});

test("stops for the emergency stop, the off switch and too many tasks", async () => {
  const f = fake();
  assert.equal((await apply(CLOSE, f, { frozen: () => true })).failed, true);
  assert.equal((await apply(CLOSE, f, { env: { PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: "off" } })).failed, true);
  assert.equal(f.writes.length, 0);
  const many = Array.from({ length: MAX_TASK_CHANGES + 1 }, (_, i) => CLOSE.replace("JOSA-20", `JOSA-${30 + i}`)).join("\n");
  assert.match((await apply(many, f)).lines.at(-1), /at most 5/);
});

test("the comment that woke the run can name the task; another comment, or the agent's own, can't", async () => {
  const plain = { ...job, description: "Tidy up." };
  for (const [id, made] of [["c-woke", true], ["c-own", false], ["c-other", false], ["", false]]) {
    const f = fake();
    const out = await apply(CLOSE, f, { job: plain, env: { PAPERCLIP_WAKE_COMMENT_ID: id } });
    assert.equal(out.failed, !made, id);
    assert.equal(f.writes.length, made ? 1 : 0, id);
  }
});

test("a job that was only the changes is proved by the adapter, and only when every one was read back", async () => {
  const reply = `${CLOSE}\nCHANGES-ARE-THE-JOB\nStatus: done`;
  const made = await apply(reply, fake());
  const proof = changesProof(reply, made);
  assert.match(proof, /targets=JOSA-20 /);
  assert.equal(completionProof(`${reply}\n\n- JOSA-20: changed\n${proof}`, job), proof);
  assert.equal(changesProof(reply, await apply(reply, fake({ status: "in_progress" }))), "");
  assert.equal(changesProof(reply.replace("CHANGES-ARE-THE-JOB", "I also fixed the report."), made), "");
  assert.equal(changesProof(`${reply.replace("CHANGES", "> CHANGES")}`, made), "");
  assert.equal(changesProof(reply, { lines: [], failed: false }), "");
});

test("never touches a task that is a person's, in review or waiting on Josh", async () => {
  const josh = { assigneeUserId: "u1" };
  for (const target of [josh, { ...josh, assigneeAgentId: null }, { status: "in_review" }, { needsJosh: true }, { labels: [{ name: "josh" }] },
    { labels: [{ name: "hold" }] }, { labels: ["On hold"] }, { labels: [{ name: "waiting-on-josh" }] }, { kvLabels: { waiting: "josh" } }, { kvLabels: { needs: "approval" } },
    { kvLabels: { needs: "josh_ask" } }, { metadata: { hold: "true" } }, { createdByUserId: "u1", assigneeAgentId: null }, { title: "Josh to decide the colour" },
    { description: "This waits on Josh." }, ...["Awaiting approval from Dr Simpson.", "Patient Mary's referral letter.", "Private. Do not share."].map((description) => ({ description })),
    { executionState: { status: "pending", currentParticipant: { type: "user", userId: "u1" } } }, { title: "Lithium dose table" }, { labels: [{ name: "private" }] }, { kvLabels: { visibility: "private" } }, { kvLabels: { private: "true" } }, { metadata: { private: true } },
    { labels: [{ name: "paused" }] }, { labels: [{ name: "needs-human" }] }, { labels: [{ name: "do-not-touch" }] }, { title: "Waiting for a person" }, ...["Awaiting reply from Sam", "Awaiting a person", "Pending decision", "Needs Sam's answer", "Deploy (paused)", "Deploy - blocked", "Frozen - leave", "Question for Sam", "Your call: colour"].map((title) => ({ title })), { kvLabels: { human_answered: "false" } }, { title: "Blocked: needs a person" }, { title: "PAUSED - x" }, { title: "Do-not-close: x" }, { title: "Private: tax" }, { metadata: { paused: true } },
    { metadata: { state: "waiting" } }, { labels: [{ name: "doNotTouch" }] }, { status: "blocked", unblockDescriptor: { owner: { agentId: "a1" }, action: "Wait for his reply" } }, { description: "Needs clinical sign-off before closing." },
    { description: "On hold until March." }, { status: "blocked", unblockDescriptor: { owner: { agentId: "a1", userId: "u1" } } },
    { status: "blocked", unblockDescriptor: { owner: { agentId: "a1" }, action: "Josh to answer: which colour?" } }, { status: "blocked", unblockDescriptor: { owner: { userId: "u1" } } }]) {
    const f = fake(target);
    assert.equal((await apply(CLOSE, f)).failed, true, JSON.stringify(target));
    assert.equal(f.writes.length, 0, JSON.stringify(target));
  }
  const taken = [{ action: "issue.updated", actorType: "agent", createdAt: "2026-12-31T00:00:00Z", details: { changes: { assigneeUserId: { from: "u1", to: null }, assigneeAgentId: { from: null, to: "a1" } } } }];
  for (const around of [{ activity: taken }, { activity: null }, { interactions: null }, { approvals: null }, { activity: { activity: [], hasMore: true } }, { interactions: [{ status: "pending" }] }, { approvals: [{ status: "revision_requested" }] }]) {
    const f = fake({}, around);
    assert.equal((await apply(CLOSE, f)).failed, true);
    assert.equal(f.writes.length, 0);
  }
  const blind = fake();
  assert.match((await apply(CLOSE, blind, { checks: async () => null })).lines[0], /isn't available/);
  assert.equal(blind.writes.length, 0);
  const waitsOnAgent = fake({ status: "blocked", unblockDescriptor: { owner: { agentId: "a1" } }, description: "Ask the owner agent's log for the code." });
  assert.equal((await apply(CLOSE, waitsOnAgent)).failed, true); // in doubt, left alone
  const ordinary = fake({ status: "blocked", unblockDescriptor: { owner: { agentId: "a1" } }, description: "The helper approves the build." });
  assert.equal((await apply(CLOSE, ordinary)).failed, false);
});

test("a line in a code block or quote is not an instruction", async () => {
  for (const reply of ["```\n" + CLOSE + "\n```", "~~~text\n" + CLOSE + "\n~~~", "```\n" + CLOSE, "````\n```\n" + CLOSE + "\n````", "- ```\n" + CLOSE + "\n  ```",
    "```\n> ```\n" + CLOSE + "\n```", "```\n    ```\n" + CLOSE + "\n```", "```x``` shown\n```\n" + CLOSE + "\n```", `> q\u2028${CLOSE}`, "``\n" + CLOSE + "\n``", `<samp>\n${CLOSE}\n</samp>`, `1. > They wrote:\n${CLOSE}`, `An example:\n${CLOSE}`, `> They wrote:\n${CLOSE}`,
    `> ${CLOSE}`, `<pre>\n${CLOSE}\n</pre>`, `<blockquote><blockquote>a</blockquote>\n${CLOSE}\n</blockquote>`, `<!--\n${CLOSE}\n-->`]) {
    const f = fake();
    const out = await apply(reply, f);
    assert.deepEqual(out, { lines: [], failed: false }, reply);
    assert.equal(f.writes.length, 0, reply);
  }
  const f = fake();
  assert.equal((await apply(CLOSE + "\n\n```\nexample\n```", f)).failed, false);
});

test("changes only a task that the job plainly asks to change", () => {
  const why = (description, extra) => notAsked({ title: "Tidy", description, ...extra }, "JOSA-20");
  for (const asked of ["Close JOSA-20.", "Please close JOSA-20, JOSA-21 and JOSA-22.", "Set JOSA-20 to done. Change nothing else.", "Hand JOSA-20 to codex.", "Cancel JOSA-20 as a duplicate",
    "MAY-CHANGE: JOSA-20, JOSA-21\nTidy these two up. Don't change JOSA-22.", "\nMAY-CHANGE: JOSA-20\n\nTidy up the old test tasks. It's no longer needed. Report back when done.", "Close JOSA-20. Report back.", "Close JOSA-20 and report back.", "MAY-CHANGE: JOSA-20\nClose JOSA-20 and report back."]) assert.equal(why(asked), null, asked);
  assert.equal(why("Tidy up.", { wakeComment: "Please close JOSA-20." }), null);
  for (const left of ["Close JOSA-21. Don't change JOSA-20.", "Close JOSA-21, not JOSA-20.", "Don\u2019t close JOSA-20.", "Leave these alone:\n- JOSA-20", "Close all except JOSA-20.",
    "Close JOSA-21. JOSA-20 is related. Don't change it.", "Read JOSA-20 and report.", "Close JOSA-200.", "Check whether to close JOSA-20.", "```\nClose JOSA-20.\n```", "> Close JOSA-20.",
    "You shouldn't close JOSA-20.", "JOSA-20 mustn't be closed.", "Please do not\nclose JOSA-20.", "Close JOSA-21, JOSA-20 stays open.", "Close everything but JOSA-20.",
    "Do not touch these tasks:\n\n- JOSA-20: update the docs", "Update the README as described in JOSA-20.", "JOSA-20 is done. Write a summary of it.", "Should we close JOSA-20?",
    "Close JOSA-20 once Sam agrees.",
    "See JOSA-20.\n\nMAY-CHANGE: JOSA-20", "MAY-CHANGE: JOSA-21\n```\nMAY-CHANGE: JOSA-20\n```", "> They wrote:\nMAY-CHANGE: JOSA-20", "``\nMAY-CHANGE: JOSA-20\n``",
    ...["Refrain from changing JOSA-20.", "Hold JOSA-20 for now.", "JOSA-20 is off limits.", "Do not\n\nclose JOSA-20", "Do not make changes.", "Hold off.", "Change nothing.", "Do nothing yet.", "Report on it; change nothing.", "Josh will close it himself.", "This needs Josh's yes.", "Not yet.", "Don't.", "Read only.", "Sam will handle it."].map((line) => `MAY-CHANGE: JOSA-20\n${line}`), "Close JOSA-20.\n```\nlog\n```\nActually, don't close JOSA-20.", "MAY-CHANGE: JOSA-20\n```\nlog\n```\nActually, don't close JOSA-20.",
    "Close JOSA-20.\n> note\nDo not close JOSA-20.", "Ask Josh whether to\nclose JOSA-20.", "If the tests pass,\nclose JOSA-20.", "Close JOSA-20. Ask Josh first.", "MAY-CHANGE: JOSA-20\nAsk Josh first.",
    "MAY-CHANGE: JOSA-20\nHands off JOSA-20.", "MAY-CHANGE: JOSA-20\nActually, don't change it.", "```\nMAY-CHANGE: JOSA-20\n```", "Close JOSA-20. Do nothing until Monday.", "MAY-CHANGE: JOSA-20\nDo not\nclose JOSA-20.", "> MAY-CHANGE: JOSA-20"]) assert.ok(why(left), left);
  assert.ok(why("MAY-CHANGE: JOSA-20", { kvLabels: { read_only: "true" } }));
  for (const text of ["Just a dry run. Change nothing.", "Do nothing yet.", "Josh will close it himself.", "This needs Josh's yes.", "Sam has the details."]) assert.ok(why(text, { title: "Close JOSA-20" }), text);
  assert.equal(why("", { title: "Close JOSA-20" }), null);
  for (const wakeComment of ["Hold off for now.", "Cancel that request.", "Pause this.", "Josh will handle this himself."])
    for (const text of ["Close JOSA-20.", "MAY-CHANGE: JOSA-20"]) assert.ok(why(text, { wakeComment }), wakeComment);
  assert.ok(why("Close JOSA-20.", { wakeComment: "Actually, don't close JOSA-20." }));
});

test("no proof or success when a line was empty, badly written, quoted, or the answer was lost", async () => {
  const whole = "\nCHANGES-ARE-THE-JOB";
  for (const reply of ['TASK-CHANGE: JOSA-20 {"assignee":""}', "TASK-CHANGE: JOSA-20 null", `${CLOSE}\nTASK-CHANGE: JOSA-21 status done`]) {
    const made = await apply(reply + whole, fake());
    assert.equal(made.failed, true, reply);
    assert.equal(changesProof(reply + whole, made), "");
  }
  for (const second of ['Task-change: JOSA-21 {"status":"done"}', 'TASK-CHANGE : JOSA-21 {"status":"done"}', "Then:\n" + CLOSE]) {
    const reply = `${CLOSE}\n${second}${whole}`;
    const made = await apply(reply, fake());
    assert.equal(made.failed, true, second);
    assert.equal(changesProof(reply, made), "");
  }
  const bullet = `${CLOSE}\n- TASK-CHANGE: JOSA-21 {"status":"done"}${whole}`;
  assert.equal(changesProof(bullet, await apply(bullet, fake())), "");
  assert.match((await apply(CLOSE, fake({}, { patchStatus: 502 }))).lines[0], /not confirmed/);
});

test("looks again just before the change", async () => {
  const f = fake();
  const moved = async (route, options) => {
    const res = await f.fetchImpl(route, options);
    if (route.endsWith("/activity")) await f.fetchImpl("/x", { method: "PATCH", body: { assigneeUserId: "u1" } });
    return res;
  };
  assert.match((await applyTaskChanges(CLOSE, { job, fetchImpl: moved, frozen: () => false, env: {} })).lines[0], /changed while/);
  assert.deepEqual(f.writes.map((w) => w.route), ["/x"]);
});

test("the private-comment check works with the server's older helper, and a check that is off or missing refuses", () => {
  const on = (text) => ({ blocked: /UMRN|sk-ant/.test(text) });
  const number = ["Patient Jane Citizen UMRN ", "A1", "234567"].join("");
  for (const source of [undefined, { hasSensitiveContent: on }, { hasExternalSensitiveContent: on, hasSensitiveContent: () => ({ blocked: false }) }]) {
    assert.equal(looksPrivate("No longer needed.", source), false);
    assert.equal(looksPrivate(number, source), true);
  }
  for (const source of [{}, { hasSensitiveContent: () => ({ blocked: false }) }, { hasSensitiveContent: (text) => ({ blocked: /UMRN/.test(text) }) }]) assert.equal(looksPrivate("No longer needed.", source), true);
});
