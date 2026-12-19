// JOSA-996 (a): a run that waited in the queue still gets its full budget once the lease is granted.
import assert from "node:assert/strict";
import test from "node:test";
import { computeRemainingRunTimeoutMs, resolveBudgetStartMs } from "./run-budget.mjs";
import { leaseStartEnv } from "../worker/paperclip-pc-worker.mjs";

const MIN = 60_000;
const BUDGET = 14 * MIN; // run-openclaw's wrapper default (840 s)

test("(a) a run queued for more than 15 minutes gets its full budget once its lease starts", () => {
  const now = Date.parse("2026-12-19T10:30:00Z");
  const runStartedAtMs = now - 20 * MIN; // created/queued 20 min ago
  const env = leaseStartEnv({ claimedAt: now }); // the worker was granted the lease just now
  const budget = computeRemainingRunTimeoutMs({ defaultTimeoutMs: BUDGET, runStartedAtMs, env, nowMs: now });
  // The same budget as a run that never waited at all.
  const fresh = computeRemainingRunTimeoutMs({ defaultTimeoutMs: BUDGET, runStartedAtMs: now, env: {}, nowMs: now });
  assert.equal(budget.preExpired, false);
  assert.equal(budget.timeoutMs, fresh.timeoutMs);
  assert.ok(budget.timeoutMs >= 13 * MIN);
  assert.equal(budget.elapsedQueueMs, 0);
  assert.equal(budget.budgetStart, "lease");
});

test("the budget still runs down from the lease start, not forever", () => {
  const leaseAt = Date.parse("2026-12-19T10:00:00Z");
  const env = leaseStartEnv({ claimedAt: leaseAt });
  const mid = computeRemainingRunTimeoutMs({ defaultTimeoutMs: BUDGET, env, nowMs: leaseAt + 5 * MIN });
  assert.equal(mid.preExpired, false);
  assert.equal(mid.timeoutMs, BUDGET + MIN - 2 * MIN - 5 * MIN); // ceiling + 60 s margin, minus 120 s safety, minus 5 min used
  const late = computeRemainingRunTimeoutMs({ defaultTimeoutMs: BUDGET, env, nowMs: leaseAt + 14 * MIN });
  assert.equal(late.preExpired, true);
});

test("without a lease start, the old run-start behaviour is unchanged (the JOSA-949 failure)", () => {
  const now = Date.parse("2026-12-19T10:00:33Z");
  const budget = computeRemainingRunTimeoutMs({ defaultTimeoutMs: BUDGET, runStartedAtMs: now - 825_000, env: {}, nowMs: now });
  assert.equal(budget.preExpired, true);
  assert.equal(Math.round(budget.remainingServerMs / 1000), 75);
  assert.equal(budget.budgetStart, "run");
});

test("a bad or missing lease start falls back to the run start; the worker sets it only from a real claim", () => {
  assert.deepEqual(leaseStartEnv({}), {});
  assert.deepEqual(leaseStartEnv({ claimedAt: "soon" }), {});
  assert.equal(resolveBudgetStartMs({ runStartedAtMs: 5, env: { PAPERCLIP_LEASE_STARTED_AT: "nonsense" } }).source, "run");
  assert.equal(resolveBudgetStartMs({ env: {} }).source, "none");
});
