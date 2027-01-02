// Item 8 "mask and save": the worker's completion route end to end. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { PaperclipPcWorker } from "../paperclip-pc-worker.mjs";
import { applyItem8RoutePolicy } from "../phi-filter.mjs";
import { applyItem8RoutePolicy as applyOnServer } from "../../../vm/services/paperclip-phi.mjs";

// These tests cover the masking itself, so they run with josh's Paperclip patient switch on (its default is off).
const switchDir = mkdtempSync(path.join(os.tmpdir(), "item8-switch-"));
process.env.JOSH_FILTER_SWITCHES_PATH = path.join(switchDir, "filter-switches.json");
writeFileSync(process.env.JOSH_FILTER_SWITCHES_PATH, JSON.stringify({ paperclip_privacy_filter: true }));
test.after(() => rmSync(switchDir, { recursive: true, force: true }));

const WITHHELD = "output withheld: patient identifier check failed";
const AGENT = "hermes-cloud";
const auth = (expiresAt, agentId = AGENT) => ({ verified: true, verificationMethod: "upstream_agents_me", agentId, expiresAt });
const filler = "Slept well and ate breakfast with no concerns raised by staff overnight. ".repeat(6);

async function complete({ stdout, title = "", issue = null, grantMs = 60_000, runMs = 0, heartbeat, agentId = AGENT }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pc-item8-"));
  try {
    let beats = 0;
    let sent = null;
    const worker = new PaperclipPcWorker({
      workerId: "w", workerToken: "t", sidecarUrl: "http://sidecar.test", freezeDir: dir,
      worktreeBase: path.join(dir, "wt"), logFn: () => {}, heartbeatMs: 40,
      importFn: async () => ({ originEnv: () => ({}) }), heartbeatJitterFn: () => 0,
      fetchFn: async (url, init) => {
        if (url.endsWith("/heartbeat")) {
          beats += 1;
          return heartbeat ? heartbeat(beats) : Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000 } });
        }
        sent = JSON.parse(init.body);
        return Response.json({ ok: true, action: "complete", lease: { leaseId: "L1" } });
      },
    });
    const result = await worker.executeLease(
      { kind: "remote_run", leaseId: "L1", identifier: "JOSA-1", runId: "r1", skipGitWorktree: true, issueTitle: title,
        verifiedCallerAuth: auth(Date.now() + grantMs, agentId) },
      { issue, runnerOverride: async () => { await delay(runMs); return { exitCode: 0, stdout, stderr: "" }; } },
    );
    return { sent, result, beats };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const PAIR = "Patient: Test Person, UMRN: Z9999999. Plan unchanged.";

test("a renewed lease still masks and saves after the original expiry", async () => {
  const { sent, result, beats } = await complete({ stdout: PAIR, grantMs: 80, runMs: 250 });
  assert.ok(beats >= 2);
  assert.equal(result.status, "completed");
  assert.match(sent.summary, /Plan unchanged\./);
  assert.doesNotMatch(sent.summary, /Test Person|Z9999999/);
});

test("a failed, missing or mismatched renewal never saves the output", async () => {
  const start = Date.now();
  const lost = await complete({ stdout: PAIR, grantMs: 300, runMs: 600, heartbeat: (n) => {
    if (n === 1) return Response.json({ ok: true, lease: { leaseId: "L1", expiresAt: start + 300 } });
    throw new Error("offline");
  } });
  assert.equal(lost.sent, null);
  assert.equal(lost.result.status, "fenced");
  const unproven = await complete({ stdout: PAIR, heartbeat: () => Response.json({ ok: true, lease: { leaseId: "L1" } }) });
  assert.equal(unproven.sent, null);
  for (const receiptAuth of [auth(Date.now() + 60_000, "external-unlisted-bot"), { ...auth(Date.now() + 60_000), verified: false }, null]) {
    const other = await complete({ stdout: PAIR, heartbeat: () => Response.json({
      ok: true, lease: { leaseId: "L1", expiresAt: Date.now() + 60_000, verifiedCallerAuth: receiptAuth },
    }) });
    assert.equal(other.sent.summary, WITHHELD);
  }
  assert.equal((await complete({ stdout: PAIR, agentId: "external-unlisted-bot" })).sent.summary, WITHHELD);
});

test("a name in the output is never saved beside a number held in the task's title or description", async () => {
  const number = "Review of UMRN Z9999999";
  for (const prose of [
    "Test Person is settled. Plan unchanged.",
    "TEST PERSON is settled. Plan unchanged.",
    "Settled today. Reviewed with mrs test person. Plan unchanged.",
    `${filler}Later Test Person was settled. Plan unchanged.`,
  ]) {
    for (const where of [
      { title: number },
      { issue: { title: number } },
      { title: "Daily review", issue: { title: "Daily review", description: `${number}.\nWrite a progress note.` } },
    ]) {
      const { sent } = await complete({ stdout: prose, ...where });
      assert.doesNotMatch(sent.summary, /test person|Z9999999/i, `${prose.slice(-60)} ${JSON.stringify(where)}`);
      assert.ok(sent.summary === WITHHELD || /Plan unchanged\./.test(sent.summary));
    }
  }
  const saved = await complete({ stdout: "Test Person is settled. Plan unchanged.", title: number });
  assert.equal(saved.result.status, "completed");
  assert.match(saved.sent.summary, /is settled\. Plan unchanged\./);
});

test("a number in the output is never saved beside a name held in the task's title or description", async () => {
  for (const where of [{ title: "Test Person review" }, { issue: { description: "Write a note for Test Person" } }]) {
    const { sent } = await complete({ stdout: "Chart Z9999999 updated, test person settled. Plan unchanged.", ...where });
    assert.doesNotMatch(sent.summary, /Z9999999|test person/i);
  }
});

test("a name or number repeated far from the pair, or in another case, is masked too", async () => {
  const { sent, result } = await complete({
    stdout: `${PAIR} ${filler}Test Person asked for leave. ${filler}Chart Z9999999 filed. ${filler}Person, Test and test person seen.`,
  });
  assert.equal(result.status, "completed");
  assert.doesNotMatch(sent.summary, /test person|person, test|Z9999999/i);
  assert.match(sent.summary, /asked for leave/);
  assert.ok(sent.summary.includes(filler.trim()));
});

test("a hospital number repeated without its label is masked in the output", async () => {
  for (const [stdout, where] of [
    ["Chart ref 1234567 filed. Test Person MRN 1234567 is settled. Plan unchanged.", {}],
    ["Chart ref 1234567 filed. Test Person is settled. Plan unchanged.", { issue: { description: "Review of MRN 123-4567" } }],
  ]) {
    const { sent, result } = await complete({ stdout, ...where });
    assert.equal(result.status, "completed");
    assert.doesNotMatch(sent.summary, /1234567|test person/i);
    assert.match(sent.summary, /Plan unchanged\./);
  }
});

test("masking a large output stays quick", () => {
  const started = performance.now();
  for (const unit of ["Ab'", "Test Person ", "Name: ", "\n"]) {
    applyItem8RoutePolicy({ title: "Test Person UMRN Z9999999", body: unit.repeat(60_000 / unit.length) }, auth(Date.now() + 60_000));
  }
  assert.ok(performance.now() - started < 15_000);
});

test("task context alone does not withhold or alter output that names nobody", async () => {
  const issue = { description: `${PAIR} Medicare: 2123 45678 1` };
  const { sent, result } = await complete({ stdout: "Note saved. 3 checks passed.", issue });
  assert.equal(result.status, "completed");
  assert.equal(sent.summary, "Note saved. 3 checks passed.");
});

test("a pair that needs the task context is still hidden from an unlisted caller", () => {
  const res = applyItem8RoutePolicy({ body: "Test Person is settled." }, auth(Date.now() + 60_000, "external-unlisted-bot"),
    { context: { title: "Review of UMRN Z9999999" } });
  assert.equal(res.allowed, false);
  assert.equal(res.value, null);
});

test("the masking block is the same in the PC and VM copies", () => {
  const block = (file) => readFileSync(new URL(file, import.meta.url), "utf8")
    .match(/\/\/ --- Item 8 whole-payload masking[\s\S]*?\/\/ --- end Item 8 whole-payload masking/)?.[0].replaceAll("\r\n", "\n");
  const pc = block("../phi-filter.mjs");
  assert.ok(pc);
  assert.equal(pc, block("../../../vm/services/paperclip-phi.mjs"));
});

// The VM copy now follows the light rule: only the labelled number is hidden, and every dose stays.
test("a dose beside a hospital number is masked whole, and the same dose later stays whole", () => {
  const save = (apply, text) => apply({ text }, auth(Date.now() + 60_000)).value.text;
  const pcRange = save(applyItem8RoutePolicy, "Test Person MRN 1234567 5-10 mg given. Continue 5-10 mg nocte.");
  assert.doesNotMatch(pcRange.split("given")[0], /\d/);
  assert.match(pcRange, /Continue 5-10 mg nocte\.$/);
  const pcRatio = save(applyItem8RoutePolicy, "Test Person MRN 1234567 1:1000 12.5 mL given. Continue 1:1000 12.5 mL nocte.");
  assert.doesNotMatch(pcRatio, /1234567/);
  assert.match(pcRatio, /Continue 1:1000 12\.5 mL nocte\.$/);
  for (const dose of ["5-10 mg", "1:1000 12.5 mL"]) {
    assert.equal(save(applyOnServer, `Test Person MRN 1234567 ${dose} given. Continue ${dose} nocte.`),
      `Test Person MRN [patient number hidden] ${dose} given. Continue ${dose} nocte.`);
  }
});

test("masking a whole dose never leaves part of a spaced hospital number after it", () => {
  for (const apply of [applyItem8RoutePolicy, applyOnServer]) {
    for (const text of [
      "Test Person MRN 5778425 5-10 mg. 577 8425 reviewed",
      "Test Person MRN 5778425 5-10 mg - 5 778425 reviewed",
      "Test Person MRN 5778425 1:10,000 1 mL. 57 784 25 reviewed",
    ]) {
      const saved = apply({ text }, auth(Date.now() + 60_000)).value.text;
      if (apply === applyOnServer) {
        // Light rule: the labelled number is hidden; the dose and the later unlabelled digits pass unchanged.
        assert.equal(saved, text.replace("MRN 5778425", "MRN [patient number hidden]"));
        continue;
      }
      assert.doesNotMatch(saved, /577|778|784|8425|25/, saved);
      assert.match(saved, /reviewed$/);
    }
  }
});

test("the same holds when the name is only in the task the write is read beside", () => {
  const res = applyItem8RoutePolicy({ comment: "MRN 5778425 5-10 mg. 577 8425 reviewed" }, auth(Date.now() + 60_000),
    { context: { issueTitle: "Test Person", description: "", leaseDescription: "" } });
  assert.equal(res.outcome, "masked_own_agent");
  assert.doesNotMatch(res.value.comment, /577|8425/);
});
