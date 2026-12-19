import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { audit, parseToml, parseYaml } from "./mcp-config-audit.mjs";

const cli = fileURLToPath(new URL("./door-config-gen.mjs", import.meta.url));
const fixture = new URL("./fixtures/doors-manifest.example.json", import.meta.url);
const fakeSecret = "planted-secret-must-never-be-rendered";
const agents = {
  "claude-code": "json",
  codex: "toml",
  antigravity: "json",
  "hermes-local": "yaml",
  "hermes-cloud": "yaml",
  "openclaw-cloud": "json",
  "grok-bot": "json",
};

function setup(t, edit = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "door-config-gen-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(fixture, "utf8"));
  edit(manifest);
  const input = join(root, "manifest.json");
  const out = join(root, "out");
  writeFileSync(input, JSON.stringify(manifest));
  const env = { ...process.env };
  for (const entry of manifest.agents) {
    for (const ref of Object.values(entry.secretRefs)) env[ref] = fakeSecret;
  }
  return {
    out,
    manifest,
    run: (...flags) => spawnSync(process.execPath, [
      cli, "--manifest", input, "--out-dir", out, ...flags,
    ], { encoding: "utf8", env }),
  };
}

test("writes an auditable, reference-only snippet for every agent", (t) => {
  const { out, manifest, run } = setup(t);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(out).sort(),
    Object.entries(agents).map(([id, format]) => id + "." + format).sort());

  for (const { id, secretRefs } of manifest.agents) {
    const format = agents[id];
    const file = id + "." + format;
    const snippet = readFileSync(join(out, file), "utf8");
    assert.ok(!snippet.includes(fakeSecret), id);
    for (const ref of Object.values(secretRefs)) assert.ok(snippet.includes(ref), id);
    assert.match(snippet, /https:\/\/mcp-portal\.joshsimpson\.me\/mcp/);
    assert.match(snippet, /https:\/\/mcp\.joshsimpson\.me\/mcp/);
    const report = audit(file, snippet);
    assert.deepEqual(report.counts, { portal: 1, gateway: 1, local: 0, other: 0, mailViaPortal: 0 }, id);

    const config = format === "toml" ? parseToml(snippet) :
      format === "yaml" ? parseYaml(snippet) : JSON.parse(snippet);
    const servers = config.mcp_servers ?? config.mcpServers ?? config.mcp?.servers;
    const tools = servers["portal-tools"];
    const mail = servers["gateway-mail"];
    if (id === "codex") {
      assert.deepEqual(tools.env_http_headers, {
        "CF-Access-Client-Id": secretRefs.portalClientId,
        "CF-Access-Client-Secret": secretRefs.portalClientSecret,
      });
      assert.equal(mail.bearer_token_env_var, secretRefs.gatewayMailToken);
    } else {
      assert.deepEqual(tools.headers, {
        "CF-Access-Client-Id": "$" + "{" + secretRefs.portalClientId + "}",
        "CF-Access-Client-Secret": "$" + "{" + secretRefs.portalClientSecret + "}",
      });
      assert.equal(mail.headers.Authorization, "Bearer $" + "{" + secretRefs.gatewayMailToken + "}");
    }
  }
});

test("mail takes the portal only when given both flags", (t) => {
  for (const [flags, expected] of [
    [[], 0],
    [["--portal-proof-passed"], 0],
    [["--mail-via-portal"], 0],
    [["--portal-proof-passed", "--mail-via-portal"], 1],
  ]) {
    const { out, run } = setup(t);
    const result = run(...flags);
    assert.equal(result.status, 0, result.stderr);
    for (const file of readdirSync(out)) {
      const snippet = readFileSync(join(out, file), "utf8");
      const report = audit(file, snippet);
      assert.ok(!snippet.includes(fakeSecret), file);
      assert.equal(report.counts.mailViaPortal, expected, file);
      assert.equal(report.counts.portal, 1, file);
      assert.equal(report.counts.gateway, 1 - expected, file);
    }
  }
});

test("rejects unknown formats and malformed references before writing any snippets", (t) => {
  for (const [edit, error] of [
    [(manifest) => { manifest.agents.at(-1).format = "xml"; }, /unknown format/i],
    [(manifest) => { manifest.agents.at(-1).secretRefs.portalClientSecret = fakeSecret; }, /environment variable name/i],
  ]) {
    const { run, out } = setup(t, edit);
    const result = run();
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, error);
    assert.ok(!result.stderr.includes(fakeSecret));
    assert.throws(() => readdirSync(out), { code: "ENOENT" });
  }
});
