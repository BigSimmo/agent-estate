#!/usr/bin/env node
// Paperclip supports renewable sign-ins (offline_access) but never tells personal connectors to ask for them, so
// apps that copy the advertised scopes, such as Notion, are signed out after 4 hours. This advertises it in both
// places. It grants nothing by itself: the owner still approves each sign-in, and read/write/configure are unchanged.
//   (no flag) apply    --check  exit 1 unless both edits are present    --undo  take only these two edits out
// Lives in /opt/paperclip/patches, so Paperclip re-applies it at every start. If an upgrade moves the text, apply
// changes nothing and still exits 0: a missing convenience must not stop Paperclip starting.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const EDITS = [
  ["services/public-mcp/discovery.js",
    "scopes_supported: dot ? scopes : scopes.slice(0, 3)",
    "scopes_supported: scopes /* PAPERCLIP_MCP_OFFLINE_SCOPE_V1 */"],
  ["routes/public-mcp.js",
    'DOT_RUNNER_MCP_SCOPES.join(" ") : "paperclip:read paperclip:write paperclip:configure"}',
    'DOT_RUNNER_MCP_SCOPES.join(" ") : "paperclip:read paperclip:write paperclip:configure offline_access" /* PAPERCLIP_MCP_OFFLINE_SCOPE_V1 */}'],
];
const mode = process.argv.includes("--check") ? "check" : process.argv.includes("--undo") ? "undo" : "apply";
const runtime = process.env.PAPERCLIP_RUNTIME_DIR || "/home/paperclip/.paperclip/runtime";
const dist = path.join(runtime, "node_modules", "@paperclipai", "server", "dist");
const say = (text) => console.log("mcp-offline-scope: " + text);
const giveUp = (text) => { console.error("mcp-offline-scope: " + text); process.exit(mode === "apply" ? 0 : 1); };
const count = (text, part) => text.split(part).length - 1;

const files = EDITS.map(([name, plain, patched]) => {
  const file = path.join(dist, name);
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) { giveUp(`${name} can't be read (${e.code}); nothing changed`); }
  const found = [count(text, plain), count(text, patched)];
  if (found[0] + found[1] !== 1) giveUp(`${name}: expected text not found exactly once; nothing changed`);
  return { name, file, text, plain, patched, on: found[1] === 1 };
});
if (mode === "check") {
  const missing = files.filter((f) => !f.on).map((f) => f.name);
  if (missing.length) giveUp("missing in " + missing.join(", "));
  say("ok");
  process.exit(0);
}
const todo = files.filter((f) => f.on === (mode === "undo"));
if (!todo.length) { say(mode === "undo" ? "already out" : "already applied"); process.exit(0); }

// Check every new file before replacing any.
for (const f of todo) {
  f.tmp = f.file.replace(/\.js$/, `.offline-scope-${process.pid}.mjs`);
  const st = fs.statSync(f.file);
  try {
    fs.writeFileSync(f.tmp, mode === "undo" ? f.text.replace(f.patched, () => f.plain) : f.text.replace(f.plain, () => f.patched), { mode: st.mode & 0o777 });
    fs.chownSync(f.tmp, st.uid, st.gid);
    fs.chmodSync(f.tmp, st.mode & 0o777);
    execFileSync(process.execPath, ["--check", f.tmp], { stdio: "pipe" });
  } catch (e) {
    for (const t of todo) if (t.tmp) fs.rmSync(t.tmp, { force: true });
    giveUp(`${f.name} could not be prepared (${e.code || "syntax check failed"}); nothing changed`);
  }
}
try {
  for (const f of todo) fs.renameSync(f.tmp, f.file);
} catch (e) {
  // Each file is replaced whole, so both stay valid; the next start finishes the job.
  for (const f of todo) fs.rmSync(f.tmp, { force: true });
  giveUp(`a file could not be replaced (${e.code}); run again to finish`);
}
say(mode === "undo" ? "taken out" : "applied");
