import assert from "node:assert/strict";
import test from "node:test";
import { assessMissedChecks } from "../run-openclaw.mjs";

const TEN_MIN = 600_000;
const T0 = Date.parse("2026-12-31T08:46:00Z");
const run = (kinds, gap = TEN_MIN) => kinds.reduce(({ record, gaveUpAt }, kind, i) => {
  const { giveUp, fields } = assessMissedChecks(record, kind, T0 + i * gap);
  return { record: { ...record, ...fields }, gaveUpAt: gaveUpAt ?? (giveUp ? i + 1 : undefined) };
}, { record: {}, gaveUpAt: undefined });

test("an unreachable run is handed over after an hour, not re-checked for two days", () => {
  assert.equal(run(Array(18).fill("retry_later")).gaveUpAt, 7);
});
test("quick repeats inside the hour do not give up", () => {
  assert.equal(run(Array(18).fill("retry_later"), 60_000).gaveUpAt, undefined);
});
test("one good reading starts the count again", () => {
  const out = run([...Array(5).fill("retry_later"), "pending", ...Array(5).fill("retry_later")]);
  assert.equal(out.gaveUpAt, undefined);
  assert.equal(out.record.missedChecks, 5);
});
test("a run that is answering is never counted", () => {
  assert.deepEqual(assessMissedChecks({}, "pending", T0), { giveUp: false, fields: {} });
});
