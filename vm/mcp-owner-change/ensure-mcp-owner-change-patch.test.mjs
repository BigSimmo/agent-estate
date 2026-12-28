// Stand-in tests for the uninstalled owner-change MCP patch. No live Paperclip.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import {
  boundStep,
  canonicalV2,
  createIsolatedBoard,
  issueVersion,
} from "./verified-change.mjs";
import { loadOwnerPublicKeys } from "../../pc/adapters/owner-approval.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "ensure-mcp-owner-change-patch.mjs");
const ORIGINAL = `import { expandedMcpCapabilities } from "./expanded-capabilities.js";
import { McpApiError, McpCapabilityError, stable } from "./contracts.js";
export { McpApiError, McpCapabilityError };
const fileTransferCapabilities = [];
export const publicMcpCapabilities = [
    ...expandedMcpCapabilities, ...fileTransferCapabilities,
];
publicMcpCapabilities.push({
    name: "paperclip_search_api",
    run: async (_p, a) => ({ operations: publicMcpCapabilities.filter(c => !["paperclip_search_api", "paperclip_call_api"].includes(c.name)).map(c => c.name) }),
});
export function createPublicMcpExecutor(receipts, principal, api) {
    return async (name, input) => {
        if (name === "paperclip_call_api") {
            name = input.operationId;
            input = input.arguments;
        }
        const capability = publicMcpCapabilities.find((c) => c.name === name);
        if (!capability)
            throw new McpCapabilityError("Unknown Paperclip operation.");
        const previous = receipts.get(input.requestId);
        if (previous) {
            if (previous.args !== stable(input)) throw new McpCapabilityError("requestId was already used with different arguments.");
            return previous.result;
        }
        const result = await capability.run(principal, input, api);
        receipts.set(input.requestId, { args: stable(input), result });
        return result;
    };
}
`;
const ROUTES = `import { publicMcpCapabilities } from "../services/public-mcp/capabilities.js";
export const listTools = (agentConnection, principal) => [...(agentConnection ? [] : publicMcpCapabilities).map((c) => ({ name: c.name }))];
export const callTool = (agentConnection, name, call) => {
  if (!call && agentConnection) throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection.");
  return name;
};
class McpOAuthError extends Error {}
`;
const ZOD = `const s = () => new Proxy(function () {}, { get: (_t, k) => k === "then" ? undefined : s(), apply: () => s() }); export const z = s();`;
const CONTRACTS = `import { z } from "zod";
export class McpCapabilityError extends Error {}
export class McpApiError extends Error { constructor(status, details = {}) { super("api"); this.status = status; this.details = details; } }
export function stable(value) {
    return JSON.stringify(value, (_key, item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item;
        return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
    });
}
export const company = { companyId: z.uuid() }; export const requestId = z.uuid();`;

const NOW = Date.parse("2026-12-27T15:00:00.000Z");
const kp = generateKeyPairSync("ed25519");
const rawPub = kp.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

function fixture(t, original = ORIGINAL) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-owner-change-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = path.join(root, "node_modules/@paperclipai/server");
  const dir = path.join(server, "dist/services/public-mcp");
  const zod = path.join(root, "node_modules/zod");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(zod, { recursive: true });
  fs.writeFileSync(path.join(server, "package.json"), '{"type":"module"}');
  fs.writeFileSync(path.join(zod, "package.json"), '{"name":"zod","type":"module","exports":"./index.js"}');
  fs.writeFileSync(path.join(zod, "index.js"), ZOD);
  fs.writeFileSync(path.join(dir, "contracts.js"), CONTRACTS);
  fs.writeFileSync(path.join(dir, "expanded-capabilities.js"), "export const expandedMcpCapabilities = [];");
  fs.writeFileSync(path.join(dir, "capabilities.js"), original);
  const routes = path.join(server, "dist/routes/public-mcp.js");
  fs.mkdirSync(path.dirname(routes), { recursive: true });
  fs.writeFileSync(routes, ROUTES);
  fs.writeFileSync(path.join(server, "dist/app.js"), 'import "./routes/public-mcp.js";');
  fs.chmodSync(root, 0o755);
  const keyFile = path.join(root, "keys.json");
  fs.writeFileSync(keyFile, JSON.stringify({ "test-k1": rawPub }));
  const env = {
    ...process.env,
    PAPERCLIP_RUNTIME_DIR: root,
    PAPERCLIP_PATCH_BACKUP_DIR: path.join(root, "backup"),
    OWNER_APPROVAL_PUBKEYS_PATH: keyFile,
  };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
  return { root, dir, env, routes, run, target: path.join(dir, "capabilities.js"), keyFile };
}

function sign(record) {
  const rec = { ...record };
  delete rec.sig;
  rec.sig = edSign(null, canonicalV2(rec), kp.privateKey).toString("base64");
  return rec;
}

test("apply, check, repeat and undo restore the stand-in connector", (t) => {
  const f = fixture(t);
  assert.equal(f.run("--check").status, 1);
  const first = f.run();
  assert.match(first.stdout, /: applied/, first.stderr);
  assert.equal(f.run("--check").status, 0);
  assert.match(f.run().stdout, /already applied/);
  assert.match(f.run("--undo").stdout, /removed/);
  assert.equal(fs.readFileSync(f.target, "utf8"), ORIGINAL);
  assert.equal(fs.readFileSync(f.routes, "utf8"), ROUTES);
  assert.equal(fs.existsSync(path.join(f.dir, "owner-change-capabilities.js")), false);
});

test("apply refuses to publish a stage with different ownership", (t) => {
  const f = fixture(t);
  const preload = path.join(f.root, "stage-ownership.mjs");
  fs.writeFileSync(preload, `import fs from "node:fs";
const lstat = fs.lstatSync;
fs.lstatSync = (file, options) => {
  const stat = lstat(file, options);
  if (stat && String(file).includes(".mcp-owner-change-stage-")) stat.uid += 1;
  return stat;
};`);
  const apply = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, script], {
    env: f.env,
    encoding: "utf8",
  });
  assert.equal(apply.status, 1, apply.stderr);
  assert.match(apply.stderr, /staged package ownership or permissions differ/);
  assert.equal(fs.readFileSync(f.target, "utf8"), ORIGINAL);
  assert.equal(fs.readFileSync(f.routes, "utf8"), ROUTES);
  assert.equal(fs.existsSync(path.join(f.dir, "owner-change-capabilities.js")), false);
});

test("undo restores the original app when the installed connector fails to load", (t) => {
  const f = fixture(t);
  const apply = f.run();
  assert.equal(apply.status, 0, apply.stderr);
  fs.appendFileSync(path.join(f.root, "node_modules/@paperclipai/server/dist/app.js"), `
import { publicMcpCapabilities } from "./services/public-mcp/capabilities.js";
if (publicMcpCapabilities.some(({ name }) => name === "paperclip_apply_verified_owner_change")) {
  throw new Error("simulated failure of the installed connector");
}
`);
  const check = f.run("--check");
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stderr, /simulated failure of the installed connector/);
  const undo = f.run("--undo");
  assert.equal(undo.status, 0, undo.stderr);
  assert.equal(fs.readFileSync(f.target, "utf8"), ORIGINAL);
  assert.equal(fs.readFileSync(f.routes, "utf8"), ROUTES);
});

test("a pre-existing verifier is preserved by apply and undo", (t) => {
  const f = fixture(t);
  const verifier = path.join(f.dir, "owner-approval.mjs");
  fs.writeFileSync(verifier, "// installed by another component\n");
  const apply = f.run();
  assert.equal(apply.status, 1);
  assert.match(apply.stderr, /added-file paths already exist/);
  assert.equal(f.run("--undo").status, 0);
  assert.equal(fs.readFileSync(verifier, "utf8"), "// installed by another component\n");
  assert.equal(fs.readFileSync(f.target, "utf8"), ORIGINAL);
  assert.equal(fs.readFileSync(f.routes, "utf8"), ROUTES);
});

test("undo preserves the entire connector when a managed file changed", (t) => {
  const f = fixture(t);
  const install = f.run();
  assert.equal(install.status, 0, install.stderr);
  const verifier = path.join(f.dir, "owner-approval.mjs");
  fs.appendFileSync(verifier, "\n// later operator change\n");
  const before = [f.target, f.routes, verifier].map((file) => fs.readFileSync(file, "utf8"));
  const undo = f.run("--undo");
  assert.equal(undo.status, 1);
  assert.match(undo.stderr, /package changed after install/);
  assert.deepEqual([f.target, f.routes, verifier].map((file) => fs.readFileSync(file, "utf8")), before);
});

test("checks require the tracked install record", (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const receipt = path.join(f.root, "backup", "active-install.json");
  fs.renameSync(receipt, path.join(f.root, "stand-in-backup.json"));
  for (const args of [["--check"], [], ["--undo"]]) {
    const result = f.run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /complete install backup/);
  }
  assert.match(fs.readFileSync(f.target, "utf8"), /ownerChangeMcpCapabilities/);
});

test("apply and undo respect the runtime lock", (t) => {
  const f = fixture(t);
  const lock = path.resolve(f.dir, "../..", ".mcp-owner-change.lock");
  fs.writeFileSync(lock, "", { flag: "wx" });
  for (const args of [[], ["--undo"]]) {
    const result = f.run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /installer lock exists/);
  }
  assert.ok(fs.existsSync(lock));
  assert.equal(fs.readFileSync(f.target, "utf8"), ORIGINAL);
  assert.equal(fs.readFileSync(f.routes, "utf8"), ROUTES);
});

test("an unfamiliar connector is left alone", (t) => {
  const f = fixture(t, "export const publicMcpCapabilities = [];\n");
  const original = fs.readFileSync(f.target, "utf8");
  assert.equal(f.run().status, 1);
  assert.equal(fs.readFileSync(f.target, "utf8"), original);
});

test("patched connector exposes one operation that calls applyVerifiedOwnerChange", async (t) => {
  const f = fixture(t);
  assert.match(f.run().stdout, /: applied/);
  const { createPublicMcpExecutor } = await import(pathToFileURL(f.target));
  const { ownerChangeSettings } = await import(pathToFileURL(path.join(f.dir, "owner-change-capabilities.js")));
  const board = createIsolatedBoard({ now: NOW });
  const stop = path.join(f.root, "ESTOP");
  Object.assign(ownerChangeSettings, {
    board,
    estopFile: stop,
    keysPath: f.keyFile,
    receipts: board.receipts,
  });
  const issue = board.issues.get("JOSA-EDIT");
  const change = { title: "Ordinary fixture edit, approved" };
  const record = sign({
    v: 1,
    id: "mcp-edit-1",
    kind: "typed",
    words: "yes, change the title of JOSA-EDIT",
    claude_msg_id: "msg-mcp-edit-1",
    said_at: "2026-12-27T22:50:00+08:00",
    issued_at: "2026-12-27T22:50:00+08:00",
    expires_at: "2026-12-27T23:50:00+08:00",
    scope: {
      targets: [issue.identifier],
      steps: [boundStep({ action: "edit", change, issue, executor: "grok-bot", requestId: "11111111-1111-4111-8111-111111111111" })],
    },
    risk: "low",
    key_id: "test-k1",
  });
  const person = { actor: { type: "board" }, grant: { id: "conn-1" } };
  const execute = createPublicMcpExecutor(new Map(), person, async () => issue);
  const input = {
    companyId: "c",
    taskId: issue.id,
    requestId: "11111111-1111-4111-8111-111111111111",
    action: "edit",
    change,
    issueVersion: issueVersion(issue),
    executor: "grok-bot",
    record,
  };
  const result = await execute("paperclip_apply_verified_owner_change", input);
  assert.equal(result.ok, true);
  assert.equal(result.issue.title, "Ordinary fixture edit, approved");
  assert.equal(result.audit.executedBy, "grok-bot");
  const again = await execute("paperclip_apply_verified_owner_change", input);
  assert.equal(again.issue.title, "Ordinary fixture edit, approved");
  assert.equal(board.mutations, 1);

  await assert.rejects(
    execute("paperclip_apply_verified_owner_change", { ...input, requestId: "22222222-2222-4222-8222-222222222222", change: { status: "in_progress" } }),
    /in_progress/,
  );
  fs.writeFileSync(stop, "stopped\n");
  await assert.rejects(
    execute("paperclip_apply_verified_owner_change", { ...input, requestId: "33333333-3333-4333-8333-333333333333" }),
    /Emergency stop/,
  );
  fs.rmSync(stop);
  const { listTools, callTool } = await import(pathToFileURL(f.routes));
  assert.deepEqual(listTools(true, { actor: { type: "agent", channel: "grok-bot" } }).map((c) => c.name), [
    "paperclip_apply_verified_owner_change",
  ]);
  assert.equal(callTool(true, "paperclip_apply_verified_owner_change", null), "paperclip_apply_verified_owner_change");
  assert.throws(() => callTool(true, "paperclip_search_tasks", null), /access_denied|unavailable on the agent connection/);

  const agentPrincipal = { actor: { type: "agent", channel: "grok-bot" }, grant: { id: "conn-agent" } };
  const agentExec = createPublicMcpExecutor(new Map(), agentPrincipal, async () => issue);
  const agentResult = await agentExec("paperclip_apply_verified_owner_change", {
    ...input,
    requestId: "44444444-4444-4444-8444-444444444444",
    issueVersion: issueVersion(board.issues.get("JOSA-EDIT")),
    record: sign({
      ...record,
      id: "mcp-edit-agent",
      scope: {
        targets: [issue.identifier],
        steps: [boundStep({
          action: "edit",
          change,
          issue: board.issues.get("JOSA-EDIT"),
          requestId: "44444444-4444-4444-8444-444444444444",
          executor: "grok-bot",
        })],
      },
    }),
  });
  assert.equal(agentResult.ok, true);
  assert.equal(agentResult.audit.executedBy, "grok-bot");
  await assert.rejects(
    agentExec("paperclip_apply_verified_owner_change", {
      ...input,
      requestId: "44444444-4444-4444-8444-444444444445",
      executor: "not-an-agent",
    }),
    /not authorised|unauthorised-executor/,
  );

  const review = board.issues.get("JOSA-2090");
  review.reviewEvidence = null;
  await assert.rejects(
    execute("paperclip_apply_verified_owner_change", {
      companyId: "c",
      taskId: review.id,
      requestId: "55555555-5555-4555-8555-555555555555",
      action: "close-done",
      change: { status: "done", acceptCompletedReview: true },
      issueVersion: issueVersion(review),
      executor: "codex",
      record: sign({
        ...record,
        id: "mcp-close-missing",
        scope: {
          targets: [review.identifier],
          steps: [boundStep({
            action: "close-done",
            change: { status: "done", acceptCompletedReview: true },
            issue: review,
            requestId: "55555555-5555-4555-8555-555555555555",
            executor: "codex",
          })],
        },
      }),
    }),
    /missing-review-evidence/,
  );
  assert.equal(board.issues.get("JOSA-2090").status, "blocked");
  assert.equal(loadOwnerPublicKeys({ path: f.keyFile }).size, 1);
});

function liveIssue(overrides = {}) {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    identifier: "JOSA-2090",
    companyId: "c",
    title: "Independent review of agent-estate PR 519",
    description: "Live-shaped fixture. Not the live issue.",
    status: "blocked",
    statusVersion: 3,
    updatedAt: "2026-12-27T09:22:18.701Z",
    executionState: {
      status: "pending",
      currentStageId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      currentStageType: "review",
      lastDecisionId: null,
      lastDecisionOutcome: null,
    },
    ...overrides,
  };
}

function liveApi(state) {
  return async (_principal, method, url, body) => {
    state.calls.push({ method, url, body });
    const issuePath = `/issues/${state.issue.id}`;
    if (method === "GET" && url === issuePath) return structuredClone(state.issue);
    if (method === "GET" && url.startsWith(`${issuePath}/comments`)) return { comments: structuredClone(state.comments) };
    if (method === "GET" && url === `${issuePath}/documents`) return { documents: [...state.documents.keys()].map((key) => ({ key })) };
    if (method === "GET" && url.startsWith(`${issuePath}/documents/`)) {
      const key = decodeURIComponent(url.slice(`${issuePath}/documents/`.length));
      if (!state.documents.has(key)) {
        const error = new Error("missing document");
        error.status = 404;
        throw error;
      }
      return { key, body: state.documents.get(key) };
    }
    if (method === "GET" && url === `${issuePath}/runs`) return { runs: structuredClone(state.runs) };
    if (method === "PATCH" && url === issuePath) {
      if (state.failPatch) {
        state.failPatch = false;
        const error = new Error("PATCH failed");
        error.status = 500;
        throw error;
      }
      if (state.issue.executionState?.status === "pending" && body?.status && !body?.comment) {
        const error = new Error("MCP_REVIEW_REQUIRED");
        error.status = 409;
        throw error;
      }
      if (Number.isInteger(body?.expectedStatusVersion) && Number.isInteger(state.issue.statusVersion)
        && body.expectedStatusVersion !== state.issue.statusVersion) {
        const error = new Error("issue-version-changed");
        error.status = 409;
        throw error;
      }
      state.patches += 1;
      if (typeof body.title === "string") state.issue.title = body.title;
      if (typeof body.description === "string") state.issue.description = body.description;
      if (typeof body.status === "string") state.issue.status = body.status;
      if (typeof body.comment === "string") {
        state.comments.push({ id: `c-${state.comments.length + 1}`, body: body.comment });
        if (body.status === "done") {
          state.issue.executionState = {
            ...state.issue.executionState,
            status: "completed",
            lastDecisionId: `decision-${state.patches}`,
            lastDecisionOutcome: "approved",
            currentStageType: null,
          };
        }
      }
      state.issue.updatedAt = `2026-12-27T15:00:0${state.patches}.000Z`;
      if (Number.isInteger(state.issue.statusVersion)) state.issue.statusVersion += 1;
      state.wakes.push(...(body?.resume || body?.reopen ? ["wake"] : []));
      return structuredClone(state.issue);
    }
    if (method === "PUT" && url.startsWith(`${issuePath}/documents/`)) {
      if (state.failReceipt) {
        if (!state.keepReceiptDown) state.failReceipt = false;
        const error = new Error("receipt store failed");
        error.status = 500;
        throw error;
      }
      const key = decodeURIComponent(url.slice(`${issuePath}/documents/`.length));
      state.documents.set(key, body.body);
      return { key, body: body.body };
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
}

async function liveHarness(t, { comments, issue } = {}) {
  const f = fixture(t);
  assert.match(f.run().stdout, /: applied/);
  const { createPublicMcpExecutor } = await import(pathToFileURL(f.target));
  const caps = await import(pathToFileURL(path.join(f.dir, "owner-change-capabilities.js")));
  const state = {
    issue: liveIssue(issue),
    comments: comments ?? [{ id: "c-review", body: "Independent review complete. REVIEW: APPROVE d6fcf633b209c11503efea2d3c3081c612410e54" }],
    documents: new Map(),
    runs: [{ id: "ad5db3a7-6b85-41f6-a99f-595f05745bee", status: "failed", exitCode: 75 }],
    calls: [],
    patches: 0,
    wakes: [],
    failPatch: false,
    failReceipt: false,
    keepReceiptDown: false,
  };
  Object.assign(caps.ownerChangeSettings, {
    board: null,
    estopFile: path.join(f.root, "ESTOP"),
    keysPath: f.keyFile,
    receipts: new Map(),
  });
  const principal = { actor: { type: "agent", channel: "codex" }, grant: { id: "conn-live" } };
  const api = liveApi(state);
  const execute = createPublicMcpExecutor(new Map(), principal, api);
  return { f, caps, state, execute, principal, api, createPublicMcpExecutor };
}

function closeInput(state, requestId, executor = "codex") {
  const change = { status: "done", acceptCompletedReview: true };
  const issued = new Date().toISOString();
  const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  return {
    companyId: "c",
    taskId: state.issue.id,
    requestId,
    action: "close-done",
    change,
    issueVersion: issueVersion(state.issue),
    executor,
    record: sign({
      v: 1,
      id: `live-${requestId}`,
      kind: "typed",
      words: "yes, close JOSA-2090",
      claude_msg_id: `msg-${requestId}`,
      said_at: issued,
      issued_at: issued,
      expires_at: expires,
      scope: {
        targets: [state.issue.identifier],
        steps: [boundStep({ action: "close-done", change, issue: state.issue, executor, requestId })],
      },
      risk: "low",
      key_id: "test-k1",
    }),
  };
}

test("authorised agent can submit a signed close on the live-shaped path", async (t) => {
  const { state, execute } = await liveHarness(t);
  const input = closeInput(state, "66666666-6666-4666-8666-666666666666");
  const result = await execute("paperclip_apply_verified_owner_change", input);
  assert.equal(result.ok, true);
  assert.equal(result.audit.executedBy, "codex");
  assert.equal(state.issue.status, "done");
});

test("live path persists the review decision, audit comment and receipt", async (t) => {
  const { state, execute } = await liveHarness(t);
  const input = closeInput(state, "77777777-7777-4777-8777-777777777777");
  await execute("paperclip_apply_verified_owner_change", input);
  const patch = state.calls.find((call) => call.method === "PATCH");
  assert.equal(patch.body.status, "done");
  assert.equal(patch.body.expectedStatusVersion, 3);
  assert.match(patch.body.comment, /approved_by=josh executed_by=codex/);
  assert.match(patch.body.comment, /Accepted completed review evidence for head d6fcf633b209c11503efea2d3c3081c612410e54/);
  assert.doesNotMatch(patch.body.comment, /REVIEW: APPROVE/);
  assert.equal(patch.body.expectedExecutionStageId, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  assert.equal(state.issue.executionState.lastDecisionOutcome, "approved");
  assert.equal(state.comments.some((comment) => comment.body.includes("executed_by=codex")), true);
  assert.equal(state.documents.has("voc-77777777-7777-4777-8777-777777777777"), true);
  assert.equal(state.wakes.length, 0);
  assert.equal(state.runs[0].id, "ad5db3a7-6b85-41f6-a99f-595f05745bee");
  const stored = JSON.parse(state.documents.get("voc-77777777-7777-4777-8777-777777777777"));
  assert.equal(stored.result.issue.updatedAt, state.issue.updatedAt);
  assert.equal(stored.result.audit.after.version, state.issue.updatedAt);
});

test("durable receipt survives a restart and does not apply the change twice", async (t) => {
  const { caps, state, execute, principal, api, createPublicMcpExecutor } = await liveHarness(t);
  const input = closeInput(state, "88888888-8888-4888-8888-888888888888");
  const first = await execute("paperclip_apply_verified_owner_change", input);
  caps.ownerChangeSettings.receipts = new Map();
  const restarted = createPublicMcpExecutor(new Map(), principal, api);
  const replay = await restarted("paperclip_apply_verified_owner_change", input);
  assert.equal(replay.issue.status, first.issue.status);
  assert.equal(state.patches, 1);
  assert.equal(state.issue.status, "done");
});

test("durable receipt requires the original company and exact request id", async (t) => {
  const { state, execute, principal, api, createPublicMcpExecutor } = await liveHarness(t);
  const input = closeInput(state, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
  await execute("paperclip_apply_verified_owner_change", input);
  const restarted = createPublicMcpExecutor(new Map(), principal, api);
  await assert.rejects(restarted("paperclip_apply_verified_owner_change", { ...input, companyId: "other" }), /idempotency-conflict/);
  await assert.rejects(restarted("paperclip_apply_verified_owner_change", { ...input, requestId: input.requestId.toUpperCase() }), /idempotency-conflict/);
  assert.equal(state.patches, 1);
});

test("live close is refused when review evidence cannot be found", async (t) => {
  const { state, execute } = await liveHarness(t, {
    comments: [{ id: "c-note", body: "No independent review line is present." }],
  });
  await assert.rejects(
    execute("paperclip_apply_verified_owner_change", closeInput(state, "99999999-9999-4999-8999-999999999999")),
    /missing-review-evidence/,
  );
  assert.equal(state.issue.status, "blocked");
  assert.equal(state.patches, 0);
  assert.equal(state.documents.size, 0);
});

test("a failed live PATCH is not cached as a successful receipt", async (t) => {
  const { state, execute } = await liveHarness(t);
  const input = closeInput(state, "aaaaaaa1-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
  state.failPatch = true;
  await assert.rejects(execute("paperclip_apply_verified_owner_change", input), /PATCH failed/);
  assert.equal(state.issue.status, "blocked");
  assert.equal(state.patches, 0);
  state.issue.title = "Changed after the failed write";
  state.issue.updatedAt = "2026-12-27T16:00:00.000Z";
  await assert.rejects(execute("paperclip_apply_verified_owner_change", input), /issue-version-changed/);
  assert.equal(state.issue.title, "Changed after the failed write");
  assert.equal(state.issue.status, "blocked");
  assert.equal(state.patches, 0);
});

test("a committed PATCH is recovered when receipt storage fails", async (t) => {
  const { caps, state, execute, principal, api, createPublicMcpExecutor } = await liveHarness(t);
  const input = closeInput(state, "aaaaaaa2-aaaa-4aaa-8aaa-aaaaaaaaaaa2");
  state.failReceipt = true;
  const first = await execute("paperclip_apply_verified_owner_change", input);
  assert.equal(first.ok, true);
  assert.equal(state.issue.status, "done");
  assert.equal(state.patches, 1);
  caps.ownerChangeSettings.receipts = new Map();
  const restarted = createPublicMcpExecutor(new Map(), principal, api);
  const replay = await restarted("paperclip_apply_verified_owner_change", input);
  assert.equal(replay.issue.status, "done");
  assert.equal(replay.issue.updatedAt, state.issue.updatedAt);
  assert.equal(state.patches, 1);
});

test("the live result uses the version Paperclip stored", async (t) => {
  const { state, execute } = await liveHarness(t);
  const result = await execute("paperclip_apply_verified_owner_change", closeInput(state, "aaaaaaa3-aaaa-4aaa-8aaa-aaaaaaaaaaa3"));
  assert.equal(result.issue.updatedAt, "2026-12-27T15:00:01.000Z");
  assert.equal(result.audit.after.version, "2026-12-27T15:00:01.000Z");
  assert.equal(result.issue.executionState.lastDecisionOutcome, "approved");
});

test("recovery refuses a retry whose change or version differs from the committed audit", async (t) => {
  const { state, execute, principal, api, createPublicMcpExecutor } = await liveHarness(t);
  const input = closeInput(state, "bbbbbbb1-bbbb-4bbb-8bbb-bbbbbbbbbbb1");
  state.failReceipt = true;
  state.keepReceiptDown = true;
  await execute("paperclip_apply_verified_owner_change", input);
  assert.equal(state.issue.status, "done");
  const restarted = createPublicMcpExecutor(new Map(), principal, api);
  await assert.rejects(
    restarted("paperclip_apply_verified_owner_change", {
      ...input,
      change: { status: "done", acceptCompletedReview: true, title: "Different title" },
    }),
    /idempotency-conflict/,
  );
  assert.equal(state.documents.size, 0);
  assert.equal(state.patches, 1);
});

test("recovery returns the committed snapshot after a later issue change", async (t) => {
  const { state, execute, principal, api, createPublicMcpExecutor } = await liveHarness(t);
  const input = closeInput(state, "bbbbbbb2-bbbb-4bbb-8bbb-bbbbbbbbbbb2");
  state.failReceipt = true;
  state.keepReceiptDown = true;
  const first = await execute("paperclip_apply_verified_owner_change", input);
  assert.equal(first.issue.status, "done");
  state.issue.status = "todo";
  state.issue.title = "Reopened after the close";
  state.issue.updatedAt = "2026-12-27T17:00:00.000Z";
  const restarted = createPublicMcpExecutor(new Map(), principal, api);
  const replay = await restarted("paperclip_apply_verified_owner_change", input);
  assert.equal(replay.issue.status, "done");
  assert.notEqual(replay.issue.title, "Reopened after the close");
  assert.notEqual(replay.issue.updatedAt, "2026-12-27T17:00:00.000Z");
  assert.equal(state.patches, 1);
});

test("an agent connection with no supported channel cannot submit an owner approval", async (t) => {
  const { state, createPublicMcpExecutor, api } = await liveHarness(t);
  const unnamed = createPublicMcpExecutor(new Map(), { actor: { type: "agent" }, grant: { id: "conn-unnamed" } }, api);
  await assert.rejects(
    unnamed("paperclip_apply_verified_owner_change", closeInput(state, "bbbbbbb3-bbbb-4bbb-8bbb-bbbbbbbbbbb3")),
    /not authorised/,
  );
  assert.equal(state.patches, 0);
});

test("an owner-change audit comment is not treated as independent review evidence", async (t) => {
  const { state, execute } = await liveHarness(t, {
    comments: [{
      id: "c-audit",
      body: "[verified-owner-change] approved_by=josh executed_by=codex\nAccepted completed review evidence REVIEW: APPROVE d6fcf633b209c11503efea2d3c3081c612410e54",
    }],
  });
  await assert.rejects(
    execute("paperclip_apply_verified_owner_change", closeInput(state, "bbbbbbb4-bbbb-4bbb-8bbb-bbbbbbbbbbb4")),
    /missing-review-evidence/,
  );
  assert.equal(state.issue.status, "blocked");
  assert.equal(state.patches, 0);
});

test("a title-only live edit refuses concurrent description and status revision drift at the same timestamp", async (t) => {
  const harness = await liveHarness(t, {
    comments: [],
    issue: {
      status: "todo",
      executionState: null,
      title: "Ordinary live edit",
      description: "Original description",
    },
  });
  const { state, principal, api, createPublicMcpExecutor } = harness;
  const change = { title: "Approved title" };
  const input = {
    companyId: "c",
    taskId: state.issue.id,
    requestId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbb5",
    action: "edit",
    change,
    issueVersion: issueVersion(state.issue),
    executor: "codex",
    record: sign({
      v: 1,
      id: "live-title-edit",
      kind: "typed",
      words: "yes, change the title",
      claude_msg_id: "msg-live-title-edit",
      said_at: new Date().toISOString(),
      issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      scope: {
        targets: [state.issue.identifier],
        steps: [boundStep({ action: "edit", change, issue: state.issue, executor: "codex", requestId: "bbbbbbb5-bbbb-4bbb-8bbb-bbbbbbbbbbb5" })],
      },
      risk: "low",
      key_id: "test-k1",
    }),
  };
  let reads = 0;
  const racingApi = async (who, method, url, body) => {
    const result = await api(who, method, url, body);
    if (method === "GET" && url === `/issues/${state.issue.id}`) {
      reads += 1;
      if (reads === 1) {
        state.issue.description = "Concurrent description";
        state.issue.statusVersion += 1;
      }
    }
    return result;
  };
  const execute = createPublicMcpExecutor(new Map(), principal, racingApi);
  await assert.rejects(execute("paperclip_apply_verified_owner_change", input), /issue-version-changed/);
  assert.equal(state.issue.description, "Concurrent description");
  assert.equal(state.issue.title, "Ordinary live edit");
  assert.equal(state.patches, 0);
});
