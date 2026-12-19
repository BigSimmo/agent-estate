import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./check-vendor-patch.mjs", import.meta.url));
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const original = 'throw new Error("never execute vendor code");\n';
const patched = "/* PAPERCLIP_CLAUDE_ACP_QUOTA_ERROR_PATCH_V1 */\n" + original;
const pins = ["--version", "1.2.3", "--original", sha256(original), "--patched", sha256(patched)];

test("only the reviewed patched bytes in the expected package pass", t => {
  const root = mkdtempSync(join(tmpdir(), "vendor-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, "package.json");
  const target = join(root, "dist/server/acp.js");
  const metadata = { name: "@paperclipai/adapter-claude-local", version: "1.2.3" };
  function check(status, key = "claudeAcp", args = pins) {
    const result = spawnSync(process.execPath, [cli, key, root, ...args], { encoding: "utf8" });
    const ok = status === "patched";
    assert.equal(result.stderr, "");
    assert.equal(result.status, ok ? 0 : 1);
    assert.deepEqual(JSON.parse(result.stdout), { ok, status });
  }

  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(manifest, JSON.stringify(metadata));
  check("missing");
  mkdirSync(target);
  check("unreadable");
  rmSync(target, { recursive: true });
  writeFileSync(target, original);
  check("unpatched");
  assert.equal(readFileSync(target, "utf8"), original);
  writeFileSync(target, patched.replaceAll("\n", "\r\n"));
  check("digest-mismatch");
  writeFileSync(target, patched);
  check("patched");
  check("invalid-input", "../acp");
  check("invalid-input", "claudeAcp", ["--version", "1.2.4", ...pins]);
  check("invalid-input", "claudeAcp", pins.with(1, "*"));
  check("invalid-input", "claudeAcp", pins.slice(2));
  check("invalid-input", "claudeAcp", pins.slice(0, -2));
  check("invalid-input", "claudeAcp", pins.with(-1, "bad"));
  check("invalid-input", "claudeAcp", pins.with(-1, sha256(original)));
  check("invalid-input", "claudeAcp", [...pins, "--apply"]);
  writeFileSync(manifest, JSON.stringify({ ...metadata, version: "1.2.4" }));
  check("version-mismatch");
  writeFileSync(manifest, JSON.stringify({ ...metadata, name: "@paperclipai/server" }));
  check("package-mismatch");
  for (const [key, path] of [
    ["oauth", "services/public-mcp/oauth.js"],
    ["durablePrp", "vendor/paperclip-runner/control-plane/durable-prp-control-plane.js"],
    ["claudeProcess", "adapters/process/execute.js"],
  ]) {
    const file = join(root, "dist", path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, patched);
    check("patched", key);
  }
  writeFileSync(manifest, "invalid private metadata");
  check("invalid-package");
});

const pcServer = {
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

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "batch-check-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = join(root, "server");
  const adapter = join(root, "adapter");
  function install(dir, name, version, files) {
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version }));
    return Object.entries(files).map(([key, path]) => {
      const file = join(dir, "dist", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, patched + key);
      return [key, version, sha256(original), sha256(patched + key)];
    });
  }
  const rows = install(server, "@paperclipai/server", "1.2.3", {
    ...pcServer, claudeProcess: "adapters/process/execute.js",
  });
  const vm = rows.splice(-1);
  const pc = rows.concat(install(adapter, "@paperclipai/adapter-claude-local", "2.0.1", { claudeAcp: "server/acp.js" }));
  function batch(group, records, expected, dirs = group === "pc" ? [server, adapter] : [server]) {
    const result = spawnSync(process.execPath, [cli, "--batch", group, ...dirs], {
      input: typeof records === "string" ? records : JSON.stringify(records), encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.stderr, "");
    assert.equal(result.status, expected === "patched" ? 0 : 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.status, expected);
    assert.equal(report.ok, expected === "patched");
    assert.ok(!result.stdout.includes(root) && !result.stdout.includes(sha256(original)));
    return report.results;
  }
  return { server, adapter, pc, vm, batch };
}

test("complete batches check each shared target once, without executing or repairing files", t => {
  const { server, adapter, pc, vm, batch } = fixture(t);
  const results = batch("pc", pc.toReversed(), "patched");
  assert.deepEqual(Object.keys(results).sort(), [...Object.keys(pcServer), "claudeAcp"].sort());
  assert.deepEqual(batch("vm", vm, "patched"), { claudeProcess: "patched" });
  const oauth = join(server, "dist", pcServer.oauth);
  writeFileSync(oauth, original);
  rmSync(join(adapter, "dist/server/acp.js"));
  const failed = batch("pc", pc, "drift");
  assert.equal(failed.oauth, "unpatched");
  assert.equal(failed.claudeAcp, "missing");
  assert.equal(failed.heartbeat, "patched");
  assert.equal(readFileSync(oauth, "utf8"), original);
  batch("vm", vm, "patched");
  writeFileSync(join(server, "package.json"), JSON.stringify({ name: "@paperclipai/server", version: "1.2.4" }));
  assert.equal(batch("vm", vm, "drift").claudeProcess, "version-mismatch");
});

test("batch refuses incomplete, duplicate, malformed or cross-host pins", t => {
  const { server, adapter, pc, vm, batch } = fixture(t);
  for (const invalid of ["{", [], null, {}, pc.slice(1), [...pc, ...vm], pc.with(1, pc[0]),
    pc.with(1, vm[0]), pc.with(0, null), pc.with(0, pc[0].with(0, "../escape")),
    pc.with(0, pc[0].with(1, "*")), pc.with(0, pc[0].with(2, pc[0][3])),
    pc.with(0, pc[0].with(3, [pc[0][3]])), pc.with(0, [...pc[0], "extra"])]) {
    assert.equal(batch("pc", invalid, "invalid-input"), undefined);
  }
  batch("pc", pc, "invalid-input", [server]);
  batch("vm", vm, "invalid-input", [server, adapter]);
  batch("other", vm, "invalid-input");
});
