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
import { McpApiError, McpCapabilityError } from "./contracts.js";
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
        if (receipts.has(input.requestId))
            return receipts.get(input.requestId);
        const result = await capability.run(principal, input, api);
        receipts.set(input.requestId, result);
        return result;
    };
}
`;
const ROUTES = `import { publicMcpCapabilities } from "../services/public-mcp/capabilities.js";
export const listTools = (agentConnection, principal) => [...(agentConnection ? [] : publicMcpCapabilities).map((c) => ({ name: c.name }))];
`;
const ZOD = `const s = () => new Proxy(function () {}, { get: (_t, k) => k === "then" ? undefined : s(), apply: () => s() }); export const z = s();`;
const CONTRACTS = `import { z } from "zod";
export class McpCapabilityError extends Error {}
export class McpApiError extends Error { constructor(status, details = {}) { super("api"); this.status = status; this.details = details; } }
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
  return { root, dir, routes, run, target: path.join(dir, "capabilities.js"), keyFile };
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
  assert.equal(fs.existsSync(path.join(f.dir, "owner-change-capabilities.js")), false);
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
      steps: [boundStep({ action: "edit", change, issueVersion: issueVersion(issue), executor: "grok-bot" })],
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
  const agentExec = createPublicMcpExecutor(new Map(), { actor: { type: "agent" }, grant: { id: "conn-1" } }, async () => issue);
  await assert.rejects(
    agentExec("paperclip_apply_verified_owner_change", { ...input, requestId: "44444444-4444-4444-8444-444444444444" }),
    /agent connection/,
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
            issueVersion: issueVersion(review),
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
