#!/usr/bin/env node
/**
 * Automated Paperclip patch compatibility checker (F14).
 *
 * Discovers all ensure-*-patch*.mjs and patch-*.mjs overlays (excluding *.test.mjs)
 * under --root, separates @paperclipai/server dist/ overlays from PC/other-package
 * overlays, and tests every server overlay against an isolated scratch copy of the
 * unpacked @paperclipai/server package (never mutating any live or source directory).
 *
 * Usage:
 *   node tools/patch-compat/check-patches.mjs --version <ver|latest> [options]
 *   node tools/patch-compat/check-patches.mjs --package-dir <path> [options]
 *
 * Options:
 *   --version <ver|latest>  Pack & unpack @paperclipai/server@<ver> into a temp dir
 *   --package-dir <path>    Use an already-unpacked @paperclipai/server package dir
 *   --root <dir>            Repository root to scan (default: repo root of this script)
 *   --json-out <file>       Write deterministic JSON report to file
 *   --md-out <file>         Write Markdown summary report to file
 *   --keep-temp             Keep temp unpacked dir (debugging only)
 *
 * Exit codes:
 *   0  No server patch is broken (applies / already-applied / obsolete / non-server-target)
 *   1  One or more server patches are broken
 *   2  Invalid arguments or package retrieval failure
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const PATCH_FILE_RE = /^(?:ensure-.*-patch.*\.mjs|patch-.*\.mjs)$/;
const SKIP_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", "patch-compat"]);
const FULL_COPY_FILE_LIMIT = 500;
const STATUS_VALUES = ["applies", "already-applied", "obsolete", "broken", "non-server-target"];

function parseArgs(argv) {
  const opts = {
    version: null,
    packageDir: null,
    root: DEFAULT_ROOT,
    jsonOut: null,
    mdOut: null,
    keepTemp: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--keep-temp") {
      opts.keepTemp = true;
    } else if (arg === "--version" || arg.startsWith("--version=")) {
      opts.version = arg.includes("=") ? arg.slice("--version=".length) : argv[++i];
    } else if (arg === "--package-dir" || arg.startsWith("--package-dir=")) {
      opts.packageDir = arg.includes("=") ? arg.slice("--package-dir=".length) : argv[++i];
    } else if (arg === "--root" || arg.startsWith("--root=")) {
      opts.root = path.resolve(arg.includes("=") ? arg.slice("--root=".length) : argv[++i]);
    } else if (arg === "--json-out" || arg.startsWith("--json-out=")) {
      opts.jsonOut = path.resolve(arg.includes("=") ? arg.slice("--json-out=".length) : argv[++i]);
    } else if (arg === "--md-out" || arg.startsWith("--md-out=")) {
      opts.mdOut = path.resolve(arg.includes("=") ? arg.slice("--md-out=".length) : argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (Boolean(opts.version) === Boolean(opts.packageDir)) {
    throw new Error("Specify exactly one of --version <ver|latest> or --package-dir <path>");
  }
  if (opts.version && opts.version !== "latest" && !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(opts.version)) {
    throw new Error(`Invalid --version value: ${opts.version}`);
  }
  return opts;
}

function toPosix(rel) {
  return rel.split(path.sep).join("/");
}

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  return haystack.split(needle).length - 1;
}

function countFilesCapped(dir, limit) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        stack.push(path.join(cur, entry.name));
      } else {
        total += 1;
        if (total > limit) return total;
      }
    }
  }
  return total;
}

export function discoverPatches(rootDir) {
  const found = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".test.mjs")) continue;
      if (PATCH_FILE_RE.test(entry.name)) {
        found.push(toPosix(path.relative(rootDir, full)));
      }
    }
  };
  walk(rootDir);
  return found.sort();
}

function findMissingRelativeImports(filePath, source) {
  const dir = path.dirname(filePath);
  const missing = [];
  const lines = source.split(/\r?\n/);
  let inBlockComment = false;
  let inImportStmt = false;
  let buffer = "";

  for (const line of lines) {
    const trimmed = line.trim();
    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (!inImportStmt) {
      if (!trimmed || trimmed.startsWith("#!") || trimmed.startsWith("//")) continue;
      if (trimmed.startsWith("/*")) {
        if (!trimmed.includes("*/")) inBlockComment = true;
        continue;
      }
      if (/^(?:import|export)\b/.test(trimmed) && !/^export\s+(?:async\s+)?(?:function|class|const|let|var|default)\b/.test(trimmed)) {
        inImportStmt = true;
        buffer = trimmed;
      } else {
        break;
      }
    } else {
      buffer += " " + trimmed;
    }
    if (inImportStmt && (buffer.includes(";") || /from\s+["'][^"']+["']/.test(buffer))) {
      const m = buffer.match(/from\s+["'](\.[^"']+)["']|^import\s+["'](\.[^"']+)["']/);
      const spec = m?.[1] || m?.[2];
      if (spec && !fs.existsSync(path.resolve(dir, spec))) {
        missing.push(spec);
      }
      inImportStmt = false;
      buffer = "";
    }
  }
  return [...new Set(missing)].sort();
}

export function classifyPatch(rootDir, relPath) {
  const absPath = path.join(rootDir, relPath);
  const source = fs.readFileSync(absPath, "utf8");
  const missingImports = findMissingRelativeImports(absPath, source);
  const targetsAdapterClaude = /@paperclipai\/adapter-claude-local/.test(source) || /["']@paperclipai["']\s*,\s*["']adapter-claude-local["']/.test(source);
  const targetsServer =
    /@paperclipai\/server/.test(source) ||
    /["']@paperclipai["']\s*,\s*["']server["']/.test(source) ||
    /server\/dist\//.test(source) ||
    /dist\/services/.test(source) ||
    /export function patch(?:Service|ProcessAdapter)\b/.test(source);
  const isPcScript = relPath.startsWith("pc/");

  if (targetsAdapterClaude && !targetsServer) {
    return {
      classification: "non-server",
      reason: missingImports.length
        ? `Targets @paperclipai/adapter-claude-local (not @paperclipai/server) and imports missing excluded helper(s): ${missingImports.join(", ")}`
        : "Targets @paperclipai/adapter-claude-local (not @paperclipai/server)",
      missingImports,
      source,
    };
  }
  if (missingImports.length > 0 && isPcScript) {
    return {
      classification: "non-server",
      reason: `PC-side overlay importing missing excluded helper(s) (${missingImports.join(", ")}); cannot execute standalone against @paperclipai/server in CI`,
      missingImports,
      source,
    };
  }
  if (isPcScript && !targetsServer) {
    return {
      classification: "non-server",
      reason: "PC-side overlay without @paperclipai/server dist/ target",
      missingImports,
      source,
    };
  }
  if (!targetsServer) {
    return {
      classification: "non-server",
      reason: "No @paperclipai/server dist/ target detected",
      missingImports,
      source,
    };
  }
  if (missingImports.length > 0) {
    return {
      classification: "server",
      reason: `Missing relative import(s): ${missingImports.join(", ")}`,
      missingImports,
      source,
    };
  }
  return {
    classification: "server",
    reason: null,
    missingImports: [],
    source,
  };
}

function syntaxCheckFiles(files) {
  const errors = [];
  for (const file of files) {
    try {
      execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
    } catch (err) {
      errors.push({
        file,
        error: String(err.stderr || err.message).trim().slice(-500),
      });
    }
  }
  return errors;
}

function runSubprocess(args, { env = process.env, cwd = undefined, timeout = 60_000 } = {}) {
  try {
    const stdout = execFileSync(process.execPath, args, {
      env,
      cwd,
      timeout,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout: stdout ?? "", stderr: "" };
  } catch (err) {
    return {
      status: typeof err.status === "number" ? err.status : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? ""),
    };
  }
}

function tryParseLastJson(text) {
  const lines = String(text ?? "").trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // keep scanning
    }
  }
  return null;
}

function hasInstalledDependencies(packageDir) {
  const siblingNodeModules = path.resolve(packageDir, "..", "..");
  if (path.basename(siblingNodeModules) !== "node_modules") return false;
  return fs.existsSync(path.join(siblingNodeModules, "express")) ||
    fs.existsSync(path.join(siblingNodeModules, "zod"));
}

function stageScratchPackage(sourcePkgDir, scratchRoot, targetRelFiles, fullCopy) {
  const runtimeDir = path.join(scratchRoot, "runtime");
  const serverDir = path.join(runtimeDir, "node_modules", "@paperclipai", "server");
  const distDir = path.join(serverDir, "dist");
  const backupDir = path.join(scratchRoot, "backup");
  fs.mkdirSync(distDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(path.join(sourcePkgDir, "package.json"), path.join(serverDir, "package.json"));

  const sourceDist = path.join(sourcePkgDir, "dist");
  if (fullCopy) {
    fs.cpSync(sourceDist, distDir, { recursive: true });
  } else {
    for (const rel of targetRelFiles) {
      const src = path.join(sourceDist, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(distDir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
  return { runtimeDir, serverDir, distDir, backupDir };
}

function trimEvidence(text, limit = 600) {
  return String(text ?? "").trim().replace(/\s+/g, " ").slice(0, limit);
}

function extractConstString(source, name) {
  const match = source.match(new RegExp(`const\\s+${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1\\s*;`));
  if (match) return match[2];
  return null;
}

/**
 * Anchor-and-syntax check for ensure-dot-accept-window-patch.mjs when running
 * non-root (the script writes backups to hardcoded /root/audit-fix-backups and calls chownSync).
 */
function checkDotAcceptWindow(absPath, source, sourcePkgDir, scratchRoot, fullCopy) {
  const targetRel = "modules/external-agents/dot.js";
  const { runtimeDir, distDir } = stageScratchPackage(sourcePkgDir, scratchRoot, [targetRel], fullCopy);
  const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: runtimeDir };
  const targetFile = path.join(distDir, targetRel);
  if (!fs.existsSync(targetFile)) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: [targetRel],
      reason: `Target file missing: dist/${targetRel}`,
      evidence: { missingFile: targetRel },
    };
  }
  const checkRes = runSubprocess([absPath, "--check"], { env });
  if (checkRes.status === 0) {
    return {
      status: "already-applied",
      mode: "subprocess",
      targets: [targetRel],
      reason: "Marker already present (--check exited 0)",
      evidence: { stdout: trimEvidence(checkRes.stdout) },
    };
  }
  const marker = extractConstString(source, "MARKER");
  const oldAnchor = extractConstString(source, "OLD");
  const newSnippetMatch = source.match(/const\s+NEW\s*=\s*"([^"]+)"\s*\+\s*MARKER\s*\+\s*"([^"]+)";/);
  if (!marker || !oldAnchor || !newSnippetMatch) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: [targetRel],
      reason: "Unable to parse MARKER/OLD/NEW constants from ensure-dot-accept-window-patch.mjs",
      evidence: {},
    };
  }
  const newSnippet = `${newSnippetMatch[1]}${marker}${newSnippetMatch[2]}`;
  const src = fs.readFileSync(targetFile, "utf8");
  if (src.includes(marker)) {
    return {
      status: "already-applied",
      mode: "anchor-and-syntax",
      targets: [targetRel],
      reason: "Marker already present",
      evidence: { marker },
    };
  }
  const count = countOccurrences(src, oldAnchor);
  if (count !== 1) {
    const windowMatch = src.match(/acceptByUnixMs:\s*Date\.now\(\)\s*\+\s*(\d+)\s*\*\s*60_000/);
    if (windowMatch && Number(windowMatch[1]) >= 30) {
      return {
        status: "obsolete",
        mode: "anchor-and-syntax",
        targets: [targetRel],
        reason: `Upstream accept window is already ${windowMatch[1]} minutes (>= 30)`,
        evidence: { upstreamAcceptMinutes: Number(windowMatch[1]) },
      };
    }
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: [targetRel],
      reason: `Anchor found ${count} times in dist/${targetRel} (expected 1)`,
      evidence: { anchorCount: count, anchor: oldAnchor, foundWindow: windowMatch?.[0] ?? null },
    };
  }
  const patched = src.replace(oldAnchor, () => newSnippet);
  fs.writeFileSync(targetFile, patched, "utf8");
  const syntaxErrors = syntaxCheckFiles([targetFile]);
  if (syntaxErrors.length > 0) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: [targetRel],
      reason: `Syntax check failed after applying patch to dist/${targetRel}`,
      evidence: { syntaxErrors },
    };
  }
  return {
    status: "applies",
    mode: "anchor-and-syntax",
    targets: [targetRel],
    reason: "Anchor matched once and patched output passed node --check (direct --apply requires root for hardcoded /root/audit-fix-backups backup dir)",
    evidence: { anchorCount: 1, syntaxOk: true, rootOnlyApply: true },
  };
}

/**
 * Checks ensure-mcp-operator-patch.mjs. Uses real subprocess when runtime node_modules
 * are installed; falls back to exact anchor + companion copy + node --check on unpacked tarballs.
 */
function checkMcpOperator(absPath, source, sourcePkgDir, scratchRoot, fullCopy) {
  const targets = ["services/public-mcp/capabilities.js", "routes/public-mcp.js"];
  const addedRel = "services/public-mcp/operator-capabilities.js";
  const allTargets = [...targets, addedRel];
  const canLoad = hasInstalledDependencies(sourcePkgDir);

  if (canLoad) {
    const { runtimeDir, backupDir } = stageScratchPackage(sourcePkgDir, scratchRoot, targets, true);
    const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: runtimeDir, PAPERCLIP_PATCH_BACKUP_DIR: backupDir };
    const checkRes = runSubprocess([absPath, "--check"], { env });
    if (checkRes.status === 0) {
      return { status: "already-applied", mode: "subprocess", targets: allTargets, reason: "Patch active and server loads", evidence: { stdout: trimEvidence(checkRes.stdout) } };
    }
    const applyRes = runSubprocess([absPath], { env });
    if (applyRes.status === 0) {
      return { status: "applies", mode: "subprocess", targets: allTargets, reason: "Applied cleanly and server loaded", evidence: { stdout: trimEvidence(applyRes.stdout) } };
    }
    return { status: "broken", mode: "subprocess", targets: allTargets, reason: trimEvidence(applyRes.stderr || applyRes.stdout) || "Apply failed", evidence: { exitCode: applyRes.status } };
  }

  const { distDir } = stageScratchPackage(sourcePkgDir, scratchRoot, targets, fullCopy);
  const marker = extractConstString(source, "MARKER");
  const companionSrc = path.join(path.dirname(absPath), "operator-capabilities.js");
  if (!marker || !fs.existsSync(companionSrc)) {
    return { status: "broken", mode: "anchor-and-syntax", targets: allTargets, reason: "Unable to locate MARKER or operator-capabilities.js", evidence: {} };
  }
  const edits = [
    {
      file: "services/public-mcp/capabilities.js",
      pairs: [
        ['import { expandedMcpCapabilities } from "./expanded-capabilities.js";', `import { expandedMcpCapabilities } from "./expanded-capabilities.js";\nimport { operatorMcpCapabilities } from "./operator-capabilities.js"; ${marker}`],
        ["...expandedMcpCapabilities, ...fileTransferCapabilities,", `...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities, ${marker}`],
        ['publicMcpCapabilities.filter(c => !["paperclip_search_api",', `publicMcpCapabilities.filter(c => ${marker} (!c.admitted || c.admitted(_p)) && !["paperclip_search_api",`],
        ["if (!capability)\n", `if (!capability || (capability.admitted && !capability.admitted(principal))) ${marker}\n`],
      ],
    },
    {
      file: "routes/public-mcp.js",
      pairs: [
        ["(agentConnection ? [] : publicMcpCapabilities).map(", `(agentConnection ? [] : publicMcpCapabilities.filter((c) => !c.admitted || c.admitted(principal)) ${marker}).map(`],
      ],
    },
  ];
  // Guard against silent drift between this checker and ensure-mcp-operator-patch.mjs itself.
  const missingFromScript = edits.flatMap(({ pairs }) => pairs.map(([oldStr]) => oldStr).filter((oldStr) => !source.includes(oldStr) && !source.includes(JSON.stringify(oldStr).slice(1, -1))));
  if (missingFromScript.length > 0) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: allTargets,
      reason: "Checker anchor spec diverged from ensure-mcp-operator-patch.mjs",
      evidence: { missingFromScript },
    };
  }

  const companionText = fs.readFileSync(companionSrc, "utf8");
  const missingFiles = targets.filter((rel) => !fs.existsSync(path.join(distDir, rel)));
  if (missingFiles.length > 0) {
    return { status: "broken", mode: "anchor-and-syntax", targets: allTargets, reason: `Missing target file(s): ${missingFiles.join(", ")}`, evidence: { missingFiles } };
  }
  const already = edits.every(({ file, pairs }) => {
    const txt = fs.readFileSync(path.join(distDir, file), "utf8");
    return pairs.every(([, next]) => txt.includes(next));
  }) && fs.existsSync(path.join(distDir, addedRel)) && fs.readFileSync(path.join(distDir, addedRel), "utf8") === companionText;
  if (already) {
    return { status: "already-applied", mode: "anchor-and-syntax", targets: allTargets, reason: "All edits and operator-capabilities.js already present", evidence: { loadCheck: "skipped-no-node-modules" } };
  }

  const anchorFailures = [];
  const written = [];
  for (const { file, pairs } of edits) {
    const full = path.join(distDir, file);
    let txt = fs.readFileSync(full, "utf8");
    for (const [oldStr, nextStr] of pairs) {
      const count = countOccurrences(txt, oldStr);
      if (count !== 1) {
        anchorFailures.push({ file, anchor: oldStr.replace(/\n/g, "\\n"), count, expected: 1 });
      } else {
        txt = txt.replace(oldStr, () => nextStr);
      }
    }
    if (anchorFailures.length === 0) {
      fs.writeFileSync(full, txt, "utf8");
      written.push(full);
    }
  }
  if (anchorFailures.length > 0) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: allTargets,
      reason: `Anchor mismatch in ${anchorFailures.map((f) => `${f.file} (count=${f.count})`).join(", ")}`,
      evidence: { anchorFailures, loadCheck: "skipped-no-node-modules" },
    };
  }
  const companionDst = path.join(distDir, addedRel);
  fs.mkdirSync(path.dirname(companionDst), { recursive: true });
  fs.writeFileSync(companionDst, companionText, "utf8");
  written.push(companionDst);
  const syntaxErrors = syntaxCheckFiles(written);
  if (syntaxErrors.length > 0) {
    return { status: "broken", mode: "anchor-and-syntax", targets: allTargets, reason: "Syntax check failed after applying edits", evidence: { syntaxErrors } };
  }
  return {
    status: "applies",
    mode: "anchor-and-syntax",
    targets: allTargets,
    reason: "All 5 anchors matched once and output passed node --check (runtime app.js import load skipped: unpacked tarball lacks node_modules)",
    evidence: { anchorCount: 5, syntaxOk: true, loadCheck: "skipped-no-node-modules" },
  };
}

/**
 * Checks ensure-mcp-owner-change-patch.mjs. Uses real subprocess when node_modules are
 * installed; falls back to exact anchor + companion copy + node --check on unpacked tarballs.
 */
function checkMcpOwnerChange(absPath, source, sourcePkgDir, scratchRoot, fullCopy) {
  const targets = ["services/public-mcp/capabilities.js", "routes/public-mcp.js"];
  const added = [
    "services/public-mcp/owner-change-capabilities.js",
    "services/public-mcp/verified-change.mjs",
    "services/public-mcp/owner-approval.mjs",
  ];
  const allTargets = [...targets, ...added];
  const canLoad = hasInstalledDependencies(sourcePkgDir);

  if (canLoad) {
    const { runtimeDir, backupDir } = stageScratchPackage(sourcePkgDir, scratchRoot, targets, true);
    const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: runtimeDir, PAPERCLIP_PATCH_BACKUP_DIR: backupDir };
    const checkRes = runSubprocess([absPath, "--check"], { env });
    if (checkRes.status === 0) {
      return { status: "already-applied", mode: "subprocess", targets: allTargets, reason: "Patch active and server loads", evidence: { stdout: trimEvidence(checkRes.stdout) } };
    }
    const applyRes = runSubprocess([absPath], { env });
    if (applyRes.status === 0) {
      return { status: "applies", mode: "subprocess", targets: allTargets, reason: "Applied cleanly and server loaded", evidence: { stdout: trimEvidence(applyRes.stdout) } };
    }
    return { status: "broken", mode: "subprocess", targets: allTargets, reason: trimEvidence(applyRes.stderr || applyRes.stdout) || "Apply failed", evidence: { exitCode: applyRes.status } };
  }

  const { distDir } = stageScratchPackage(sourcePkgDir, scratchRoot, targets, fullCopy);
  const marker = extractConstString(source, "MARKER");
  const tool = extractConstString(source, "TOOL");
  const here = path.dirname(absPath);
  const capImportOld = 'import { expandedMcpCapabilities } from "./expanded-capabilities.js";';
  const capSpreadCandidates = [
    "...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities,",
    "...expandedMcpCapabilities, ...fileTransferCapabilities,",
  ];
  const routeListCandidates = [
    "(agentConnection ? [] : publicMcpCapabilities).map(",
    "(agentConnection ? [] : publicMcpCapabilities.filter((c) => !c.admitted || c.admitted(principal)) /* PAPERCLIP_MCP_OPERATOR_PATCH_V1 */).map(",
  ];
  const routeCallOld = 'if (!call && agentConnection) throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection.");';

  if (!marker || !tool || !source.includes(routeCallOld)) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: allTargets,
      reason: "Checker anchor spec diverged from ensure-mcp-owner-change-patch.mjs",
      evidence: {},
    };
  }
  const missingFiles = targets.filter((rel) => !fs.existsSync(path.join(distDir, rel)));
  if (missingFiles.length > 0) {
    return { status: "broken", mode: "anchor-and-syntax", targets: allTargets, reason: `Missing target file(s): ${missingFiles.join(", ")}`, evidence: { missingFiles } };
  }

  const capsFile = path.join(distDir, targets[0]);
  const routesFile = path.join(distDir, targets[1]);
  const caps = fs.readFileSync(capsFile, "utf8");
  const routes = fs.readFileSync(routesFile, "utf8");

  const already =
    caps.includes(marker) &&
    caps.includes("...ownerChangeMcpCapabilities,") &&
    routes.includes(marker) &&
    routes.includes(`name !== "${tool}"`) &&
    routes.includes(`c.name === "${tool}"`);
  if (already) {
    return { status: "already-applied", mode: "anchor-and-syntax", targets: allTargets, reason: "Patch markers already present", evidence: { loadCheck: "skipped-no-node-modules" } };
  }

  const anchorFailures = [];
  if (countOccurrences(caps, capImportOld) !== 1) {
    anchorFailures.push({ file: targets[0], anchor: capImportOld, count: countOccurrences(caps, capImportOld), expected: 1 });
  }
  const spreadMatch = capSpreadCandidates.find((s) => caps.includes(s));
  if (!spreadMatch) {
    anchorFailures.push({ file: targets[0], anchor: "capability spread anchor", count: 0, expected: 1 });
  }
  const listMatch = routeListCandidates.find((s) => routes.includes(s));
  if (!listMatch) {
    anchorFailures.push({ file: targets[1], anchor: "agent tool-list anchor", count: 0, expected: 1 });
  }
  if (!routes.includes(routeCallOld)) {
    const actualLine = routes.split(/\r?\n/).find((l) => l.includes("unavailable on the agent connection"))?.trim() ?? null;
    anchorFailures.push({
      file: targets[1],
      anchor: routeCallOld,
      count: 0,
      expected: 1,
      actualLine,
    });
  }
  if (anchorFailures.length > 0) {
    return {
      status: "broken",
      mode: "anchor-and-syntax",
      targets: allTargets,
      reason: `Anchor mismatch in ${anchorFailures.map((f) => f.file).join(", ")}: ${anchorFailures.map((f) => f.anchor).join("; ")}`,
      evidence: { anchorFailures, loadCheck: "skipped-no-node-modules" },
    };
  }

  const nextCaps = caps
    .replace(capImportOld, `${capImportOld}\nimport { ownerChangeMcpCapabilities } from "./owner-change-capabilities.js"; ${marker}`)
    .replace(spreadMatch, `${spreadMatch} ...ownerChangeMcpCapabilities, ${marker}`);
  const nextRoutes = routes
    .replace(listMatch, `(agentConnection ? publicMcpCapabilities.filter((c) => c.name === "${tool}" && (!c.admitted || c.admitted(principal))) : publicMcpCapabilities) ${marker}.map(`)
    .replace(routeCallOld, `if (!call && agentConnection && name !== "${tool}") throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection."); ${marker}`);
  fs.writeFileSync(capsFile, nextCaps, "utf8");
  fs.writeFileSync(routesFile, nextRoutes, "utf8");

  const written = [capsFile, routesFile];
  const companionCopies = [
    [path.join(here, "../../pc/adapters/owner-approval.mjs"), path.join(distDir, added[2]), (t) => t],
    [path.join(here, "verified-change.mjs"), path.join(distDir, added[1]), (t) => t.replace('from "../../pc/adapters/owner-approval.mjs"', 'from "./owner-approval.mjs"')],
    [path.join(here, "owner-change-capabilities.js"), path.join(distDir, added[0]), (t) => t],
  ];
  for (const [src, dst, xform] of companionCopies) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, xform(fs.readFileSync(src, "utf8")), "utf8");
    written.push(dst);
  }
  const syntaxErrors = syntaxCheckFiles(written);
  if (syntaxErrors.length > 0) {
    return { status: "broken", mode: "anchor-and-syntax", targets: allTargets, reason: "Syntax check failed after applying edits", evidence: { syntaxErrors } };
  }
  return {
    status: "applies",
    mode: "anchor-and-syntax",
    targets: allTargets,
    reason: "All anchors matched and output passed node --check (runtime app.js import load skipped: unpacked tarball lacks node_modules)",
    evidence: { syntaxOk: true, loadCheck: "skipped-no-node-modules" },
  };
}

/**
 * Checks patch-dot-offer-expiry.mjs (<server-package-dir> <new-staging-dir>).
 * Always invokes the real CLI subprocess, then probes exported `replacements`
 * to attach exact per-file anchor drift evidence if the CLI fails.
 */
async function checkDotOfferExpiry(absPath, sourcePkgDir, scratchRoot) {
  const mod = await import(pathToFileURL(absPath).href);
  const serviceFiles = Object.keys(mod.replacements ?? {});
  const targets = serviceFiles.map((f) => `services/${f}`);
  const { serverDir, distDir } = stageScratchPackage(sourcePkgDir, scratchRoot, targets, false);
  const stagingDir = path.join(scratchRoot, "staging-dot-offer-expiry");

  const res = runSubprocess([absPath, serverDir, stagingDir]);
  if (res.status === 0) {
    const emitted = serviceFiles.map((f) => path.join(stagingDir, f));
    const syntaxErrors = syntaxCheckFiles(emitted);
    if (syntaxErrors.length > 0) {
      return {
        status: "broken",
        mode: "subprocess",
        targets,
        reason: "Syntax check failed on staged output",
        evidence: { syntaxErrors },
      };
    }
    return {
      status: "applies",
      mode: "subprocess",
      targets,
      reason: "Staged all 4 service overlays cleanly and passed node --check",
      evidence: { filesPatched: emitted.length, syntaxOk: true },
    };
  }

  // Probe individual anchors so the owner sees both version-gate failure and real anchor drift.
  const anchorFailures = [];
  const missingFiles = [];
  let alreadyNative = false;
  for (const [rel, pairs] of Object.entries(mod.replacements ?? {})) {
    const full = path.join(distDir, "services", rel);
    if (!fs.existsSync(full)) {
      missingFiles.push(`services/${rel}`);
      continue;
    }
    const text = fs.readFileSync(full, "utf8");
    if (rel === "continuation-cause.js" && text.includes('"dot_offer_unaccepted"')) {
      alreadyNative = true;
    }
    for (const [before] of pairs) {
      const count = countOccurrences(text, before);
      if (count !== 1) {
        anchorFailures.push({ file: `services/${rel}`, count, expected: 1, anchor: trimEvidence(before, 140) });
      }
    }
  }
  const rawErr = String(res.stderr || res.stdout || "");
  const errorLine = rawErr.split(/\r?\n/).find((line) => /^Error:\s/.test(line.trim()))?.trim() ?? null;
  const errMsg = errorLine || trimEvidence(rawErr);
  if (alreadyNative && anchorFailures.length > 0) {
    return {
      status: "obsolete",
      mode: "subprocess",
      targets,
      reason: 'Upstream already contains "dot_offer_unaccepted" in services/continuation-cause.js',
      evidence: { cliError: errMsg, anchorFailures },
    };
  }
  const versionGateMatch = errMsg.match(/^Error:\s*Unsupported Paperclip server version:\s*([^\s]+)/);
  return {
    status: "broken",
    mode: "subprocess",
    targets,
    reason: errMsg || "Staging failed",
    evidence: {
      exitCode: res.status,
      ...(versionGateMatch ? { versionGateRejected: versionGateMatch[1], versionGateExpected: "2026.1207.0" } : {}),
      missingFiles,
      anchorFailures,
      allAnchorsMatch: missingFiles.length === 0 && anchorFailures.length === 0,
    },
  };
}

/**
 * Checks single-file CLI overlays (--check|--apply <file>), e.g. patch-claude-process-quota.mjs.
 */
function checkSingleFileCli(absPath, source, sourcePkgDir, scratchRoot, fullCopy) {
  const usageMatch = source.match(/<server\/dist\/([^>\s]+)>/);
  const targetRel = usageMatch ? usageMatch[1] : "adapters/process/execute.js";
  const { distDir } = stageScratchPackage(sourcePkgDir, scratchRoot, [targetRel], fullCopy);
  const targetFile = path.join(distDir, targetRel);
  if (!fs.existsSync(targetFile)) {
    return {
      status: "broken",
      mode: "subprocess",
      targets: [targetRel],
      reason: `Target file missing: dist/${targetRel}`,
      evidence: { missingFile: targetRel },
    };
  }
  const checkRes = runSubprocess([absPath, "--check", targetFile]);
  if (checkRes.status === 0) {
    const parsed = tryParseLastJson(checkRes.stdout);
    if (parsed?.status === "obsolete") {
      return { status: "obsolete", mode: "subprocess", targets: [targetRel], reason: parsed.reason || "Reported obsolete", evidence: parsed };
    }
    return {
      status: "already-applied",
      mode: "subprocess",
      targets: [targetRel],
      reason: trimEvidence(checkRes.stdout) || "Already applied (--check exited 0)",
      evidence: { stdout: trimEvidence(checkRes.stdout) },
    };
  }
  const applyRes = runSubprocess([absPath, "--apply", targetFile]);
  if (applyRes.status !== 0) {
    const parsed = tryParseLastJson(applyRes.stdout) || tryParseLastJson(applyRes.stderr);
    return {
      status: "broken",
      mode: "subprocess",
      targets: [targetRel],
      reason: trimEvidence(applyRes.stderr || applyRes.stdout) || "Apply failed",
      evidence: { exitCode: applyRes.status, ...(parsed ? { parsed } : {}) },
    };
  }
  const syntaxErrors = syntaxCheckFiles([targetFile]);
  if (syntaxErrors.length > 0) {
    return { status: "broken", mode: "subprocess", targets: [targetRel], reason: "Syntax check failed after apply", evidence: { syntaxErrors } };
  }
  return {
    status: "applies",
    mode: "subprocess",
    targets: [targetRel],
    reason: trimEvidence(applyRes.stdout) || "Applied cleanly and passed node --check",
    evidence: { stdout: trimEvidence(applyRes.stdout), syntaxOk: true },
  };
}

function detectRuntimeTargets(source) {
  const targets = new Set();
  const targetRelMatch = source.match(/TARGET_REL\s*=\s*path\.join\(([^)]+)\)/);
  if (targetRelMatch) {
    const parts = [...targetRelMatch[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    if (parts.length) targets.add(parts.join("/"));
  }
  for (const m of source.matchAll(/["']((?:routes|services|modules|adapters|vendor)\/[A-Za-z0-9_./-]+\.m?js)["']/g)) {
    targets.add(m[1]);
  }
  return [...targets].sort();
}

/**
 * Checks standard --runtime-dir / PAPERCLIP_RUNTIME_DIR overlays (including
 * vm/mcp-task-ops/ensure-mcp-task-ops-patch.mjs and synthetic test overlays).
 */
function checkStandardRuntimeOverlay(absPath, source, sourcePkgDir, scratchRoot, fullCopy) {
  const detectedTargets = detectRuntimeTargets(source);
  const useFullCopy = fullCopy || detectedTargets.length === 0;
  const { runtimeDir, distDir, backupDir } = stageScratchPackage(sourcePkgDir, scratchRoot, detectedTargets, useFullCopy);
  const env = { ...process.env, PAPERCLIP_RUNTIME_DIR: runtimeDir, PAPERCLIP_PATCH_BACKUP_DIR: backupDir };

  const argsBase = [];
  if (source.includes("--runtime-dir")) argsBase.push("--runtime-dir", runtimeDir);
  if (source.includes("--backup-dir")) argsBase.push("--backup-dir", backupDir);

  const checkRes = runSubprocess([absPath, ...argsBase, "--check"], { env });
  if (checkRes.status === 0) {
    const parsed = tryParseLastJson(checkRes.stdout);
    if (parsed?.status === "obsolete") {
      return {
        status: "obsolete",
        mode: "subprocess",
        targets: detectedTargets,
        reason: parsed.reason || "Overlay reported obsolete",
        evidence: parsed,
      };
    }
    return {
      status: "already-applied",
      mode: "subprocess",
      targets: detectedTargets,
      reason: trimEvidence(checkRes.stdout) || "Already applied (--check exited 0)",
      evidence: { stdout: trimEvidence(checkRes.stdout) },
    };
  }

  const evidence = {};
  const knownShaMatch = source.match(/KNOWN_LIVE_SHA256\s*=\s*"([a-f0-9]{64})"/);
  if (knownShaMatch && detectedTargets.length === 1) {
    const targetPath = path.join(distDir, detectedTargets[0]);
    if (fs.existsSync(targetPath)) {
      const actualSha = sha256(fs.readFileSync(targetPath, "utf8"));
      if (actualSha !== knownShaMatch[1]) {
        evidence.shaMismatch = { expected: knownShaMatch[1], actual: actualSha };
      }
    }
  }

  const applyArgs = [...argsBase, "--apply"];
  if (source.includes("--allow-unverified-sha")) {
    applyArgs.push("--allow-unverified-sha");
  }
  const applyRes = runSubprocess([absPath, ...applyArgs], { env });
  const parsedApply = tryParseLastJson(applyRes.stdout) || tryParseLastJson(applyRes.stderr);

  if (applyRes.status === 0) {
    if (parsedApply?.status === "obsolete") {
      return {
        status: "obsolete",
        mode: "subprocess",
        targets: detectedTargets,
        reason: parsedApply.reason || "Overlay reported obsolete",
        evidence: { ...evidence, ...parsedApply },
      };
    }
    if (parsedApply?.status === "already-applied" || parsedApply?.status === "already_applied") {
      return {
        status: "already-applied",
        mode: "subprocess",
        targets: detectedTargets,
        reason: parsedApply.reason || "Already applied",
        evidence: { ...evidence, ...parsedApply },
      };
    }
    const checkFiles = detectedTargets.map((t) => path.join(distDir, t)).filter((f) => fs.existsSync(f));
    const syntaxErrors = syntaxCheckFiles(checkFiles);
    if (syntaxErrors.length > 0) {
      return {
        status: "broken",
        mode: "subprocess",
        targets: detectedTargets,
        reason: "Syntax check failed after apply",
        evidence: { ...evidence, syntaxErrors },
      };
    }
    return {
      status: "applies",
      mode: "subprocess",
      targets: detectedTargets,
      reason: evidence.shaMismatch
        ? `${trimEvidence(applyRes.stdout) || "Applied"} (anchors apply with --allow-unverified-sha; KNOWN_LIVE_SHA256 pin differs from pristine tarball)`
        : (trimEvidence(applyRes.stdout) || "Applied cleanly and passed node --check"),
      evidence: { ...evidence, stdout: trimEvidence(applyRes.stdout), syntaxOk: true },
    };
  }

  // Check heuristic obsolete for mcp-task-ops if upstream dropped all 4 old guards.
  if (detectedTargets.includes("routes/issues.js") && source.includes("assertMcpTaskParticipation")) {
    const issuesPath = path.join(distDir, "routes/issues.js");
    if (fs.existsSync(issuesPath)) {
      const issuesText = fs.readFileSync(issuesPath, "utf8");
      const noneRemain =
        !issuesText.includes('code: "MCP_REVIEW_REQUIRED"') &&
        !issuesText.includes('req.actor.type === "board" && req.actor.source !== "mcp_oauth"') &&
        !issuesText.includes("Agents may only name themselves as an unblock owner") &&
        !issuesText.includes("crossIssueInfluenceRunContextError()");
      if (noneRemain) {
        return {
          status: "obsolete",
          mode: "subprocess",
          targets: detectedTargets,
          reason: "Upstream routes/issues.js no longer contains any of the patched guards",
          evidence: { ...evidence, cliError: trimEvidence(applyRes.stderr || applyRes.stdout) },
        };
      }
    }
  }

  return {
    status: "broken",
    mode: "subprocess",
    targets: detectedTargets,
    reason: trimEvidence(applyRes.stderr || applyRes.stdout) || `Exited with status ${applyRes.status}`,
    evidence: { ...evidence, exitCode: applyRes.status, ...(parsedApply ? { parsed: parsedApply } : {}) },
  };
}

async function evaluateServerPatch(rootDir, relPath, source, missingImports, sourcePkgDir, scratchBase, fullCopy) {
  if (missingImports.length > 0) {
    return {
      status: "broken",
      mode: "static-skip",
      targets: detectRuntimeTargets(source),
      reason: `Missing relative import(s): ${missingImports.join(", ")}`,
      evidence: { missingImports },
    };
  }
  const absPath = path.join(rootDir, relPath);
  const scratchRoot = path.join(scratchBase, relPath.replace(/[^a-zA-Z0-9_-]/g, "_"));
  fs.mkdirSync(scratchRoot, { recursive: true });

  if (path.basename(relPath) === "ensure-dot-accept-window-patch.mjs" &&
      source.includes("/root/audit-fix-backups/dot-accept-window") &&
      process.getuid?.() !== 0) {
    return checkDotAcceptWindow(absPath, source, sourcePkgDir, scratchRoot, fullCopy);
  }
  if (path.basename(relPath) === "ensure-mcp-operator-patch.mjs") {
    return checkMcpOperator(absPath, source, sourcePkgDir, scratchRoot, fullCopy);
  }
  if (path.basename(relPath) === "ensure-mcp-owner-change-patch.mjs") {
    return checkMcpOwnerChange(absPath, source, sourcePkgDir, scratchRoot, fullCopy);
  }
  if (source.includes("export function patchService(") && source.includes("<server-package-dir>")) {
    return checkDotOfferExpiry(absPath, sourcePkgDir, scratchRoot);
  }
  if (source.includes("--check|--apply <server/dist/")) {
    return checkSingleFileCli(absPath, source, sourcePkgDir, scratchRoot, fullCopy);
  }
  return checkStandardRuntimeOverlay(absPath, source, sourcePkgDir, scratchRoot, fullCopy);
}

function resolvePackage(opts) {
  if (opts.packageDir) {
    const pkgDir = path.resolve(opts.packageDir);
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath) || !fs.existsSync(path.join(pkgDir, "dist"))) {
      throw new Error(`Invalid --package-dir (needs package.json and dist/): ${pkgDir}`);
    }
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    return { pkgDir, version: pkg.version ?? "unknown", name: pkg.name ?? "@paperclipai/server", source: "package-dir", tempDir: null };
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "patch-compat-pkg-"));
  const spec = `@paperclipai/server@${opts.version}`;
  execFileSync("npm", ["pack", spec, "--pack-destination", tempDir, "--silent"], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180_000,
  });
  const tgz = fs.readdirSync(tempDir).find((f) => f.endsWith(".tgz"));
  if (!tgz) throw new Error(`npm pack produced no tarball for ${spec}`);
  execFileSync("tar", ["-xzf", path.join(tempDir, tgz), "-C", tempDir], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
  const pkgDir = path.join(tempDir, "package");
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  return { pkgDir, version: pkg.version ?? opts.version, name: pkg.name ?? "@paperclipai/server", source: "npm", tempDir };
}

export function renderMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# Paperclip Patch Compatibility Report: \`${report.package}@${report.version}\``,
    "",
    `Source: \`${report.source}\` | Total: **${s.total}** | Applies: **${s.applies}** | Already applied: **${s["already-applied"]}** | Obsolete: **${s.obsolete}** | Broken: **${s.broken}** | Non-server target: **${s["non-server-target"]}**`,
    "",
    `Exit code: \`${report.exitCode}\``,
    "",
    "| Patch | Class | Status | Mode | Targets | Reason / Evidence |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const p of report.patches) {
    const targets = p.targets.length ? p.targets.map((t) => `\`${t}\``).join(", ") : "—";
    const reason = (p.reason || "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    lines.push(`| \`${p.path}\` | ${p.classification} | **${p.status}** | ${p.mode} | ${targets} | ${reason} |`);
  }
  lines.push("");
  return lines.join("\n");
}

export async function runCompatCheck(opts) {
  const resolved = resolvePackage(opts);
  const scratchBase = fs.mkdtempSync(path.join(os.tmpdir(), "patch-compat-scratch-"));
  try {
    const distCount = countFilesCapped(path.join(resolved.pkgDir, "dist"), FULL_COPY_FILE_LIMIT);
    const fullCopy = distCount <= FULL_COPY_FILE_LIMIT;
    const discovered = discoverPatches(opts.root);
    const patches = [];

    for (const relPath of discovered) {
      const cls = classifyPatch(opts.root, relPath);
      if (cls.classification === "non-server") {
        patches.push({
          id: relPath,
          path: relPath,
          classification: "non-server",
          status: "non-server-target",
          mode: "static-skip",
          targets: detectRuntimeTargets(cls.source),
          reason: cls.reason,
          evidence: cls.missingImports.length ? { missingImports: cls.missingImports } : {},
        });
        continue;
      }
      const result = await evaluateServerPatch(
        opts.root,
        relPath,
        cls.source,
        cls.missingImports,
        resolved.pkgDir,
        scratchBase,
        fullCopy,
      );
      patches.push({
        id: relPath,
        path: relPath,
        classification: "server",
        status: result.status,
        mode: result.mode,
        targets: result.targets,
        reason: result.reason,
        evidence: result.evidence,
      });
    }

    const summary = { total: patches.length };
    for (const st of STATUS_VALUES) summary[st] = patches.filter((p) => p.status === st).length;
    const hasBrokenServer = patches.some((p) => p.classification === "server" && p.status === "broken");
    const report = {
      schemaVersion: 1,
      package: resolved.name,
      version: resolved.version,
      source: resolved.source,
      summary,
      exitCode: hasBrokenServer ? 1 : 0,
      patches,
    };
    return report;
  } finally {
    if (!opts.keepTemp) {
      fs.rmSync(scratchBase, { recursive: true, force: true });
      if (resolved.tempDir) fs.rmSync(resolved.tempDir, { recursive: true, force: true });
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`check-patches: ${err.message}`);
    process.exit(2);
  }
  try {
    const report = await runCompatCheck(opts);
    const jsonText = JSON.stringify(report, null, 2) + "\n";
    if (opts.jsonOut) {
      fs.mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      fs.writeFileSync(opts.jsonOut, jsonText, "utf8");
    }
    if (opts.mdOut) {
      fs.mkdirSync(path.dirname(opts.mdOut), { recursive: true });
      fs.writeFileSync(opts.mdOut, renderMarkdown(report), "utf8");
    }
    if (!opts.jsonOut) {
      process.stdout.write(jsonText);
    } else {
      console.log(
        `check-patches: ${report.package}@${report.version} — ` +
        `applies=${report.summary.applies} already=${report.summary["already-applied"]} ` +
        `obsolete=${report.summary.obsolete} broken=${report.summary.broken} ` +
        `non-server=${report.summary["non-server-target"]}`
      );
    }
    process.exitCode = report.exitCode;
  } catch (err) {
    console.error(`check-patches: ${err.message}`);
    process.exitCode = 2;
  }
}
