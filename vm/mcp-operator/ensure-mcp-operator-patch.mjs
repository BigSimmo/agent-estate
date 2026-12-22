#!/usr/bin/env node
// Adds the operator tools (operator-capabilities.js) to Paperclip's public MCP connector.
//   (no flag) apply    --check  exit 1 if missing or changed    --undo  put the original back
// Idempotent. Live only after the next paperclip.service restart; re-run after a Paperclip version change.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const MARKER = "/* PAPERCLIP_MCP_OPERATOR_PATCH_V1 */";
const EDITS = [
  ['import { expandedMcpCapabilities } from "./expanded-capabilities.js";',
    `import { expandedMcpCapabilities } from "./expanded-capabilities.js";\nimport { operatorMcpCapabilities } from "./operator-capabilities.js"; ${MARKER}`],
  ['...expandedMcpCapabilities, ...fileTransferCapabilities,',
    `...expandedMcpCapabilities, ...fileTransferCapabilities, ...operatorMcpCapabilities, ${MARKER}`],
];
const mode = process.argv.includes('--check') ? 'check' : process.argv.includes('--undo') ? 'undo' : 'apply';
const runtime = process.env.PAPERCLIP_RUNTIME_DIR || '/home/paperclip/.paperclip/runtime';
const dir = path.join(runtime, 'node_modules', '@paperclipai', 'server', 'dist', 'services', 'public-mcp');
const target = path.join(dir, 'capabilities.js');
const module_ = path.join(dir, 'operator-capabilities.js');
const source = path.join(path.dirname(fileURLToPath(import.meta.url)), 'operator-capabilities.js');
const backupDir = process.env.PAPERCLIP_PATCH_BACKUP_DIR || '/root/audit-fix-backups/mcp-operator';

const fail = (message) => { console.error(`mcp-operator: ${message}`); process.exit(1); };
const st = fs.statSync(target);
// Write beside the target, syntax-check, then rename, so a crash never leaves a half-written file.
function install(file, text) {
  const tmp = `${file}.mcp-operator-tmp.mjs`;
  fs.writeFileSync(tmp, text, { mode: st.mode });
  try { execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' }); } catch { fs.unlinkSync(tmp); fail('syntax check failed; nothing changed'); }
  fs.chownSync(tmp, st.uid, st.gid);
  fs.renameSync(tmp, file);
}

const current = fs.readFileSync(target, 'utf8');
const patched = EDITS.every(([, next]) => current.includes(next));
const moduleOk = fs.existsSync(module_) && fs.readFileSync(module_, 'utf8') === fs.readFileSync(source, 'utf8');

if (mode === 'check') {
  if (!patched || !moduleOk) fail('patch missing or changed');
  console.log('mcp-operator: ok');
} else if (mode === 'undo') {
  let out = current;
  for (const [old, next] of EDITS) out = out.replace(next, () => old);
  if (out.includes(MARKER)) fail('unexpected edit; restore the backup by hand');
  if (out !== current) install(target, out);
  fs.rmSync(module_, { force: true });
  console.log('mcp-operator: removed');
} else if (patched && moduleOk) {
  console.log('mcp-operator: already applied');
} else {
  let out = current;
  if (!patched) {
    if (current.includes(MARKER)) fail('partly applied; run --undo first');
    for (const [old, next] of EDITS) {
      const count = current.split(old).length - 1;
      if (count !== 1) fail(`anchor found ${count} times; not patching`);
      out = out.replace(old, () => next);
    }
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, `capabilities.js.${new Date().toISOString().replace(/[:.]/g, '-')}`), current);
  }
  install(module_, fs.readFileSync(source, 'utf8')); // The module first: capabilities.js imports it.
  if (out !== current) install(target, out);
  console.log('mcp-operator: applied');
}
