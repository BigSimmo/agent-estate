import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  backupLiveFile,
  isLiveRuntimeTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
  serverDistFromRuntime,
} from './patch-common.mjs';

const BACKUP_DIR = '/var/lib/paperclip-data/patch-backups/oauth-origin';
const REL_TOOL_ACCESS = path.join('routes', 'tool-access.js');

const OLD_BLOCK = `        const raw = (process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL?.trim()
            || process.env.BETTER_AUTH_URL?.trim()
            || process.env.BETTER_AUTH_BASE_URL?.trim()
            || options.authPublicBaseUrl?.trim()
            || process.env.PAPERCLIP_PUBLIC_URL?.trim()
            || process.env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL?.trim());`;

const NEW_BLOCK = `        // OAuth CIMD metadata and connector redirect URIs belong to PAPERCLIP_PUBLIC_URL
        // (paperclip-mcp), whereas PAPERCLIP_AUTH_PUBLIC_BASE_URL serves browser login behind Access.
        const raw = (process.env.PAPERCLIP_PUBLIC_URL?.trim()
            || process.env.BETTER_AUTH_URL?.trim()
            || process.env.BETTER_AUTH_BASE_URL?.trim()
            || process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL?.trim()
            || options.authPublicBaseUrl?.trim()
            || process.env.PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL?.trim());`;

export function defaultToolAccessTarget(runtimeDir) {
  return path.join(serverDistFromRuntime(runtimeDir), REL_TOOL_ACCESS);
}

export function patchOAuthOriginSource(source) {
  if (source.includes(NEW_BLOCK)) {
    return { status: 'already_patched', content: source };
  }
  const count = source.split(OLD_BLOCK).length - 1;
  if (count !== 1) {
    throw new Error(`Expected 1 configuredPublicBaseUrl origin block, found ${count}`);
  }
  return { status: 'patched', content: source.replace(OLD_BLOCK, NEW_BLOCK) };
}

export function runPatch({ mode, runtimeDir, target }) {
  const filePath = target || defaultToolAccessTarget(runtimeDir);
  const original = fs.readFileSync(filePath, 'utf8');
  const result = patchOAuthOriginSource(original);

  if (mode === 'check') {
    if (result.status !== 'already_patched') {
      throw new Error(`OAuth origin patch not applied in ${filePath}`);
    }
    const syntax = runNodeSyntaxCheck(filePath);
    if (!syntax.ok) {
      throw new Error(`Syntax check failed for ${filePath}: ${syntax.error}`);
    }
    return { status: 'ok', filePath };
  }

  if (result.status === 'already_patched') {
    const syntax = runNodeSyntaxCheck(filePath);
    if (!syntax.ok) {
      throw new Error(`Syntax check failed for ${filePath}: ${syntax.error}`);
    }
    return { status: 'already_patched', filePath };
  }

  if (isLiveRuntimeTarget(filePath, defaultToolAccessTarget(runtimeDir))) {
    backupLiveFile(filePath, BACKUP_DIR, 'tool-access.js', original);
  }
  const ext = path.extname(filePath) || '.js';
  const base = path.basename(filePath, ext);
  const tmpPath = path.join(path.dirname(filePath), `.${base}.tmp-${process.pid}${ext}`);
  fs.writeFileSync(tmpPath, result.content, 'utf8');
  const syntax = runNodeSyntaxCheck(tmpPath);
  if (!syntax.ok) {
    fs.rmSync(tmpPath, { force: true });
    throw new Error(`Patched output failed syntax check: ${syntax.error}`);
  }
  fs.renameSync(tmpPath, filePath);
  return { status: 'patched', filePath };
}

function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperclip-oauth-origin-test-'));
  try {
    const target = path.join(tmpDir, 'tool-access.js');
    const fixture = `export function f() {\n    function configuredPublicBaseUrl() {\n        const runtimeOrigin = runtimeCanonicalOrigin();\n        if (runtimeOrigin)\n            return runtimeOrigin;\n${OLD_BLOCK}\n        return raw ? new URL(raw).origin : null;\n    }\n    return configuredPublicBaseUrl;\n}\n`;
    fs.writeFileSync(target, fixture, 'utf8');

    const r1 = runPatch({ mode: 'apply', runtimeDir: tmpDir, target });
    if (r1.status !== 'patched') throw new Error(`Expected patched, got ${r1.status}`);
    const r2 = runPatch({ mode: 'apply', runtimeDir: tmpDir, target });
    if (r2.status !== 'already_patched') throw new Error(`Expected idempotent already_patched, got ${r2.status}`);
    const r3 = runPatch({ mode: 'check', runtimeDir: tmpDir, target });
    if (r3.status !== 'ok') throw new Error(`Expected ok, got ${r3.status}`);

    const evalOut = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import fs from 'node:fs';
        const src = fs.readFileSync(${JSON.stringify(target)}, 'utf8');
        process.env.PAPERCLIP_AUTH_PUBLIC_BASE_URL = 'https://paperclip.joshsimpson.me';
        process.env.PAPERCLIP_PUBLIC_URL = 'https://paperclip-mcp.joshsimpson.me';
        const start = src.indexOf('function configuredPublicBaseUrl');
        const end = src.indexOf('\\n    return configuredPublicBaseUrl;');
        const fnSrc = src.slice(start, end);
        const res = new Function('process', 'runtimeCanonicalOrigin', 'options',
          fnSrc + '\\nreturn configuredPublicBaseUrl();'
        )(process, () => null, {});
        if (res !== 'https://paperclip-mcp.joshsimpson.me') {
          throw new Error('Unexpected origin: ' + res);
        }
        console.log('SELF_TEST_ORIGIN=' + res);
        `,
      ],
      { encoding: 'utf8' },
    );
    return { ok: true, evalOut: evalOut.trim() };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const args = parsePatchCliArgs(process.argv.slice(2), defaultToolAccessTarget);
if (args.mode === 'self-test') {
  console.log(JSON.stringify(runSelfTest()));
} else {
  console.log(JSON.stringify(runPatch(args)));
}
