import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

const CLAUDE_DESKTOP_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-claude-desktop.mjs";
const HERMES_LOCAL_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-local.mjs";
const LAUNCHER_PATH = "C:\\Users\\joshs\\.gemini\\config\\launch-paperclip-mcp.mjs";
const ACTIVE_RUNS_ROOT = "C:\\Users\\joshs\\.paperclip\\adapters\\.active-runs";

test("run-claude-desktop.mjs --check and --dry-run return valid JSON", () => {
  const checkOut = execFileSync(process.execPath, [CLAUDE_DESKTOP_ADAPTER, "--check"], {
    encoding: "utf8",
  }).trim();
  const checkJson = JSON.parse(checkOut);
  assert.equal(checkJson.ok, true);
  assert.equal(checkJson.wrapper, "run-claude-desktop");

  const dryOut = execFileSync(process.execPath, [CLAUDE_DESKTOP_ADAPTER, "--dry-run", "--prompt", "test"], {
    encoding: "utf8",
  }).trim();
  const dryJson = JSON.parse(dryOut);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.wrapper, "run-claude-desktop");
  assert.equal(dryJson.mode, "interactive_mcp");
});

function snapshotActiveRuns() {
  const out = new Set();
  if (!existsSync(ACTIVE_RUNS_ROOT)) return out;
  for (const entry of readdirSync(ACTIVE_RUNS_ROOT)) {
    const sub = path.join(ACTIVE_RUNS_ROOT, entry);
    if (!existsSync(sub)) continue;
    for (const f of readdirSync(sub)) {
      if (f.endsWith(".json")) out.add(path.join(sub, f));
    }
  }
  return out;
}

test("run-hermes-local.mjs --dry-run returns expected config and leaves no active-runs files", () => {
  const before = snapshotActiveRuns();
  const dryOut = execFileSync(process.execPath, [HERMES_LOCAL_ADAPTER, "--dry-run", "--prompt", "test"], {
    encoding: "utf8",
  }).trim();
  const dryJson = JSON.parse(dryOut);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.wrapper, "run-hermes-local");
  assert.equal(dryJson.shell, false);
  assert.equal(dryJson.windowsHide, true);

  const after = snapshotActiveRuns();
  const created = [...after].filter((p) => !before.has(p));
  assert.equal(created.length, 0, `Expected --dry-run to create no active-run files, found: ${created.join(", ")}`);
});

test("shared MCP never borrows a running job, dedicated runs retain their own context", async () => {
  const src = readFileSync(LAUNCHER_PATH, "utf8");
  assert.doesNotMatch(src, /resolveDynamicRunId|\.active-runs/);
  const start = src.indexOf("  if (activeRunId && activeApiKey)", src.indexOf("const { runServer }"));
  const end = src.lastIndexOf("} catch (err)");
  assert.ok(start >= 0 && end > start);
  for (const activeRunId of ["", "synthetic-run"]) {
    for (const activeApiKey of ["", "synthetic-key"]) {
      const calls = [];
      await vm.runInNewContext("(async () => {" + src.slice(start, end) + "})()", {
        activeRunId, activeApiKey,
        process: { env: { PAPERCLIP_AGENT_ID: "test", PAPERCLIP_COMPANY_ID: "test-company" } },
        normalizeApiUrl: () => "https://example.invalid",
        runServer: (...args) => calls.push(args),
      });
      assert.equal(calls.length, 1);
      if (activeRunId && activeApiKey) {
        assert.equal(calls[0].length, 0, "dedicated launcher delegates to native environment reader");
      } else {
        const [config] = calls[0];
        assert.equal(config.runId, null);
        assert.equal(config.agentId, "test");
        assert.equal(config.companyId, "test-company");
      }
    }
  }
});
