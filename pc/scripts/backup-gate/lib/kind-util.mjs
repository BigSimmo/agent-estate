import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Minimal child env: only what Windows/POSIX tools need to start. No tokens or other variables.
const ENV_KEYS = ['SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'PATH', 'Path', 'PATHEXT', 'ComSpec'];
export function safeEnv(extra = {}) {
  const env = {};
  for (const k of ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  return { ...env, ...extra };
}

export const rmTree = (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

// Lets a kind file be run directly (the runner does this, one child process per kind): prints its JSON result.
// argv[2] = tmpDir owned by the caller (not removed here); without it a throwaway dir is used and removed.
export async function runDirect(importMetaUrl, check) {
  if (!process.argv[1] || importMetaUrl !== pathToFileURL(path.resolve(process.argv[1])).href) return;
  const given = process.argv[2];
  const tmpDir = given || fs.mkdtempSync(path.join(os.tmpdir(), 'backup-gate-direct-'));
  try {
    const r = await check({ tmpDir });
    console.log(JSON.stringify(r));
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, files: 0, reason: String(e?.message ?? e) }));
    process.exitCode = 1;
  } finally { if (!given) rmTree(tmpDir); }
}
