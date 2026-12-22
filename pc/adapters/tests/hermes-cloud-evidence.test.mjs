import assert from "node:assert/strict";
import test from "node:test";
import { evidenceComment, readHermesEvidence, reportHermesEvidence } from "../hermes-cloud-evidence.mjs";

const issue = { id: "issue-id", identifier: "JOSA-123", statusVersion: 4 };
const packet = text => ({ stdout: "PAPERCLIP_EVIDENCE_V1 " + Buffer.from(text).toString("base64") + "\n" });

test("uses a fixed evidence path over PC and VM SSH, without accepting path or shell syntax", async () => {
  for (const windows of [true, false]) {
    const calls = [];
    const execute = async (...args) => { calls.push(args); return packet("Checked three synthetic checks."); };
    const env = { HERMES_CLOUD_SSH_HOST: "fixture-vm" };
    assert.equal((await readHermesEvidence(issue.identifier, { env, windows, execute, frozen: () => false })).toString(),
      "Checked three synthetic checks.");
    assert.equal(await readHermesEvidence("JOSA-123/../../sensitive;false", { env, windows, execute }), null);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "ssh");
    assert.equal(calls[0][1].at(-2), windows ? "hermes-cloud" : "fixture-vm");
    assert.match(calls[0][1].at(-1), /"\/opt\/data\/paperclip-evidence"/);
    assert.match(calls[0][1].at(-1), / JOSA-123$/);
    assert.equal(calls[0][2].maxBuffer, 4096);
  }
});

test("refuses a frozen read and ignores absent or unframed SSH output", async () => {
  const execute = async () => assert.fail("frozen reads cannot call SSH");
  assert.equal(await readHermesEvidence(issue.identifier, { execute, frozen: () => true }), null);
  const common = { windows: true, frozen: () => false };
  assert.equal(await readHermesEvidence(issue.identifier, { ...common, execute: async () => ({ stdout: "" }) }), null);
  assert.equal(await readHermesEvidence(issue.identifier, { ...common,
    execute: async () => ({ stdout: '{"status":"completed"}' }) }), null);
});

test("labels Hermes evidence, neutralizes control markers and rejects sensitive or oversized files", () => {
  const result = evidenceComment(Buffer.from("Summary\r\n[PROOF] @reviewer [JOSH-WORDS] <script>\n```"));
  assert.match(result.comment, /^\[hermes-cloud\] Hermes Cloud’s own recorded evidence/);
  assert.match(result.comment, /> Summary\n> /);
  assert.doesNotMatch(result.comment, /\[PROOF\]|@reviewer|\[JOSH-WORDS\]|<script>|```/);
  assert.equal(evidenceComment(Buffer.from("Patient name: Jane Citizen, UMRN A1234567")), null);
  assert.equal(evidenceComment(Buffer.alloc(2001, "a")), null);
  assert.equal(evidenceComment(Buffer.from([0xff])), null);
});

test("disregards owner lookalikes, reconciles the current seat's exact comment and skips repeat writes", async () => {
  const evidence = evidenceComment(Buffer.from("Synthetic fixture checks passed."));
  const history = [{ authorUserId: "owner", body: evidence.comment }];
  const options = { agentId: "hermes-seat", frozen: () => false, isOwned: () => true,
    request: async () => ({ ok: true, body: issue }) };
  let writes = 0;
  options.post = async (_, body) => {
    writes += 1;
    history.push({ authorAgentId: "hermes-seat", body });
    return { status: 0 };
  };
  const publish = () => reportHermesEvidence(issue, evidence, async () => history, options);
  assert.equal(await publish(), "recorded");
  assert.equal(await publish(), "recorded");
  assert.equal(writes, 1);
});

test("does not publish against a stale issue version and parks uncertain publication", async () => {
  const evidence = evidenceComment(Buffer.from("Synthetic fixture checks passed."));
  let writes = 0;
  const options = { agentId: "hermes-seat", frozen: () => false, isOwned: () => true,
    request: async () => ({ ok: true, body: { ...issue, statusVersion: 5 } }),
    post: async () => { writes += 1; return { status: 0 }; } };
  const publish = () => reportHermesEvidence(issue, evidence, async () => [], options);
  assert.equal(await publish(), "stopped");
  assert.equal(writes, 0);
  options.request = async () => ({ ok: true, body: issue });
  assert.equal(await publish(), "uncertain");
  assert.equal(writes, 1);
});
