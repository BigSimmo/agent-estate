import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkDeployedVsRepo,
  DEFAULT_DEPLOYED_DIR,
  shouldSkipPath,
} from "./deployed-vs-repo-check.mjs";

const SCRIPT_PATH = fileURLToPath(
  new URL("./deployed-vs-repo-check.mjs", import.meta.url),
);

function writeRel(root, relPath, content) {
  const full = path.join(root, ...relPath.split("/"));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function snapshotTree(root) {
  const entries = [];
  function walk(dir, prefix = "") {
    for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        entries.push({ rel, type: "dir" });
        walk(full, rel);
      } else {
        const st = statSync(full);
        entries.push({
          rel,
          type: "file",
          size: st.size,
          content: readFileSync(full, "hex"),
        });
      }
    }
  }
  walk(root);
  return entries;
}

function withTempDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("default deployed dir targets C:\\Users\\joshs\\.paperclip", () => {
  assert.equal(DEFAULT_DEPLOYED_DIR, "C:\\Users\\joshs\\.paperclip");
});

test("temp folders: classifies identical, changed, and missing files; ignores deployed-only files", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-basic-");
  const repoPcDir = path.join(root, "repo-pc");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoPcDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });

  writeRel(repoPcDir, "adapters/identical.mjs", "export const a = 1;\n");
  writeRel(repoPcDir, "scripts/nested/same.ps1", "Write-Output 'ok'\n");
  writeRel(repoPcDir, "adapters/changed.mjs", "export const b = 1;\n");
  writeRel(repoPcDir, "bridges/missing.py", "print('missing')\n");

  writeRel(deployedDir, "adapters/identical.mjs", "export const a = 1;\n");
  writeRel(deployedDir, "scripts/nested/same.ps1", "Write-Output 'ok'\n");
  writeRel(deployedDir, "adapters/changed.mjs", "export const b = 2;\n");
  writeRel(deployedDir, "adapters/deployed-only.mjs", "export const extra = 9;\n");

  const repoBefore = snapshotTree(repoPcDir);
  const deployedBefore = snapshotTree(deployedDir);

  const result = checkDeployedVsRepo({ deployedDir, repoPcDir });

  assert.deepEqual(Object.keys(result).sort(), [
    "checkedAt",
    "drifted",
    "errors",
    "execLost",
    "matched",
    "missing",
  ]);
  assert.deepEqual(result.errors, []);
  assert.equal(typeof result.checkedAt, "string");
  assert.ok(!Number.isNaN(Date.parse(result.checkedAt)), "checkedAt must be ISO timestamp");
  assert.equal(result.matched, 2);
  assert.deepEqual(result.drifted, ["adapters/changed.mjs"]);
  assert.deepEqual(result.missing, ["bridges/missing.py"]);

  // Strictly read-only: neither directory tree changed.
  assert.deepEqual(snapshotTree(repoPcDir), repoBefore);
  assert.deepEqual(snapshotTree(deployedDir), deployedBefore);
});

test("CLI prints one valid JSON object with {checkedAt, matched, drifted, missing}", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-cli-");
  const repoPcDir = path.join(root, "repo-pc");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoPcDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });

  writeRel(repoPcDir, "adapters/ok.mjs", "console.log('ok');\n");
  writeRel(repoPcDir, "scripts/drift.mjs", "console.log('v1');\n");
  writeRel(repoPcDir, "scripts/absent.mjs", "console.log('absent');\n");

  writeRel(deployedDir, "adapters/ok.mjs", "console.log('ok');\n");
  writeRel(deployedDir, "scripts/drift.mjs", "console.log('v2');\n");

  const run = spawnSync(
    process.execPath,
    [SCRIPT_PATH, "--deployed", deployedDir, "--repo-pc-dir", repoPcDir],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 1, run.stderr);
  const { stdout } = run;

  const lines = stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1, "CLI must emit one JSON line by default");
  const parsed = JSON.parse(stdout);
  assert.deepEqual(Object.keys(parsed).sort(), [
    "checkedAt",
    "drifted",
    "errors",
    "execLost",
    "matched",
    "missing",
  ]);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.matched, 1);
  assert.deepEqual(parsed.drifted, ["scripts/drift.mjs"]);
  assert.deepEqual(parsed.missing, ["scripts/absent.mjs"]);
});

test("git mode compares against review-base copy, ignoring unreviewed branch and working tree edits", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-git-");
  const repoDir = path.join(root, "repo");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });

  const git = (args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });

  git(["init", "-b", "review-base"]);
  git(["config", "core.autocrlf", "false"]);
  writeRel(repoDir, "pc/adapters/a.mjs", "export const v = 1;\n");
  writeRel(repoDir, "pc/scripts/b.mjs", "export const b = 1;\n");
  writeRel(repoDir, "pc/scripts/c.mjs", "export const c = 1;\n");
  writeRel(repoDir, "vm/services/ignored.mjs", "export const vm = 1;\n");
  git(["add", "."]);
  git(["commit", "-m", "review-base snapshot"]);

  // Switch to an unreviewed feature branch with modifications and untracked files.
  git(["checkout", "-b", "feature/unreviewed"]);
  writeRel(repoDir, "pc/adapters/a.mjs", "export const v = 999;\n");
  writeRel(repoDir, "pc/scripts/unreviewed.mjs", "export const x = 1;\n");
  git(["add", "."]);
  git(["commit", "-m", "unreviewed change"]);
  writeRel(repoDir, "pc/scripts/dirty-untracked.mjs", "export const y = 1;\n");

  // Deployed matches review-base for a.mjs, drifts on b.mjs, and is missing c.mjs.
  writeRel(deployedDir, "adapters/a.mjs", "export const v = 1;\n");
  writeRel(deployedDir, "scripts/b.mjs", "export const b = 2;\n");

  const result = checkDeployedVsRepo({ deployedDir, repoDir });
  assert.equal(result.matched, 1);
  assert.deepEqual(result.drifted, ["scripts/b.mjs"]);
  assert.deepEqual(result.missing, ["scripts/c.mjs"]);

  // Verify default ref prefers newer origin/review-base when local review-base is stale.
  git(["checkout", "review-base"]);
  const staleSha = git(["rev-parse", "review-base"]).trim();
  git(["checkout", "-b", "newer-reviewed"]);
  writeRel(repoDir, "pc/scripts/b.mjs", "export const b = 2;\n");
  git(["add", "pc/scripts/b.mjs"]);
  git(["commit", "-m", "newer reviewed copy"]);
  const newerSha = git(["rev-parse", "HEAD"]).trim();
  git(["update-ref", "refs/remotes/origin/review-base", newerSha]);
  git(["checkout", "feature/unreviewed"]);

  const newerOriginResult = checkDeployedVsRepo({ deployedDir, repoDir });
  assert.equal(newerOriginResult.matched, 2, "must compare against newer origin/review-base over stale local review-base");
  assert.deepEqual(newerOriginResult.drifted, []);
  assert.deepEqual(newerOriginResult.missing, ["scripts/c.mjs"]);

  // Explicit --ref review-base still honors the exact requested local ref.
  const explicitLocalResult = checkDeployedVsRepo({ deployedDir, repoDir, ref: "review-base" });
  assert.equal(explicitLocalResult.matched, 1);
  assert.deepEqual(explicitLocalResult.drifted, ["scripts/b.mjs"]);

  // Verify fallback to origin/review-base when local review-base branch does not exist.
  git(["update-ref", "refs/remotes/origin/review-base", staleSha]);
  git(["branch", "-D", "review-base"]);

  const fallbackResult = checkDeployedVsRepo({ deployedDir, repoDir });
  assert.equal(fallbackResult.matched, 1);
  assert.deepEqual(fallbackResult.drifted, ["scripts/b.mjs"]);
  assert.deepEqual(fallbackResult.missing, ["scripts/c.mjs"]);
});

test("skips secrets, .env, logs, databases, and caches without ever reading them", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-skip-");
  const repoPcDir = path.join(root, "repo-pc");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoPcDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });

  const skippedPaths = [
    ".env",
    "adapters/.env.local",
    "scripts/cloud-worker.env",
    "secrets/pc-worker.key",
    "keys/signing.pem",
    "adapters/credentials.json",
    "scripts/my-secret.json",
    "scripts/api_key.txt",
    "scripts/auth-token.txt",
    "adapters/baseline-mcp-keys.json",
    "logs/worker.log",
    "adapters/run.log",
    "adapters/run.log.1",
    "bridges/notion-dispatch-state.db",
    "bridges/cache.sqlite",
    "bridges/cache.sqlite3",
    "bridges/cache.db-wal",
    "bridges/cache.sqlite3-wal",
    "bridges/__pycache__/mod.cpython-313.pyc",
    "adapters/run-agy.mjs.bak-20261216",
    "backups/old.mjs",
  ];

  for (const rel of skippedPaths) {
    assert.equal(shouldSkipPath(rel), true, `expected skip for ${rel}`);
    writeRel(repoPcDir, rel, "DO NOT READ REPO\n");
    writeRel(deployedDir, rel, "DO NOT READ DEPLOYED\n");
  }

  // Legitimate repo scripts whose names contain substrings like 'log', 'dpapi', 'backup', 'auth' must NOT be skipped.
  const allowedPaths = [
    "adapters/openclaw-dpapi-task.py",
    "scripts/log-pipe-redactor.mjs",
    "scripts/backup-retention-dryrun.mjs",
    "scripts/ensure-windows-codex-auth-patch.mjs",
  ];
  for (const rel of allowedPaths) {
    assert.equal(shouldSkipPath(rel), false, `must not skip legitimate file ${rel}`);
    writeRel(repoPcDir, rel, `// ${rel}\n`);
    writeRel(deployedDir, rel, `// ${rel}\n`);
  }

  const readPaths = [];
  const readFileSpy = (filePath) => {
    readPaths.push(filePath);
    return readFileSync(filePath);
  };

  const result = checkDeployedVsRepo({
    deployedDir,
    repoPcDir,
    readFileFn: readFileSpy,
  });

  assert.equal(result.matched, allowedPaths.length);
  assert.deepEqual(result.drifted, []);
  assert.deepEqual(result.missing, []);

  // Verify none of the skipped paths were ever opened/read.
  for (const readPath of readPaths) {
    const normalized = readPath.replace(/\\/g, "/");
    for (const skipped of skippedPaths) {
      assert.ok(
        !normalized.endsWith(`/${skipped}`),
        `skipped file was read: ${readPath}`,
      );
    }
  }
});

test("maps pc/worker/* to pc-worker/* when installed host uses pc-worker instead of worker", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-worker-");
  const repoPcDir = path.join(root, "repo-pc");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoPcDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });

  writeRel(repoPcDir, "worker/paperclip-pc-worker.mjs", "export const w = 1;\n");
  writeRel(repoPcDir, "worker/phi-filter.mjs", "export const p = 1;\n");
  writeRel(repoPcDir, "worker/tests/t.test.mjs", "export const t = 1;\n");

  writeRel(deployedDir, "pc-worker/paperclip-pc-worker.mjs", "export const w = 1;\n");
  writeRel(deployedDir, "pc-worker/phi-filter.mjs", "export const p = 2;\n");

  const result = checkDeployedVsRepo({ deployedDir, repoPcDir });
  assert.equal(result.matched, 1);
  assert.deepEqual(result.drifted, ["worker/phi-filter.mjs"]);
  assert.deepEqual(result.missing, ["worker/tests/t.test.mjs"]);
});

test("never follows symlinks at counterpart paths and never imports fs write/delete helpers", (t) => {
  const source = readFileSync(SCRIPT_PATH, "utf8");
  for (const forbidden of [
    "writeFile",
    "appendFile",
    "copyFile",
    "rmSync",
    "unlink",
    "mkdirSync",
    "renameSync",
    "truncate",
    "chmod",
  ]) {
    assert.ok(
      !new RegExp(`\\b${forbidden}\\b`).test(source),
      `read-only checker must not reference ${forbidden}`,
    );
  }

  const root = withTempDir(t, "deployed-vs-repo-symlink-");
  const repoPcDir = path.join(root, "repo-pc");
  const deployedDir = path.join(root, "deployed");
  const outsideFile = path.join(root, "outside-secret.txt");
  mkdirSync(path.join(deployedDir, "adapters"), { recursive: true });
  writeRel(repoPcDir, "adapters/run.mjs", "same content\n");
  writeFileSync(outsideFile, "same content\n");

  try {
    symlinkSync(outsideFile, path.join(deployedDir, "adapters", "run.mjs"));
  } catch (err) {
    if (err.code === "EPERM" || err.code === "EACCES") {
      t.skip("host requires elevated privileges to create symlinks");
      return;
    }
    throw err;
  }

  const readPaths = [];
  const result = checkDeployedVsRepo({
    deployedDir,
    repoPcDir,
    readFileFn: (p) => {
      readPaths.push(p);
      return readFileSync(p);
    },
  });
  assert.equal(result.matched, 0);
  assert.deepEqual(result.drifted, ["adapters/run.mjs"]);
  assert.equal(
    readPaths.some((p) => p.includes("outside-secret") || p.endsWith("run.mjs") && p.startsWith(deployedDir)),
    false,
    "symlink target must never be read",
  );
});

test("fails closed on nonexistent deployed dir or nonexistent explicit git ref", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-errors-");
  const repoPcDir = path.join(root, "repo-pc");
  mkdirSync(repoPcDir, { recursive: true });

  assert.throws(
    () =>
      checkDeployedVsRepo({
        deployedDir: path.join(root, "does-not-exist"),
        repoPcDir,
      }),
    /does not exist/i,
  );

  const repoDir = path.join(root, "repo");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });
  execFileSync("git", ["init", "-b", "review-base"], { cwd: repoDir });

  assert.throws(
    () =>
      checkDeployedVsRepo({
        deployedDir,
        repoDir,
        ref: "nonexistent-ref-xyz",
      }),
    /ref|resolve|git/i,
  );
});

function makeRepoAndDeployed(t, prefix) {
  const root = withTempDir(t, prefix);
  const repoPcDir = path.join(root, "repo-pc");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoPcDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });
  return { repoPcDir, deployedDir };
}

test("text file differing only by CRLF vs LF counts as matched", (t) => {
  const { repoPcDir, deployedDir } = makeRepoAndDeployed(t, "deployed-vs-repo-crlf-");
  writeRel(repoPcDir, "scripts/a.mjs", "line1\nline2\n");
  writeRel(repoPcDir, "scripts/b.mjs", "line1\r\nline2\r\n");
  writeRel(repoPcDir, "scripts/c.mjs", "line1\nline2\n");
  writeRel(deployedDir, "scripts/a.mjs", "line1\r\nline2\r\n");
  writeRel(deployedDir, "scripts/b.mjs", "line1\nline2\n");
  writeRel(deployedDir, "scripts/c.mjs", "line1\nlineX\r\n");

  const result = checkDeployedVsRepo({ deployedDir, repoPcDir });
  assert.equal(result.matched, 2);
  assert.deepEqual(result.drifted, ["scripts/c.mjs"]);
  assert.deepEqual(result.missing, []);
});

test("git mode: CRLF-only difference in a committed text blob counts as matched", (t) => {
  const root = withTempDir(t, "deployed-vs-repo-crlf-git-");
  const repoDir = path.join(root, "repo");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });
  const git = (args) =>
    execFileSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  git(["init", "-b", "review-base"]);
  git(["config", "core.autocrlf", "false"]);
  writeRel(repoDir, "pc/scripts/a.mjs", "x\ny\n");
  git(["add", "."]);
  git(["commit", "-m", "snap"]);
  writeRel(deployedDir, "scripts/a.mjs", "x\r\ny\r\n");

  const result = checkDeployedVsRepo({ deployedDir, repoDir });
  assert.equal(result.matched, 1);
  assert.deepEqual(result.drifted, []);
});

test("binary file (contains NUL) is compared byte for byte, CRLF difference is drifted", (t) => {
  const { repoPcDir, deployedDir } = makeRepoAndDeployed(t, "deployed-vs-repo-bin-");
  writeRel(repoPcDir, "adapters/blob.bin", Buffer.from("a\0b\nc\n", "latin1"));
  writeRel(deployedDir, "adapters/blob.bin", Buffer.from("a\0b\r\nc\r\n", "latin1"));
  writeRel(repoPcDir, "adapters/same.bin", Buffer.from("a\0b\r\n", "latin1"));
  writeRel(deployedDir, "adapters/same.bin", Buffer.from("a\0b\r\n", "latin1"));

  const result = checkDeployedVsRepo({ deployedDir, repoPcDir });
  assert.equal(result.matched, 1);
  assert.deepEqual(result.drifted, ["adapters/blob.bin"]);
});

test("unreadable deployed file is listed in errors and the run continues", (t) => {
  const { repoPcDir, deployedDir } = makeRepoAndDeployed(t, "deployed-vs-repo-err-");
  writeRel(repoPcDir, "adapters/a-ok.mjs", "ok\n");
  writeRel(repoPcDir, "adapters/b-unreadable.mjs", "x\n");
  writeRel(repoPcDir, "adapters/c-drift.mjs", "v1\n");
  writeRel(repoPcDir, "adapters/d-missing.mjs", "m\n");
  writeRel(deployedDir, "adapters/a-ok.mjs", "ok\n");
  writeRel(deployedDir, "adapters/b-unreadable.mjs", "x\n");
  writeRel(deployedDir, "adapters/c-drift.mjs", "v2\n");

  const result = checkDeployedVsRepo({
    deployedDir,
    repoPcDir,
    readFileFn: (p) => {
      if (p.startsWith(deployedDir) && p.endsWith("b-unreadable.mjs")) {
        const err = new Error("EACCES: permission denied");
        err.code = "EACCES";
        throw err;
      }
      return readFileSync(p);
    },
  });
  assert.deepEqual(result.errors, [{ path: "adapters/b-unreadable.mjs", code: "EACCES" }]);
  assert.equal(result.matched, 1);
  assert.deepEqual(result.drifted, ["adapters/c-drift.mjs"]);
  assert.deepEqual(result.missing, ["adapters/d-missing.mjs"]);
});

test("real chmod 000 deployed file is reported in errors (skipped when root)", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("running as root: chmod 000 does not block reads");
    return;
  }
  const { repoPcDir, deployedDir } = makeRepoAndDeployed(t, "deployed-vs-repo-chmod-");
  writeRel(repoPcDir, "adapters/a.mjs", "a\n");
  writeRel(repoPcDir, "adapters/b.mjs", "b\n");
  writeRel(deployedDir, "adapters/a.mjs", "a\n");
  writeRel(deployedDir, "adapters/b.mjs", "b\n");
  const locked = path.join(deployedDir, "adapters", "a.mjs");
  chmodSync(locked, 0o000);
  let result;
  try {
    result = checkDeployedVsRepo({ deployedDir, repoPcDir });
  } finally {
    // Restore before the temp-dir cleanup hook removes the tree.
    chmodSync(locked, 0o644);
  }
  assert.deepEqual(result.errors, [{ path: "adapters/a.mjs", code: "EACCES" }]);
  assert.equal(result.matched, 1);
});

function gitRepo(t, prefix, files, executable = []) {
  const root = withTempDir(t, prefix);
  const repoDir = path.join(root, "repo");
  const deployedDir = path.join(root, "deployed");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(deployedDir, { recursive: true });
  const git = (args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-b", "review-base"]);
  git(["config", "core.autocrlf", "false"]);
  for (const [rel, content] of Object.entries(files)) writeRel(repoDir, rel, content);
  git(["add", "."]);
  for (const rel of executable) git(["update-index", "--chmod=+x", rel]);
  git(["commit", "-m", "snap"]);
  return { repoDir, deployedDir };
}

test("server mode compares the server program files, including the shared adapters", (t) => {
  const files = {
    "vm/services/a.mjs": "a\n",
    "vm/services/a.test.mjs": "not installed\n",
    "vm/services/a.service": "not under /opt\n",
    "vm/services/paperclip-completion-evidence.mjs": "e\n",
    "vm/worker/paperclip-cloud-worker.mjs": "w\n",
    "vm/worker/fetch-cloud-secrets.sh": "f\n",
    "vm/worker/install-worker.sh": "not installed\n",
    "vm/worker/tests/t.py": "not installed\n",
    "pc/adapters/run-openclaw.mjs": "o\n",
    "pc/adapters/run-claude.mjs": "PC only\n",
  };
  const { repoDir, deployedDir } = gitRepo(t, "deployed-vs-repo-server-", files);
  writeRel(deployedDir, "services/a.mjs", "changed\n");
  writeRel(deployedDir, "services/paperclip-completion-evidence.mjs", "e\n");
  writeRel(deployedDir, "worker/paperclip-cloud-worker.mjs", "w\n");
  writeRel(deployedDir, "worker/fetch-cloud-secrets.sh", "f\n");
  writeRel(deployedDir, "worker/adapters/run-openclaw.mjs", "o\n");

  const result = checkDeployedVsRepo({ deployedDir, repoDir, server: true, platform: "win32" });
  assert.equal(result.matched, 4);
  assert.deepEqual(result.drifted, ["services/a.mjs"]);
  assert.deepEqual(result.missing, ["worker/adapters/paperclip-completion-evidence.mjs"]);
});

test("PC mode also compares the completion-evidence parser installed beside the adapters", (t) => {
  const { repoDir, deployedDir } = gitRepo(t, "deployed-vs-repo-shared-", {
    "pc/scripts/a.mjs": "a\n",
    "vm/services/paperclip-completion-evidence.mjs": "e\n",
  });
  writeRel(deployedDir, "scripts/a.mjs", "a\n");
  const result = checkDeployedVsRepo({ deployedDir, repoDir });
  assert.deepEqual(result.missing, ["adapters/paperclip-completion-evidence.mjs"]);
});

test("a program file that lost its execute permission is reported, and the CLI exits 1", (t) => {
  if (process.platform === "win32") return t.skip("Windows has no execute bit");
  const { repoDir, deployedDir } = gitRepo(t, "deployed-vs-repo-exec-", {
    "vm/services/run.sh": "r\n",
    "vm/services/kept.sh": "k\n",
    "vm/worker/fetch-cloud-secrets.sh": "f\n",
  }, ["vm/services/run.sh", "vm/services/kept.sh"]);
  for (const [rel, content, mode] of [["services/run.sh", "r\n", 0o644], ["services/kept.sh", "k\n", 0o755],
    ["worker/fetch-cloud-secrets.sh", "f\n", 0o644]]) {
    writeRel(deployedDir, rel, content);
    chmodSync(path.join(deployedDir, rel), mode);
  }
  const run = spawnSync(process.execPath, [SCRIPT_PATH, "--server", "--deployed", deployedDir, "--repo-dir", repoDir],
    { encoding: "utf8" });
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.execLost, ["services/run.sh", "worker/fetch-cloud-secrets.sh"]);
  assert.equal(result.matched, 3);
  assert.equal(run.status, 1);
});

test("exit codes: 0 no difference, 2 when the check itself breaks", (t) => {
  const { repoPcDir, deployedDir } = makeRepoAndDeployed(t, "deployed-vs-repo-exit-");
  writeRel(repoPcDir, "scripts/a.mjs", "a\n");
  writeRel(deployedDir, "scripts/a.mjs", "a\n");
  const run = (...args) => spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: "utf8" }).status;
  assert.equal(run("--deployed", deployedDir, "--repo-pc-dir", repoPcDir), 0);
  assert.equal(run("--deployed", path.join(deployedDir, "nope"), "--repo-pc-dir", repoPcDir), 2);
  assert.equal(run("--nonsense"), 2);
  assert.equal(run("--server", "--deployed", deployedDir, "--repo-pc-dir", repoPcDir), 2);
});
