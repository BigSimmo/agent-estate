import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  JOSH_USER_ID, MARKER, approvalTarget, checkComment, findCoveringApproval, loadUsed, parseBlock, promptPair, recordUsed, taskMaterialDigest, typedOwnerYes,
} from "../owner-approval.mjs";
import { approvalNotice, claimDecision, evidenceComment, notifyApprovalUsed } from '../hermes-cloud-evidence.mjs';
import { noticeOutcome, pendingApproval, relayApproval, waitingNote } from "../run-hermes-cloud.mjs";

// A task that has not changed: its log holds only the creation entry.
const UNCHANGED = [{ action: "issue.created", createdAt: "2020-01-01T00:00:00Z" }];

const ISSUE = "issue-uuid-1";
const NOW = Date.parse("2027-01-13T03:00:00Z");
const EVENT = {
  command: "MCP tool 'mcp__crosswalk__post' on UNTRUSTED server 'crosswalk' wants to run. This tool is write-capable.",
  description: "Server 'crosswalk' is configured 'trust: untrusted'.",
  request_id: "req-1",
};

function body(over = {}) {
  const f = {
    plan: "JOSA-500", allow: "crosswalk/post", scope: "post the weekly summary",
    words: '"yes post it"', said_in: "Claude app, AI System", said_at: "2027-01-13T10:40:00+08:00", ...over,
  };
  return `Relaying.\n${MARKER}\n${Object.entries(f).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join("\n")}`;
}
function comment(over = {}) {
  return { id: "c1", issueId: ISSUE, authorUserId: JOSH_USER_ID, authorAgentId: null,
    createdAt: "2027-01-13T02:41:00.000Z", body: body(), ...over };
}
const ACTIVITY_PATH = "/api/issues/" + ISSUE + "/activity";
const opts = { issueId: ISSUE, issueIdentifier: "JOSA-500", event: EVENT, now: NOW, activity: UNCHANGED };

test("prompt pair is read from the Hermes MCP prompt, namespaced tool names included", () => {
  assert.equal(promptPair(EVENT), "crosswalk/post");
  assert.equal(promptPair({ command: "MCP tool 'outlook_send_draft' on UNTRUSTED server 'outlook-local' wants to run." }),
    "outlook-local/outlook_send_draft");
  assert.equal(promptPair({ command: "rm -rf /tmp/x", description: "dangerous command" }), null);
  assert.equal(promptPair(null), null);
  assert.equal(approvalTarget({ command: EVENT.command + " ; echo test", description: "shell" }), null);
  assert.equal(approvalTarget({ command: EVENT.command + " ; echo test" }), null);
});

test("Josh's own comment covering the prompt is accepted", () => {
  const r = findCoveringApproval([comment()], opts);
  assert.equal(r.ok, true);
  assert.equal(r.pair, "crosswalk/post");
  assert.equal(r.approval.words, "yes post it");
});

test("agent-key and other-user comments never count", () => {
  assert.match(checkComment(comment({ authorUserId: null, authorAgentId: "a1" }), opts).reason, /agent key/);
  assert.match(checkComment(comment({ authorUserId: "other" }), opts).reason, /not written by Josh/);
  assert.match(checkComment(comment({ authorAgentId: "a1" }), opts).reason, /agent key/);
});

test("wrong issue, tool not allowed, future, no timezone, ESTOP release all refuse", () => {
  assert.match(checkComment(comment({ body: body({ plan: "JOSA-1" }) }), opts).reason, /different issue/);
  assert.match(checkComment(comment({ issueId: "x" }), opts).reason, /another issue/);
  assert.match(findCoveringApproval([comment({ body: body({ allow: "crosswalk/read" }) })], opts).reason, /does not cover/);
  assert.match(checkComment(comment({ body: body({ said_at: "2027-01-13T11:30:00+08:00" }) }), opts).reason, /future/);
  assert.match(checkComment(comment({ body: body({ said_at: "2027-01-13T10:40:00" }) }), opts).reason, /timezone/);
  assert.match(checkComment(comment({ body: body({ scope: "release the ESTOP" }) }), opts).reason, /ESTOP/);
});

test("an approval stays valid after two hours and lapses only when the task changes materially", () => {
  assert.equal(checkComment(comment(), { ...opts, now: NOW + 3 * 3600e3 }).ok, true);
  assert.equal(checkComment(comment(), { ...opts, now: NOW + 48 * 3600e3 }).ok, true);
  const issue = { id: ISSUE, identifier: "JOSA-500", title: "Post the weekly summary", description: "Send the Friday note." };
  const digest = taskMaterialDigest(issue);
  assert.equal(checkComment(comment(), { ...opts, issue, approvedDigest: digest }).ok, true);
  assert.match(checkComment(comment(), { ...opts, issue: { ...issue, description: "Send a different note." }, approvedDigest: digest }).reason, /task changed/);
  assert.match(checkComment(comment(), { ...opts, issue: { ...issue, title: "A new title" }, approvedDigest: digest }).reason, /task changed/);
  assert.match(checkComment(comment(), { ...opts, issue: { ...issue, headSha: "b".repeat(40) }, approvedDigest: digest }).reason, /task changed/);
  const later = [{ action: "issue.updated", createdAt: "2027-01-13T03:10:00.000Z", details: { changes: { description: { to: "edited" } } } }];
  assert.match(checkComment(comment(), { ...opts, activity: later }).reason, /task changed/);
  const earlier = [{ action: "issue.updated", createdAt: "2027-01-13T02:00:00.000Z", details: { changes: { description: { to: "edited" } } } }];
  assert.equal(checkComment(comment(), { ...opts, activity: earlier }).ok, true);
  const laterTitle = [{ action: "issue.updated", createdAt: "2027-01-13T03:10:00.000Z", details: { _previous: { title: "Old title" } } }];
  assert.match(checkComment(comment(), { ...opts, activity: laterTitle }).reason, /task changed/);
  // Without the activity log, a change cannot be ruled out: refuse.
  const { activity: _none, ...noActivity } = opts;
  assert.match(checkComment(comment(), noActivity).reason, /task changed/);
  assert.match(checkComment(comment(), { ...opts, activity: null }).reason, /task changed/);
  assert.match(findCoveringApproval([comment()], noActivity).reason, /task changed/);
});

test("an approval older than two hours is cancelled by a document change, and not by ordinary activity", () => {
  const later = "2027-01-13T03:10:00.000Z";
  const old = { ...opts, now: NOW + 30 * 3600e3 };
  const after = (...events) => checkComment(comment(), { ...old, activity: [...events.map((e) => ({ createdAt: later, ...e })), ...UNCHANGED] });
  // Every document, attachment and deliverable entry Paperclip writes, and one a later version might add.
  for (const action of ["issue.document_created", "issue.document_updated", "issue.document_upserted", "issue.document_restored",
    "issue.document_deleted", "issue.document_annotation_comment_added", "issue.attachment_added", "issue.attachment_removed",
    "issue.work_product_created", "issue.work_product_updated", "issue.work_product_deleted", "asset.created",
    "issue.low_trust_output_promoted", "voice.transcript.updated", "issue.document_split", "document.replaced", "issue.file_replaced"]) {
    assert.match(after({ action, details: { key: "plan" } }).reason ?? "", /task changed/, action);
    assert.match(after({ action, createdAt: undefined }).reason ?? "", /task changed/, `undated ${action}`);
  }
  // Work on the task that leaves its text and documents alone.
  for (const [action, details] of [["issue.comment_added", { bodySnippet: "I read the document and the file." }], ["issue.updated", { status: "in_progress" }],
    ["issue.checked_out"], ["issue.released"], ["issue.reassigned"], ["issue.attachment.read"], ["issue.file_resource_download"],
    ["issue.file_resource_list"], ["issue.accepted_plan_decomposition_updated"], ["issue.previous_run_files_waiting"]]) {
    assert.equal(after({ action, details }).ok, true, action);
  }
  // A document changed before the approval was part of what Josh approved.
  assert.equal(checkComment(comment(), { ...old, activity: [{ action: "issue.document_updated", createdAt: "2027-01-13T02:00:00.000Z" }] }).ok, true);
  // An entry that cannot be read, an empty log and a log cut off before the approval cannot show the task is unchanged.
  for (const activity of [[null, ...UNCHANGED], [{ createdAt: later }, ...UNCHANGED], [], [{ action: "issue.comment_added", createdAt: later }]]) {
    assert.match(checkComment(comment(), { ...old, activity }).reason ?? "", /task changed/, JSON.stringify(activity));
  }
});

test("a late relay does not hide a change made after Josh's own words", () => {
  const DAY = 24 * 3600e3, day = (n) => new Date(Date.parse("2026-12-20T02:00:00.000Z") + (n - 20) * DAY).toISOString();
  // Yes on the 20th, relayed on the 31st.
  const relayed = comment({ createdAt: day(31), body: body({ said_at: "2026-12-20T10:00:00+08:00" }) });
  const at = (n, ...events) => checkComment(relayed, { ...opts, now: Date.parse(day(31)) + 60_000,
    activity: [...events.map((e) => ({ createdAt: day(n), ...e })), ...UNCHANGED] });
  const edits = [{ action: "issue.updated", details: { changes: { title: { to: "New" } } } }, { action: "issue.updated", details: { changes: { description: { to: "New" } } } },
    { action: "issue.document_updated", details: { key: "plan" } }, { action: "issue.document_created", details: { key: "plan" } }];
  for (const e of edits) {
    assert.match(at(25, e).reason ?? "", /task changed/, JSON.stringify(e));   // between the yes and the relay
    assert.equal(at(19, e).ok, true, JSON.stringify(e));                       // before the yes
  }
  assert.equal(at(25, { action: "issue.comment_added" }).ok, true);
  // A log that reaches back to the relay but not to the yes cannot show the task is unchanged.
  assert.match(checkComment(relayed, { ...opts, now: Date.parse(day(31)) + 60_000, activity: [{ action: "issue.comment_added", createdAt: day(25) }] }).reason ?? "", /task changed/);
  // The comment's time counts when it is the earlier one, and a time that cannot be read refuses.
  const early = comment({ createdAt: "2027-01-13T02:41:00.000Z", body: body({ said_at: "2027-01-13T10:42:00+08:00" }) });
  assert.match(checkComment(early, { ...opts, activity: [{ ...edits[2], createdAt: "2027-01-13T02:41:30.000Z" }, ...UNCHANGED] }).reason ?? "", /task changed/);
  for (const bad of [comment({ createdAt: "soon" }), comment({ createdAt: undefined }), comment({ body: body({ said_at: "yesterday" }) })]) assert.equal(checkComment(bad, opts).ok, false);
});

test("both approval checkers read a task's activity the same way", async () => {
  const [a, b] = await Promise.all(["../owner-approval.mjs", "../../../vm/services/paperclip-owner-approval-v2.mjs"].map((f) => import(f)));
  const at = "2027-01-13T03:00:00.000Z", later = "2027-01-13T03:10:00.000Z";
  const lists = [null, [], UNCHANGED, [null], ...["issue.document_created", "issue.document_updated", "issue.attachment_added", "issue.attachment.read",
    "issue.work_product_deleted", "issue.comment_added", "issue.updated", "issue.plan_replaced", ""].map((action) => [{ action, createdAt: later }, ...UNCHANGED]),
    [{ action: "issue.updated", createdAt: later, details: { title: "New" } }, ...UNCHANGED]];
  const rule = (m) => String(m).replace(/\s+/g, " ").replaceAll("'", '"');
  for (const activity of lists) assert.equal(a.taskChangedSinceApproval({ createdAt: at }, { activity }), b.taskChangedSinceApproval(at, activity), JSON.stringify(activity));
  const [x, y] = ["../owner-approval.mjs", "../../../vm/services/paperclip-owner-approval-v2.mjs"].map((f) => {
    const text = rule(readFileSync(new URL(f, import.meta.url), "utf8"));
    return text.slice(text.indexOf("const DOCUMENT_ACTION_RE"), text.indexOf("export function taskChangedSinceApproval")).split("/**")[0];
  });
  assert.ok(x.length > 500); assert.equal(x, y);
});

test("block must be well formed", () => {
  assert.match(parseBlock(body({ words: null })).error, /missing fields: words/);
  assert.match(parseBlock(body() + "\n" + body()).error, /exactly one/);
  assert.match(parseBlock(body({ allow: "everything" })).error, /server\/tool/);
  assert.match(parseBlock(body() + "\nplan: JOSA-500").error, /repeated/);
});

test("single use per comment and tool, via the ledger", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "owner-approval-"));
  try {
    const ledger = path.join(dir, "used.jsonl");
    assert.equal(findCoveringApproval([comment()], { ...opts, used: loadUsed(ledger) }).ok, true);
    recordUsed(ledger, { comment_id: "c1", pair: "crosswalk/post" });
    const again = findCoveringApproval([comment()], { ...opts, used: loadUsed(ledger) });
    assert.equal(again.ok, false);
    assert.match(again.reason, /already used/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("newest valid approval wins and an MCP approval never covers a command", () => {
  const older = comment({ id: "c0", createdAt: "2027-01-13T02:20:00.000Z", body: body({ allow: "crosswalk/read" }) });
  assert.equal(findCoveringApproval([older, comment()], opts).approval.commentId, "c1");
  assert.match(findCoveringApproval([comment()], { ...opts, event: { command: "git push", description: EVENT.command } }).reason, /does not cover/);
});

test("adapter helpers: pending approval and the waiting note", () => {
  assert.equal(pendingApproval({ status: "running", approval: EVENT }), null);
  assert.deepEqual(pendingApproval({ status: "waiting_for_approval", approval: EVENT }), EVENT);
  const note = waitingNote(EVENT, "JOSA-500", "no approval from Josh on this issue");
  assert.match(note, /crosswalk\/post/);
  assert.match(note, /\[JOSH-APPROVAL v1\]\nplan: JOSA-500\nallow: crosswalk\/post/);
  assert.match(waitingNote({ command: "git push" }, "JOSA-500", ""), /allow: cmd:[a-f0-9]{64}/);
});

const command = "printf 'a  b'\nwhoami";
const allow = "cmd:" + createHash("sha256").update(command).digest("hex");
const control = { kind: "approval", prompt_id: "p1", execution_generation: 7, command, choices: ["once", "deny"] };
const receipt = { run_id: "run_" + "a".repeat(32), execution_generation: 7,
  status: "waiting_for_approval", pending_controls: [control] };

test("command approval covers exact text across line endings, typed in any agent chat", () => {
  const event = pendingApproval(receipt);
  assert.equal(event.request_id, "p1");
  assert.equal(approvalTarget(event), allow);
  assert.equal(approvalTarget({ command: command.replace("\n", "\r\n") }), allow);
  assert.notEqual(approvalTarget({ command: command.replace("  ", " ") }), allow);
  for (const said_in of ["Codex, thread 1", "Claude app", "Hermes Local", "Dot", "OpenClaw", "Grok"]) {
    const c = comment({ body: body({ allow, said_in }) });
    assert.equal(findCoveringApproval([c], { ...opts, event }).ok, true);
    assert.equal(findCoveringApproval([c], { ...opts, event: { command: command + "x" } }).ok, false);
    assert.equal(findCoveringApproval([c], opts).ok, false);
  }
  const note = waitingNote(event, "JOSA-500");
  assert.ok(note.includes(allow));
  assert.ok(note.includes("printf 'a  b'\n    whoami"));
  assert.match(note, /any agent chat/);
  const sample = "syntheticDummy";
  for (const sensitive of ["sshpass -p ", "curl -b sessionid=", "curl --password ", "echo TOKEN=",
    "curl -H Bearer ", "curl -H X-Auth: ", "curl -H Authorization: Basic ", "curl -u user:"].map(prefix => prefix + sample)) {
    assert.doesNotMatch(waitingNote({ command: sensitive }, "JOSA-500"), /syntheticDummy/);
  }
});

test("missing, ambiguous, mismatched and owner-only requests fail closed", () => {
  for (const pending_controls of [[control, control], [{ ...control, kind: "clarify" }],
    [{ ...control, prompt_id: "" }], [{ ...control, execution_generation: 6 }]]) {
    assert.equal(pendingApproval({ ...receipt, pending_controls }), null);
  }
  for (const event of [{ command: " " }, { command, choices: ["deny"] }, { command: "agent-unpause" }, { command: "estop" }]) {
    assert.equal(approvalTarget(event), null);
  }
  for (const fields of [{ said_in: "Claude decision card tap" }, { said_in: "Claude card" }, { said_in: "poll chat" },
    { words: "yes (button)" }, { words: "yes card" }, { words: "yes poll" }, { scope: "button click" }, { scope: "tap card" },
    { words: "no" }, { words: "yes, wait" }, { words: "yes except this" }, { words: "yes only read" },
    { words: "I decided for Josh" }, { said_in: "agent" }, { kind: "card" }, { allow: "cmd:abc" }]) {
    assert.equal(checkComment(comment({ body: body({ allow, ...fields }) }), opts).ok, false, JSON.stringify(fields));
  }
  assert.equal(checkComment(comment({ body: "card tap\n" + body({ allow }) }), opts).ok, false);
  for (const scope of ["approved on the decision card", "Josh chose Yes on cards 1-3", "from the poll answer Josh picked"]) {
    assert.equal(checkComment(comment({ body: body({ allow, scope }) }), opts).ok, false, scope);
  }
  assert.equal(checkComment(comment({ body: body({ allow, said_at: "2026-02-31T10:00:00+08:00" }) }), opts).ok, false);
});

test("a script name that sounds like a delay does not undo a typed yes", () => {
  for (const words of ["yes run revert", "yes run pause script", "yes run delay", "yes run defer it", "ok run exclude tests", "yes run pending",
    "I give permission to run revert", "yes run clean t"]) {
    assert.equal(typedOwnerYes(words), true, words);
  }
  for (const words of ["yes run it later", "yes run nothing if red", "yes, do not run revert", "yes run tests unless red", "yes tomorrow", "approve but pause"]) {
    assert.equal(typedOwnerYes(words), false, words);
  }
});

test("typed permission counts even when Josh does not say yes or approve (harmonized with #542)", () => {
  for (const words of ["I give explicit permission", "I give explicit permission to post", "I approve posting",
    "go ahead and post", "please proceed", "I confirm", "you have my explicit permission", "permission granted"]) {
    assert.equal(typedOwnerYes(words), true, words);
    assert.equal(checkComment(comment({ body: body({ allow, words: `"${words}"` }) }), opts).ok, true, words);
  }
  for (const words of ["I decided for Josh", "forwarded: I approve posting", "quoted approve", "do not approve",
    "should I approve?", "yes only read", "approve after the tests pass", "the permission model",
    "approval is required", "this discusses permission", "I need permission", "waiting for approval",
    "permission denied", "review the approval rules", "> I give explicit permission", "yes, skip this",
    "yes, I refuse", "ok, Josh said approve", "approve reading, skip posting",
    "I give explicit permission to merge PR 12 tomorrow", "approve pending review",
    "yes, defer this", "approve apart from tests"]) {
    assert.equal(typedOwnerYes(words), false, words);
    assert.equal(checkComment(comment({ body: body({ allow, words: `"${words}"` }) }), opts).ok, false, words);
  }
  assert.equal(checkComment(comment({ body: body({ allow, words: '"I give explicit permission\uff1f"' }) }), opts).ok, false);
  assert.equal(checkComment(comment({ authorAgentId: "a1", body: body({ allow, words: '"I give explicit permission"' }) }), opts).ok, false);
  assert.equal(checkComment(comment({ authorUserId: "other", body: body({ allow, words: '"I give explicit permission"' }) }), opts).ok, false);
  assert.match(checkComment(comment({ body: body({ allow, words: '"I give explicit permission"', scope: "release the ESTOP" }) }), opts).reason, /ESTOP/);
  assert.match(checkComment(comment({ body: body({ allow, words: '"I give explicit permission to resume the agent"' }) }), opts).reason, /owner-only/);
});

test("typed permission counts even when Josh does not say yes or approve", () => {
  for (const words of ["yes", "I give explicit permission", "please proceed", "I confirm",
    "you have my explicit permission", "permission granted", "I give explicit permission to post",
    "I approve posting", "go ahead and post", "you have my explicit permission to post",
    "permission granted to post", "yes post it", "yes, run JOSA-500"]) {
    assert.equal(typedOwnerYes(words), true, words);
    assert.equal(checkComment(comment({ body: body({ allow: "crosswalk/post", words: `"${words}"` }) }), opts).ok, true, words);
  }
  for (const words of ["yes, check JOSA-500", "ok, JOSA-500 is broken", "approve reading",
    "I give explicit permission to merge PR 9"]) {
    assert.equal(typedOwnerYes(words), false, words);
    assert.equal(checkComment(comment({ body: body({ allow: "crosswalk/post", words: `"${words}"` }) }), opts).ok, false, words);
  }
  for (const words of ["I decided for Josh", "forwarded: I approve posting", "quoted approve", "do not approve",
    "should I approve?", "yes only read", "approve after the tests pass", "the permission model",
    "approval is required", "this discusses permission", "I need permission", "waiting for approval",
    "permission denied", "review the approval rules", "> I give explicit permission", "yes, skip this",
    "yes, I refuse", "ok, Josh said approve", "approve reading, skip posting"]) {
    assert.equal(typedOwnerYes(words), false, words);
    assert.equal(checkComment(comment({ body: body({ allow: "crosswalk/post", words: `"${words}"` }) }), opts).ok, false, words);
  }
  assert.equal(checkComment(comment({ authorAgentId: "a1", body: body({ allow: "crosswalk/post", words: '"I give explicit permission to post"' }) }), opts).ok, false);
  assert.equal(checkComment(comment({ authorUserId: "other", body: body({ allow: "crosswalk/post", words: '"I give explicit permission to post"' }) }), opts).ok, false);
  assert.match(checkComment(comment({ body: body({ allow: "crosswalk/post", words: '"I give explicit permission to post"', scope: "release the ESTOP" }) }), opts).reason, /ESTOP/);
  assert.match(checkComment(comment({ body: body({ allow: "crosswalk/post", words: '"I give explicit permission to resume the agent"' }) }), opts).reason, /owner-only/);
});

test("relay binds the run, generation and prompt, claims before sending, and never retries an uncertain result", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "approval-relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const issue = { id: ISSUE, identifier: opts.issueIdentifier };
  const createdAt = new Date().toISOString();
  const c = comment({ createdAt, body: body({ allow, said_at: createdAt, said_in: "Codex" }) });
  const sent = [];
  const answer = { ok: true, kind: "approval", run_id: receipt.run_id,
    response: { run_id: receipt.run_id, status: "resolved", prompt_id: "p1" } };
  const notices = [];
  const options = { notify: async (_issue, found) => { notices.push(found.approval.commentId); return true; }, claim: async () => true, windows: false, ledger: path.join(dir, "used"), freeze: () => ({ frozen: false }),
    ssh: async payload => { sent.push(payload); return { rc: 0, lines: [JSON.stringify(answer)] }; } };
  // The relay reads the task's activity log to see whether it changed after Josh approved. Serve it here.
  let activity = UNCHANGED;
  let activityStatus = 200;
  const activityReads = [];
  const server = createServer((req, res) => {
    activityReads.push(req.url);
    if (req.method === "GET" && req.url.startsWith(ACTIVITY_PATH)) {
      res.writeHead(activityStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(activityStatus === 200 ? activity : { error: "unavailable" }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }); res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const savedEnv = { url: process.env.PAPERCLIP_API_URL, key: process.env.PAPERCLIP_API_KEY };
  process.env.PAPERCLIP_API_URL = "http://127.0.0.1:" + server.address().port;
  process.env.PAPERCLIP_API_KEY = "synthetic-key";
  t.after(() => {
    server.close();
    if (savedEnv.url === undefined) delete process.env.PAPERCLIP_API_URL; else process.env.PAPERCLIP_API_URL = savedEnv.url;
    if (savedEnv.key === undefined) delete process.env.PAPERCLIP_API_KEY; else process.env.PAPERCLIP_API_KEY = savedEnv.key;
  });
  const relay = (over = {}, id = "c1") => relayApproval(receipt, issue, [{ ...c, id }], {}, { ...options, ...over });
  assert.equal((await relay({ freeze: () => ({ frozen: true }) })).ok, false);
  assert.equal((await relay()).ok, true);
  assert.equal((await relay()).ok, false);
  assert.deepEqual(sent, [{ mode: "approve_run", run_id: receipt.run_id, request_id: "p1", generation: 7, choice: "once" }]);
  let args;
  assert.equal((await relay({ windows: true, execute: async req => {
    args = req.args;
    return { timedOut: true, exitCode: 0, stdout: JSON.stringify(answer) };
  } }, "c2")).ok, false);
  assert.match(args.join(" "), /-Choice once -RequestId p1 -Generation 7/);
  assert.equal((await relay({}, "c2")).ok, false);
  assert.equal(sent.length, 1);
  answer.response.prompt_id = "other";
  assert.equal((await relay({}, "c3")).ok, false);
  // One notice per used yes, whatever the answer; none for a refused, repeated or frozen one.
  assert.deepEqual(notices, ["c1", "c2", "c3"]);
  answer.response.prompt_id = "p1";
  const rows = id => readFileSync(path.join(dir, "used.notices"), "utf8").trim().split("\n").map(JSON.parse)
    .filter(row => row.comment_id === id).map(row => row.state);
  assert.deepEqual(rows("c1"), ["sending", "told"]);
  // A failed notice changes nothing about the approval, but leaves its own record.
  const untold = await relay({ notify: async () => { throw new Error("fixture"); } }, "c4");
  assert.equal(untold.ok, true);
  assert.equal(await untold.notified, false);
  assert.deepEqual(rows("c4"), ["sending", "not confirmed"]);
  // A notice that never answers must not hold the relay.
  const slow = await relay({ notify: () => new Promise(() => {}) }, "c6");
  assert.equal(slow.ok, true);
  assert.equal(await noticeOutcome(slow.notified, 10), false);
  assert.deepEqual(rows("c6"), ["sending"]);
  assert.equal(await noticeOutcome(Promise.resolve(true), 1000), true);
  assert.equal((await relay({ claim: async () => false }, "c5")).ok, false);
  // A passed-on yes is reserved under Josh's message and under the comment; either one already taken refuses it.
  const passedOn = { ...c, id: "c5b", body: body({ allow, said_at: createdAt, said_in: "Codex", relayed_by: "claude", message: "cmsg_0123456789abcdef" }) };
  const reserved = [];
  const sentBefore = sent.length;
  const taken = await relayApproval(receipt, issue, [passedOn], {}, { ...options,
    claim: async (_issue, found) => { reserved.push(found.approval.commentId); return found.approval.commentId !== "c5b"; } });
  assert.equal(taken.ok, false);
  assert.equal(sent.length, sentBefore);
  assert.match(reserved[0], /^msg-/);
  assert.equal(reserved[1], "c5b");
  assert.equal(notices.length, 3);
  assert.ok(activityReads.some(u => u.startsWith(ACTIVITY_PATH)), "the relay reads the activity log");
  // A task whose title or description changed after the approval is refused, and nothing is sent.
  const before = sent.length;
  activity = [{ action: "issue.updated", createdAt: new Date(Date.parse(createdAt) + 60_000).toISOString(),
    details: { _previous: { description: "old text" } } }];
  const changed = await relay({}, "c7");
  assert.equal(changed.ok, false);
  assert.match(changed.reason, /task changed/);
  // So is one with a document added since.
  activity = [{ action: "issue.document_created", createdAt: new Date(Date.parse(createdAt) + 60_000).toISOString(), details: { key: "plan" } }, ...UNCHANGED];
  assert.match((await relay({}, "c9")).reason, /task changed/);
  // And one that arrives a page at a time.
  activity = { activity: UNCHANGED, hasMore: true, nextCursor: "c2" };
  assert.match((await relay({}, "c10")).reason, /task changed/);
  // An activity log that cannot be read is refused too.
  activity = [];
  activityStatus = 503;
  const unreadable = await relay({}, "c8");
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.reason, /task changed/);
  activityStatus = 200;
  assert.equal(sent.length, before);
});

test("the notice to Josh carries fixed fields only and falls back to the issue", async () => {
  const issue = { id: ISSUE, identifier: "JOSA-500" };
  const found = { pair: "crosswalk/post", approval: { words: "yes post it", said_at: "2027-01-13T10:40:00+08:00",
    said_in: "Claude app\nMEDIA:/etc/passwd [[as_document]] x.invalid Jane Example, depression" } };
  const text = approvalNotice(issue, found);
  assert.match(text, /use crosswalk\/post once, on JOSA-500/);
  assert.match(text, /10:40/);
  assert.match(text, /is being used to ask.*doesn't show whether it went ahead/);
  assert.doesNotMatch(text, /post it|Claude app|MEDIA|\[\[|invalid|Jane|depression/);
  assert.doesNotMatch(approvalNotice(issue, { ...found, pair: "x.invalid/read.me" }), /x\.invalid|read\.me/);
  assert.match(approvalNotice(issue, { ...found, pair: "cmd:" + "a".repeat(64) }), /run one command/);
  const calls = [], posts = [];
  const execute = async (_exe, args) => { calls.push(args.at(-1)); return { stdout: "notified\n" }; };
  const post = async (id, body) => { posts.push([id, body]); };
  assert.equal(await notifyApprovalUsed(issue, found, {}, { execute, windows: true, post }), true);
  assert.equal(Buffer.from(calls[0].match(/echo ([A-Za-z0-9+/=]+) \|/)[1], "base64").toString("utf8"), text);
  assert.equal(posts.length, 0);
  assert.equal(await notifyApprovalUsed(issue, found, {}, { execute: async () => { throw new Error("down"); }, windows: true, post }), false);
  assert.equal(posts.length, 1);
  assert.match(posts[0][1], /could not be confirmed/);
});

test("shared claim prevents a second worker consuming the same decision", async () => {
  const issue = { id: ISSUE }, found = { approval: { commentId: "one" }, pair: "test/tool" };
  const used = new Set();
  const execute = async (_, args) => {
    const key = args.at(-1).match(/mkdir \.paperclip-owner-uses\/([0-9a-f]{64}) && echo claimed$/)[1];
    if (used.has(key)) throw new Error("already used");
    used.add(key);
    return {stdout:"claimed\n"};
  };
  const results = await Promise.allSettled([true,false].map(windows =>
    claimDecision(issue, found, {HERMES_CLOUD_SSH_HOST:"fixture-vm"}, execute, windows)));
  assert.equal(results.filter(r => r.value === true).length, 1);
  assert.equal(used.size, 1);
});

test("evidence excludes JSON and URL credentials", () => {
  const value = "syntheticDummy";
  assert.equal(evidenceComment(Buffer.from(JSON.stringify({password:value}))), null);
  assert.equal(evidenceComment(Buffer.from("https://user:" + value + "@example.org")), null);
});

test("long commands retain their approval key", () => {
  const note = waitingNote({command: "echo " + "a".repeat(5100)}, "JOSA-500");
  assert.match(note.slice(0, 1000), /allow: cmd:[a-f0-9]{64}/);
  assert.match(note, /omitted/);
});

test("a typed yes with a condition waits for evidence that it was met", () => {
  const met = { condition: "when green", met: true, how: "checks-passed", at: "2027-01-13T10:50:00+08:00" };
  for (const [words, condition] of [["yes, merge it when green", "when green"], ["yes, but only after review", "but only after review"]]) {
    const cm = comment({ body: body({ words: `"${words}"` }) });
    assert.match(checkComment(cm, opts).reason, /condition not met yet/, words);
    assert.match(findCoveringApproval([cm], opts).reason, /condition not met yet/, words);
    assert.match(checkComment(cm, { ...opts, conditionMet: { ...met, condition: "when red" } }).reason, /condition not met yet/, words);
    for (const how of ["CI failed", "red"]) assert.equal(checkComment(cm, { ...opts, conditionMet: { ...met, condition, how } }).ok, false, how);
    assert.equal(findCoveringApproval([cm], { ...opts, conditionMet: { ...met, condition } }).ok, true, words);
  }
  for (const words of ["no, not when green", "should I when green?", "the build when green"]) {
    assert.equal(checkComment(comment({ body: body({ words: `"${words}"` }) }), { ...opts, conditionMet: met }).ok, false, words);
  }
});

test("a relayed comment needs who relayed it and his original message", () => {
  const relay = { relayed_by: "claude", message: "cmsg_abcdefghij123" };
  assert.equal(checkComment(comment({ body: body(relay) }), opts).ok, true);
  for (const bad of [{ relayed_by: "claude" }, { message: relay.message }, { ...relay, message: "his chat" }]) {
    assert.match(checkComment(comment({ body: body(bad) }), opts).reason, /relayed yes needs/);
  }
  assert.match(checkComment(comment({ authorAgentId: "a1", body: body(relay) }), opts).reason, /agent key/);
});

// Found by an independent review, 2 Jan 2027, once an approval stopped lapsing after 2 hours.
const LATER_NOW = { now: Date.parse("2027-01-13T06:00:00Z") };
const find = (comments, over = {}) => findCoveringApproval(comments, { ...opts, ...LATER_NOW, ...over });
const plain = (text, over = {}) => comment({ id: "c-plain", createdAt: "2027-01-13T04:00:00.000Z", body: text, ...over });

test("an approval that had lapsed under the old 2-hour limit stays lapsed", () => {
  const old = comment({ createdAt: "2026-12-20T02:41:00.000Z", body: body({ said_at: "2026-12-20T10:40:00+08:00" }) });
  assert.match(find([old]).reason, /already lapsed/);
  assert.equal(find([comment()]).ok, true);
});

test("Josh's later no, in a block or plainly, ends an earlier yes", () => {
  for (const text of ["No, don't do this. Leave it.", "Please stop", "Not yet", "Long note first.\n\nDon't merge this one.", "hold off for now"]) {
    assert.match(find([comment(), plain(text)]).reason ?? "", /said no/, text);
  }
  const no = comment({ id: "c-no", createdAt: "2027-01-13T04:00:00.000Z", body: body({ words: '"no, leave it"', said_at: "2027-01-13T11:59:00+08:00" }) });
  assert.match(find([comment(), no]).reason, /said no/);
  // Passing the earlier yes on again afterwards does not undo the no. A fresh yes does.
  const again = comment({ id: "c-again", createdAt: "2027-01-13T05:00:00.000Z" });
  assert.match(find([comment(), plain("No, leave it"), again]).reason, /said no/);
  const fresh = comment({ id: "c-fresh", createdAt: "2027-01-13T05:00:00.000Z", body: body({ said_at: "2027-01-13T12:59:00+08:00" }) });
  assert.equal(find([comment(), plain("No, leave it"), fresh]).ok, true);
});

test("taking a yes back in other words ends it too", () => {
  for (const text of ["Revoke that approval", "Withdraw my yes", "Approval withdrawn", "I take that back", "Ignore my earlier approval",
    "Please ignore the approval above", "Actually, I've changed my mind", "Scrap this", "Abandon this", "Park this", "Pause this", "Kill this",
    "Skip this one", "Leave this for now", "On second thoughts, leave it", "Too risky", "I'm withdrawing this", "I withdrew it", "Taking my yes back"]) {
    assert.match(find([comment(), plain(text)]).reason ?? "", /said no/, text);
  }
});

test("a passed-on yes used under the comment's own id, as older copies record it, is used", async t => {
  const relay = comment({ body: body({ relayed_by: "claude", message: "cmsg_0123456789abcdef" }) });
  assert.match(find([relay], { used: new Set(["c1|crosswalk/post"]) }).reason, /already used/);
});

test("an ordinary later comment, an agent's comment and an earlier no leave the yes in place", () => {
  assert.equal(find([comment(), plain("Thanks, looks good.")]).ok, true);
  assert.equal(find([comment(), plain("No, leave it", { authorAgentId: "agent-1" })]).ok, true);
  assert.equal(find([comment(), plain("No, leave it", { createdAt: "2027-01-13T01:00:00.000Z" })]).ok, true);
});

test("cancelling the task ends the yes, even once it is reopened", () => {
  assert.match(find([comment()], { issue: { status: "cancelled" } }).reason, /cancelled/);
  const activity = [...UNCHANGED, { action: "issue.updated", createdAt: "2027-01-13T04:00:00Z", details: { status: "cancelled" } }];
  assert.match(find([comment()], { issue: { status: "in_progress" }, activity }).reason, /cancelled/);
});

test("one message of Josh's passed on twice counts once", () => {
  const relay = (id, message) => comment({ id, body: body({ relayed_by: "claude", message }) });
  const first = find([relay("c-a", "cmsg_0123456789abcdef")]);
  assert.equal(first.ok, true);
  const used = new Set([`${first.approval.commentId}|${first.pair}`]);
  for (const ref of ["cmsg_0123456789abcdef", "https://claude.ai/code/project/x#cmsg_0123456789abcdef"]) {
    assert.match(find([relay("c-b", ref)], { used }).reason, /already used/, ref);
  }
  assert.equal(find([relay("c-c", "cmsg_fedcba9876543210")], { used }).ok, true);
  // Two messages in one conversation stay two messages.
  const link = n => `https://chatgpt.com/c/0123456789abcdef#message-${n}`;
  const one = find([relay("c-d", link(1))]);
  const spent = new Set([`${one.approval.commentId}|${one.pair}`]);
  assert.match(find([relay("c-e", link(1))], { used: spent }).reason, /already used/);
  assert.equal(find([relay("c-f", link(2))], { used: spent }).ok, true);
});
