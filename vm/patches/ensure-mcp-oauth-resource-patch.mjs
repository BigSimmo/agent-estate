import fs from "node:fs";
import {
  OAUTH_BACKUP_DIR,
  OAUTH_RESOURCE_MARKER,
  applyOauthResourcePatch,
  backupLiveFile,
  isLiveRuntimeTarget,
  oauthTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
  selfTestOauthResourceSource,
} from "./patch-common.mjs";

const PATCH_VERSION = 2;

function checkMode(target) {
  if (!fs.existsSync(target)) {
    console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
    process.exit(1);
  }
  const source = fs.readFileSync(target, "utf8");
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    console.log(JSON.stringify({ ok: false, status: "syntax-error", version: PATCH_VERSION }));
    process.exit(1);
  }
  if (source.includes(OAUTH_RESOURCE_MARKER)) {
    console.log(JSON.stringify({ ok: true, status: "patched", version: PATCH_VERSION }));
    process.exit(0);
  }
  console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
  process.exit(1);
}

function selfTestMode(target) {
  if (!fs.existsSync(target)) {
    console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
    process.exit(1);
  }
  const source = fs.readFileSync(target, "utf8");
  if (!source.includes(OAUTH_RESOURCE_MARKER)) {
    console.log(JSON.stringify({ ok: false, status: "missing", version: PATCH_VERSION }));
    process.exit(1);
  }
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    console.log(JSON.stringify({ ok: false, status: "syntax-error", version: PATCH_VERSION }));
    process.exit(1);
  }
  const res = selfTestOauthResourceSource(source, PATCH_VERSION);
  console.log(JSON.stringify(res));
  process.exit(res.ok ? 0 : 1);
}

function applyMode(target) {
  if (!fs.existsSync(target)) {
    console.error(JSON.stringify({ ok: false, status: "missing-target", version: PATCH_VERSION }));
    process.exit(2);
  }
  const original = fs.readFileSync(target, "utf8");
  if (original.includes(OAUTH_RESOURCE_MARKER) && runNodeSyntaxCheck(target).ok) {
    console.log(JSON.stringify({ ok: true, status: "already-patched", version: PATCH_VERSION }));
    process.exit(0);
  }
  const res = applyOauthResourcePatch(original);
  if (!res.ok || !res.updated.includes(OAUTH_RESOURCE_MARKER)) {
    console.error(JSON.stringify({ ok: false, status: "upstream-drift", anchor: res.anchor ?? "withResource" }));
    process.exit(2);
  }
  if (isLiveRuntimeTarget(target, oauthTarget())) {
    backupLiveFile(target, OAUTH_BACKUP_DIR, "oauth-resource", original);
  }
  fs.writeFileSync(target, res.updated, "utf8");
  const syntax = runNodeSyntaxCheck(target);
  if (!syntax.ok) {
    fs.writeFileSync(target, original, "utf8");
    console.error(JSON.stringify({ ok: false, status: "syntax-error-restored", version: PATCH_VERSION }));
    process.exit(1);
  }
  console.log(JSON.stringify({ ok: true, status: "patched", version: PATCH_VERSION }));
  process.exit(0);
}

const { mode, target } = parsePatchCliArgs(process.argv.slice(2), oauthTarget);
if (mode === "check") {
  checkMode(target);
} else if (mode === "self-test") {
  selfTestMode(target);
} else {
  applyMode(target);
}
