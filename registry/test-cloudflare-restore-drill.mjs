import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { buildManifest, restoreDrill } from "./cloudflare-restore-drill.mjs";

const fixtures = {
  "workers/example/hello.js": "throw new Error('Worker must never execute');\nexport default { fetch() { return new Response('synthetic'); } };\n",
  "kv/example/cache.json": JSON.stringify([{ name: "key-one" }]),
  "d1/example/db.sql": `-- D1 schema only (no data): db
CREATE TABLE messages (id INTEGER PRIMARY KEY, text TEXT);
CREATE TRIGGER update_message AFTER UPDATE OF text ON messages BEGIN
  UPDATE messages SET text = CASE WHEN NEW.text IS NULL THEN 'a;b' ELSE trim(NEW.text) END WHERE id = NEW.id;
END;
/* Quoted identifiers and comments can contain semicolons. ; */
CREATE INDEX [messages;id] ON messages (id);
`,
  "r2.json": JSON.stringify([{ account: "example", name: "bucket-one" }]),
};

function makeExport(t, overrides = {}) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cf-drill-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const source = path.join(scratch, "source");
  const restored = path.join(scratch, "restored");
  const archive = path.join(scratch, "synthetic.tar.gz");
  fs.mkdirSync(restored);
  for (const [file, text] of Object.entries({ ...fixtures, ...overrides })) {
    if (text === null) continue;
    const target = path.join(source, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  fs.writeFileSync(path.join(source, "manifest.json"), JSON.stringify(buildManifest(source)));
  execFileSync("tar", ["-czf", archive, "-C", source, "."]);
  execFileSync("tar", ["-xzf", archive, "-C", restored]);
  return restored;
}

const cli = fileURLToPath(new URL("./cloudflare-restore-drill.mjs", import.meta.url));
const runCli = (dir) => spawnSync(process.execPath, [cli, dir], { encoding: "utf8" });

test("unpacks a synthetic archive, verifies its checksums and opens all four kinds", (t) => {
  const dir = makeExport(t);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(manifest.files).sort(), Object.keys(fixtures).sort());
  assert.equal(manifest.files["r2.json"], createHash("sha256").update(fixtures["r2.json"]).digest("hex"));

  const result = runCli(dir);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true, counts: { workers: 1, kv: 1, d1: 3, r2: 1 }, errors: [],
  });
});

test("tampered fixture fails the CLI before any parser runs", (t) => {
  const dir = makeExport(t);
  fs.writeFileSync(path.join(dir, "r2.json"), '[{"name":"changed-bucket"}]');
  const result = runCli(dir);
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: false, counts: { workers: 0, kv: 0, d1: 0, r2: 0 }, errors: ["checksum mismatch: r2.json"],
  });
});

test("missing and unlisted files fail verification", (t) => {
  const dir = makeExport(t);
  fs.renameSync(path.join(dir, "r2.json"), path.join(dir, "renamed.json"));
  assert.match(restoreDrill(dir).errors[0], /missing or invalid path: r2\.json/);
  fs.renameSync(path.join(dir, "renamed.json"), path.join(dir, "r2.json"));
  fs.writeFileSync(path.join(dir, "extra.json"), "[]");
  assert.match(restoreDrill(dir).errors[0], /unlisted: extra\.json/);
});

test("a freshly checksummed export with a missing kind still fails", (t) => {
  const dir = makeExport(t, { "kv/example/cache.json": null });
  assert.deepEqual(restoreDrill(dir).errors, ["missing fixture: kv"]);
});

for (const [file, text, error] of [
  ["workers/example/hello.js", "export default {", /invalid Worker JavaScript/],
  ["kv/example/cache.json", "[{}]", /array of named entries/],
  ["d1/example/db.sql", "CREATE TABLE broken (", /incomplete input/],
  ["d1/example/db.sql", fixtures["d1/example/db.sql"] + "\nINSERT INTO messages VALUES (1, 'synthetic');", /not authorized/],
  ["r2.json", "{}", /array of named entries/],
]) {
  test(`valid checksums do not mask invalid content in ${file} (${error.source})`, (t) => {
    const result = restoreDrill(makeExport(t, { [file]: text }));
    assert.equal(result.ok, false);
    assert.match(result.errors[0], error);
  });
}
