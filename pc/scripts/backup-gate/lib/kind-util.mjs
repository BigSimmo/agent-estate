import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// Lets a kind file be run directly: prints its JSON result using a throwaway temp dir.
export async function runDirect(importMetaUrl, check) {
  if (!process.argv[1] || importMetaUrl !== pathToFileURL(path.resolve(process.argv[1])).href) return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-gate-direct-'));
  try {
    const r = await check({ tmpDir });
    console.log(JSON.stringify(r));
    process.exitCode = r.ok ? 0 : 1;
  } finally { fs.rmSync(tmpDir, { recursive: true, force: true }); }
}
