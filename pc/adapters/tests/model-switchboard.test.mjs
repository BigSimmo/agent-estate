import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_MODELS, loadSwitchboard, switchboardModel, switchboardModelForTask, defaultSwitchboardPath } from "../model-switchboard.mjs";

const dir = mkdtempSync(join(tmpdir(), "switchboard-"));
const write = (name, text) => { const p = join(dir, name); writeFileSync(p, text); return p; };
const quiet = () => {};

test("seeded file equals the old hard-coded constants", () => {
  const seeded = JSON.parse(readFileSync(defaultSwitchboardPath(), "utf8")).adapters;
  assert.deepEqual(seeded, BUILT_IN_MODELS);
  assert.deepEqual(seeded.claude, { default: "sonnet", light: "haiku", subagent: "haiku" });
  assert.deepEqual(seeded.codex, { default: "gpt-6.2-sol", light: "gpt-6-luna" });
  assert.deepEqual(seeded.grok, { default: "grok-4.7-build-fast" });
});

test("file value overrides built-in default (file > built-in)", () => {
  const p = write("ok.json", JSON.stringify({ adapters: { claude: { default: "opus" } } }));
  const env = { PAPERCLIP_MODEL_SWITCHBOARD: p };
  assert.equal(switchboardModel("claude", "default", { env, warn: quiet }), "opus");
  assert.equal(switchboardModel("claude", "light", { env, warn: quiet }), "haiku"); // role absent -> built-in
});

test("env override and CLI flag still beat the file (caller precedence)", () => {
  // Adapters compute: cliFlag ? (not touched) : env.PAPERCLIP_X_MODEL?.trim() || switchboardModel(...)
  const p = write("prec.json", JSON.stringify({ adapters: { codex: { default: "from-file" } } }));
  const env = { PAPERCLIP_MODEL_SWITCHBOARD: p, PAPERCLIP_CODEX_MODEL: "from-env" };
  const resolved = env.PAPERCLIP_CODEX_MODEL?.trim() || switchboardModel("codex", "default", { env, warn: quiet });
  assert.equal(resolved, "from-env");
  assert.equal(switchboardModel("codex", "default", { env, warn: quiet }), "from-file");
  for (const f of ["run-claude.mjs", "run-codex.mjs", "run-grok.mjs"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    assert.match(src, /process\.env\.PAPERCLIP_\w+_MODEL\?\.trim\(\) \|\| DEFAULT_/, `${f} keeps env > switchboard`);
    assert.match(src, /hasCliFlag\([^)]*"--model"/, `${f} keeps explicit --model flag winning`);
  }
});

test("triage prefers the light model when the ledger says that tier finishes as well", () => {
  const summary = [
    { kind: "triage", tier: "light", runs: 6, doneRate: 0.8 },
    { kind: "triage", tier: "default", runs: 6, doneRate: 0.8 },
  ];
  assert.equal(switchboardModelForTask("claude", { title: "Daily triage", ledgerSummary: summary }), "haiku");
  assert.equal(switchboardModelForTask("claude", { title: "Build the ledger", ledgerSummary: summary }), "sonnet");
  assert.equal(switchboardModelForTask("claude", { title: "Daily triage" }), "sonnet");
});

test("missing file falls back to built-ins with one warning", () => {
  const warnings = [];
  const env = { PAPERCLIP_MODEL_SWITCHBOARD: join(dir, "nope.json") };
  const warn = (m) => warnings.push(m);
  assert.equal(switchboardModel("claude", "default", { env, warn }), "sonnet");
  assert.equal(switchboardModel("claude", "light", { env, warn }), "haiku");
  assert.equal(warnings.length, 1);
});

test("bad JSON and bad shapes fall back without throwing", () => {
  for (const [name, text] of [
    ["bad.json", "{not json"],
    ["arr.json", "[]"],
    ["noadapters.json", "{}"],
    ["badrole.json", JSON.stringify({ adapters: { claude: { turbo: "x" } } })],
    ["badval.json", JSON.stringify({ adapters: { claude: { default: 5 } } })],
    ["empty.json", JSON.stringify({ adapters: { claude: { default: "  " } } })],
  ]) {
    const warnings = [];
    const env = { PAPERCLIP_MODEL_SWITCHBOARD: write(name, text) };
    assert.equal(loadSwitchboard({ env, warn: (m) => warnings.push(m) }), null, name);
    assert.equal(switchboardModel("claude", "default", { env, warn: quiet }), "sonnet", name);
    assert.equal(warnings.length, 1, name);
  }
});

test("unknown adapter or role returns empty string (no model passed)", () => {
  const p = write("unk.json", JSON.stringify({ adapters: { claude: { default: "opus" } } }));
  const env = { PAPERCLIP_MODEL_SWITCHBOARD: p };
  assert.equal(switchboardModel("nonesuch", "default", { env, warn: quiet }), "");
  assert.equal(switchboardModel("grok", "light", { env, warn: quiet }), "");
});

test("file may list a new adapter that built-ins lack", () => {
  const p = write("new.json", JSON.stringify({ adapters: { agy: { default: "gemini-x" } } }));
  assert.equal(switchboardModel("agy", "default", { env: { PAPERCLIP_MODEL_SWITCHBOARD: p }, warn: quiet }), "gemini-x");
});

test("light run keeps PAPERCLIP_CLAUDE_MODEL winning over the switchboard light model", () => {
  // run-claude.mjs cannot be imported without starting the CLI, so check the guard in source and mirror its logic.
  const src = readFileSync(new URL("../run-claude.mjs", import.meta.url), "utf8");
  assert.match(src, /lightRun && !process\.env\.PAPERCLIP_CLAUDE_MODEL\?\.trim\(\)/, "light model only applies when env is unset");
  const p = write("light.json", JSON.stringify({ adapters: { claude: { default: "opus", light: "file-light" } } }));
  const resolve = (env, lightRun) => {
    let model = env.PAPERCLIP_CLAUDE_MODEL?.trim() || switchboardModel("claude", "default", { env, warn: quiet });
    if (lightRun && !env.PAPERCLIP_CLAUDE_MODEL?.trim()) model = switchboardModel("claude", "light", { env, warn: quiet });
    return model;
  };
  const base = { PAPERCLIP_MODEL_SWITCHBOARD: p };
  assert.equal(resolve({ ...base, PAPERCLIP_CLAUDE_MODEL: "env-model" }, true), "env-model");
  assert.equal(resolve(base, true), "file-light");
  assert.equal(resolve(base, false), "opus");
});
