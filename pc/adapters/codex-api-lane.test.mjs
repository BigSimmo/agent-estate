import test from "node:test";
import assert from "node:assert/strict";
import { resolveCodexApiLane } from "./codex-api-lane.mjs";

const now = Date.parse("2026-12-20T00:00:00Z");
const fresh = (o = {}) => () => JSON.stringify({ checkedAt: "2026-12-19T23:30:00Z", spendUsd: 12.5, capUsd: 200, paused: false, ...o });
const env = { PAPERCLIP_CODEX_HOME: "C:\\lane" };

test("lane off when PAPERCLIP_CODEX_HOME unset: normal plan, no env change", () => {
  const r = resolveCodexApiLane({ env: {}, nowMs: now, readFile: () => { throw new Error("must not read"); } });
  assert.deepEqual(r, { active: false, allowed: true, envPatch: {} });
});
test("fresh state under cap: allowed and CODEX_HOME set", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: fresh() });
  assert.equal(r.allowed, true);
  assert.deepEqual(r.envPatch, { CODEX_HOME: "C:\\lane" });
});
test("paused flag blocks", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: fresh({ paused: true }) });
  assert.equal(r.allowed, false); assert.equal(r.reason, "spend_cap_reached");
});
test("spend at cap blocks even if paused flag false", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: fresh({ spendUsd: 200 }) });
  assert.equal(r.allowed, false); assert.equal(r.reason, "spend_cap_reached");
});
test("missing state file fails closed", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: () => { throw new Error("ENOENT"); } });
  assert.equal(r.allowed, false); assert.equal(r.reason, "spend_guard_state_unreadable");
});
test("stale state (>3h) fails closed", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: fresh({ checkedAt: "2026-12-19T20:00:00Z" }) });
  assert.equal(r.allowed, false); assert.equal(r.reason, "spend_guard_state_stale");
});
test("invalid numbers fail closed", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: fresh({ spendUsd: "x" }) });
  assert.equal(r.allowed, false); assert.equal(r.reason, "spend_guard_state_invalid");
});
test("blocked results never set CODEX_HOME", () => {
  const r = resolveCodexApiLane({ env, nowMs: now, readFile: fresh({ paused: true }) });
  assert.deepEqual(r.envPatch, {});
});

import { checkHermesApiSpendGuard } from "./codex-api-lane.mjs";
test("hermes lane off: allowed without reading state", () => {
  const r = checkHermesApiSpendGuard({ env: {}, nowMs: now, readFile: () => { throw new Error("must not read"); } });
  assert.deepEqual(r, { active: false, allowed: true });
});
test("hermes lane on, under cap: allowed", () => {
  const r = checkHermesApiSpendGuard({ env: { PAPERCLIP_HERMES_API_LANE: "1" }, nowMs: now, readFile: fresh() });
  assert.equal(r.allowed, true);
});
test("hermes lane on, paused or stale or missing: blocked", () => {
  for (const rf of [fresh({ paused: true }), fresh({ spendUsd: 250 }), fresh({ checkedAt: "2026-12-19T01:00:00Z" }), () => { throw new Error("x"); }]) {
    const r = checkHermesApiSpendGuard({ env: { PAPERCLIP_HERMES_API_LANE: "1" }, nowMs: now, readFile: rf });
    assert.equal(r.allowed, false);
  }
});
