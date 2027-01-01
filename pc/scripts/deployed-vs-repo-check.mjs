#!/usr/bin/env node
// Read-only drift check: hashes files under the installed PC Paperclip folder
// (default C:\Users\joshs\.paperclip) that have a counterpart in this repo's pc/ tree,
// or with --server the server's program files (default /opt/paperclip) against vm/services,
// vm/worker and the shared pc/adapters, compares against the review-base copy, and prints one JSON:
//   { checkedAt, matched, drifted: [paths], missing: [paths], execLost: [paths], errors: [{path, code}] }
// Exit 0: no difference. 1: differences found. 2: the check broke or could not finish.
// Text files are hashed with CRLF normalised to LF on both sides; binary files (any NUL
// byte) are hashed byte for byte. Unreadable deployed files go to "errors" and the run continues.
// Never writes, copies, or deletes anything; skips secrets, .env, logs, and databases.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_DEPLOYED_DIR = "C:\\Users\\joshs\\.paperclip";
export const DEFAULT_SERVER_DIR = "/opt/paperclip";
export const DEFAULT_GIT_REF = "review-base";

// Shared PC adapters that vm/worker/install-worker.sh copies into /opt/paperclip/worker/adapters.
const SERVER_SHARED_ADAPTERS = new Set([
  "paperclip-run-helper.mjs", "run-budget.mjs", "codex-api-lane.mjs", "run-hermes-cloud.mjs",
  "hermes-cloud-evidence.mjs", "out-of-usage.mjs", "cloud-dispatch-journal.mjs", "dispatch-guard-retry.mjs", "run-openclaw.mjs",
  "openclaw-rewake.mjs", "peer-task-changes.mjs", "owner-approval.mjs", "openclaw-dpapi-task.py",
]);
const COMPLETION_EVIDENCE = "vm/services/paperclip-completion-evidence.mjs";
// In vm/ but never installed under /opt/paperclip: tests, unit files, installers and run-from-checkout tools.
const SERVER_NOT_INSTALLED = /(^|\/)(tests|fixtures|vendor|systemd|[^/]*\.service\.d)\/|\.(test\.[a-z]+|service|socket|timer|example|md)$|(^|\/)(test_[^/]*|install-[^/]*\.sh|cutover\.sh|sidecar-upgrade-preflight\.mjs)$/i;
// Program code whose name matches the secret-file patterns, or that the installer makes executable
// although git records it as a plain file.
const PROGRAM_FILES = new Set(["worker/fetch-cloud-secrets.sh"]);

// Where a repo file is installed: a list of paths relative to the installed folder.
function installedPaths(gitPath, server) {
  if (!server) {
    if (gitPath.startsWith("pc/")) return [gitPath.slice(3)];
    return gitPath === COMPLETION_EVIDENCE ? [`adapters/${path.posix.basename(gitPath)}`] : [];
  }
  const shared = gitPath.startsWith("pc/adapters/") ? gitPath.slice("pc/adapters/".length) : null;
  if (shared !== null) return SERVER_SHARED_ADAPTERS.has(shared) ? [`worker/adapters/${shared}`] : [];
  if (!/^vm\/(services|worker)\//.test(gitPath) || SERVER_NOT_INSTALLED.test(gitPath)) return [];
  const installed = [gitPath.slice(3)];
  if (gitPath === COMPLETION_EVIDENCE) installed.push(`worker/adapters/${path.posix.basename(gitPath)}`);
  return installed;
}

function isSkippedInstall(rel) {
  return !PROGRAM_FILES.has(rel) && shouldSkipPath(rel);
}

export const SKIP_DIR_NAMES = new Set([
  "secrets",
  "secret",
  "keys",
  "logs",
  "backups",
  "instances",
  ".git",
  "node_modules",
  "__pycache__",
  ".active-runs",
  "runtime",
  "staging",
  ".wrangler",
]);

export const SKIP_EXTENSIONS = new Set([
  ".env",
  ".key",
  ".pem",
  ".p12",
  ".pfx",
  ".crt",
  ".cer",
  ".der",
  ".jks",
  ".keystore",
  ".secret",
  ".secrets",
  ".token",
  ".cred",
  ".creds",
  ".dpapi",
  ".kdbx",
  ".log",
  ".out",
  ".err",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".db-wal",
  ".db-shm",
  ".db-journal",
  ".sqlite-wal",
  ".sqlite-shm",
  ".sqlite-journal",
  ".sqlite3-wal",
  ".sqlite3-shm",
  ".sqlite3-journal",
  ".mdb",
  ".ldb",
  ".ndb",
  ".rdb",
  ".dump",
  ".sql",
  ".pyc",
  ".pyo",
  ".tmp",
  ".bak",
]);

const SKIP_BASENAME_PATTERNS = [
  /^\.env($|\.)/i,
  /\.env(\.|$)/i,
  /\.log\.\d+(\.gz|\.zip)?$/i,
  /\.bak[-.]/i,
  /\.before$/i,
  /(secret|credential|password|private[_-]?key|api[_-]?key|auth[_-]?token|id_rsa|id_ed25519)/i,
  /(^|[-_])(tokens?|keys?)(\.[^.]+)?$/i,
];

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeRelPath(relPath) {
  return String(relPath ?? "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "");
}

export function shouldSkipPath(relPath) {
  const normalized = normalizeRelPath(relPath);
  if (!normalized) return true;

  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return true;
    if (SKIP_DIR_NAMES.has(seg.toLowerCase())) return true;
  }

  const base = segments[segments.length - 1];
  const baseLower = base.toLowerCase();

  for (const ext of SKIP_EXTENSIONS) {
    if (baseLower.endsWith(ext)) return true;
  }
  for (const pattern of SKIP_BASENAME_PATTERNS) {
    if (pattern.test(base)) return true;
  }
  return false;
}

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Text (no NUL byte): CRLF -> LF before hashing. Binary: raw bytes.
function hashContent(buf) {
  if (buf.includes(0)) return sha256Buffer(buf);
  const text = buf.toString("latin1");
  if (!text.includes("\r\n")) return sha256Buffer(buf);
  return sha256Buffer(Buffer.from(text.replace(/\r\n/g, "\n"), "latin1"));
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return null;
    }
    throw err;
  }
}

function isWithinRoot(targetPath, realRoot) {
  const realTarget = realpathSync(targetPath);
  const normRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const normTarget = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normRoot, normTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function tryRevParseCommit(repoDir, ref) {
  try {
    const sha = execFileSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
    return sha || null;
  } catch {
    return null;
  }
}

function isAncestor(repoDir, olderSha, newerSha) {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", olderSha, newerSha], {
      cwd: repoDir,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

function resolveGitRef(repoDir, ref, isExplicit) {
  if (isExplicit) {
    const sha = tryRevParseCommit(repoDir, ref);
    if (sha) return sha;
    throw new Error(`Could not resolve git ref "${ref}" in ${repoDir}`);
  }

  const localSha = tryRevParseCommit(repoDir, ref);
  const remoteSha = tryRevParseCommit(repoDir, `origin/${ref}`);

  if (localSha && remoteSha) {
    if (localSha === remoteSha) return localSha;
    // Prefer origin/<ref> if local <ref> is stale behind origin or diverged;
    // keep local <ref> only when it strictly advances origin/<ref>.
    return isAncestor(repoDir, remoteSha, localSha) ? localSha : remoteSha;
  }
  if (remoteSha) return remoteSha;
  if (localSha) return localSha;

  throw new Error(
    `Could not resolve git ref "${ref}" in ${repoDir} (also tried origin/${ref})`,
  );
}

function readGitBlobsBatch(repoDir, entries) {
  if (entries.length === 0) return new Map();

  const input = `${entries.map((e) => e.oid).join("\n")}\n`;
  const raw = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repoDir,
    input,
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const hashes = new Map();
  let offset = 0;

  for (const entry of entries) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl === -1) {
      throw new Error(`Unexpected EOF reading git blob header for ${entry.rel}`);
    }
    const header = raw.subarray(offset, nl).toString("utf8");
    const parts = header.split(" ");
    if (parts.length !== 3 || parts[0] !== entry.oid || parts[1] !== "blob") {
      throw new Error(`Unexpected git cat-file header for ${entry.rel}: ${header}`);
    }
    const size = Number.parseInt(parts[2], 10);
    if (!Number.isInteger(size) || size < 0) {
      throw new Error(`Invalid blob size for ${entry.rel}: ${parts[2]}`);
    }
    const contentStart = nl + 1;
    const contentEnd = contentStart + size;
    if (contentEnd > raw.length) {
      throw new Error(`Truncated git blob content for ${entry.rel}`);
    }
    hashes.set(entry.rel, hashContent(raw.subarray(contentStart, contentEnd)));
    offset = contentEnd;
    if (raw[offset] === 0x0a) {
      offset += 1;
    }
  }

  return hashes;
}

function loadRepoHashesFromGit(repoDir, ref, isExplicitRef, server, executable) {
  const resolvedSha = resolveGitRef(repoDir, ref, isExplicitRef);
  const treeOut = execFileSync(
    "git",
    ["ls-tree", "-r", "-z", "--full-tree", resolvedSha, "--", "pc", "vm/services", "vm/worker"],
    { cwd: repoDir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );

  const entries = [];
  for (const record of treeOut.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const gitPath = record.slice(tabIdx + 1);
    const [mode, type, oid] = meta;
    if (type !== "blob" || mode === "120000") continue;
    for (const rel of installedPaths(gitPath, server)) {
      if (isSkippedInstall(rel)) continue;
      if (mode === "100755" || (server && PROGRAM_FILES.has(rel))) executable.add(rel);
      entries.push({ rel, oid });
    }
  }

  entries.sort((a, b) => asciiCompare(a.rel, b.rel));
  return readGitBlobsBatch(repoDir, entries);
}

function loadRepoHashesFromDir(repoPcDir, readFileFn) {
  const rootStat = safeLstat(repoPcDir);
  if (!rootStat || !rootStat.isDirectory()) {
    throw new Error(`Repo pc/ directory does not exist or is not a directory: ${repoPcDir}`);
  }
  const hashes = new Map();

  function walk(dir, prefix = "") {
    const dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      asciiCompare(a.name, b.name),
    );
    for (const ent of dirents) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (shouldSkipPath(rel)) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        hashes.set(rel, hashContent(readFileFn(full)));
      }
    }
  }

  walk(repoPcDir);
  return hashes;
}

function inspectDeployedCounterpart(deployedDir, realDeployedRoot, deployedRel) {
  const segments = deployedRel.split("/");
  let current = deployedDir;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    const st = safeLstat(current);
    if (!st) {
      return { status: "missing" };
    }
    if (st.isSymbolicLink()) {
      return { status: "drifted" };
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return { status: "missing" };
    }
    if (isLast && !st.isFile()) {
      return { status: "drifted" };
    }
  }

  if (!isWithinRoot(path.dirname(current), realDeployedRoot)) {
    return { status: "drifted" };
  }
  return { status: "file", fullPath: current };
}

export function checkDeployedVsRepo(options = {}) {
  const {
    server = false,
    deployedDir = server
      ? process.env.PAPERCLIP_SERVER_DIR || DEFAULT_SERVER_DIR
      : process.env.PAPERCLIP_DEPLOYED_DIR || DEFAULT_DEPLOYED_DIR,
    platform = process.platform,
    repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."),
    ref,
    repoPcDir = null,
    readFileFn = readFileSync,
    now = () => new Date(),
  } = options;

  const deployedStat = safeLstat(deployedDir);
  if (!deployedStat || !deployedStat.isDirectory()) {
    throw new Error(`Deployed folder does not exist or is not a directory: ${deployedDir}`);
  }
  const realDeployedRoot = realpathSync(deployedDir);

  if (server && repoPcDir) {
    throw new Error("--server compares against a git ref; it cannot be used with --repo-pc-dir");
  }
  const executable = new Set();
  const expectedHashes = repoPcDir
    ? loadRepoHashesFromDir(repoPcDir, readFileFn)
    : loadRepoHashesFromGit(
        repoDir,
        ref ?? DEFAULT_GIT_REF,
        ref !== undefined && ref !== null,
        server,
        executable,
      );

  const workerStat = safeLstat(path.join(deployedDir, "worker"));
  const pcWorkerStat = safeLstat(path.join(deployedDir, "pc-worker"));
  const usePcWorkerDir =
    !server &&
    !(workerStat && workerStat.isDirectory() && !workerStat.isSymbolicLink()) &&
    Boolean(pcWorkerStat && pcWorkerStat.isDirectory() && !pcWorkerStat.isSymbolicLink());

  let matched = 0;
  const drifted = [];
  const missing = [];
  const errors = [];
  const execLost = [];

  const relPaths = [...expectedHashes.keys()].sort(asciiCompare);
  for (const rel of relPaths) {
    if (isSkippedInstall(rel)) continue;
    const deployedRel =
      usePcWorkerDir && rel.startsWith("worker/")
        ? `pc-worker/${rel.slice("worker/".length)}`
        : rel;
    if (isSkippedInstall(deployedRel)) continue;

    try {
      const inspected = inspectDeployedCounterpart(
        deployedDir,
        realDeployedRoot,
        deployedRel,
      );
      if (inspected.status === "missing") {
        missing.push(rel);
        continue;
      }
      if (inspected.status === "drifted") {
        drifted.push(rel);
        continue;
      }

      // Windows has no execute bit to lose.
      if (platform !== "win32" && executable.has(rel) && !(lstatSync(inspected.fullPath).mode & 0o111)) {
        execLost.push(rel);
      }

      const actualHash = hashContent(readFileFn(inspected.fullPath));
      if (actualHash === expectedHashes.get(rel)) {
        matched += 1;
      } else {
        drifted.push(rel);
      }
    } catch (err) {
      errors.push({ path: rel, code: (err && err.code) || "UNKNOWN" });
    }
  }

  return {
    checkedAt: now().toISOString(),
    matched,
    drifted,
    missing,
    execLost,
    errors,
  };
}

function parseCliArgs(argv) {
  const opts = { pretty: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
      continue;
    }
    if (arg === "--server") {
      opts.server = true;
      continue;
    }
    if (arg === "--pretty") {
      opts.pretty = true;
      continue;
    }
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const takeValue = () => {
      if (eqIdx !== -1) return arg.slice(eqIdx + 1);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${flag}`);
      }
      i += 1;
      return argv[i];
    };
    if (flag === "--deployed") {
      opts.deployedDir = takeValue();
    } else if (flag === "--repo-dir") {
      opts.repoDir = takeValue();
    } else if (flag === "--ref") {
      opts.ref = takeValue();
    } else if (flag === "--repo-pc-dir") {
      opts.repoPcDir = takeValue();
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function usage() {
  return [
    "Usage: node pc/scripts/deployed-vs-repo-check.mjs [options]",
    "",
    "Read-only check comparing installed PC Paperclip files against repo pc/ at review-base.",
    "Prints one JSON: {checkedAt, matched, drifted:[paths], missing:[paths], execLost:[paths], errors:[{path, code}]}.",
    "Exit 0: no difference. 1: differences found. 2: the check broke or could not finish.",
    "",
    "Options:",
    `  --server             Check the server's program files instead (default folder ${DEFAULT_SERVER_DIR}, or PAPERCLIP_SERVER_DIR)`,
    `  --deployed <dir>     Installed PC folder (default: ${DEFAULT_DEPLOYED_DIR}, or PAPERCLIP_DEPLOYED_DIR)`,
    "  --repo-dir <dir>     Git repository root containing pc/ (default: auto-detected)",
    `  --ref <git-ref>      Git ref to compare against (default: ${DEFAULT_GIT_REF}, fallback origin/${DEFAULT_GIT_REF})`,
    "  --repo-pc-dir <dir>  Compare against a plain directory instead of a git ref",
    "  --pretty             Pretty-print JSON output",
    "  --help, -h           Show this help",
  ].join("\n");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    const result = checkDeployedVsRepo(opts);
    const json = opts.pretty
      ? JSON.stringify(result, null, 2)
      : JSON.stringify(result);
    process.stdout.write(`${json}\n`);
    // Unchecked files outrank differences: the answer is incomplete.
    if (result.errors.length > 0) process.exitCode = 2;
    else if (result.drifted.length || result.missing.length || result.execLost.length) process.exitCode = 1;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }
}
