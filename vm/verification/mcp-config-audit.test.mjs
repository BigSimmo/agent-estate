import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { audit, parseToml, parseYaml } from "./mcp-config-audit.mjs";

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

test("stdio portal wrappers, exact host equality, mail hints, tool lists, and Bearer redaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-audit-"));
  try {
    const cfgPath = join(dir, "audit.json");
    const cfg = {
      mcpServers: {
        wrapper: {
          command: "npx",
          args: ["mcp-remote", "https://mcp-portal.joshsimpson.me/mcp", "--header", "Authorization: Bearer tok123"],
          enabledTools: ["wa_health_search"],
        },
        excluded: {
          url: "https://mcp-portal.joshsimpson.me/mcp",
          enabledTools: ["outlook_list", "search_docs"],
          excludedTools: ["outlook_list"],
        },
        partialExclude: {
          url: "https://mcp-portal.joshsimpson.me/mcp",
          enabledTools: ["mail_outlook_list", "mail_send"],
          excludedTools: ["mail_send"],
        },
        spoofedHost: { url: "https://evil-josh-mcp-gateway.example/mcp" },
        "josh-mcp-gateway": { url: "https://evil.example/mcp" },
        "fake-josh-mcp-gateway": { command: "npx", args: ["local-server", "X-API-Key: shortsecret"] },
        "wa-health-portal": { url: "https://mcp-portal.joshsimpson.me/mcp" },
      },
    };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const r = spawnSync(process.execPath, [script, "--config", cfgPath], { encoding: "utf8" });
    assert.equal(r.status, 3);
    assert.ok(!r.stdout.includes("tok123"));
    assert.ok(!r.stdout.includes("shortsecret"));
    const rep = JSON.parse(r.stdout.split("\n").filter((l) => !l.startsWith("[PROOF]")).join("\n"));
    const s = byName(rep);
    assert.equal(s.wrapper.class, "portal");
    assert.equal(s.wrapper.transport, "stdio");
    assert.deepEqual(s.wrapper.args, ["mcp-remote", "https://mcp-portal.joshsimpson.me/mcp", "--header", "Authorization: Bearer [REDACTED]"]);
    assert.equal(s.spoofedHost.class, "other");
    assert.equal(s["josh-mcp-gateway"].class, "other");
    assert.equal(s["fake-josh-mcp-gateway"].class, "local");
    assert.deepEqual(s["fake-josh-mcp-gateway"].args, ["local-server", "X-API-Key: [REDACTED]"]);
    assert.deepEqual(rep.flags.map((f) => f.server).sort(), ["partialExclude", "wa-health-portal", "wrapper"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TOML array-of-tables and YAML block scalars parse cleanly", () => {
  const toml = `
[[items]]
name = "one"
[items.meta]
ok = true
[[items]]
name = "two"

[mcp_servers.portal]
url = "https://mcp-portal.joshsimpson.me/mcp"
`;
  const parsedToml = parseToml(toml);
  assert.equal(parsedToml.items.length, 2);
  assert.equal(parsedToml.items[0].meta.ok, true);
  assert.equal(audit("codex.toml", toml, "codex").counts.portal, 1);

  const yaml = `
notes: |
  line one # keep hash
  line two
summary: >-
  folded
  text
mcp_servers:
  remote:
    url: https://mcp.joshsimpson.me/mcp
`;
  const parsedYaml = parseYaml(yaml);
  assert.equal(parsedYaml.notes, "line one # keep hash\nline two\n");
  assert.equal(parsedYaml.summary, "folded text");
  assert.equal(audit("hermes.yaml", yaml, "hermes").counts.gateway, 1);
  assert.throws(() => parseYaml("bad: &anchor value\n"), /unsupported YAML construct/);
});
