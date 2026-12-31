import assert from "node:assert/strict";
import test from "node:test";
import { grokOutOfUsage } from "../grok-usage.mjs";
import { decideUsageRetry } from "../../../vm/services/paperclip-sweeper.mjs";

const REFUSAL = 'Error: Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}';

test("Grok's own refusal counts as out of usage", () => {
  assert.equal(grokOutOfUsage({ exitCode: 1, stderr: REFUSAL }), true);
  assert.equal(grokOutOfUsage({ exitCode: 1, stderr: "", stdout: `${REFUSAL}\n` }), true);
});

test("anything else keeps the ordinary failure path", () => {
  for (const [name, res] of Object.entries({
    finished: { exitCode: 0, stdout: REFUSAL },
    timedOut: { exitCode: 1, timedOut: true, stderr: REFUSAL },
    quoted: { exitCode: 1, stderr: `The log said:\n${REFUSAL}` },
    trailing: { exitCode: 1, stderr: `${REFUSAL}\nMore output` },
    serverFault: { exitCode: 1, stderr: REFUSAL.replace(/402/g, "500") },
    textStatus: { exitCode: 1, stderr: REFUSAL.replace('"http_status": 402', '"http_status": "402"') },
    broken: { exitCode: 1, stderr: "Error: Internal error: {" },
    empty: {}, none: undefined,
  })) assert.equal(grokOutOfUsage(res), false, name);
});

test("the clean-up run waits on it instead of treating it as a crash", () => {
  const run = { id: "r1", status: "failed", finishedAt: "2026-12-31T12:00:00Z", error: REFUSAL };
  assert.equal(decideUsageRetry(run, undefined, Date.parse("2026-12-31T12:30:00Z")), "waiting");
  assert.equal(decideUsageRetry({ ...run, error: "HTTP 402 returned by the fixture page" }, undefined, Date.parse("2026-12-31T12:30:00Z")), null);
});
