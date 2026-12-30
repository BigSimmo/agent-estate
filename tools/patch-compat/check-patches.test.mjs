import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { classifyPatch, discoverPatches, renderMarkdown, runCompatCheck } from "./check-patches.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CHECKER = path.join(HERE, "check-patches.mjs");

function makeWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "patch-compat-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = path.join(root, "pkg");
  const distDir = path.join(pkgDir, "dist");
  const repoDir = path.join(root, "repo");
  fs.mkdirSync(path.join(distDir, "routes"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "vm", "ok"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "vm", "applied"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "vm", "obsolete"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "vm", "broken"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "pc", "scripts"), { recursive: true });

  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "@paperclipai/server", version: "2026.9999.0", type: "module" }));
  fs.writeFileSync(path.join(distDir, "routes", "apply.js"), 'export const x = "OLD_VALUE";\n');
  fs.writeFileSync(path.join(distDir, "routes", "already.js"), '/* MARKER_ALREADY */\nexport const y = 1;\n');
  fs.writeFileSync(path.join(distDir, "routes", "obsolete.js"), 'export const z = "NATIVE";\n');
  fs.writeFileSync(path.join(distDir, "routes", "broken.js"), 'export const b = "CHANGED";\n');

  // 1. applies
  fs.writeFileSync(path.join(repoDir, "vm", "ok", "ensure-ok-patch.mjs"), `
import fs from "node:fs";
import path from "node:path";
const runtime = process.env.PAPERCLIP_RUNTIME_DIR;
const target = path.join(runtime, "node_modules", "@paperclipai", "server", "dist", "routes", "apply.js");
const src = fs.readFileSync(target, "utf8");
if (process.argv.includes("--check")) process.exit(src.includes("PATCHED_VALUE") ? 0 : 1);
if (!src.includes("OLD_VALUE")) { console.error("anchor missing"); process.exit(1); }
fs.writeFileSync(target, src.replace("OLD_VALUE", "PATCHED_VALUE"));
console.log(JSON.stringify({ status: "applied" }));
`);

  // Test file matching ensure-*-patch*.mjs naming must be ignored by discovery.
  fs.writeFileSync(path.join(repoDir, "vm", "ok", "ensure-ok-patch.test.mjs"), 'export const ignored = true;\n');

  // 2. already-applied
  fs.writeFileSync(path.join(repoDir, "vm", "applied", "ensure-already-patch.mjs"), `
import fs from "node:fs";
import path from "node:path";
const runtime = process.env.PAPERCLIP_RUNTIME_DIR;
const target = path.join(runtime, "node_modules", "@paperclipai", "server", "dist", "routes", "already.js");
const src = fs.readFileSync(target, "utf8");
if (process.argv.includes("--check")) process.exit(src.includes("MARKER_ALREADY") ? 0 : 1);
console.log("already applied");
`);

  // 3. obsolete
  fs.writeFileSync(path.join(repoDir, "vm", "obsolete", "patch-obsolete.mjs"), `
import fs from "node:fs";
import path from "node:path";
const runtime = process.env.PAPERCLIP_RUNTIME_DIR;
const target = path.join(runtime, "node_modules", "@paperclipai", "server", "dist", "routes", "obsolete.js");
const src = fs.readFileSync(target, "utf8");
if (process.argv.includes("--check")) {
  if (src.includes("NATIVE")) { console.log(JSON.stringify({ status: "obsolete", reason: "Upstream natively fixed" })); process.exit(0); }
  process.exit(1);
}
process.exit(1);
`);

  // 4. broken
  fs.writeFileSync(path.join(repoDir, "vm", "broken", "ensure-broken-patch.mjs"), `
import fs from "node:fs";
import path from "node:path";
const runtime = process.env.PAPERCLIP_RUNTIME_DIR;
const target = path.join(runtime, "node_modules", "@paperclipai", "server", "dist", "routes", "broken.js");
const src = fs.readFileSync(target, "utf8");
if (process.argv.includes("--check")) process.exit(1);
if (!src.includes("MISSING_ANCHOR")) { console.error("anchor MISSING_ANCHOR not found"); process.exit(1); }
`);

  // 5. non-server-target (other package)
  fs.writeFileSync(path.join(repoDir, "pc", "scripts", "ensure-adapter-patch.mjs"), `
import { foo } from "./patch-common.mjs";
const target = "@paperclipai/adapter-claude-local/dist/server/acp.js";
console.log(foo, target);
`);

  return { root, pkgDir, distDir, repoDir };
}

test("discovers patch scripts dynamically and excludes *.test.mjs", (t) => {
  const { repoDir } = makeWorkspace(t);
  const found = discoverPatches(repoDir);
  assert.deepEqual(found, [
    "pc/scripts/ensure-adapter-patch.mjs",
    "vm/applied/ensure-already-patch.mjs",
    "vm/broken/ensure-broken-patch.mjs",
    "vm/obsolete/patch-obsolete.mjs",
    "vm/ok/ensure-ok-patch.mjs",
  ]);
  assert.equal(classifyPatch(repoDir, "pc/scripts/ensure-adapter-patch.mjs").classification, "non-server");
  assert.equal(classifyPatch(repoDir, "vm/ok/ensure-ok-patch.mjs").classification, "server");
});

test("classifies applies, already-applied, obsolete, broken, and non-server-target without mutating source package", async (t) => {
  const { pkgDir, distDir, repoDir } = makeWorkspace(t);
  const beforeApply = fs.readFileSync(path.join(distDir, "routes", "apply.js"), "utf8");

  const report = await runCompatCheck({ packageDir: pkgDir, root: repoDir, keepTemp: false });
  assert.equal(report.version, "2026.9999.0");
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.summary, {
    total: 5,
    applies: 1,
    "already-applied": 1,
    obsolete: 1,
    broken: 1,
    "non-server-target": 1,
  });

  const byPath = Object.fromEntries(report.patches.map((p) => [p.path, p]));
  assert.equal(byPath["vm/ok/ensure-ok-patch.mjs"].status, "applies");
  assert.equal(byPath["vm/applied/ensure-already-patch.mjs"].status, "already-applied");
  assert.equal(byPath["vm/obsolete/patch-obsolete.mjs"].status, "obsolete");
  assert.equal(byPath["vm/broken/ensure-broken-patch.mjs"].status, "broken");
  assert.match(byPath["vm/broken/ensure-broken-patch.mjs"].reason, /MISSING_ANCHOR/);
  assert.equal(byPath["pc/scripts/ensure-adapter-patch.mjs"].status, "non-server-target");
  assert.match(byPath["pc/scripts/ensure-adapter-patch.mjs"].reason, /adapter-claude-local/);

  // Source fixture must remain completely untouched.
  assert.equal(fs.readFileSync(path.join(distDir, "routes", "apply.js"), "utf8"), beforeApply);

  const md = renderMarkdown(report);
  assert.match(md, /@paperclipai\/server@2026\.9999\.0/);
  assert.match(md, /\*\*broken\*\*/);
  assert.match(md, /\*\*obsolete\*\*/);
});

test("CLI writes deterministic JSON and Markdown reports and exits 0 when no server patch is broken", (t) => {
  const { root, pkgDir, repoDir } = makeWorkspace(t);
  fs.rmSync(path.join(repoDir, "vm", "broken"), { recursive: true, force: true });
  const jsonOut1 = path.join(root, "out1.json");
  const jsonOut2 = path.join(root, "out2.json");
  const mdOut = path.join(root, "out.md");

  const r1 = spawnSync(process.execPath, [CHECKER, "--package-dir", pkgDir, "--root", repoDir, "--json-out", jsonOut1, "--md-out", mdOut], { encoding: "utf8" });
  const r2 = spawnSync(process.execPath, [CHECKER, "--package-dir", pkgDir, "--root", repoDir, "--json-out", jsonOut2], { encoding: "utf8" });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(fs.readFileSync(jsonOut1, "utf8"), fs.readFileSync(jsonOut2, "utf8"));
  assert.match(fs.readFileSync(mdOut, "utf8"), /Broken: \*\*0\*\*/);
});

test("CLI exits 1 when a server patch is broken and 2 on invalid arguments", (t) => {
  const { pkgDir, repoDir } = makeWorkspace(t);
  const brokenRun = spawnSync(process.execPath, [CHECKER, "--package-dir", pkgDir, "--root", repoDir], { encoding: "utf8" });
  assert.equal(brokenRun.status, 1);
  const parsed = JSON.parse(brokenRun.stdout);
  assert.equal(parsed.summary.broken, 1);

  const badArgs = spawnSync(process.execPath, [CHECKER], { encoding: "utf8" });
  assert.equal(badArgs.status, 2);
});
