import assert from "node:assert/strict";
import test from "node:test";
import { assessMissedChecks, checkObservation } from "../run-openclaw.mjs";

const TEN_MIN = 600_000;
const T0 = Date.parse("2026-12-31T08:46:00Z");
const run = (kinds, gap = TEN_MIN) => kinds.reduce(({ record, gaveUpAt }, kind, i) => {
  const { giveUp, fields } = assessMissedChecks(record, kind, T0 + i * gap);
  return { record: { ...record, ...fields }, gaveUpAt: gaveUpAt ?? (giveUp ? i + 1 : undefined) };
}, { record: {}, gaveUpAt: undefined });

test("an unreachable run is handed over after an hour, not re-checked for two days", () => {
  assert.equal(run(Array(18).fill("unreachable")).gaveUpAt, 7);
});
test("quick repeats inside the hour do not give up", () => {
  assert.equal(run(Array(18).fill("unreachable"), 60_000).gaveUpAt, undefined);
});
test("one good reading starts the count again", () => {
  const out = run([...Array(5).fill("unreachable"), "seen", ...Array(5).fill("unreachable")]);
  assert.equal(out.gaveUpAt, undefined);
  assert.equal(out.record.missedChecks, 5);
});
test("a run that is answering is never counted", () => {
  assert.deepEqual(assessMissedChecks({}, "seen", T0), { giveUp: false, fields: {} });
});
test("a local timeout neither counts nor resets", () => {
  const out = run([...Array(3).fill("unreachable"), "unknown", ...Array(2).fill("unreachable")]);
  assert.equal(out.record.missedChecks, 5);
  assert.equal(run(Array(18).fill("unknown")).gaveUpAt, undefined);
});
test("only a real reading of the run counts as seen", () => {
  const res = (body, timedOut = false) => checkObservation({ exitCode: 1, timedOut, stdout: body ? JSON.stringify(body) : "" });
  assert.equal(res({ pending: true, historyRead: true }), "seen");
  assert.equal(res({ pending: true, historyRead: true }, true), "seen");
  assert.equal(res({ pending: true, historyRead: false }), "unreachable");
  assert.equal(res({ pending: true }), "unknown");
  assert.equal(res(null, true), "unknown");
  assert.equal(res({ ok: false, error: "gateway connect failed" }), "unreachable");
});
