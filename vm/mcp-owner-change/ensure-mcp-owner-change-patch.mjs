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
const dist = path.join(runtime, "node_modules", "@paperclipai", "server", "dist");
const backupDir = process.env.PAPERCLIP_PATCH_BACKUP_DIR || "/root/audit-fix-backups/mcp-owner-change";

const full = (name) => path.join(dist, name);
const staged = (name) => name.replace(/\.(js|mjs)$/, ".mcp-owner-change-staged.$1");
const read = (name) => fs.existsSync(full(name)) ? fs.readFileSync(full(name), "utf8") : null;
const fail = (message) => { console.error(`mcp-owner-change: ${message}`); process.exit(1); };
const owner = fs.existsSync(full(CAPABILITIES)) ? fs.statSync(full(CAPABILITIES)) : { uid: 0, gid: 0, mode: 0o644 };
const isRoot = process.getuid?.() === 0;

function loads(names) {
  const urls = ["app.js", ...names].map((name) => pathToFileURL(full(name)).href);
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
}

function publish(files) {
  const names = Object.keys(files);
  const cleanUp = () => { for (const name of names) fs.rmSync(full(staged(name)), { force: true }); };
  try {
    for (const name of names) {
      let text = files[name];
      for (const other of names) text = text.replaceAll(`/${path.basename(other)}"`, `/${path.basename(staged(other))}"`);
      write(full(staged(name)), text);
    }
    if (!loads(names.map(staged))) throw new Error("the changed server does not load");
    for (const name of names) write(full(staged(name)), files[name]);
  } catch (error) {
    cleanUp();
    fail(`${error.message}; nothing changed`);
  }
  const before = names.map((name) => [name, read(name)]);
  try {
    for (const name of names) fs.renameSync(full(staged(name)), full(name));
    if (!loads([])) throw new Error("the published server does not load");
  } catch (error) {
    for (const [name, text] of before.reverse()) text === null ? fs.rmSync(full(name), { force: true }) : write(full(name), text);
    cleanUp();
    fail(`${error.message}; every file put back`);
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

if (mode === "check") {
  if (!applied) fail("patch missing or changed");
  if (!loads([])) fail("the server does not load");
  console.log("mcp-owner-change: ok");
} else if (mode === "undo") {
  let text = read(CAPABILITIES);
  if (!text) fail("capabilities.js missing");
  text = text.replace(EDITS[CAPABILITIES][0][1], EDITS[CAPABILITIES][0][0]);
  for (const [, next] of [EDITS[CAPABILITIES][1], EDITS[CAPABILITIES][2]]) {
    const original = next.includes("operatorMcpCapabilities")
      ? "...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities,"
      : "...expandedMcpCapabilities, ...fileTransferCapabilities,";
    text = text.replace(next, original);
  }
  if (text.includes(MARKER)) fail("unexpected edit in capabilities.js; restore the backup by hand");
  let routes = read(ROUTES);
  if (!routes) fail("public-mcp.js missing");
  routes = routes.replace(`${AGENT_LIST}.map(`, "(agentConnection ? [] : publicMcpCapabilities).map(");
  routes = routes.replace(`${AGENT_LIST_OPERATOR}.map(`, "(agentConnection ? [] : publicMcpCapabilities.filter((c) => !c.admitted || c.admitted(principal)) /* PAPERCLIP_MCP_OPERATOR_PATCH_V1 */).map(");
  routes = routes.replace(
    `if (!call && agentConnection && name !== "${TOOL}") throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection."); ${MARKER}`,
    'if (!call && agentConnection) throw new McpOAuthError("access_denied", "This tool is unavailable on the agent connection.");',
  );
  if (routes.includes(MARKER)) fail("unexpected edit in public-mcp.js; restore the backup by hand");
  const files = {};
  if (text !== read(CAPABILITIES)) files[CAPABILITIES] = text;
  if (routes !== read(ROUTES)) files[ROUTES] = routes;
  if (Object.keys(files).length) publish(files);
  for (const name of [CAPABILITY, ENGINE, VERIFIER]) fs.rmSync(full(name), { force: true });
  console.log("mcp-owner-change: removed");
} else if (applied) {
  console.log("mcp-owner-change: already applied");
} else {
  const files = { ...extras };
  if (!patchedImport || !patchedSpread) {
    let text = read(CAPABILITIES);
    if (!text) fail("capabilities.js missing");
    if (text.includes(MARKER) && !patchedImport) fail("partly applied; run --undo first");
    if (!text.includes(EDITS[CAPABILITIES][0][0]) && !patchedImport) fail("import anchor missing; not patching");
    if (!patchedImport) text = text.replace(EDITS[CAPABILITIES][0][0], EDITS[CAPABILITIES][0][1]);
    const spread = capabilityAnchor(text);
    if (spread === undefined) fail("capability list anchor missing; not patching");
    if (spread) text = text.replace(spread[0], spread[1]);
    files[CAPABILITIES] = text;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const copy = path.join(backupDir, stamp, CAPABILITIES);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, read(CAPABILITIES));
  }
  if (!routesApplied(read(ROUTES))) {
    let routes = read(ROUTES);
    if (!routes) fail("public-mcp.js missing");
    if (routes.includes(MARKER)) fail("partly applied; run --undo first");
    const listAnchor = EDITS[ROUTES].find(([old]) => routes.includes(old) && old.includes(".map("));
    const callAnchor = EDITS[ROUTES][2];
    if (!listAnchor) fail("agent tool-list anchor missing; not patching");
    if (!routes.includes(callAnchor[0])) fail("agent tool-call anchor missing; not patching");
    routes = routes.replace(listAnchor[0], listAnchor[1]).replace(callAnchor[0], callAnchor[1]);
    files[ROUTES] = routes;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const copy = path.join(backupDir, stamp, ROUTES);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, read(ROUTES));
  }
  publish(files);
  console.log("mcp-owner-change: applied");
}
