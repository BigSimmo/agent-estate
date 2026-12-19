import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "mcp-config-audit.mjs");
const fx = (n) => join(here, "fixtures", "mcp-config-audit", n);

function run(file, ...extra) {
  const r = spawnSync(process.execPath, [script, "--config", fx(file), ...extra], { encoding: "utf8" });
  let report = null;
  const jsonText = r.stdout.split("\n").filter((l) => !l.startsWith("[PROOF]")).join("\n").trim();
  try { report = JSON.parse(jsonText); } catch {}
  return { ...r, report, proofs: r.stdout.split("\n").filter((l) => l.startsWith("[PROOF]")) };
}

const byName = (rep) => Object.fromEntries(rep.servers.map((s) => [s.name, s]));

test("claude fixture", () => {
  const r = run("claude.json", "--format", "claude");
  assert.equal(r.status, 0);
  assert.equal(r.report.format, "claude");
  const s = byName(r.report);
  assert.equal(s.files.class, "local");
  assert.equal(s.files.transport, "stdio");
  assert.equal(s.remote.class, "gateway");
  assert.equal(s.remote.host, "mcp.joshsimpson.me");
  assert.match(r.proofs[0], /^\[PROOF\] mcp_config_audit file=claude\.json portal=0 gateway=1 local=1 other=0 mail_via_portal=0$/);
});

test("codex fixture", () => {
  const r = run("codex.toml", "--format", "codex");
  assert.equal(r.status, 0);
  const s = byName(r.report);
  assert.equal(s.files.class, "local");
  assert.equal(s.portal.class, "portal");
});

test("hermes fixture", () => {
  const r = run("hermes.yaml", "--format", "hermes");
  assert.equal(r.status, 0);
  const s = byName(r.report);
  assert.equal(s.files.class, "local");
  assert.equal(s.remote.class, "gateway");
});

test("openclaw fixture", () => {
  const r = run("openclaw.json", "--format", "openclaw");
  assert.equal(r.status, 0);
  assert.equal(byName(r.report).portal.class, "portal");
  assert.equal(r.report.counts.local, 1);
});

test("auto detects each format", () => {
  assert.equal(run("claude.json").report.format, "claude");
  assert.equal(run("codex.toml").report.format, "codex");
  assert.equal(run("hermes.yaml").report.format, "hermes");
  assert.equal(run("openclaw.json").report.format, "openclaw");
});

test("mixed config has all four classes", () => {
  const r = run("mixed.json");
  assert.equal(r.status, 0);
  assert.deepEqual(
    { p: r.report.counts.portal, g: r.report.counts.gateway, l: r.report.counts.local, o: r.report.counts.other },
    { p: 1, g: 2, l: 2, o: 1 }
  );
  assert.equal(byName(r.report).l2.class, "local");
  assert.equal(byName(r.report)["josh-mcp-gateway"].class, "gateway");
});

test("mail via portal exits 3", () => {
  const r = run("mail-portal.json");
  assert.equal(r.status, 3);
  assert.equal(r.report.counts.mailViaPortal, 2);
  assert.match(r.proofs[0], /mail_via_portal=2$/);
});

for (const f of ["secrets.json", "secrets.toml", "secrets.yaml"]) {
  test(`secrets never printed (${f})`, () => {
    const r = run(f);
    assert.equal(r.status, 0);
    for (const out of [r.stdout, r.stderr]) {
      assert.ok(!out.includes("PLANTEDSECRET"));
      assert.ok(!out.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"));
    }
    assert.ok(r.stdout.includes("API_KEY"), "env key shown");
  });
}

for (const f of ["malformed.toml", "malformed.yaml", "malformed.json", "does-not-exist.json"]) {
  test(`malformed/unreadable exits 2 (${f})`, () => {
    const r = run(f);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /mcp-config-audit:/);
  });
}
