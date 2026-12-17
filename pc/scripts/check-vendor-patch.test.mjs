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
