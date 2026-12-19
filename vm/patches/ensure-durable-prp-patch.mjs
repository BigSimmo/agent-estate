// Raise the durable-PRP canonical JSON node limit from 10_000 to 100_000 (13 Dec 2026).
// Without it, Dot (paperclip_runner) tasks fail with durable_prp_canonical_json_too_large,
// because the run package carries the company's connection configs (Cloudflare alone ~27 KB).
// The spec lived in patch-common.mjs but no ensure step applied it. paperclip.service's
// ExecStartPre runs every ensure-*.mjs with --apply then --check, so dropping this file into
// /opt/paperclip/patches/ applies it on the next planned restart.
import fs from "node:fs";
import path from "node:path";
import {
  DURABLE_PRP_LIMIT_MARKER,
  createDurablePrpSpec,
  durablePrpTarget,
  isLiveRuntimeTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
  selfTestDurablePrp,
} from "./patch-common.mjs";

const PATCH_VERSION = 1;
const BACKUP_DIR = process.platform === "win32"
  ? "C:\\Users\\joshs\\Backups\\claude-work\\paperclip-durable-prp-backups"
  : "/var/lib/paperclip-data/patch-backups/durable-prp";

const out = (o, code) => { (code ? console.error : console.log)(JSON.stringify({ ...o, version: PATCH_VERSION })); process.exit(code); };

function checkMode(target) {
  if (!fs.existsSync(target)) out({ ok: false, status: "missing" }, 1);
  const source = fs.readFileSync(target, "utf8");
  if (!runNodeSyntaxCheck(target).ok) out({ ok: false, status: "syntax-error" }, 1);
  if (source.includes(DURABLE_PRP_LIMIT_MARKER)) out({ ok: true, status: "patched" }, 0);
  out({ ok: false, status: "unpatched" }, 1);
}

function applyMode(target, runtimeDir) {
  if (!fs.existsSync(target)) out({ ok: false, status: "missing-target" }, 2);
  const original = fs.readFileSync(target, "utf8");
  if (original.includes(DURABLE_PRP_LIMIT_MARKER) && runNodeSyntaxCheck(target).ok) out({ ok: true, status: "already-patched" }, 0);
  const res = createDurablePrpSpec(runtimeDir).apply(original);
  if (!res.ok) out({ ok: false, status: "upstream-drift", anchor: res.anchor }, 2);
  if (isLiveRuntimeTarget(target, durablePrpTarget(runtimeDir))) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.writeFileSync(path.join(BACKUP_DIR, `durable-prp-${new Date().toISOString().replace(/[:.]/g, "-")}.js`), original, "utf8");
  }
  fs.writeFileSync(target, res.updated, "utf8");
  if (!runNodeSyntaxCheck(target).ok) {
    fs.writeFileSync(target, original, "utf8");
    out({ ok: false, status: "syntax-error-restored" }, 1);
  }
  out({ ok: true, status: "patched" }, 0);
}

const { mode, target, runtimeDir } = parsePatchCliArgs(process.argv.slice(2), durablePrpTarget);
if (mode === "check") checkMode(target);
else if (mode === "self-test") { const r = await selfTestDurablePrp(target); out(r, r.ok ? 0 : 1); }
else applyMode(target, runtimeDir);
