#!/usr/bin/env node
/**
 * Ensures durable-prp-control-plane.js retains 100_000 node limit
 * across @paperclipai/server upgrades (2026.1117.0 & 2026.1207.0).
 * Supports --check, --self-test, --apply (default), --target, and --runtime-dir.
 */
import fs from "node:fs";
import {
  CODEX_BACKUP_DIR,
  DURABLE_PRP_LIMIT_MARKER,
  backupLiveFile,
  createDurablePrpSpec,
  durablePrpTarget,
  isLiveRuntimeTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
  selfTestDurablePrp,
} from "./patch-common.mjs";

const { mode, target } = parsePatchCliArgs(process.argv.slice(2), durablePrpTarget);

if (mode === "check") {
  if (!fs.existsSync(target)) {
    console.log(JSON.stringify({ ok: false, status: "missing", target }));
    process.exit(1);
  }
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    console.log(JSON.stringify({ ok: false, status: "syntax-error", target }));
    process.exit(1);
  }
  const src = fs.readFileSync(target, "utf8");
  if (src.includes(DURABLE_PRP_LIMIT_MARKER)) {
    console.log(JSON.stringify({ ok: true, status: "patched", target }));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: false, status: "unpatched", target }));
  process.exit(1);
}

if (mode === "self-test") {
  const res = await selfTestDurablePrp(target);
  console.log(JSON.stringify(res));
  process.exit(res.ok ? 0 : 1);
}

if (!fs.existsSync(target)) {
  console.log(JSON.stringify({ ok: false, status: "missing", target }));
  process.exit(1);
}

const original = fs.readFileSync(target, "utf8");
if (original.includes(DURABLE_PRP_LIMIT_MARKER) && runNodeSyntaxCheck(target).ok) {
  console.log(JSON.stringify({ ok: true, status: "patched", target }));
  process.exit(0);
}

const spec = createDurablePrpSpec();
const res = spec.apply(original);
if (!res.ok || !res.updated.includes(DURABLE_PRP_LIMIT_MARKER)) {
  console.log(JSON.stringify({ ok: false, status: "pattern_not_found", anchor: res.anchor ?? "limit", target }));
  process.exit(2);
}

if (isLiveRuntimeTarget(target, durablePrpTarget())) {
  backupLiveFile(target, CODEX_BACKUP_DIR, "durable-prp-control-plane", original);
}

fs.writeFileSync(target, res.updated, "utf8");
const syntax = runNodeSyntaxCheck(target);
if (!syntax.ok) {
  fs.writeFileSync(target, original, "utf8");
  console.log(JSON.stringify({ ok: false, status: "syntax-error-restored", target }));
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, status: "applied", target }));
