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

// Josh, 19 Dec 2026: a stop with no end time holds until Josh lifts it, however old it is.
test("a stop with no end time still blocks after 9 days", () => {
  const then = NOW - 9 * 24 * HOUR;
  const writers = {
    "written by estop.mjs": (p) => setStop({ estopPath: p, reason: "t", now: then }),
    "empty file": (p) => writeFileSync(p, ""),
    "plain words": (p) => writeFileSync(p, "stop"),
    "no expires_at": (p) => writeFileSync(p, JSON.stringify({ active: true, reason: "t", created_at: new Date(then).toISOString() })),
  };
  for (const [name, write] of Object.entries(writers)) {
    withEstop((p) => { write(p); utimesSync(p, new Date(then), new Date(then)); }, (c) => {
      const r = check(c);
      assert.equal(r.frozen, true, name);
      assert.equal(r.expiresAt, null, name); // the cloud is told no end either
    });
  }
});

import { readFileSync } from "node:fs";
function require_read(p) { return readFileSync(p, "utf8"); }
