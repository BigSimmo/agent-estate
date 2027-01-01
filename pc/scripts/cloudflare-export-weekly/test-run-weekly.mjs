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

function goodExport() {
  const dir = tmp();
  for (const f of CORE) fs.writeFileSync(path.join(dir, f), f === "pages.json" ? "[]" : '[{"name":"made-up"}]');
  for (const sub of ["workers/acct/made-up", "d1/acct"]) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  fs.writeFileSync(path.join(dir, "workers", "acct", "made-up", "index.js"), "export default {}");
  fs.writeFileSync(path.join(dir, "d1", "acct", "db.sql"), "CREATE TABLE t (id);");
  return dir;
}

test("checkExport needs all 7 JSON files and rejects a leaked credential", () => {
  const dir = goodExport();
  assert.equal(CORE.length, 7);
  assert.equal(checkExport(dir, ["sekrit"]), 9);
  fs.writeFileSync(path.join(dir, "workers", "acct", "a.js"), "x sekrit y");
  assert.throws(() => checkExport(dir, ["sekrit"]), /credential/);
  fs.unlinkSync(path.join(dir, "dns.json"));
  assert.throws(() => checkExport(dir, []));
});

test("checkExport rejects an empty list, a Worker without code and a missing D1 structure", () => {
  for (const f of CORE.filter((x) => x !== "pages.json")) {
    const dir = goodExport();
    fs.writeFileSync(path.join(dir, f), "[]");
    assert.throws(() => checkExport(dir, []), /is empty/, f);
  }
  let dir = goodExport();
  fs.writeFileSync(path.join(dir, "workers", "acct", "made-up", "index.js"), "");
  assert.throws(() => checkExport(dir, []), /no program code/);
  dir = goodExport();
  fs.writeFileSync(path.join(dir, "workers.json"), '[{"name":"made-up"},{"name":"other"}]');
  assert.throws(() => checkExport(dir, []), /Worker other/);
  fs.writeFileSync(path.join(dir, "workers", "acct", "other.js"), "export default {}");
  assert.equal(checkExport(dir, []), 10);
  fs.writeFileSync(path.join(dir, "d1", "acct", "db.sql"), "-- D1 schema only (no data): db\n\n");
  assert.throws(() => checkExport(dir, []), /D1 table structure/);
});

test("checkExport accepts a files-only program, and only when it is marked as one", () => {
  const dir = goodExport();
  const before = checkExport(dir, []);
  const save = (other) => fs.writeFileSync(path.join(dir, "workers.json"), JSON.stringify([{ name: "made-up" }, { name: "files-only", ...other }]));
  save({ assetsOnly: true });
  assert.equal(checkExport(dir, []), before);
  for (const other of [{}, { assetsOnly: false }, { assetsOnly: "true" }]) {
    save(other);
    assert.throws(() => checkExport(dir, []), /Worker files-only/);
  }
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

test("the backup script loads without the comparison file beside it", async () => {
  const dir = tmp();
  fs.copyFileSync(new URL("./run-weekly.mjs", import.meta.url), path.join(dir, "run-weekly.mjs"));
  assert.ok((await import(path.join(dir, "run-weekly.mjs"))).CORE.length);
});
