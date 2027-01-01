import test from "node:test";
import assert from "node:assert/strict";
import { applyTaskChanges, changesProof, MAX_TASK_CHANGES } from "./peer-task-changes.mjs";
import { completionProof } from "./paperclip-run-helper.mjs";

const job = { id: "j1", identifier: "JOSA-1", companyId: "c1", assigneeAgentId: "me", title: "Tidy", description: "Close JOSA-20 (made up) and hand JOSA-21 to codex." };
function fake(target = {}, { patchStatus = 200, jobNow = {} } = {}) {
  const writes = [];
  const task = { id: "t20", identifier: "JOSA-20", companyId: "c1", status: "backlog", priority: "medium", assigneeAgentId: "a1", ...target };
  const fetchImpl = async (route, { method = "GET", body } = {}) => {
    if (route === "/issues/j1") return { ok: true, status: 200, body: { ...job, status: "in_progress", ...jobNow } };
    const woke = route.match(/^\/issues\/j1\/comments\/(.+)$/)?.[1];
    if (woke) {
      const found = [{ id: "c-woke", issueId: "j1", body: "Please close JOSA-20.", authorAgentId: "a9" }, { id: "c-own", issueId: "j1", body: "JOSA-20", derivedAuthorAgentId: "me" }].find((c) => c.id === woke);
      return found ? { ok: true, status: 200, body: found } : { ok: false, status: 404 };
    }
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
  assert.deepEqual(await apply(`Done.\n${CLOSE}\nStatus: done`, f), { lines: ["JOSA-20: changed"], failed: false });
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
  const reply = `Status: done\n${CLOSE}\nCHANGES-ARE-THE-JOB`;
  const made = await apply(reply, fake());
  const proof = changesProof(reply, made);
  assert.match(proof, /targets=JOSA-20 /);
  assert.equal(completionProof(`${reply}\n\n- JOSA-20: changed\n${proof}`, job), proof);
  assert.equal(changesProof(reply, await apply(reply, fake({ status: "in_progress" }))), "");
  assert.equal(changesProof(reply.replace("CHANGES-ARE-THE-JOB", "I also fixed the report."), made), "");
  assert.equal(changesProof(`${reply.replace("CHANGES", "> CHANGES")}`, made), "");
  assert.equal(changesProof(reply, { lines: [], failed: false }), "");
});
