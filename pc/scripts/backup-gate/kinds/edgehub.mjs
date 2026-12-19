import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runDirect, safeEnv, sha256 } from '../lib/kind-util.mjs';

const TAG_BYTES = 16;

// The four entry names match cloudflare-edge-hub/edge-backup.ps1. Only fixture
// content goes into them. The two source files use a JSON-shaped synthetic object.
const FIXTURES = [
  ['ai-rules/global-rules.md', '# Sample rules\n\n- Blue labels\n- Round corners\n'],
  ['ai-rules/working-rules.md', '# Sample workflow\n\n- Open the sample\n- Count the entries\n'],
  ['cloudflare-edge-hub/cloudflare.config.ts', 'export default {"name":"fake-edge","region":"test"};\n'],
  ['cloudflare-edge-hub/package.json', '{"name":"fake-edge","version":"0.0.0"}\n'],
];

const CREATE_ZIP = `
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  (Join-Path $PWD 'source'), (Join-Path $PWD 'snapshot.zip'),
  [System.IO.Compression.CompressionLevel]::Optimal, $false)
`;
const EXPAND_ZIP = "Expand-Archive -LiteralPath 'recovered.zip' -DestinationPath 'restored'";

function runZip(pwshBin, cwd, command, operation) {
  const result = spawnSync(pwshBin, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'; " + command,
  ], { cwd, env: safeEnv(), encoding: 'utf8', timeout: 30000, windowsHide: true });
  if (result.error) {
    throw new Error(`ZIP ${operation}: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(`ZIP ${operation} failed (exit ${result.status}): ${result.stderr.trim()}`);
  }
}

function sealSnapshot(zip, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  const payload = Buffer.concat([cipher.update(zip), cipher.final(), cipher.getAuthTag()]);

  // R2 stores this flat JSON at backups/<id>.json (src/backups.ts).
  return {
    id: 'synthetic-edgehub',
    label: 'Synthetic Edge Hub backup',
    created_at: new Date().toISOString(),
    size_bytes: payload.length,
    sha256: sha256(zip),
    keyVersion: 'v1',
    ivB64: iv.toString('base64'),
    ciphertextB64: payload.toString('base64'),
  };
}

function openSnapshot(text, key) {
  const snapshot = JSON.parse(text);
  const payload = Buffer.from(snapshot.ciphertextB64, 'base64');
  assert.ok(payload.length > TAG_BYTES && payload.length === snapshot.size_bytes, 'snapshot size mismatch');
  const iv = Buffer.from(snapshot.ivB64, 'base64');
  assert.equal(iv.length, 12, 'snapshot nonce must be 12 bytes');
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(payload.subarray(-TAG_BYTES));
  const plaintext = decipher.update(payload.subarray(0, -TAG_BYTES));
  let tail;
  try {
    tail = decipher.final();
  } catch {
    throw new Error('snapshot authentication failed');
  }
  const zip = Buffer.concat([plaintext, tail]);
  assert.equal(sha256(zip), snapshot.sha256, 'snapshot ZIP hash mismatch');
  return zip;
}

function parseRecords(name, content) {
  const text = content.toString('utf8').trim();
  if (name.endsWith('.md')) {
    const [heading, ...lines] = text.split(/\r?\n/).filter(Boolean);
    assert.match(heading, /^# \S/);
    return lines.map((line) => {
      assert.match(line, /^- \S/);
      return line.slice(2);
    });
  }
  // Parse the fixture's JSON-shaped TypeScript export as data without evaluating it.
  const json = name.endsWith('.ts') ? /^export default (\{.+\});$/.exec(text)?.[1] : text;
  const object = JSON.parse(json);
  assert.ok(object && typeof object === 'object' && !Array.isArray(object));
  return Object.entries(object);
}

export async function check({ tmpDir, pwshBin = 'pwsh' }) {
  const start = performance.now();
  const result = (fields) => ({ kind: 'edgehub', msElapsed: Math.round(performance.now() - start), ...fields });
  try {
    for (const [entry, data] of FIXTURES) {
      const target = path.join(tmpDir, 'source', entry);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, data);
    }
    runZip(pwshBin, tmpDir, CREATE_ZIP, 'creation');
    const key = randomBytes(32);
    const snapshot = sealSnapshot(await fs.readFile(path.join(tmpDir, 'snapshot.zip')), key);
    const objectDir = path.join(tmpDir, 'backups');
    await fs.mkdir(objectDir);
    const objectPath = path.join(objectDir, snapshot.id + '.json');
    await fs.writeFile(objectPath, JSON.stringify(snapshot));

    const zip = openSnapshot(await fs.readFile(objectPath, 'utf8'), key);
    await fs.writeFile(path.join(tmpDir, 'recovered.zip'), zip);
    runZip(pwshBin, tmpDir, EXPAND_ZIP, 'extraction');
    const restoredDir = path.join(tmpDir, 'restored');
    const members = await fs.readdir(restoredDir, { recursive: true, withFileTypes: true });
    const files = members.filter((member) => member.isFile()).length;
    assert.equal(files, FIXTURES.length, 'restored file count mismatch');

    let records = 0;
    for (const [entry, source] of FIXTURES) {
      const restored = await fs.readFile(path.join(restoredDir, entry));
      const opened = parseRecords(entry, restored);
      assert.equal(opened.length, 2, `restored record count mismatch for ${entry}`);
      assert.equal(sha256(restored), sha256(source), `restored file hash mismatch for ${entry}`);
      records += opened.length;
    }

    const payload = Buffer.from(snapshot.ciphertextB64, 'base64');
    const withPayload = (bytes) => JSON.stringify({ ...snapshot, ciphertextB64: bytes.toString('base64') });
    assert.throws(() => openSnapshot(withPayload(payload.subarray(0, -1)), key), /snapshot size mismatch/);
    payload[payload.length - 1] ^= 1;
    assert.throws(() => openSnapshot(withPayload(payload), key), /snapshot authentication failed/);
    return result({ ok: true, files, records, truncatedRejected: true, tamperRejected: true });
  } catch (error) {
    if (error.cause?.code === 'ENOENT') {
      return result({ ok: true, files: 0, skipped: true, reason: 'pwsh is required for ZIP creation and extraction' });
    }
    return result({ ok: false, files: 0, reason: error.message });
  }
}

await runDirect(import.meta.url, check);
