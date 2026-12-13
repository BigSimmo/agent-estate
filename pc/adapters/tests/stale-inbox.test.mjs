import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { staleInboxReason } from "../run-hermes-cloud.mjs";

function inbox(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "inbox-"));
  mkdirSync(path.join(dir, "new"));
  for (const [name, ageMin] of files) {
    const f = path.join(dir, "new", name);
    writeFileSync(f, "x");
    const t = (Date.now() - ageMin * 60_000) / 1000;
    utimesSync(f, t, t);
  }
  return dir;
}

test("empty or missing inbox is not stale", () => {
  const dir = inbox([]);
  try { assert.equal(staleInboxReason(dir), ""); } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.equal(staleInboxReason(path.join(tmpdir(), "no-such-inbox-xyz")), "");
});

test("fresh job is not stale", () => {
  const dir = inbox([["PLAN-a.md", 3]]);
  try { assert.equal(staleInboxReason(dir), ""); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("job waiting over 15 min means the collector is down", () => {
  const dir = inbox([["PLAN-a.md", 2], ["PLAN-b.md", 40]]);
  try { assert.match(staleInboxReason(dir), /not picking up jobs \(oldest waiting job is 40 min old\)/); }
  finally { rmSync(dir, { recursive: true, force: true }); }
});

test("non-job files are ignored", () => {
  const dir = inbox([["notes.tmp", 90]]);
  try { assert.equal(staleInboxReason(dir), ""); } finally { rmSync(dir, { recursive: true, force: true }); }
});
