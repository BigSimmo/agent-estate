// Single use of a signed owner approval across workers, processes and a damaged ledger. Made-up key and records only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalV2, claimOwnerApproval, claimOwnerApprovalOnTask, findOwnerApprovalForRun, loadRunLedger, MARKER_V2, NO_APPROVAL_TEXT, usedDocumentKey, withOwnerApprovalLine } from "../owner-approval.mjs";

// A task that has not changed: its log holds only the creation entry.
const UNCHANGED = [{ action: "issue.created", createdAt: "2020-01-01T00:00:00Z" }];

const ADAPTERS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(path.join(os.tmpdir(), "single-use-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const dir = () => { const d = path.join(root, String(n++)); mkdirSync(d); return d; };
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keys = new Map([["k", publicKey]]);
const now = Date.now();
const record = { v: 1, id: "made-up-1", kind: "typed", msg_ref: "m", words: "yes", said_at: new Date(now - 1000).toISOString(),
  expires_at: new Date(now + 3600e3).toISOString(), scope: { targets: ["JOSA-1"], steps: ["openclaw-run"] }, risk: "low", key_id: "k", sig: "x" };
record.sig = sign(null, canonicalV2(record), privateKey).toString("base64");
const comments = [{ id: "c1", createdAt: record.said_at, body: `${MARKER_V2} ${JSON.stringify(record)}` }];
const find = (ledgerPath, target = "cloud", extra = {}) =>
  findOwnerApprovalForRun(comments, { issue: { identifier: "JOSA-1" }, activity: UNCHANGED, target, publicKeys: keys, now, ledgerPath, ...extra });

// Paperclip's document rules: first create 201, second 409, a locked document redirects the write to another key.
function board() {
  const docs = new Map();
  const put = (key, body) => {
    if (docs.get(key)?.locked) return { status: 201, body: { key: `${key}-2`, latestRevisionNumber: 1 } };
    if (docs.has(key) && !body.baseRevisionId) return { status: 409, body: { error: "Document update requires baseRevisionId" } };
    docs.set(key, body);
    return { status: 201, body: { key, latestRevisionNumber: 1 } };
  };
  const get = key => (docs.has(key) ? { status: 200, body: { key, body: docs.get(key).body } } : { status: 404, body: {} });
  const fetchApi = async (route, { method, body } = {}) => { const key = route.split("/documents/")[1]; return method === "PUT" ? put(key, body) : get(key); };
  return { docs, put, get, fetchApi };
}

test("an approval used by one worker is refused by another worker with its own ledger", async () => {
  const b = board(), pc = path.join(dir(), "l"), server = path.join(dir(), "l");
  const first = find(pc, "local"), second = find(server, "cloud");
  assert.equal(second.ok, true);
  assert.equal((await claimOwnerApprovalOnTask(first, { issueId: "i1", fetchApi: b.fetchApi })).ok, true);
  assert.deepEqual(await claimOwnerApprovalOnTask(second, { issueId: "i1", fetchApi: b.fetchApi }), { ok: false, reason: "already-used" });
  assert.equal(find(pc).reason, "already-used");
  assert.equal(b.docs.size, 1);
});

test("workers claiming at the same time: one wins", async () => {
  const b = board();
  const got = await Promise.all(Array.from({ length: 5 }, () => claimOwnerApprovalOnTask(find(path.join(dir(), "l")), { issueId: "i1", fetchApi: b.fetchApi })));
  assert.equal(got.filter(r => r.ok).length, 1);
});

test("anything but a clear first create on the task is refused, and leaves the local ledger alone", async () => {
  const l = path.join(dir(), "l"), m = find(l), key = usedDocumentKey(m.claimKey);
  const locked = board(); locked.docs.set(key, { locked: true });
  const answers = [locked.fetchApi, async () => { throw new Error("down"); }, async () => ({ status: 0, body: null }), async () => undefined,
    async () => ({ status: 403, body: {} }), async () => ({ status: 201, body: null }),
    async () => ({ status: 200, body: { key, latestRevisionNumber: 2 } })];
  for (const fetchApi of answers) {
    assert.deepEqual(await claimOwnerApprovalOnTask(m, { issueId: "i1", fetchApi }), { ok: false, reason: "task-record-unavailable", stop: true });
  }
  assert.equal((await claimOwnerApprovalOnTask(m, { fetchApi: board().fetchApi })).ok, false);
  assert.equal((await claimOwnerApprovalOnTask(m, { issueId: "i1" })).ok, false);
  assert.equal((await claimOwnerApprovalOnTask({}, { issueId: "i1", fetchApi: board().fetchApi })).reason, "no-claim-key");
  assert.equal(existsSync(l), false);
  assert.equal((await claimOwnerApprovalOnTask(m, { issueId: "i1", fetchApi: board().fetchApi })).ok, true);
});

test("a lost reply is settled by reading the record back: ours counts, another run's does not", async () => {
  const l = path.join(dir(), "l"), m = find(l), b = board();
  const lost = async (route, o) => { const r = await b.fetchApi(route, o); return o.method === "PUT" ? { status: 500, body: null } : r; };
  assert.equal((await claimOwnerApprovalOnTask(m, { issueId: "i1", fetchApi: lost })).ok, true);
  const refusedWrite = async (route, o) => (o.method === "PUT" ? { status: 500, body: null } : b.fetchApi(route, o));
  assert.deepEqual(await claimOwnerApprovalOnTask(find(path.join(dir(), "l")), { issueId: "i1", fetchApi: refusedWrite }), { ok: false, reason: "already-used" });
});

test("a local folder that cannot be written is found before the approval is used up", async () => {
  const l = path.join(dir(), "l"), m = find(l), b = board();
  writeFileSync(`${l}.claims`, "a file where the folder belongs");
  assert.deepEqual(await claimOwnerApprovalOnTask(m, { issueId: "i1", fetchApi: b.fetchApi }), { ok: false, reason: "ledger-unwritable", stop: true });
  assert.equal(b.docs.size, 0);
});

test("a yes that is not for the disk command in the task is explained in the prompt, with the line that will work", () => {
  const out = withOwnerApprovalLine("Clear-Disk -Number 9", comments, { issue: { identifier: "JOSA-1" }, activity: UNCHANGED, target: "cloud", publicKeys: keys, now, ledgerPath: path.join(dir(), "l") });
  assert.equal(out.line, null);
  assert.ok(out.prompt.includes(NO_APPROVAL_TEXT));
  assert.match(out.prompt, /\nApproval ref: target=JOSA-1 step=openclaw-run hard=unrecoverable-delete\n/);
  assert.doesNotMatch(withOwnerApprovalLine("Clear-Disk -Number 9", [], { issue: { identifier: "JOSA-1" }, publicKeys: keys, now }).prompt, /Approval ref/);
});

test("the task document key fits Paperclip's rule and differs per approval", () => {
  assert.match(usedDocumentKey("a|JOSA-1|openclaw-run"), /^zz-approval-used-[a-p]{40}$/);
  assert.notEqual(usedDocumentKey("a|JOSA-1|openclaw-run"), usedDocumentKey("b|JOSA-1|openclaw-run"));
});

test("of 8 processes claiming one approval on one computer, exactly one wins", async () => {
  for (let round = 0; round < 5; round++) {
    const d = dir(), ledger = path.join(d, "l"), go = path.join(d, "go");
    const code = `import {existsSync} from "node:fs"; const M=await import(${JSON.stringify(pathToFileURL(path.join(ADAPTERS, "owner-approval.mjs")).href)});
      process.stdout.write("r"); while(!existsSync(${JSON.stringify(go)})); console.log(M.claimOwnerApproval("k|JOSA-1|openclaw-run",{ledgerPath:${JSON.stringify(ledger)}}).ok?"WON":"lost");`;
    let ready = 0;
    const out = await Promise.all(Array.from({ length: 8 }, () => new Promise(res => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", code]); let o = "";
      c.stdout.on("data", x => { o += x; if (String(x).startsWith("r") && ++ready === 8) writeFileSync(go, ""); });
      c.on("close", () => res(o));
    })));
    assert.equal(out.filter(o => o.includes("WON")).length, 1);
    assert.equal(loadRunLedger(ledger).size, 1);
  }
});

test("a claim that stopped before its ledger line still counts as used; other approvals are unaffected", () => {
  const l = path.join(dir(), "l");
  assert.equal(claimOwnerApproval("a|x|y", { ledgerPath: l }).ok, true);
  rmSync(l);
  assert.equal(claimOwnerApproval("a|x|y", { ledgerPath: l }).reason, "already-used");
  assert.equal(claimOwnerApproval("b|x|y", { ledgerPath: l }).ok, true);
});

test("a half-written ledger line refuses and is reported once", () => {
  const l = path.join(dir(), "l"), seen = [];
  appendFileSync(l, '{"key":"old|JOSA-9|openc');
  assert.equal(find(l, "local", { onRefusal: (...a) => seen.push(a) }).reason, "ledger-unreadable");
  assert.deepEqual(seen, [["ledger-unreadable", ""]]);
});

// The real adapter, twice, as two computers (own home folder each) against one stand-in Paperclip. The gateway helper is
// replaced by a stub that saves the prompt it was given.
test("run-openclaw: one approval across computers, and across a failed recording", { skip: process.platform === "win32" }, async () => {
  const live = path.join(dir(), "adapters");
  mkdirSync(live);
  for (const f of readdirSync(ADAPTERS)) if (f.endsWith(".mjs") && !f.startsWith("test-")) cpSync(path.join(ADAPTERS, f), path.join(live, f));
  cpSync(path.join(ADAPTERS, "../../vm/services/paperclip-completion-evidence.mjs"), path.join(live, "paperclip-completion-evidence.mjs"));
  writeFileSync(path.join(live, "openclaw-dpapi-task.py"),
    'import json,os,sys\na=sys.argv\nif "send" in a:\n  open(os.environ["HOME"]+"/prompt","w").write(a[a.index("send")+1])\nprint(json.dumps({"ok":True,"reply":"Finished."}))\n');
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("base64");
  const keyFile = path.join(dir(), "keys.json"); writeFileSync(keyFile, JSON.stringify({ k: pub }));
  const secret = path.join(dir(), "stub"); writeFileSync(secret, "made-up");
  const issue = { id: "i1", identifier: "JOSA-1", companyId: "co", assigneeAgentId: "me", status: "in_progress", statusVersion: 1,
    executionRunId: "run1", checkoutRunId: "run1", title: "t", description: "Tidy the made-up folder." };
  let b = board(), putsDown = false, stopOnPut = null;
  let activity = UNCHANGED;
  const log = [];
  const server = createServer((req, res) => {
    let raw = ""; req.on("data", x => { raw += x; }); req.on("end", () => {
      const url = req.url; log.push(`${req.method} ${url}`);
      let r = { status: 404, body: {} };
      if (req.method === "PUT" && stopOnPut) writeFileSync(stopOnPut, "made-up stop");
      if (req.method === "PUT") r = putsDown ? { status: 500, body: {} } : b.put(url.split("/documents/")[1], JSON.parse(raw));
      else if (req.method !== "GET") r = { status: 200, body: { id: "x" } };
      else if (url.includes("/heartbeat-runs/")) r = { status: 200, body: { id: "run1", contextSnapshot: { issueId: "i1", wakeReason: "issue_assigned" } } };
      else if (url.includes("/comments")) r = { status: 200, body: comments };
      else if (url.includes("/activity")) r = { status: 200, body: activity };
      else if (url.includes("/documents")) r = { status: 200, body: [] };
      else if (/\/issues\/i1$/.test(url)) r = { status: 200, body: issue };
      res.writeHead(r.status, { "content-type": "application/json" }); res.end(JSON.stringify(r.body));
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  try {
    const run = async ({ home = dir(), sent = true } = {}) => {
      const env = { PATH: process.env.PATH, HOME: home, PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_API_KEY: "made-up",
        PAPERCLIP_RUN_ID: "run1", PAPERCLIP_AGENT_ID: "me", PAPERCLIP_COMPANY_ID: "co", PAPERCLIP_OPENCLAW_NO_REWAKE: "1", HERMES_FREEZE_DIR: home, OWNER_APPROVAL_PUBKEYS_PATH: keyFile,
        OPENCLAW_DEVICE_KEY_FILE: secret, OPENCLAW_CLOUD_TOKEN_FILE: secret };
      const out = await new Promise(res => {
        const c = spawn(process.execPath, [path.join(live, "run-openclaw.mjs"), "--target", "cloud"], { env }); let o = "";
        c.stdout.on("data", x => { o += x; }); c.stderr.on("data", x => { o += x; }); c.on("close", () => res(o));
      });
      assert.equal(existsSync(path.join(home, "prompt")), sent, `${out}\n${log.join("\n")}`);
      return !sent ? { out } : { out, prompt: readFileSync(path.join(home, "prompt"), "utf8") };
    };
    const first = await run(), second = await run();
    assert.match(first.prompt, /owner approval already given: made-up-1/);
    assert.ok(second.prompt.includes(NO_APPROVAL_TEXT));
    assert.doesNotMatch(second.prompt, /owner approval already given/);
    assert.match(second.out, /not claimed: already-used/);
    // The real job starter: a document added since, or a log that arrives a page at a time, cancels the approval; a comment does not.
    const later = action => [{ action, createdAt: new Date().toISOString(), details: { key: "plan" } }, ...UNCHANGED];
    for (const list of [later("issue.document_created"), later("issue.updated").map(e => ({ ...e, details: { title: "New" } })),
      { activity: UNCHANGED, nextCursor: "c2" }, null]) {
      b = board(); activity = list;
      const cancelled = await run();
      assert.ok(cancelled.prompt.includes(NO_APPROVAL_TEXT), JSON.stringify(list));
      assert.match(cancelled.out, /owner approval refused: task-changed/);
    }
    b = board(); activity = later("issue.comment_added");
    assert.match((await run()).prompt, /owner approval already given: made-up-1/);
    activity = UNCHANGED;
    // The use cannot be recorded: nothing is sent, and the same computer can still deliver the approval later.
    b = board(); putsDown = true;
    const home = dir();
    assert.match((await run({ home, sent: false })).out, /task-record-unavailable; nothing sent/);
    assert.ok(log.some(l => l.startsWith("PATCH ")), log.join("\n"));
    putsDown = false;
    assert.match((await run({ home })).prompt, /owner approval already given: made-up-1/);
    // A stop pressed while the approval is being recorded: nothing is sent, and the task can be sent once it is lifted.
    b = board();
    const stopped = dir();
    stopOnPut = path.join(stopped, "ESTOP");
    assert.match((await run({ home: stopped, sent: false })).out, /estop_freeze_active/);
    rmSync(stopOnPut); stopOnPut = null;
    assert.ok((await run({ home: stopped })).prompt.includes(NO_APPROVAL_TEXT));
  } finally { server.close(); }
});
