// The coder worker's limits live in three text files. These checks fail if one of the limits is dropped.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const read = (f) => readFileSync(new URL(`../coder/${f}`, import.meta.url), "utf8");
const unit = read("paperclip-coder-worker.service");
const values = (key) => unit.split(/\r?\n/).filter((l) => l.startsWith(`${key}=`)).map((l) => l.slice(key.length + 1));

test("coder unit: own user, firewall then self-check, and every key store hidden", () => {
  assert.deepEqual(values("User"), ["paperclip-coder"]);
  assert.deepEqual(values("ExecStartPre"), ["+/opt/paperclip/coder/coder-firewall.sh", "/opt/paperclip/coder/coder-selfcheck.sh"]);
  for (const [key, want] of [["NoNewPrivileges", "true"], ["ProtectSystem", "strict"], ["ProtectHome", "true"], ["CapabilityBoundingSet", ""], ["BindPaths", "/var/lib/paperclip-coder"]]) {
    assert.deepEqual(values(key), [want], key);
  }
  assert.deepEqual(values("TemporaryFileSystem"), ["/etc/paperclip:ro", "/var/lib:ro"]);
  assert.deepEqual(values("BindReadOnlyPaths"), ["-/etc/paperclip/filter-switches.json", "/var/lib/paperclip-control"]);
  for (const p of ["/run/paperclip-secrets", "/var/backups", "/run/postgresql"]) assert.ok(values("InaccessiblePaths")[0].includes(p), p);
  assert.ok(values("IPAddressDeny")[0].includes("169.254.0.0/16") && values("IPAddressDeny")[0].includes("100.64.0.0/10"));
  assert.equal(values("LoadCredential").length, 1);
  assert.ok(values("Environment").includes("PAPERCLIP_WORKER_ROLE=coder") && values("Environment").includes("PAPERCLIP_WORKER_READY_CMD=/opt/paperclip/coder/coder-ready.sh"));
  for (const name of ["PAPERCLIP_CODEX_JS", "PAPERCLIP_CLAUDE_EXE"]) {
    assert.ok(values("Environment").some((v) => v.startsWith(`${name}=/opt/paperclip/coder/node_modules/`)), name);
  }
  assert.ok(values("Environment").includes("PAPERCLIP_MCP_LAUNCHER=off"));
  assert.ok(!/_API_KEY/.test(unit));
});

test("coder firewall: only the guard proxy and the sidecar are open on this machine", () => {
  const fw = read("coder-firewall.sh");
  assert.match(fw, /ip daddr 127\.0\.0\.1 tcp dport \{ 3101, 3102 \} accept\n\s+oifname "lo" reject/);
  // Packets with no owner belong to other services: nothing may be refused before the owner is known.
  assert.match(fw, /policy accept;\n\s+meta skuid \$ID jump limits\n\s+\}/);
  assert.match(fw, /169\.254\.0\.0\/16/);
  assert.match(fw, /tcp dport \{ 80, 443 \} accept\n\s+reject/);
});

test("coder install: guard files come from the live server and the sidecar is checked first", () => {
  const sh = read("install-coder.sh");
  assert.ok(sh.indexOf('grep -q "CODER_RUN_AGENTS"') < sh.indexOf("install -d"));
  for (const f of ["patient-filter.mjs", "paperclip-phi.mjs", "owner-approval.mjs", "filter-switches.mjs"]) {
    assert.ok(!new RegExp(`\\$ROOT[^\\n]*${f.replace(".", "\\.")}`).test(sh), f);
  }
});

test("coder install: every file its programs import is installed too", () => {
  const sh = read("install-coder.sh").replace(/\\\n/g, " ");
  const repo = (f) => readFileSync(new URL(`../../../${f}`, import.meta.url), "utf8");
  const have = new Set([...sh.matchAll(/[\w-]+\.mjs/g)].map(([f]) => f));
  const adapters = /for f in (run-codex [^;]+); do/.exec(sh)[1].trim().split(/\s+/);
  for (const a of adapters) have.add(`${a}.mjs`);
  for (const f of [...adapters.map((a) => `pc/adapters/${a}.mjs`), "vm/worker/paperclip-cloud-worker.mjs", "vm/services/paperclip-lease-client.mjs", "vm/services/paperclip-ops-common.mjs"]) {
    for (const [, name] of repo(f).matchAll(/^(?:import|export)\b[^;]*?from ["']\.[^"']*?([\w-]+\.mjs)["']/gm)) assert.ok(have.has(name), `${f} imports ${name}`);
  }
});

test("coder ready: no job without the shared rules, and a job's own instructions don't survive", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "coder-ready-"));
  try {
    const [home, rules] = [join(dir, "home"), join(dir, "core.md")];
    const program = (path, text) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text, { mode: 0o755 }); };
    program(join(dir, "coder-selfcheck.sh"), "#!/bin/sh\nexit 0\n");
    program(join(dir, "node_modules/@openai/codex/bin/codex.js"), "process.exit(0);\n");
    program(join(dir, "node_modules/.bin/claude"), "#!/bin/sh\nexit 0\n");
    const ready = () => spawnSync("bash", [fileURLToPath(new URL("../coder/coder-ready.sh", import.meta.url))],
      { env: { ...process.env, HOME: home, CODER_DIR: dir, CODER_RULES: rules }, encoding: "utf8" });
    assert.equal(ready().status, 1);
    writeFileSync(rules, "the shared rules\n");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex/AGENTS.md"), "left by a job\n");
    symlinkSync("/dev/null", join(home, ".codex/AGENTS.override.md"));
    const r = ready();
    assert.equal(r.status, 0, r.stderr);
    for (const f of [".claude/CLAUDE.md", ".codex/AGENTS.md"]) assert.equal(readlinkSync(join(home, f)), rules);
    assert.throws(() => readlinkSync(join(home, ".codex/AGENTS.override.md")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
