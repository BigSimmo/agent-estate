import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

import { patchService } from "./patch-dot-offer-expiry.mjs";

const original = process.env.PAPERCLIP_DOT_TEST_SERVICES;
if (!original) throw new Error("Set PAPERCLIP_DOT_TEST_SERVICES to the unpacked 2026.1207.0 package/dist/services directory.");

const patch = name => patchService(name, readFileSync(join(original, name), "utf8"));
const executor = patch("native-runtime/native-session-executor.js");
const decision = executor.slice(executor.indexOf("let offerUnaccepted = false;"),
  executor.indexOf("const updated = await tx", executor.indexOf("let offerUnaccepted = false;")));

class NativeProviderTerminalFailure {
  constructor(code) {
    this.providerCode = code;
  }
}

function classify({ offers, kind = "openai_dot", code = "dot_assignment_expired", phase = "terminal_failure" }) {
  const row = { id: "run-1", companyId: "company-1", agentId: "dot-1" };
  const tx = {
    select: selection => ({ from: () => ({ where: predicates => {
      assert.match(selection.acceptancePossible, /'accept'[\s\S]*<> 'rejected'/);
      assert.deepEqual(predicates, [["runId", row.id], ["companyId", row.companyId], ["agentId", row.agentId]]);
      return { limit: max => offers.slice(0, max) };
    } }) }),
  };
  return runInNewContext(`(async () => { ${decision} return settledFailureCode; })()`, {
    phase, tx, Date, now: new Date(100), failureCode: "native_provider_terminal_failed",
    input: { execution: { provider: { kind }, binding: { runId: row.id, companyId: row.companyId, agentId: row.agentId } } },
    NativeProviderTerminalFailure, error: new NativeProviderTerminalFailure(code),
    dotRunnerAssignments: Object.fromEntries(["runId", "companyId", "agentId"].map(key => [key, key])),
    dotRunnerOperations: {},
    sql: parts => parts.join(""),
    eq: (column, value) => [column, value], and: (...predicates) => predicates,
  });
}

test("only an expired, never-accepted Dot offer becomes an actionable refusal", async () => {
  const expired = { acceptedAt: null, acceptBy: new Date(90), acceptancePossible: false };
  assert.equal(await classify({ offers: [expired] }), "dot_offer_unaccepted");
  for (const input of [
    { offers: [{ ...expired, acceptedAt: new Date(80) }] },
    { offers: [{ ...expired, acceptancePossible: true }] },
    { offers: [{ ...expired, acceptBy: new Date(110) }] },
    { offers: [{ ...expired, acceptBy: null }] },
    { offers: [] },
    { offers: [expired, expired] },
    { offers: [expired], kind: "grok_bot" },
    { offers: [expired], phase: "retryable_failure" },
    { offers: [expired], code: "native_runner_process_exited" },
  ]) {
    assert.equal(await classify(input), "native_provider_terminal_failed");
  }
  assert.match(executor, /unblockDescriptor: \{ owner: "board", action: "Dot did not accept/);
});

test("automatic continuation excludes the new code and preserves other provider failures", () => {
  const policy = patch("continuation-cause.js");
  const start = policy.indexOf("export const PERSON_OWNED_FAILURE_CODES");
  const end = policy.indexOf("export const RESTART_CLASS_FAILURE_CODES");
  const code = runInNewContext(policy.slice(start, end).replaceAll("export ", "") + "isPersonOwnedFailureCode");
  assert.equal(code("dot_offer_unaccepted"), true);
  assert.equal(code("native_provider_terminal_failed"), false);
});

test("direct settlement and status reconciliation keep genuine failures visible", () => {
  const completion = patch("heartbeat/run-completion.js");
  const idleRule = completion.match(/keepIdleOnFailure: (nativeTerminalFailureCode === [\s\S]*?isWorkspaceSyncConflictFailure\(thrownMessage\)),/)[1];
  const status = patch("heartbeat/agent-status.js");
  const settle = status.slice(status.indexOf("function settledStatus("), status.indexOf("function publishStatus("));
  const reconcile = status.match(/const nextStatus = (settledStatus\(lastRun[^;]+\));/)[1];
  for (const [errorCode, expected] of [["dot_offer_unaccepted", "idle"], ["native_provider_terminal_failed", "error"]]) {
    assert.equal(runInNewContext(settle + `settledStatus("failed", ${idleRule})`, {
      nativeTerminalFailureCode: errorCode,
      nonRetryablePreflightFailureCode: () => null, err: {}, isWorkspaceSyncConflictFailure: () => false, thrownMessage: "",
    }), expected);
    assert.equal(runInNewContext(settle + reconcile, { lastRun: { status: "failed", errorCode } }), expected);
  }
});

test("an upstream anchor change stops staging", () => {
  assert.throws(() => patchService("native-runtime/native-session-executor.js", executor), /Unexpected anchor/);
});
