import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  JOSH_USER_ID, MARKER, checkComment, findCoveringApproval, loadUsed, parseBlock, promptPair, recordUsed,
} from "../owner-approval.mjs";
import { pendingApproval, waitingNote } from "../run-hermes-cloud.mjs";

const ISSUE = "issue-uuid-1";
const NOW = Date.parse("2026-12-13T03:00:00Z");
const EVENT = {
  command: "MCP tool 'mcp__crosswalk__post' on UNTRUSTED server 'crosswalk' wants to run. This tool is write-capable.",
  description: "Server 'crosswalk' is configured 'trust: untrusted'.",
  request_id: "req-1",
};

function body(over = {}) {
  const f = {
    plan: "JOSA-500", allow: "crosswalk/post", scope: "post the weekly summary",
    words: '"yes post it"', said_in: "Claude app, AI System", said_at: "2026-12-13T10:40:00+08:00", ...over,
  };
  return `Relaying.\n${MARKER}\n${Object.entries(f).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join("\n")}`;
}
function comment(over = {}) {
  return { id: "c1", issueId: ISSUE, authorUserId: JOSH_USER_ID, authorAgentId: null,
    createdAt: "2026-12-13T02:41:00.000Z", body: body(), ...over };
}
const opts = { issueId: ISSUE, issueIdentifier: "JOSA-500", event: EVENT, now: NOW };

test("prompt pair is read from the Hermes MCP prompt, namespaced tool names included", () => {
  assert.equal(promptPair(EVENT), "crosswalk/post");
  assert.equal(promptPair({ command: "MCP tool 'outlook_send_draft' on UNTRUSTED server 'outlook-local' wants to run." }),
    "outlook-local/outlook_send_draft");
  assert.equal(promptPair({ command: "rm -rf /tmp/x", description: "dangerous command" }), null);
  assert.equal(promptPair(null), null);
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

test("wrong issue, tool not allowed, expired, future, no timezone, ESTOP release all refuse", () => {
  assert.match(checkComment(comment({ body: body({ plan: "JOSA-1" }) }), opts).reason, /different issue/);
  assert.match(checkComment(comment({ issueId: "x" }), opts).reason, /another issue/);
  assert.match(findCoveringApproval([comment({ body: body({ allow: "crosswalk/read" }) })], opts).reason, /does not cover/);
  assert.match(checkComment(comment(), { ...opts, now: NOW + 3 * 3600e3 }).reason, /older than/);
  assert.match(checkComment(comment({ body: body({ said_at: "2026-12-13T11:30:00+08:00" }) }), opts).reason, /future/);
  assert.match(checkComment(comment({ body: body({ said_at: "2026-12-13T10:40:00" }) }), opts).reason, /timezone/);
  assert.match(checkComment(comment({ body: body({ scope: "release the ESTOP" }) }), opts).reason, /ESTOP/);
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

test("newest valid approval wins; non-MCP prompts are never relayed", () => {
  const older = comment({ id: "c0", createdAt: "2026-12-13T02:20:00.000Z", body: body({ allow: "crosswalk/read" }) });
  assert.equal(findCoveringApproval([older, comment()], opts).approval.commentId, "c1");
  assert.match(findCoveringApproval([comment()], { ...opts, event: { command: "git push" } }).reason, /not an MCP/);
});

test("adapter helpers: pending approval and the waiting note", () => {
  assert.equal(pendingApproval({ status: "running", approval: EVENT }), null);
  assert.deepEqual(pendingApproval({ status: "waiting_for_approval", approval: EVENT }), EVENT);
  const note = waitingNote(EVENT, "JOSA-500", "no approval from Josh on this issue");
  assert.match(note, /crosswalk\/post/);
  assert.match(note, /\[JOSH-APPROVAL v1\]\nplan: JOSA-500\nallow: crosswalk\/post/);
  assert.match(waitingNote({ command: "git push" }, "JOSA-500", ""), /not relayable/);
});
