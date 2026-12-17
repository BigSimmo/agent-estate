#!/usr/bin/env node
/**
 * node pc/scripts/check-vendor-patch.mjs KEY PACKAGE_DIR --version VERSION --original SHA256 --patched SHA256
 *
 * Run once per target. Supply the exact package version and independent,
 * reviewed SHA-256 pins for pristine and fully patched bytes (including all
 * changes to shared targets like oauth). Never derive pins from the install
 * being checked. Only a patched match exits 0. This does not run or gate
 * any patcher, import vendor code, or require the excluded patch-common.mjs.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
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

function check() {
  const { positionals, values, tokens } = parseArgs({
    tokens: true,
    allowPositionals: true,
    options: { version: { type: "string" }, original: { type: "string" }, patched: { type: "string" } },
  });
  const [key, directory] = positionals;
  const original = values.original?.toLowerCase();
  const patched = values.patched?.toLowerCase();
  const digest = /^[a-f0-9]{64}$/;
  if (positionals.length !== 2 || !directory || !Object.hasOwn(targets, key) ||
      tokens.filter(token => token.kind === "option").length !== 3 ||
      !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(values.version) ||
      !digest.test(original) || !digest.test(patched) || original === patched) {
    return "invalid-input";
  }

  const root = realpathSync(directory);
  function read(file) {
    const path = join(root, file);
    if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error("Invalid target");
    return readFileSync(path);
  }
  const pkg = JSON.parse(read("package.json"));
  const name = key === "claudeAcp" ? "@paperclipai/adapter-claude-local" : "@paperclipai/server";
  if (pkg?.name !== name) return "package-mismatch";
  if (pkg.version !== values.version) return "version-mismatch";
  const actual = createHash("sha256").update(read(join("dist", targets[key]))).digest("hex");
  if (actual === patched) return "patched";
  if (actual === original) return "unpatched";
  return "digest-mismatch";
}

let status;
try {
  status = check();
} catch (error) {
  if (error.code?.startsWith("ERR_PARSE_ARGS")) status = "invalid-input";
  else if (error instanceof SyntaxError) status = "invalid-package";
  else status = error.code === "ENOENT" ? "missing" : "unreadable";
}
const ok = status === "patched";
console.log(JSON.stringify({ ok, status }));
process.exitCode = ok ? 0 : 1;
