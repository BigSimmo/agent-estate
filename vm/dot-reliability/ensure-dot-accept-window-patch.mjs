#!/usr/bin/env node
// Dot (ChatGPT) often wakes minutes late, and Paperclip gave it only 10 minutes to accept an offer
// (josh, 21 Dec 2026: "apply all three" Dot reliability fixes). Raises the accept window to 30 minutes.
// Installed at /opt/paperclip/patches/ensure-dot-accept-window-patch.mjs.
// Idempotent; --check fails if missing. Rollback: restore the backup under
// /root/audit-fix-backups/dot-accept-window, restart paperclip.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
const MARKER = "/* PAPERCLIP_DOT_ACCEPT_WINDOW_PATCH_V1 */";
const OLD = "acceptByUnixMs: Date.now() + 10 * 60_000, expiresAtUnixMs: Date.now() + 2 * 60 * 60_000 };";
const NEW = "acceptByUnixMs: Date.now() + 30 * 60_000 " + MARKER + ", expiresAtUnixMs: Date.now() + 2 * 60 * 60_000 };";
let mode = process.argv.includes("--check") ? "check" : "apply";
const runtimeDir = process.env.PAPERCLIP_RUNTIME_DIR || "/home/paperclip/.paperclip/runtime";
const target = path.join(runtimeDir, "node_modules", "@paperclipai", "server", "dist", "modules", "external-agents", "dot.js");
const src = fs.readFileSync(target, "utf8");
if (mode === "check") { if (!src.includes(MARKER)) { console.error("dot-accept-window: patch missing"); process.exit(1); } console.log("dot-accept-window: ok"); process.exit(0); }
if (src.includes(MARKER)) { console.log("dot-accept-window: already applied"); process.exit(0); }
const count = src.split(OLD).length - 1;
if (count !== 1) { console.error("dot-accept-window: anchor found " + count + " times; not patching"); process.exit(1); }
const backupDir = "/root/audit-fix-backups/dot-accept-window";
// Paperclip also runs this at every start as its own user, which can't write there. A missing
// backup must not stop Paperclip starting; the change is one line, 30 back to 10 without the marker.
try {
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(path.join(backupDir, "dot.js." + new Date().toISOString().replace(/[:.]/g, "-")), src, "utf8");
} catch (e) {
  if (process.getuid() === 0) throw e;
  console.error("dot-accept-window: no backup saved (" + e.code + ")");
}
const out = src.replace(OLD, NEW);
const tmp = target + ".accept-check.mjs";
fs.writeFileSync(tmp, out, "utf8");
try { execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" }); } catch (e) { fs.unlinkSync(tmp); console.error("dot-accept-window: syntax check failed"); process.exit(1); }
fs.unlinkSync(tmp);
const st = fs.statSync(target);
fs.writeFileSync(target, out, "utf8");
fs.chownSync(target, st.uid, st.gid);
console.log("dot-accept-window: applied");
