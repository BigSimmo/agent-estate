// Worker ESTOP expiry tests. Temp HERMES_ESTOP_PATH only; never touches the real %LOCALAPPDATA%\hermes\ESTOP.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const AI_RULES = process.env.AI_RULES_DIR || "C:\\Users\\joshs\\ai-rules";
const { setStop } = await import(pathToFileURL(path.join(AI_RULES, "scripts", "estop.mjs")).href);
const { checkFreezeMarker } = await import("../paperclip-pc-worker.mjs");

const HOUR = 3_600_000;
const NOW = Date.now();

function withEstop(write, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "worker-estop-"));
  const estopPath = path.join(dir, "ESTOP");
  try {
    write(estopPath);
    return fn({ freezeDir: dir, env: { HERMES_ESTOP_PATH: estopPath } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const check = (ctx, nowMs = Date.now()) => checkFreezeMarker({ ...ctx, nowMs });

test("active unexpired stop blocks", () => {
  withEstop((p) => setStop({ estopPath: p, forMs: 2 * HOUR, reason: "t" }), (c) => {
    const r = check(c);
    assert.equal(r.frozen, true);
    assert.equal(r.reason, "estop_freeze_active");
  });
});

test("expired stop passes", () => {
  withEstop((p) => setStop({ estopPath: p, forMs: HOUR, reason: "t", now: NOW - 3 * HOUR }), (c) => {
    assert.equal(check(c).frozen, false);
  });
});

test("active:false (released) passes", () => {
  withEstop((p) => writeFileSync(p, JSON.stringify({ active: false, reason: "released" })), (c) => {
    assert.equal(check(c).frozen, false);
  });
});

test("corrupt file blocks", () => {
  withEstop((p) => writeFileSync(p, "{not json"), (c) => {
    assert.equal(check(c).frozen, true);
  });
  withEstop((p) => {
    setStop({ estopPath: p, forMs: HOUR, reason: "t" });
    const body = JSON.parse(require_read(p));
    body.expires_at = "2099-01-01T00:00:00+08:00"; // tamper: digest no longer matches
    writeFileSync(p, JSON.stringify(body));
  }, (c) => {
    assert.equal(check(c).frozen, true);
  });
});

test("empty file with no expiry blocks while recent", () => {
  withEstop((p) => writeFileSync(p, ""), (c) => {
    assert.equal(check(c).frozen, true);
  });
});

test("no usable expiry lapses after the 7-day cap from write time", () => {
  withEstop((p) => {
    writeFileSync(p, "");
    const old = new Date(NOW - 8 * 24 * HOUR);
    utimesSync(p, old, old);
  }, (c) => {
    assert.equal(check(c).frozen, false);
  });
});

import { readFileSync } from "node:fs";
function require_read(p) { return readFileSync(p, "utf8"); }
