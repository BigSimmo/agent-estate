import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { restoreDrill, buildManifest, verifyChecksums, parseWorker, parseKv, parseD1, parseR2, splitSql } from "./cloudflare-restore-drill.mjs";

// Synthetic fixtures only: no real accounts, tokens or data.
const FIXTURES = {
  "workers/acme/hello.js": "export default { fetch() { return new Response('ok'); } };\n",
  "kv/acme/cache.json": JSON.stringify([{ name: "k1" }, { name: "k2", expiration: 1700000000 }]),
  "d1/acme/db.sql": "-- D1 schema only (no data): db\nCREATE TABLE t (id INTEGER PRIMARY KEY);\n\nCREATE INDEX t_id ON t (id);\n",
  "r2.json": JSON.stringify([{ account: "acme", name: "bucket-a" }, { account: "acme", name: "bucket-b" }]),
};

function makeExport(mutate) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cf-drill-"));
  for (const [rel, text] of Object.entries(FIXTURES)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(buildManifest(dir), null, 2));
  if (mutate) mutate(dir);
  return dir;
}

test("manifest lists sha256 for every file except itself", () => {
  const dir = makeExport();
  const m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(m.files).sort(), Object.keys(FIXTURES).sort());
  assert.equal(m.files["r2.json"], createHash("sha256").update(FIXTURES["r2.json"]).digest("hex"));
});

test("clean export verifies and every kind parses", () => {
  const r = restoreDrill(makeExport());
  assert.equal(r.ok, true);
  assert.deepEqual(r.counts, { workers: 1, kv: 2, d1: 2, r2: 2 });
});

test("Worker parser: non-empty script required", () => {
  assert.equal(parseWorker("export default {}").bytes > 0, true);
  assert.throws(() => parseWorker("  \n"), /empty/);
});

test("KV parser: list of named keys", () => {
  assert.deepEqual(parseKv(FIXTURES["kv/acme/cache.json"]).keys, ["k1", "k2"]);
  assert.throws(() => parseKv('{"a":1}'), /array/);
  assert.throws(() => parseKv('[{"x":1}]'), /name/);
});

test("D1 parser: DDL statements only, data rows rejected", () => {
  assert.equal(parseD1(FIXTURES["d1/acme/db.sql"]).statements.length, 2);
  assert.throws(() => parseD1("INSERT INTO t VALUES (1);"), /DDL/);
});

test("R2 parser: list of buckets", () => {
  assert.deepEqual(parseR2(FIXTURES["r2.json"]).buckets, ["bucket-a", "bucket-b"]);
  assert.throws(() => parseR2("{}"), /array/);
});

test("tampered file fails checksum", () => {
  const dir = makeExport((d) => fs.appendFileSync(path.join(d, "d1/acme/db.sql"), "DROP TABLE t;\n"));
  const v = verifyChecksums(dir);
  assert.deepEqual(v.mismatched, ["d1/acme/db.sql"]);
  const r = restoreDrill(dir);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(";"), /checksum mismatch: d1\/acme\/db.sql/);
});

test("missing and unlisted files fail", () => {
  const missing = restoreDrill(makeExport((d) => fs.rmSync(path.join(d, "r2.json"))));
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(";"), /missing: r2.json/);
  const extra = restoreDrill(makeExport((d) => fs.writeFileSync(path.join(d, "workers/acme/evil.js"), "x")));
  assert.equal(extra.ok, false);
  assert.match(extra.errors.join(";"), /unlisted: workers\/acme\/evil.js/);
});

test("path traversal in manifest is rejected", () => {
  const dir = makeExport((d) => fs.writeFileSync(path.join(d, "manifest.json"), JSON.stringify({ files: { "../x": "00" } })));
  assert.equal(restoreDrill(dir).ok, false);
});

test("drill makes no network calls", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network used"); };
  try { assert.equal(restoreDrill(makeExport()).ok, true); } finally { globalThis.fetch = orig; }
});

test("D1 parser keeps a multiline CREATE TRIGGER body together", () => {
  const sql = [
    "-- schema",
    "CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT);",
    "",
    "CREATE TRIGGER t_ai AFTER INSERT ON t",
    "BEGIN",
    "  UPDATE t SET note = 'a;b' WHERE id = NEW.id;",
    "  UPDATE t SET note = CASE WHEN note IS NULL THEN 'x' ELSE note END WHERE id = NEW.id;",
    "END;",
    "",
    "CREATE INDEX t_id ON t (id);",
    ""
  ].join("\n");
  const { statements } = parseD1(sql);
  assert.equal(statements.length, 3);
  assert.match(statements[1], /^CREATE TRIGGER t_ai[\s\S]*END$/);
  assert.match(statements[1], /'a;b'/);
  assert.match(statements[2], /^CREATE INDEX/);
});

test("splitSql ignores semicolons in strings, quoted identifiers and comments", () => {
  const sql = "CREATE TABLE a (x TEXT DEFAULT 'it''s; ok'); /* ; */ CREATE TABLE \"b;c\" (y); -- tail; text\nCREATE VIEW v AS SELECT 1;";
  const st = splitSql(sql);
  assert.equal(st.length, 3);
  assert.match(st[0], /'it''s; ok'/);
  assert.match(st[1], /"b;c"/);
  assert.match(st[2], /^CREATE VIEW v/);
});

test("splitSql handles statements without trailing semicolon and rejects DML after a trigger", () => {
  assert.equal(splitSql("CREATE TABLE a (x)").length, 1);
  assert.throws(() => parseD1("CREATE TRIGGER t AFTER INSERT ON a BEGIN SELECT 1; END;\nINSERT INTO a VALUES (1);"), /DDL/);
});
