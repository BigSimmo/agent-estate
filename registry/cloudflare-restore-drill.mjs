#!/usr/bin/env node
// Offline restore drill for the Cloudflare export (JOSA-1281). No network, no Cloudflare calls.
// Usage: node registry/cloudflare-restore-drill.mjs <export-dir> [--write-manifest]
// An export dir holds workers/<acct>/<name>.js (or <name>/<part>), kv/<acct>/<ns>.json,
// d1/<acct>/<db>.sql, r2.json and manifest.json ({ files: { <relpath>: <sha256> } }).
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const MANIFEST = "manifest.json";
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, base));
    else if (e.isFile()) out.push(path.relative(base, p).split(path.sep).join("/"));
  }
  return out.sort();
}

export function buildManifest(dir) {
  const files = {};
  for (const rel of walk(dir)) if (rel !== MANIFEST) files[rel] = sha256(fs.readFileSync(path.join(dir, rel)));
  return { version: 1, files };
}

export function verifyChecksums(dir) {
  const res = { mismatched: [], missing: [], unlisted: [], invalid: [] };
  const m = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8"));
  const listed = m && typeof m.files === "object" && m.files ? m.files : {};
  const root = path.resolve(dir);
  for (const [rel, want] of Object.entries(listed)) {
    const abs = path.resolve(root, rel);
    if (path.isAbsolute(rel) || !abs.startsWith(root + path.sep)) { res.invalid.push(rel); continue; }
    if (!fs.existsSync(abs)) { res.missing.push(rel); continue; }
    if (sha256(fs.readFileSync(abs)) !== want) res.mismatched.push(rel);
  }
  for (const rel of walk(dir)) if (rel !== MANIFEST && !(rel in listed)) res.unlisted.push(rel);
  return res;
}

const parseJsonArray = (text, what) => {
  const v = JSON.parse(text);
  if (!Array.isArray(v)) throw new Error(`${what}: expected a JSON array`);
  return v;
};

export function parseWorker(text) {
  if (!text.trim()) throw new Error("worker script is empty");
  return { bytes: Buffer.byteLength(text) };
}
export function parseKv(text) {
  const keys = parseJsonArray(text, "kv").map((k) => {
    if (!k || typeof k.name !== "string") throw new Error("kv entry needs a string name");
    return k.name;
  });
  return { keys };
}
// SQL-aware statement splitter: ignores ";" inside quoted strings/identifiers and comments, and keeps
// a CREATE TRIGGER body together until its matching END (BEGIN/CASE open a block, END closes one).
export function splitSql(text) {
  const out = [];
  let cur = "", word = "", depth = 0, trigger = false, i = 0, lead = [];
  const flushWord = () => {
    if (!word) return;
    const w = word.toUpperCase();
    word = "";
    if (lead.length < 3) {
      lead.push(w);
      if (lead[0] === "CREATE" && (lead[1] === "TRIGGER" || (/^TEMP(ORARY)?$/.test(lead[1] ?? "") && lead[2] === "TRIGGER"))) trigger = true;
    }
    if (trigger) { if (w === "BEGIN" || w === "CASE") depth++; else if (w === "END" && depth > 0) depth--; }
  };
  const end = () => { flushWord(); const t = cur.trim(); if (t) out.push(t); cur = ""; depth = 0; trigger = false; lead = []; };
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (c === "-" && n === "-") { flushWord(); while (i < text.length && text[i] !== "\n") i++; cur += " "; continue; }
    if (c === "/" && n === "*") { flushWord(); const j = text.indexOf("*/", i + 2); i = j < 0 ? text.length : j + 2; cur += " "; continue; }
    if (c === "'" || c === '"' || c === "`") {
      flushWord();
      let j = i + 1;
      while (j < text.length) { if (text[j] === c) { if (text[j + 1] === c) j += 2; else break; } else j++; }
      cur += text.slice(i, j + 1); i = j + 1; continue;
    }
    if (/[A-Za-z0-9_$]/.test(c)) { word += c; cur += c; i++; continue; }
    flushWord();
    if (c === ";" && depth === 0) { i++; end(); continue; }
    cur += c; i++;
  }
  end();
  return out;
}
export function parseD1(text) {
  const statements = splitSql(text);
  for (const s of statements) if (!/^CREATE\s+(TEMP\s+|TEMPORARY\s+)?(TABLE|INDEX|UNIQUE INDEX|VIEW|TRIGGER)\b/i.test(s)) throw new Error(`d1: only DDL allowed, got "${s.slice(0, 20)}"`);
  return { statements };
}
export function parseR2(text) {
  const buckets = parseJsonArray(text, "r2").map((b) => {
    if (!b || typeof b.name !== "string") throw new Error("r2 entry needs a string name");
    return b.name;
  });
  return { buckets };
}

export function restoreDrill(dir) {
  const errors = [];
  const counts = { workers: 0, kv: 0, d1: 0, r2: 0 };
  let v;
  try { v = verifyChecksums(dir); } catch (e) { return { ok: false, counts, errors: [`manifest: ${e.message}`] }; }
  for (const f of v.mismatched) errors.push(`checksum mismatch: ${f}`);
  for (const f of v.missing) errors.push(`missing: ${f}`);
  for (const f of v.unlisted) errors.push(`unlisted: ${f}`);
  for (const f of v.invalid) errors.push(`invalid path: ${f}`);
  if (errors.length) return { ok: false, counts, errors };
  for (const rel of walk(dir)) {
    if (rel === MANIFEST) continue;
    const text = fs.readFileSync(path.join(dir, rel), "utf8");
    try {
      if (rel.startsWith("workers/")) { parseWorker(text); counts.workers++; }
      else if (rel.startsWith("kv/")) counts.kv += parseKv(text).keys.length;
      else if (rel.startsWith("d1/") && rel.endsWith(".sql")) counts.d1 += parseD1(text).statements.length;
      else if (rel === "r2.json") counts.r2 += parseR2(text).buckets.length;
    } catch (e) { errors.push(`${rel}: ${e.message}`); }
  }
  return { ok: errors.length === 0, counts, errors };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) { console.error("usage: cloudflare-restore-drill.mjs <export-dir> [--write-manifest]"); process.exit(2); }
  if (process.argv.includes("--write-manifest")) fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify(buildManifest(dir), null, 2) + "\n");
  const r = restoreDrill(dir);
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}
