#!/usr/bin/env node
// Says in plain English what changed between two weekly Cloudflare settings exports. Reads files only.
// Protection changes go in CHANGES.md beside the new export and, if a check-in address and key are set, to the agents'
// hub inbox. Josh is never messaged from here. A program's code changes at every release, so that is listed, not raised.
// Usage: node compare-exports.mjs <older folder> <newer folder>
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STAMP = /^\d{8}-\d{4}$/;
const read = (dir, f) => {
  const p = path.join(dir, f);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null; // an export from before this file existed
};
const canon = (v) => JSON.stringify(v);
const keyed = (rows, key) => {
  const m = new Map();
  for (const r of rows) m.set(key(r), [...(m.get(key(r)) || []), canon(r)].sort());
  return m;
};

function listChanges(before, after, key, noun) {
  const a = keyed(before, key), b = keyed(after, key), out = [];
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    if (!b.has(k)) out.push(`Removed: ${noun} ${k}`);
    else if (!a.has(k)) out.push(`New: ${noun} ${k}`);
    else if (canon(a.get(k)) !== canon(b.get(k))) out.push(`Changed: ${noun} ${k}`);
  }
  return out;
}

const unmarked = (apps) => apps.map((r) => ({ ...r, policies: r.policies.map(({ mark, ...p }) => p) }));

function codeMarks(dir) {
  const base = path.join(dir, "workers"), marks = new Map();
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  for (const f of fs.existsSync(base) ? walk(base).sort() : []) {
    const parts = path.relative(base, f).split(path.sep);
    const name = parts.length === 2 ? parts[1].replace(/\.js$/, "") : parts[1];
    marks.set(name, createHash("sha256").update(marks.get(name) || "").update(parts.join("/")).update(fs.readFileSync(f)).digest("hex"));
  }
  return marks;
}

/** @returns {{protection: string[], routine: string[], unread: string[]}} */
export function compareExports(older, newer) {
  const protection = [], unread = [];
  const LISTS = [
    ["dns.json", (r) => `${r.name} (${r.type})`, "web address"],
    ["access.json", (r) => r.name, "sign-in rules for"],
    ["workers.json", (r) => r.name, "program"],
    ["r2.json", (r) => r.name, "file store"],
    ["zones.json", (r) => r.name, "domain"],
  ];
  for (const [file, key, noun] of LISTS) {
    let a = read(older, file), b = read(newer, file);
    if (!a || !b) throw new Error(`${file} is missing from an export`);
    // Exports from before the rule marks existed: without this, every sign-in rule would look changed once.
    if (file === "access.json" && !a.some((r) => r.policies.some((p) => p.mark))) [a, b] = [a, b].map(unmarked);
    protection.push(...listChanges(a, b, key, noun));
  }
  const a = read(older, "protection.json"), b = read(newer, "protection.json") || [];
  const key = (r) => `${r.label} for ${r.where}`;
  for (const r of b) if (!r.readable) unread.push(key(r));
  if (a) {
    // Unreadable on either side means unknown. A program that came or went is already listed above.
    const skip = new Set([...a, ...b].filter((r) => !r.readable).map(key));
    // Readable again: a change made while it couldn't be read would show in no comparison, so ask for one look.
    const wasBlind = new Set(a.filter((r) => !r.readable).map(key));
    for (const r of b) if (r.readable && wasBlind.has(key(r))) protection.push(`Check once, it could not be read last time: the ${key(r)}`);
    const programs = (rows) => new Set(rows.filter((r) => r.label === "program settings").map((r) => r.where));
    const pa = programs(a), pb = programs(b);
    const keep = (r) => !skip.has(key(r)) && !(r.label === "program settings" && !(pa.has(r.where) && pb.has(r.where)));
    protection.push(...listChanges(a.filter(keep), b.filter(keep), key, "the"));
  }
  const ca = codeMarks(older), cb = codeMarks(newer);
  const routine = [...cb].filter(([n, m]) => ca.has(n) && ca.get(n) !== m).map(([n]) => `New version of program ${n}`);
  return { protection: protection.sort(), routine: routine.sort(), unread: unread.sort() };
}

export function render({ protection, routine, unread }, from, to) {
  const part = (title, rows, none) => `## ${title}\n${rows.length ? rows.map((r) => `- ${r}`).join("\n") : none}\n`;
  return [`# Cloudflare changes, ${from} to ${to}\n`,
    part("Protection and addresses: check each was meant", protection, "None."),
    part("New program versions: normal after a release", routine, "None."),
    ...(unread.length ? [part("Could not be read, so not compared", unread, "")] : [])].join("\n");
}

/** Compares the new export with the one before it. Returns one log line. */
export async function reportDifferences(root, name, { env = process.env, fetchImpl = fetch } = {}) {
  const before = fs.readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && STAMP.test(e.name) && e.name < name).map((e) => e.name).sort().at(-1);
  if (!before) return "COMPARE skipped: no earlier export";
  const diff = compareExports(path.join(root, before), path.join(root, name));
  fs.writeFileSync(path.join(root, name, "CHANGES.md"), render(diff, before, name));
  const n = diff.protection.length;
  const line = `COMPARE ${before} protection=${n} routine=${diff.routine.length} unread=${diff.unread.length}`;
  if (!n) return line;
  const url = env.CLOUDFLARE_CHANGES_URL, token = env.CLOUDFLARE_CHANGES_TOKEN;
  if (!url?.startsWith("https://") || !token) return `${line} sent=off`;
  // The names of what changed stay on the PC: the message carries only counts and where to look.
  const body = { source: "cloudflare-settings-check", target: "paperclip", priority: "normal", id: `cf-settings-${name}`,
    title: `Check ${n} Cloudflare setting change${n === 1 ? "" : "s"}`,
    body: `The weekly copy found ${n} change${n === 1 ? "" : "s"} to addresses, sign-in or firewall settings since ${before}. Read Backups\\cloudflare-export\\${name}\\CHANGES.md on the PC and match each to a recorded release. Tell Josh only about one nobody made.` };
  try {
    const r = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(30000) });
    return `${line} sent=${r.ok ? "yes" : `HTTP ${r.status}`}`;
  } catch (e) { return `${line} sent=failed (${e.name})`; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [a, b] = process.argv.slice(2);
  if (!a || !b) { console.error("Usage: node compare-exports.mjs <older folder> <newer folder>"); process.exit(2); }
  console.log(render(compareExports(a, b), path.basename(a), path.basename(b)));
}
