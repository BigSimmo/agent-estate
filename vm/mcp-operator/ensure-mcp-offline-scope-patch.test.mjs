import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = fileURLToPath(new URL("./ensure-mcp-offline-scope-patch.mjs", import.meta.url));
// The two live passages, as read on the server on 2 Jan 2027.
const DISCOVERY = `export const resource = (dot) => {
const scopes = dot ? ["paperclip:agent", "offline_access"] : ["paperclip:read", "paperclip:write", "paperclip:configure", "offline_access"];
return { scopes_supported: dot ? scopes : scopes.slice(0, 3), bearer_methods_supported: ["header"] };
};\n`;
const ROUTES = `const DOT_RUNNER_MCP_SCOPES = ["paperclip:agent", "offline_access"];
export const header = (agentConnection) => \`Bearer scope="\${agentConnection ? DOT_RUNNER_MCP_SCOPES.join(" ") : "paperclip:read paperclip:write paperclip:configure"}", error="invalid_token"\`;\n`;

function setup(t, { discovery = DISCOVERY, routes = ROUTES } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "offline-scope-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "node_modules/@paperclipai/server/dist");
  const d = path.join(dist, "services/public-mcp/discovery.js"), r = path.join(dist, "routes/public-mcp.js");
  for (const f of [d, r]) fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(path.join(dist, "package.json"), '{"type":"module"}');
  fs.writeFileSync(d, discovery);
  fs.writeFileSync(r, routes);
  fs.chmodSync(r, 0o664);
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, PAPERCLIP_RUNTIME_DIR: root }, encoding: "utf8" }).status;
  return { d, r, run, text: () => [fs.readFileSync(d, "utf8"), fs.readFileSync(r, "utf8")] };
}

test("advertises renewal in both places, twice is the same as once, and undo restores the exact files", async (t) => {
  const f = setup(t);
  assert.equal(f.run("--check"), 1);
  assert.equal(f.run(), 0);
  assert.equal(f.run("--check"), 0);
  const once = f.text();
  assert.equal(f.run(), 0);
  assert.deepEqual(f.text(), once);
  const { resource } = await import(pathToFileURL(f.d)), { header } = await import(pathToFileURL(f.r));
  assert.deepEqual(resource(false).scopes_supported, ["paperclip:read", "paperclip:write", "paperclip:configure", "offline_access"]);
  assert.deepEqual(resource(true).scopes_supported, ["paperclip:agent", "offline_access"]);
  assert.match(header(false), /scope="paperclip:read paperclip:write paperclip:configure offline_access", error/);
  assert.match(header(true), /scope="paperclip:agent offline_access", error/);
  assert.equal(fs.statSync(f.r).mode & 0o777, 0o664);
  assert.equal(f.run("--undo"), 0);
  assert.deepEqual(f.text(), [DISCOVERY, ROUTES]);
  assert.deepEqual(fs.readdirSync(path.dirname(f.r)), ["public-mcp.js"]);
});

test("undo leaves another patch's later edit in place", (t) => {
  const f = setup(t);
  f.run();
  fs.appendFileSync(f.r, "// another patch\n");
  assert.equal(f.run("--undo"), 0);
  assert.equal(f.text()[1], ROUTES + "// another patch\n");
});

test("changed upstream text: nothing is written, Paperclip may still start, and --check says so", (t) => {
  const f = setup(t, { routes: "export const header = 1;\n" });
  const before = f.text();
  assert.equal(f.run(), 0);
  assert.deepEqual(f.text(), before);
  assert.equal(f.run("--check"), 1);
});

test("a failed replacement leaves valid files and no leftovers, lets Paperclip start, and the next run finishes", (t) => {
  const f = setup(t);
  const fault = path.join(path.dirname(f.d), "fault.cjs");
  fs.writeFileSync(fault, `const fs = require("node:fs"); const real = fs.renameSync; let n = 0;
fs.renameSync = (...a) => { if (++n === 2) throw Object.assign(new Error("x"), { code: "EIO" }); return real(...a); };`);
  const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: path.resolve(f.d, "../../../../../../../"), NODE_OPTIONS: "--require " + fault };
  const out = spawnSync(process.execPath, [SCRIPT], { env, encoding: "utf8" });
  assert.match(out.stderr, /could not be replaced \(EIO\)/);
  assert.equal(out.status, 0);
  assert.equal(f.text()[1], ROUTES);
  assert.deepEqual(fs.readdirSync(path.dirname(f.r)), ["public-mcp.js"]);
  assert.equal(f.run(), 0);
  assert.equal(f.run("--check"), 0);
});
