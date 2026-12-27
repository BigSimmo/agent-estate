// Kind "ocenc" (Hermes Cloud + OpenClaw Cloud): runs the REAL producer (openclaw-backup.mjs) over made-up files
// with a throwaway RSA key, then restores with our own decryptor and compares sha256 of every file.
// No upload flag, no token, no network: the child gets only a minimal env (no secrets).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { decryptOcenc, dearmor } from '../lib/ocenc-decrypt.mjs';
import { sha256, runDirect, safeEnv } from '../lib/kind-util.mjs';

export function findProducer({ homeDir = os.homedir(), env = process.env } = {}) {
  return [
    env.OCENC_PRODUCER,
    path.join(homeDir, 'agent-backups', 'tools', 'openclaw-backup.mjs'),
    '/home/user/agent-backups/tools/openclaw-backup.mjs',
    path.join(homeDir, 'openclaw-backups-enc', 'tools', 'openclaw-backup.mjs'),
    '/home/user/openclaw-backups-enc/tools/openclaw-backup.mjs',
  ].find((p) => p && fs.existsSync(p));
}

export async function check({ tmpDir }) {
  const t0 = Date.now();
  const producer = findProducer();
  if (!producer) return { kind: 'ocenc', ok: true, skipped: true, files: 0, msElapsed: 0, reason: 'producer openclaw-backup.mjs not found (set OCENC_PRODUCER)' };

  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
  const pubFile = path.join(tmpDir, 'pub.pem');
  fs.writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }));
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const root = path.join(tmpDir, 'root');
  const orig = {
    'openclaw.json': Buffer.from('{"made":"up"}\n'),
    'workspace/notes.txt': Buffer.from('fake notes\nsecond line\n'),
    'workspace/deep/nested/blob.bin': crypto.randomBytes(70000),
    'cron/jobs.json': Buffer.from('[]\n'),
  };
  for (const [p, d] of Object.entries(orig)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), d);
  }
  const out = path.join(tmpDir, 'out');
  const p = spawnSync(process.execPath, [producer, '--root', root, '--out', out, '--pubkey', pubFile, '--paths', 'openclaw.json,workspace,cron'],
    { encoding: 'utf8', env: safeEnv(), timeout: 60000 });
  if (p.status !== 0) return { kind: 'ocenc', ok: false, files: 0, msElapsed: Date.now() - t0, reason: `producer exited ${p.status}: ${(p.stderr || '').slice(0, 300)}` };

  const enc = fs.readdirSync(out).find((f) => f.endsWith('.enc'));
  if (!enc) return { kind: 'ocenc', ok: false, files: 0, msElapsed: Date.now() - t0, reason: 'producer wrote no .enc file' };
  const blob = fs.readFileSync(path.join(out, enc));
  const fail = (reason, files = 0) => ({ kind: 'ocenc', ok: false, files, msElapsed: Date.now() - t0, reason });

  let restored;
  try { restored = decryptOcenc(blob, priv); } catch (e) { return fail('restore failed: ' + e.message); }
  const want = Object.keys(orig).sort(), got = [...restored.keys()].sort();
  if (want.join('\n') !== got.join('\n')) return fail(`file list mismatch: expected ${want} got ${got}`, got.length);
  for (const k of want) if (sha256(restored.get(k)) !== sha256(orig[k])) return fail('sha256 mismatch: ' + k, got.length);

  const bad = Buffer.from(dearmor(blob));
  bad[bad.length - 100] ^= 0x01; // flip a ciphertext bit
  let tamperRejected = false;
  try { decryptOcenc(bad, priv); } catch { tamperRejected = true; }
  if (!tamperRejected) return fail('tampered ciphertext was NOT rejected', got.length);

  return { kind: 'ocenc', ok: true, files: got.length, msElapsed: Date.now() - t0, tamperRejected };
}

await runDirect(import.meta.url, check);
