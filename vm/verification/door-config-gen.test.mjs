import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { audit } from "./mcp-config-audit.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "door-config-gen.mjs");
const fixture = join(here, "fixtures", "doors-manifest.example.json");
const AGENTS = ["claude-code", "codex", "antigravity", "hermes-local", "hermes-cloud", "openclaw-cloud", "grok-bot"];
const EXT = { claude: "json", openclaw: "json", codex: "toml", hermes: "yaml" };
const FAKE = ["fake", "door", "value"].join("-");

const manifest = () => JSON.parse(readFileSync(fixture, "utf8"));

function run(args, { env = {} } = {}) {
  const out = mkdtempSync(join(tmpdir(), "door-gen-"));
  const r = spawnSync(process.execPath, [script, ...args.map((a) => (a === "OUT" ? out : a))], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  const files = Object.fromEntries(readdirSync(out).map((f) => [f, readFileSync(join(out, f), "utf8")]));
  return { ...r, out, files, cleanup: () => rmSync(out, { recursive: true, force: true }) };
}

function fakeEnv() {
  const env = {};
  for (const a of manifest().agents) for (const k of ["clientIdEnv", "clientSecretEnv", "gatewayAuthEnv"]) if (a[k]) env[a[k]] = FAKE;
  return env;
}

const ok = ["--manifest", fixture, "--out", "OUT"];

test("fixture lists every required agent and all four formats", () => {
  const m = manifest();
  assert.deepEqual(m.agents.map((a) => a.name), AGENTS);
  assert.deepEqual([...new Set(m.agents.map((a) => a.format))].sort(), ["claude", "codex", "hermes", "openclaw"]);
});

test("proof only: one file per agent, audit clean, mail stays on gateway", () => {
  const r = run([...ok, "--portal-proof-passed"], { env: fakeEnv() });
  try {
    assert.equal(r.status, 0, r.stderr);
    const m = manifest();
    assert.equal(Object.keys(r.files).length, AGENTS.length);
    for (const a of m.agents) {
      const file = `${a.name}.${EXT[a.format]}`;
      assert.ok(r.files[file], `missing ${file}`);
      const rep = audit(file, r.files[file], a.format);
      assert.equal(rep.counts.mailViaPortal, 0, file);
      assert.equal(rep.counts.portal, 1, file);
      assert.equal(rep.counts.gateway, 1, file);
      const portal = rep.servers.find((s) => s.name === "portal");
      assert.deepEqual(portal.headerKeys, ["CF-Access-Client-Id", "CF-Access-Client-Secret"]);
      assert.ok(rep.servers.find((s) => s.name === "gateway-mail"));
      assert.match(r.files[file], new RegExp("\\$\\{" + a.clientIdEnv + "\\}"));
      assert.match(r.files[file], new RegExp("\\$\\{" + a.clientSecretEnv + "\\}"));
      assert.ok(!r.files[file].includes("pending portal proof"));
    }
    assert.match(r.files["hermes-cloud.yaml"], /\$\{GATEWAY_AUTH_HERMES_CLOUD\}/);
  } finally { r.cleanup(); }
});

test("proof + mail-via-portal: gateway-mail dropped, audit flags mail via portal (exit 3 via CLI)", () => {
  const r = run([...ok, "--portal-proof-passed", "--mail-via-portal"], { env: fakeEnv() });
  try {
    assert.equal(r.status, 0, r.stderr);
    for (const a of manifest().agents) {
      const file = `${a.name}.${EXT[a.format]}`;
      const rep = audit(file, r.files[file], a.format);
      assert.equal(rep.counts.gateway, 0, file);
      assert.equal(rep.counts.mailViaPortal, 1, file);
      const cli = spawnSync(process.execPath, [join(here, "mcp-config-audit.mjs"), "--config", join(r.out, file), "--format", a.format], { encoding: "utf8" });
      assert.equal(cli.status, 3, file);
    }
  } finally { r.cleanup(); }
});

test("--mail-via-portal without --portal-proof-passed is refused", () => {
  const r = run([...ok, "--mail-via-portal"], { env: fakeEnv() });
  try {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /portal-proof-passed/);
    assert.deepEqual(r.files, {});
  } finally { r.cleanup(); }
});

test("without proof: exits with a clear message and writes nothing", () => {
  const r = run(ok, { env: fakeEnv() });
  try {
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--portal-proof-passed/);
    assert.match(r.stderr, /--dry-run/);
    assert.deepEqual(r.files, {});
  } finally { r.cleanup(); }
});

test("--dry-run without proof writes snippets marked pending portal proof, audit still clean", () => {
  const r = run([...ok, "--dry-run"], { env: fakeEnv() });
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(Object.keys(r.files).length, AGENTS.length);
    for (const a of manifest().agents) {
      const file = `${a.name}.${EXT[a.format]}`;
      assert.match(r.files[file], /pending portal proof/);
      const rep = audit(file, r.files[file], a.format);
      assert.equal(rep.counts.mailViaPortal, 0, file);
      assert.equal(rep.counts.gateway, 1, file);
    }
  } finally { r.cleanup(); }
});

test("no secret values appear in any output file, stdout or stderr", () => {
  for (const flags of [["--portal-proof-passed"], ["--portal-proof-passed", "--mail-via-portal"], ["--dry-run"]]) {
    const r = run([...ok, ...flags], { env: fakeEnv() });
    try {
      assert.equal(r.status, 0, r.stderr);
      for (const text of [...Object.values(r.files), r.stdout, r.stderr]) assert.ok(!text.includes(FAKE));
    } finally { r.cleanup(); }
  }
});

test("env reference values that are not plain names are rejected", () => {
  const m = manifest();
  m.agents[0].clientSecretEnv = ["fake", "door", "value", "x"].join("-");
  const dir = mkdtempSync(join(tmpdir(), "door-man-"));
  const mf = join(dir, "m.json");
  writeFileSync(mf, JSON.stringify(m));
  const r = run(["--manifest", mf, "--out", "OUT", "--portal-proof-passed"]);
  try {
    assert.equal(r.status, 2);
    assert.match(r.stderr, /clientSecretEnv/);
    assert.ok(!r.stderr.includes(m.agents[0].clientSecretEnv));
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("unknown format gives a clear error and non-zero exit", () => {
  const m = manifest();
  m.agents[1].format = "ini";
  const dir = mkdtempSync(join(tmpdir(), "door-man-"));
  const mf = join(dir, "m.json");
  writeFileSync(mf, JSON.stringify(m));
  const r = run(["--manifest", mf, "--out", "OUT", "--portal-proof-passed"]);
  try {
    assert.equal(r.status, 2);
    assert.match(r.stderr, /unknown format "ini"/);
    assert.match(r.stderr, /codex/);
  } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
});

test("missing manifest field gives a clear error", () => {
  for (const field of ["name", "format", "clientIdEnv", "clientSecretEnv"]) {
    const m = manifest();
    delete m.agents[2][field];
    const dir = mkdtempSync(join(tmpdir(), "door-man-"));
    const mf = join(dir, "m.json");
    writeFileSync(mf, JSON.stringify(m));
    const r = run(["--manifest", mf, "--out", "OUT", "--portal-proof-passed"]);
    try {
      assert.equal(r.status, 2, field);
      assert.match(r.stderr, new RegExp(`agent #3.*missing.*${field}`), field);
      assert.deepEqual(r.files, {});
    } finally { r.cleanup(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test("missing or bad CLI arguments are clear errors", () => {
  assert.equal(run(["--out", "OUT"]).status, 2);
  assert.match(run(["--out", "OUT"]).stderr, /--manifest/);
  assert.match(run(["--manifest", fixture]).stderr, /--out/);
  assert.match(run([...ok, "--bogus"]).stderr, /unknown argument/);
});
