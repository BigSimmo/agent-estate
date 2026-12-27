#!/usr/bin/env node
// Adds paperclip_apply_verified_owner_change to Paperclip's public MCP connector.
//   (no flag) apply    --check  exit 1 if missing, changed or not loadable    --undo  put the original back
// Idempotent. Not installed by this pull request. Live only after a later maintenance window.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const MARKER = "/* PAPERCLIP_MCP_OWNER_CHANGE_PATCH_V1 */";
const CAPABILITY = "services/public-mcp/owner-change-capabilities.js";
const ENGINE = "services/public-mcp/verified-change.mjs";
const VERIFIER = "services/public-mcp/owner-approval.mjs";
const CAPABILITIES = "services/public-mcp/capabilities.js";
const ROUTES = "routes/public-mcp.js";
const here = path.dirname(fileURLToPath(import.meta.url));
const TOOL = "paperclip_apply_verified_owner_change";
const AGENT_LIST = `(agentConnection ? publicMcpCapabilities.filter((c) => c.name === "${TOOL}" && (!c.admitted || c.admitted(principal))) : publicMcpCapabilities) ${MARKER}`;
const AGENT_LIST_OPERATOR = `(agentConnection ? publicMcpCapabilities.filter((c) => c.name === "${TOOL}" && (!c.admitted || c.admitted(principal))) : publicMcpCapabilities.filter((c) => !c.admitted || c.admitted(principal)) /* PAPERCLIP_MCP_OPERATOR_PATCH_V1 */) ${MARKER}`;
const EDITS = {
  [CAPABILITIES]: [
    ['import { expandedMcpCapabilities } from "./expanded-capabilities.js";',
      `import { expandedMcpCapabilities } from "./expanded-capabilities.js";\nimport { ownerChangeMcpCapabilities } from "./owner-change-capabilities.js"; ${MARKER}`],
    ["...expandedMcpCapabilities, ...fileTransferCapabilities,",
      `...expandedMcpCapabilities, ...fileTransferCapabilities, ...ownerChangeMcpCapabilities, ${MARKER}`],
    ["...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities,",
      `...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities, ...ownerChangeMcpCapabilities, ${MARKER}`],
  ],
  [ROUTES]: [
    ["(agentConnection ? [] : publicMcpCapabilities).map(",
      `${AGENT_LIST}.map(`],
    ["(agentConnection ? [] : publicMcpCapabilities.filter((c) => !c.admitted || c.admitted(principal)) /* PAPERCLIP_MCP_OPERATOR_PATCH_V1 */).map(",
      `${AGENT_LIST_OPERATOR}.map(`],
    ['if (!call && agentConnection) throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection.");',
      `if (!call && agentConnection && name !== "${TOOL}") throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection."); ${MARKER}`],
  ],
};
const mode = process.argv.includes("--check") ? "check" : process.argv.includes("--undo") ? "undo" : "apply";
const runtime = process.env.PAPERCLIP_RUNTIME_DIR || "/home/paperclip/.paperclip/runtime";
const dist = fs.realpathSync(path.join(runtime, "node_modules", "@paperclipai", "server", "dist"));
const backupDir = process.env.PAPERCLIP_PATCH_BACKUP_DIR || "/root/audit-fix-backups/mcp-owner-change";
const installRecord = path.join(backupDir, "active-install.json");
const added = [CAPABILITY, ENGINE, VERIFIER];
const entryPoints = [CAPABILITIES, ROUTES];
const managed = [...entryPoints, ...added];

const full = (name) => path.join(dist, name);
const staged = (name) => name.replace(/\.(js|mjs)$/, ".mcp-owner-change-stage-" + process.pid + ".$1");
const fileStat = (name) => {
  const value = fs.lstatSync(full(name), { throwIfNoEntry: false });
  if (value && !value.isFile()) throw new Error("managed package path is not a regular file");
  return value;
};
const read = (name) => fileStat(name) ? fs.readFileSync(full(name), "utf8") : null;
const fail = (message) => { console.error("mcp-owner-change: " + message); process.exit(1); };
const owner = fileStat(CAPABILITIES);
const isRoot = process.getuid?.() === 0;
const metadata = (value) => value ? { mode: value.mode & 0o7777, uid: value.uid, gid: value.gid } : null;
const sameMetadata = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const readPackage = () => Object.fromEntries(managed.map((name) => [name, read(name)]));

function assertPackage(expected, attributes) {
  for (const name of managed) {
    const stat = fileStat(name);
    if (read(name) !== expected[name] || (stat && !sameMetadata(metadata(stat), attributes))) {
      throw new Error("managed package files changed or ownership differs");
    }
  }
}

if (mode !== "check") {
  const lock = full(".mcp-owner-change.lock");
  let lockFd;
  try {
    lockFd = fs.openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") fail("installer lock exists; reconcile the earlier operation");
    throw error;
  }
  process.on("exit", () => {
    fs.closeSync(lockFd);
    fs.unlinkSync(lock);
  });
}

function loads(names) {
  // A staged rollback must be loadable even when the current app fails to import.
  const urls = (mode === "undo" && names.length ? names : ["app.js", ...names]).map((name) => pathToFileURL(full(name)).href);
  const code = `for (const url of ${JSON.stringify(urls)}) await import(url); process.exit(0);`;
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      cwd: dist, stdio: "pipe", timeout: 120_000, env: { PATH: process.env.PATH, HOME: os.tmpdir() },
      ...(isRoot ? { uid: owner.uid, gid: owner.gid } : {}),
    });
    return true;
  } catch (error) {
    console.error(String(error.stderr || error.message).slice(-800));
    return false;
  }
}

function write(file, text) {
  fs.writeFileSync(file, text, { mode: owner.mode });
  if (isRoot) fs.chownSync(file, owner.uid, owner.gid);
  fs.chmodSync(file, owner.mode & 0o7777);
}

function publish(files, expected) {
  const names = Object.keys(files);
  const ownedStages = [];
  const cleanUp = () => { for (const name of ownedStages) fs.rmSync(full(staged(name)), { force: true }); };
  try {
    for (const name of names) {
      let text = files[name];
      for (const other of names) {
        const oldPath = "/" + path.basename(other) + '"';
        const nextPath = "/" + path.basename(staged(other)) + '"';
        text = text.replaceAll(oldPath, nextPath);
      }
      const stagePath = full(staged(name));
      const fd = fs.openSync(stagePath, "wx", 0o600);
      ownedStages.push(name);
      fs.closeSync(fd);
      write(stagePath, text);
    }
    if (!loads(names.map(staged))) throw new Error("the changed server does not load");
    const ownership = metadata(owner);
    for (const name of names) {
      const stageName = staged(name);
      write(full(stageName), files[name]);
      if (!sameMetadata(metadata(fileStat(stageName)), ownership)) {
        throw new Error("staged package ownership or permissions differ from the original");
      }
    }
    assertPackage(expected, ownership);
  } catch (error) {
    cleanUp();
    fail(error.message + "; package was not published");
  }
  const published = [];
  try {
    for (const name of names) {
      fs.renameSync(full(staged(name)), full(name));
      published.push(name);
    }
    if (!loads([])) throw new Error("the published server does not load");
  } catch (error) {
    for (const name of published.reverse()) {
      if (expected[name] === null) fs.unlinkSync(full(name));
      else write(full(name), expected[name]);
    }
    cleanUp();
    fail(error.message + "; every published file put back");
  }
}

function engineText() {
  return fs.readFileSync(path.join(here, "verified-change.mjs"), "utf8")
    .replace('from "../../pc/adapters/owner-approval.mjs"', 'from "./owner-approval.mjs"');
}

function capabilityFiles() {
  return {
    [VERIFIER]: fs.readFileSync(path.join(here, "../../pc/adapters/owner-approval.mjs"), "utf8"),
    [ENGINE]: engineText(),
    [CAPABILITY]: fs.readFileSync(path.join(here, "owner-change-capabilities.js"), "utf8"),
  };
}

function capabilityAnchor(text) {
  if (text.includes("...ownerChangeMcpCapabilities,")) return null;
  if (text.includes("...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities,")) {
    return EDITS[CAPABILITIES][2];
  }
  if (text.includes("...expandedMcpCapabilities, ...fileTransferCapabilities,")) {
    return EDITS[CAPABILITIES][1];
  }
  return undefined;
}

function routesApplied(text) {
  return Boolean(text?.includes(MARKER) && text.includes(`name !== "${TOOL}"`) && text.includes(`c.name === "${TOOL}"`));
}

const extras = capabilityFiles();
const patchedImport = read(CAPABILITIES)?.includes(EDITS[CAPABILITIES][0][1]);
const patchedSpread = Boolean(read(CAPABILITIES)?.includes("...ownerChangeMcpCapabilities,"));
const applied = patchedImport && patchedSpread && routesApplied(read(ROUTES))
  && read(CAPABILITY) === extras[CAPABILITY]
  && read(ENGINE) === extras[ENGINE]
  && read(VERIFIER) === extras[VERIFIER];

function readInstallRecord() {
  if (!fs.existsSync(installRecord)) fail("complete install backup is missing");
  const { runtime: recordedRuntime, before, after, ownership } = JSON.parse(fs.readFileSync(installRecord, "utf8"));
  if (recordedRuntime !== dist || !sameMetadata(ownership, metadata(owner))) {
    fail("install backup belongs to another package or ownership changed");
  }
  if (!entryPoints.every((name) => typeof before?.[name] === "string")
      || !added.every((name) => before?.[name] === null)
      || !managed.every((name) => typeof after?.[name] === "string")) {
    fail("incomplete install backup; leave the package intact");
  }
  return { before, after, ownership };
}

if (mode === "check") {
  if (!applied) fail("patch missing or changed");
  const { after, ownership } = readInstallRecord();
  assertPackage(after, ownership);
  if (!loads([])) fail("the server does not load");
  console.log("mcp-owner-change: ok");
} else if (mode === "undo") {
  if (!fs.existsSync(installRecord)) {
    if (entryPoints.some((name) => read(name)?.includes(MARKER))) {
      fail("no complete install backup; leave the package intact and reconcile the original release");
    }
    console.log("mcp-owner-change: no tracked installation to remove");
    process.exit(0);
  }
  const { before, after, ownership } = readInstallRecord();
  const current = readPackage();
  assertPackage(current, ownership);
  for (const name of managed) {
    if (current[name] !== before[name] && current[name] !== after[name]) {
      fail("package changed after install; leave all files intact");
    }
  }
  const restore = Object.fromEntries(entryPoints
    .filter((name) => current[name] !== before[name])
    .map((name) => [name, before[name]]));
  if (Object.keys(restore).length) publish(restore, current);
  for (const name of added) {
    if (read(name) === after[name]) fs.unlinkSync(full(name));
  }
  fs.renameSync(installRecord, path.join(backupDir, "removed-" + Date.now() + ".json"));
  console.log("mcp-owner-change: removed");
} else if (applied) {
  const { after, ownership } = readInstallRecord();
  assertPackage(after, ownership);
  console.log("mcp-owner-change: already applied");
} else {
  if (fs.existsSync(installRecord)) fail("an earlier install needs reconciliation with --undo");
  const before = readPackage();
  if (added.some((name) => before[name] !== null)) {
    fail("one or more added-file paths already exist; leave the package intact");
  }
  assertPackage(before, metadata(owner));
  const files = { ...extras };
  if (!patchedImport || !patchedSpread) {
    let text = before[CAPABILITIES];
    if (!text) fail("capabilities.js missing");
    if (text.includes(MARKER) && !patchedImport) fail("partly applied; run --undo first");
    if (!text.includes(EDITS[CAPABILITIES][0][0]) && !patchedImport) fail("import anchor missing; not patching");
    if (!patchedImport) text = text.replace(EDITS[CAPABILITIES][0][0], EDITS[CAPABILITIES][0][1]);
    const spread = capabilityAnchor(text);
    if (spread === undefined) fail("capability list anchor missing; not patching");
    if (spread) text = text.replace(spread[0], spread[1]);
    files[CAPABILITIES] = text;
  }
  if (!routesApplied(read(ROUTES))) {
    let routes = before[ROUTES];
    if (!routes) fail("public-mcp.js missing");
    if (routes.includes(MARKER)) fail("partly applied; run --undo first");
    const listAnchor = EDITS[ROUTES].find(([old]) => routes.includes(old) && old.includes(".map("));
    const callAnchor = EDITS[ROUTES][2];
    if (!listAnchor) fail("agent tool-list anchor missing; not patching");
    if (!routes.includes(callAnchor[0])) fail("agent tool-call anchor missing; not patching");
    routes = routes.replace(listAnchor[0], listAnchor[1]).replace(callAnchor[0], callAnchor[1]);
    files[ROUTES] = routes;
  }
  if (!entryPoints.every((name) => typeof files[name] === "string")) {
    fail("entry points are partly patched; leave the package intact");
  }
  const ownership = metadata(owner);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(installRecord, JSON.stringify({ runtime: dist, before, after: files, ownership }), { flag: "wx", mode: 0o600 });
  publish(files, before);
  console.log("mcp-owner-change: applied");
}
