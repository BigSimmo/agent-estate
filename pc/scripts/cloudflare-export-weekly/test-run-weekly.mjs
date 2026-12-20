import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CORE, checkExport, prune, redact, retry, stamp } from "./run-weekly.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cfw-"));

test("prune keeps the newest 8 dated folders and leaves everything else", () => {
  const root = tmp();
  for (let i = 1; i <= 10; i++) fs.mkdirSync(path.join(root, `202701${String(i).padStart(2, "0")}-1000`));
  for (const n of ["notes", "20270101-1000.partial"]) fs.mkdirSync(path.join(root, n));
  fs.writeFileSync(path.join(root, "20260101-1000"), "a file");
  assert.deepEqual(prune(root), ["20270102-1000", "20270101-1000"]);
  assert.equal(fs.readdirSync(root).length, 11);
  assert.deepEqual(prune(root), []);
});

test("prune never follows a link out of the folder", () => {
  const root = tmp(), outside = tmp();
  fs.writeFileSync(path.join(outside, "keep.txt"), "x");
  fs.symlinkSync(outside, path.join(root, "20200101-1000"), "junction");
  for (let i = 1; i <= 9; i++) fs.mkdirSync(path.join(root, `2027010${i}-1000`));
  assert.deepEqual(prune(root), ["20270101-1000"]);
  assert.ok(fs.existsSync(path.join(outside, "keep.txt")));
});

test("checkExport needs all 7 JSON files and rejects a leaked credential", () => {
  const dir = tmp();
  for (const f of CORE) fs.writeFileSync(path.join(dir, f), "[]");
  assert.equal(CORE.length, 7);
  assert.equal(checkExport(dir, ["sekrit"]), 7);
  fs.mkdirSync(path.join(dir, "workers"));
  fs.writeFileSync(path.join(dir, "workers", "a.js"), "x sekrit y");
  assert.throws(() => checkExport(dir, ["sekrit"]), /credential/);
  fs.unlinkSync(path.join(dir, "dns.json"));
  assert.throws(() => checkExport(dir, []));
});

test("redact and stamp", () => {
  assert.equal(redact("a sekrit b sekrit", ["sekrit", undefined]), "a <redacted> b <redacted>");
  assert.equal(stamp(new Date(2027, 0, 3, 9, 5)), "20270103-0905");
});

test("retry gives up after the last try and returns the first success", async () => {
  let n = 0;
  assert.equal(await retry(async () => { if (++n < 3) throw new Error("busy"); return "ok"; }, { tries: 3, waitMs: 1 }), "ok");
  await assert.rejects(retry(async () => { throw new Error("busy"); }, { tries: 2, waitMs: 1 }), /busy/);
});
