#!/usr/bin/env node
/**
 * node pc/scripts/check-vendor-patch.mjs KEY PACKAGE_DIR --version VERSION --original SHA256 --patched SHA256
 *
 * node pc/scripts/check-vendor-patch.mjs --batch pc SERVER_DIR ADAPTER_DIR < pc-pins.json
 * node pc/scripts/check-vendor-patch.mjs --batch vm SERVER_DIR < vm-pins.json
 *
 * Batch stdin is a JSON array of [key, version, originalSHA256, patchedSHA256]
 * rows. PC requires all targets except claudeProcess. VM requires only
 * claudeProcess. Use one row per file even if multiple patchers modify it.
 * This checks only the listed dist files, not host readiness or configuration.
 * Supply the exact package version and independent,
 * reviewed SHA-256 pins for pristine and fully patched bytes (including all
 * changes to shared targets like oauth). Never derive pins from the install
 * being checked. Only a patched match exits 0. This does not run or gate
 * any patcher, import vendor code, or require the excluded patch-common.mjs.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isatty } from "node:tty";
import { parseArgs } from "node:util";

// Relative to dist/ in @paperclipai/server except claudeAcp.
const targets = {
  claudeAcp: "server/acp.js",
  claudeProcess: "adapters/process/execute.js",
  browserLogin: "services/local-ai-browser-login.js",
  credentialFile: "services/local-ai-credential-file.js",
  discovery: "services/public-mcp/discovery.js",
  publicMcp: "routes/public-mcp.js",
  oauth: "services/public-mcp/oauth.js",
  durablePrp: "vendor/paperclip-runner/control-plane/durable-prp-control-plane.js",
  nativeSessionExecutor: "services/native-runtime/native-session-executor.js",
  heartbeatRunSummary: "services/heartbeat-run-summary.js",
  nativeRunFinalizer: "services/native-runtime/native-run-finalizer.js",
  nativeResponsePresentationQuery: "services/native-runtime/native-response-presentation-query.js",
  heartbeat: "services/heartbeat.js",
};

function validPins(row) {
  if (!Array.isArray(row) || row.length !== 4 || !row.every(v => typeof v === "string")) return false;
  const [key, version, original, patched] = row;
  const digest = /^[a-f0-9]{64}$/i;
  return Object.hasOwn(targets, key) && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version) &&
    digest.test(original) && digest.test(patched) && original.toLowerCase() !== patched.toLowerCase();
}

function inspect(directory, [key, version, original, patched]) {
  const root = realpathSync(directory);
  function read(file) {
    const path = join(root, file);
    if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error("Invalid target");
    return readFileSync(path);
  }
  const pkg = JSON.parse(read("package.json"));
  const name = key === "claudeAcp" ? "@paperclipai/adapter-claude-local" : "@paperclipai/server";
  if (pkg?.name !== name) return "package-mismatch";
  if (pkg.version !== version) return "version-mismatch";
  const actual = createHash("sha256").update(read(join("dist", targets[key]))).digest("hex");
  if (actual === patched.toLowerCase()) return "patched";
  if (actual === original.toLowerCase()) return "unpatched";
  return "digest-mismatch";
}

function statusFor(directory, row) {
  try {
    return inspect(directory, row);
  } catch (error) {
    if (error instanceof SyntaxError) return "invalid-package";
    return error.code === "ENOENT" ? "missing" : "unreadable";
  }
}

const invalid = { ok: false, status: "invalid-input" };

function check() {
  const { positionals, values, tokens } = parseArgs({
    tokens: true,
    allowPositionals: true,
    options: { batch: { type: "string" }, version: { type: "string" },
      original: { type: "string" }, patched: { type: "string" } },
  });
  const options = tokens.filter(token => token.kind === "option").length;
  if (values.batch === undefined) {
    const [key, directory] = positionals;
    const row = [key, values.version, values.original, values.patched];
    if (positionals.length !== 2 || !directory || options !== 3 || !validPins(row)) return invalid;
    const status = statusFor(directory, row);
    return { ok: status === "patched", status };
  }

  const pc = values.batch === "pc";
  if ((!pc && values.batch !== "vm") || options !== 1 || isatty(0) ||
      positionals.length !== (pc ? 2 : 1) || !positionals.every(Boolean)) return invalid;
  const required = new Set(pc ? Object.keys(targets).filter(key => key !== "claudeProcess") : ["claudeProcess"]);
  const rows = JSON.parse(readFileSync(0, "utf8"));
  if (!Array.isArray(rows) || rows.length !== required.size) return invalid;
  for (const row of rows) {
    if (!validPins(row) || !required.delete(row[0])) return invalid;
  }

  const [server, adapter] = positionals;
  const results = {};
  for (const row of rows) {
    const key = row[0];
    results[key] = statusFor(key === "claudeAcp" ? adapter : server, row);
  }
  const ok = Object.values(results).every(status => status === "patched");
  return { ok, status: ok ? "patched" : "drift", results };
}

let report;
try {
  report = check();
} catch {
  report = invalid;
}
console.log(JSON.stringify(report));
process.exitCode = report.ok ? 0 : 1;
