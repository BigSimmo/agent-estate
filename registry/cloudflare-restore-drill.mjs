#!/usr/bin/env node
// Offline restore drill for an unpacked synthetic Cloudflare export (JOSA-1281).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync, constants } from "node:sqlite";
import { fileURLToPath } from "node:url";

const MANIFEST = "manifest.json";

function* filesIn(dir, prefix = "") {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix + entry.name;
    if (entry.isDirectory()) yield* filesIn(path.join(dir, entry.name), relative + "/");
    else if (entry.isFile()) yield relative;
    else throw new Error(`not a regular file: ${relative}`);
  }
}

export function buildManifest(dir) {
  const files = Object.fromEntries([...filesIn(dir)].sort().filter((file) => file !== MANIFEST)
    .map((file) => [file, createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex")]));
  return { version: 1, files };
}

function verifiedFiles(dir) {
  const actual = buildManifest(dir).files;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8"));
  const expected = manifest?.files;
  if (manifest?.version !== 1 || !expected || typeof expected !== "object" || Array.isArray(expected)) {
    throw new Error("invalid checksum manifest");
  }
  for (const [file, digest] of Object.entries(expected)) {
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`invalid checksum: ${file}`);
    if (!Object.hasOwn(actual, file)) throw new Error(`missing or invalid path: ${file}`);
    if (actual[file] !== digest) throw new Error(`checksum mismatch: ${file}`);
  }
  for (const file of Object.keys(actual)) {
    if (!Object.hasOwn(expected, file)) throw new Error(`unlisted: ${file}`);
  }
  return Object.keys(actual);
}

function parseWorker(text) {
  if (!text.trim()) throw new Error("Worker script is empty");
  const result = spawnSync(process.execPath, ["--input-type=module", "--check"], {
    input: text, stdio: ["pipe", "ignore", "ignore"],
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("invalid Worker JavaScript");
  return 1;
}

function parseList(text) {
  const list = JSON.parse(text);
  if (!Array.isArray(list) || list.some((entry) => typeof entry?.name !== "string")) {
    throw new Error("expected a JSON array of named entries");
  }
  return list.length;
}

const schemaActions = new Set([
  constants.SQLITE_CREATE_TABLE, constants.SQLITE_CREATE_INDEX, constants.SQLITE_CREATE_VIEW,
  constants.SQLITE_CREATE_TRIGGER, constants.SQLITE_READ, constants.SQLITE_SELECT,
  constants.SQLITE_REINDEX, constants.SQLITE_FUNCTION,
]);

function openD1(sql) {
  const db = new DatabaseSync(":memory:", { allowExtension: false });
  try {
    db.setAuthorizer((action, table, _column, database) => {
      // SQLite itself writes sqlite_master when it creates schema objects.
      const schemaWrite = database === "main" && table === "sqlite_master"
        && [constants.SQLITE_INSERT, constants.SQLITE_UPDATE].includes(action);
      return schemaActions.has(action) || schemaWrite ? constants.SQLITE_OK : constants.SQLITE_DENY;
    });
    db.exec(sql);
    return db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get().count;
  } finally {
    db.close();
  }
}

const kinds = [
  ["workers", /^workers\/.+\.(?:js|mjs|cjs)$/, parseWorker],
  ["kv", /^kv\/[^/]+\/[^/]+\.json$/, parseList],
  ["d1", /^d1\/[^/]+\/[^/]+\.sql$/, openD1],
  ["r2", /^r2\.json$/, parseList],
];

export function restoreDrill(dir) {
  const counts = { workers: 0, kv: 0, d1: 0, r2: 0 };
  const errors = [];
  let files;
  try {
    files = verifiedFiles(dir);
  } catch (error) {
    return { ok: false, counts, errors: [error.message] };
  }
  for (const [kind, pattern, open] of kinds) {
    const matches = files.filter((file) => pattern.test(file));
    if (!matches.length) errors.push(`missing fixture: ${kind}`);
    for (const file of matches) {
      try {
        counts[kind] += open(fs.readFileSync(path.join(dir, file), "utf8"));
      } catch (error) {
        errors.push(`${file}: ${error.message}`);
      }
    }
  }
  return { ok: errors.length === 0, counts, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [dir, ...options] = process.argv.slice(2);
  if (!dir || (options.length && (options.length !== 1 || options[0] !== "--write-manifest"))) {
    console.error("usage: cloudflare-restore-drill.mjs <export-dir> [--write-manifest]");
    process.exitCode = 2;
  } else {
    if (options.length) fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(buildManifest(dir), null, 2) + "\n");
    const result = restoreDrill(dir);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }
}
