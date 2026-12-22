#!/usr/bin/env node
// Adds the operator tools (operator-capabilities.js) to Paperclip's public MCP connector.
//   (no flag) apply    --check  exit 1 if missing, changed or not loadable    --undo  put the original back
// Idempotent. Live only after the next paperclip.service restart; re-run after a Paperclip version change.
// Every new file is first loaded with the whole server, under temporary names, in a separate process. Nothing is
// published unless that works, and a failed publish puts every file back.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const MARKER = "/* PAPERCLIP_MCP_OPERATOR_PATCH_V1 */";
const OPERATOR = 'services/public-mcp/operator-capabilities.js';
const CAPABILITIES = 'services/public-mcp/capabilities.js';
const ROUTES = 'routes/public-mcp.js';
const EDITS = {
  [CAPABILITIES]: [
    ['import { expandedMcpCapabilities } from "./expanded-capabilities.js";',
      `import { expandedMcpCapabilities } from "./expanded-capabilities.js";\nimport { operatorMcpCapabilities } from "./operator-capabilities.js"; ${MARKER}`],
    ['...expandedMcpCapabilities, ...fileTransferCapabilities,',
      `...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities, ${MARKER}`],
    // Search does not show the tools to a connection that is not listed.
    ['publicMcpCapabilities.filter(c => !["paperclip_search_api",',
      `publicMcpCapabilities.filter(c => ${MARKER} (!c.admitted || c.admitted(_p)) && !["paperclip_search_api",`],
    // Admission comes before stored results, so a connection that is switched off cannot replay an old one.
    ['if (!capability)\n', `if (!capability || (capability.admitted && !capability.admitted(principal))) ${MARKER}\n`],
  ],
  [ROUTES]: [
    ['(agentConnection ? [] : publicMcpCapabilities).map(',
      `(agentConnection ? [] : publicMcpCapabilities.filter((c) => !c.admitted || c.admitted(principal)) ${MARKER}).map(`],
  ],
};
const mode = process.argv.includes('--check') ? 'check' : process.argv.includes('--undo') ? 'undo' : 'apply';
const runtime = process.env.PAPERCLIP_RUNTIME_DIR || '/home/paperclip/.paperclip/runtime';
const dist = path.join(runtime, 'node_modules', '@paperclipai', 'server', 'dist');
const source = path.join(path.dirname(fileURLToPath(import.meta.url)), 'operator-capabilities.js');
const backupDir = process.env.PAPERCLIP_PATCH_BACKUP_DIR || '/root/audit-fix-backups/mcp-operator';

const full = (name) => path.join(dist, name);
const staged = (name) => name.replace(/\.js$/, '.mcp-operator-staged.js');
const read = (name) => fs.existsSync(full(name)) ? fs.readFileSync(full(name), 'utf8') : null;
const fail = (message) => { console.error(`mcp-operator: ${message}`); process.exit(1); };
const owner = fs.statSync(full(CAPABILITIES));
const isRoot = process.getuid?.() === 0;

/** Loads the server and then `names`, as the service user, without starting it. */
function loads(names) {
  const urls = ['app.js', ...names].map((name) => pathToFileURL(full(name)).href);
  const code = `for (const url of ${JSON.stringify(urls)}) await import(url); process.exit(0);`;
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', code], {
      cwd: dist, stdio: 'pipe', timeout: 120_000, env: { PATH: process.env.PATH, HOME: os.tmpdir() },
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

/** `files` maps each name to its new text, in publishing order: a file comes after the ones it imports. */
function publish(files) {
  const names = Object.keys(files);
  const cleanUp = () => { for (const name of names) fs.rmSync(full(staged(name)), { force: true }); };
  try {
    for (const name of names) {
      let text = files[name];
      for (const other of names) text = text.replaceAll(`/${path.basename(other)}"`, `/${path.basename(staged(other))}"`);
      write(full(staged(name)), text);
    }
    if (!loads(names.map(staged))) throw new Error('the changed server does not load');
    for (const name of names) write(full(staged(name)), files[name]);
  } catch (error) {
    cleanUp();
    fail(`${error.message}; nothing changed`);
  }
  const before = names.map((name) => [name, read(name)]);
  try {
    for (const name of names) fs.renameSync(full(staged(name)), full(name));
    if (!loads([])) throw new Error('the published server does not load');
  } catch (error) {
    for (const [name, text] of before.reverse()) text === null ? fs.rmSync(full(name), { force: true }) : write(full(name), text);
    cleanUp();
    fail(`${error.message}; every file put back`);
  }
}

const operatorText = fs.readFileSync(source, 'utf8');
const patched = Object.entries(EDITS).every(([name, edits]) => edits.every(([, next]) => read(name).includes(next)));
const applied = patched && read(OPERATOR) === operatorText;

if (mode === 'check') {
  if (!applied) fail('patch missing or changed');
  if (!loads([])) fail('the server does not load');
  console.log('mcp-operator: ok');
} else if (mode === 'undo') {
  const files = {};
  for (const [name, edits] of Object.entries(EDITS)) {
    let text = read(name);
    for (const [old, next] of edits) text = text.replace(next, () => old);
    if (text.includes(MARKER)) fail(`unexpected edit in ${name}; restore the backup by hand`);
    if (text !== read(name)) files[name] = text;
  }
  // The tools' own module goes last, once nothing imports it.
  if (Object.keys(files).length) publish(files);
  fs.rmSync(full(OPERATOR), { force: true });
  console.log('mcp-operator: removed');
} else if (applied) {
  console.log('mcp-operator: already applied');
} else {
  const files = { [OPERATOR]: operatorText };
  if (!patched) {
    for (const [name, edits] of Object.entries(EDITS)) {
      let text = read(name);
      if (text.includes(MARKER)) fail('partly applied; run --undo first');
      for (const [old, next] of edits) {
        const count = text.split(old).length - 1;
        if (count !== 1) fail(`anchor found ${count} times in ${name}; not patching`);
        text = text.replace(old, () => next);
      }
      files[name] = text;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const name of Object.keys(EDITS)) {
      const copy = path.join(backupDir, stamp, name);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.writeFileSync(copy, read(name));
    }
  }
  publish(files);
  console.log('mcp-operator: applied');
}
