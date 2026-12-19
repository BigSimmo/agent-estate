#!/usr/bin/env node
// Dot agent connections (ChatGPT plugin at /mcp/runner) ask only for "paperclip:agent", so
// Paperclip issued no refresh token and Dot was signed out every 4 hours (Josh, 14 Dec 2026).
// This gives Dot's own agent grant a refresh token as if offline_access were present.
// Idempotent; --check fails if the patch is missing. Rollback: delete this file, restore the
// backup under /root/audit-fix-backups, restart paperclip.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MARKER = "/* PAPERCLIP_DOT_AGENT_REFRESH_PATCH_V1 */";
const OLD = 'const refresh = grant.scopes.includes("offline_access") ? secret("pcmcp_rt_") : null;';
const NEW = 'const refresh = (grant.scopes.includes("offline_access") || (dotAgentConnection && grant.purpose === "agent")) ' + MARKER + ' ? secret("pcmcp_rt_") : null;';

let mode = "apply";
let runtimeDir = process.env.PAPERCLIP_RUNTIME_DIR || "/home/paperclip/.paperclip/runtime";
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--check") mode = "check";
  else if (argv[i] === "--apply") mode = "apply";
  else if (argv[i] === "--runtime-dir") runtimeDir = argv[++i];
}
const target = path.join(runtimeDir, "node_modules", "@paperclipai", "server", "dist", "services", "public-mcp", "oauth.js");
const src = fs.readFileSync(target, "utf8");

if (mode === "check") {
  if (!src.includes(MARKER)) { console.error("dot-agent-refresh: patch missing in " + target); process.exit(1); }
  console.log("dot-agent-refresh: ok");
  process.exit(0);
}
if (src.includes(MARKER)) { console.log("dot-agent-refresh: already applied"); process.exit(0); }
const count = src.split(OLD).length - 1;
if (count !== 1) { console.error("dot-agent-refresh: anchor found " + count + " times; upstream changed, not patching"); process.exit(1); }
if (!/dotAgentConnection = mode === "openai_dot_agent"/.test(src)) { console.error("dot-agent-refresh: dotAgentConnection not defined; not patching"); process.exit(1); }
const backupDir = "/root/audit-fix-backups/dot-agent-refresh";
try {
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, "oauth.js." + new Date().toISOString().replace(/[:.]/g, "-")), src, "utf8");
} catch (e) { console.error("dot-agent-refresh: backup skipped (" + e.message + ")"); }
const out = src.replace(OLD, NEW);
const tmp = target + ".dot-refresh-check.mjs";
fs.writeFileSync(tmp, out, "utf8");
try { execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" }); }
catch (e) { fs.unlinkSync(tmp); console.error("dot-agent-refresh: syntax check failed; not patching"); process.exit(1); }
fs.unlinkSync(tmp);
fs.writeFileSync(target, out, "utf8");
console.log("dot-agent-refresh: applied");
