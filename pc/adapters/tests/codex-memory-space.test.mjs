import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { AGENT_SPACE, codexMemorySpaceEnv } from "../codex-memory-space.mjs";

const shared = { SUPERMEMORY_REPO_TAG: AGENT_SPACE };
const pick = (cwd, more = {}) => codexMemorySpaceEnv({ cwd, env: {}, remote: () => "", ...more });

test("an unlinked job folder uses the shared agents space", () => {
  for (const cwd of ["D:\\jobs\\JOSA-2561", "D:\\jobs\\josa_12-fix-alerts", "/jobs/josa-7"]) assert.deepEqual(pick(cwd), shared);
});

test("everything else keeps the plugin's own choice", () => {
  for (const cwd of [undefined, "D:\\jobs\\agent-estate", "D:\\jobs\\josa-notes", "D:\\jobs\\josa-9-psychsift", "D:\\jobs\\josa-9-wa-health"]) {
    assert.deepEqual(pick(cwd), {});
  }
  assert.deepEqual(pick("D:\\jobs\\JOSA-1", { projectName: "Ward Flow" }), {});
  // A direct prompt run has the project name only in its environment.
  assert.deepEqual(pick("D:\\jobs\\JOSA-1", { projectName: undefined, env: { PAPERCLIP_PROJECT_NAME: "Ward Flow" } }), {});
  assert.deepEqual(pick("D:\\jobs\\JOSA-1", { remote: () => "origin" }), {});
  assert.deepEqual(pick("D:\\jobs\\JOSA-1", { env: { SUPERMEMORY_REPO_TAG: "chosen" } }), {});
});

test("real folders: no repository, then one with a remote", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "memspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "JOSA-5");
  mkdirSync(cwd);
  assert.deepEqual(codexMemorySpaceEnv({ cwd, env: {} }), shared);
  spawnSync("git", ["-C", cwd, "init", "-q"]);
  spawnSync("git", ["-C", cwd, "remote", "add", "origin", "https://example.invalid/x.git"]);
  assert.deepEqual(codexMemorySpaceEnv({ cwd, env: {} }), {});
});
