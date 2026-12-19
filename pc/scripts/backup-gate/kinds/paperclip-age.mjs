// Kind "paperclip": synthetic Paperclip-style backup restore gate (.tar.gz -> age X25519 v1).
// Builds made-up files and throwaway age keys in a scratch subdir, encrypts with dual -r recipients
// matching the VM backup script (/opt/paperclip/scripts/backup-to-r2.sh), verifies the age v1 header,
// decrypts with both recipient keys, checks archive & extracted file SHA-256 hashes, verifies tampered
// ciphertext and wrong-key rejection, and cleans up all scratch files. Never touches real backups or keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sha256, runDirect, safeEnv, rmTree } from '../lib/kind-util.mjs';

const TOOL_TIMEOUT_MS = 60000;

function sanitizeErrorText(buf) {
  return String(buf || '')
    .replace(/AGE-SECRET-KEY-[A-Z0-9-]+/g, '<redacted-key>')
    .trim()
    .slice(0, 240);
}

export function isSafeTarMember(rawEntry) {
  const entry = String(rawEntry || '').trim();
  if (!entry || entry.includes('\0')) return false;
  if (entry.startsWith('/') || entry.startsWith('\\')) return false;
  if (/^[a-zA-Z]:/.test(entry)) return false;
  const parts = entry.replace(/\\/g, '/').split('/');
  if (parts.some((p) => p === '..')) return false;
  return true;
}

function collectFiles(rootDir, relPrefix = '', out = new Map()) {
  for (const name of fs.readdirSync(rootDir).sort()) {
    const full = path.join(rootDir, name);
    const st = fs.lstatSync(full);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    if (st.isDirectory()) {
      collectFiles(full, rel, out);
    } else if (st.isFile()) {
      out.set(rel, sha256(fs.readFileSync(full)));
    } else {
      throw new Error(`unexpected non-regular entry in restored archive: ${rel}`);
    }
  }
  return out;
}

export async function check({
  tmpDir,
  ageBin = 'age',
  ageKeygenBin = 'age-keygen',
  tarBin = 'tar',
} = {}) {
  const t0 = Date.now();
  const kind = 'paperclip';
  const baseDir = tmpDir || os.tmpdir();
  let workDir = null;

  try {
    fs.mkdirSync(baseDir, { recursive: true });
    workDir = fs.mkdtempSync(path.join(baseDir, 'paperclip-age-'));
    const env = safeEnv({ HOME: workDir, USERPROFILE: workDir, TEMP: workDir, TMP: workDir });

    const runTool = (bin, label, args, { allowFail = false } = {}) => {
      const r = spawnSync(bin, args, { cwd: workDir, env, timeout: TOOL_TIMEOUT_MS });
      if (r.error?.code === 'ENOENT') {
        throw Object.assign(new Error(`${label} binary not installed`), { missing: true });
      }
      if (r.error || r.signal) {
        throw new Error(`${label} did not finish: ${r.error?.code || r.signal}`);
      }
      if (!allowFail && r.status !== 0) {
        throw new Error(`${label} failed (exit ${r.status}): ${sanitizeErrorText(r.stderr)}`);
      }
      return r;
    };

    const generateKey = (name) => {
      const keyPath = path.join(workDir, name);
      // Match VM's classic X25519 keys on age >= 1.3 (-pq=false) and fall back cleanly on age < 1.3.
      const first = runTool(ageKeygenBin, 'age-keygen', ['-pq=false', '-o', keyPath], { allowFail: true });
      if (first.status !== 0) {
        const stderr = sanitizeErrorText(first.stderr);
        if (/flag provided but not defined.*-pq/i.test(stderr) && !fs.existsSync(keyPath)) {
          runTool(ageKeygenBin, 'age-keygen', ['-o', keyPath]);
        } else {
          throw new Error(`age-keygen failed (exit ${first.status}): ${stderr}`);
        }
      }
      const pubRes = runTool(ageKeygenBin, 'age-keygen', ['-y', keyPath]);
      const recipient = pubRes.stdout.toString('utf8').trim();
      if (!/^age1[0-9a-z]+$/.test(recipient)) {
        throw new Error('age-keygen did not produce a valid age1 recipient');
      }
      return { keyPath, recipient };
    };

    // 1. Throwaway keys (two recipients like the VM backup script, plus one unrelated wrong key).
    const key1 = generateKey('throwaway-primary.key');
    const key2 = generateKey('throwaway-escrow.key');
    const wrongKey = generateKey('throwaway-wrong.key');

    // 2. Made-up fake backup payload (text, SQL-shaped fixture, empty file, >64 KiB binary for multi-chunk age STREAM).
    const srcDir = path.join(workDir, 'src');
    const orig = {
      'manifest.json': Buffer.from(JSON.stringify({ fixture: 'paperclip-synthetic-v1', synthetic: true, tables: 2 }) + '\n'),
      'paperclip-dump.sql': Buffer.from(
        '-- synthetic paperclip fixture v1\nCREATE TABLE fixture_items (id INT, label TEXT);\nINSERT INTO fixture_items VALUES (1, \'alpha\'), (2, \'beta\');\n',
      ),
      'meta/notes.txt': Buffer.from('made-up paperclip backup gate file\nline 2 — utf8 ok\n'),
      'meta/empty.txt': Buffer.alloc(0),
      'blobs/sample.bin': crypto.randomBytes(70000),
    };
    const expectedHashes = new Map();
    for (const [rel, data] of Object.entries(orig)) {
      const full = path.join(srcDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
      expectedHashes.set(rel, sha256(data));
    }

    // 3. Pack fake tar.gz archive and record its archive hash.
    // tar gets names relative to workDir (its cwd): GNU tar reads a Windows 'D:\\…' archive path as a remote host.
    const tarGzPath = path.join(workDir, 'paperclip-synthetic.tar.gz');
    const topEntries = fs.readdirSync(srcDir).sort();
    runTool(tarBin, 'tar', ['-czf', path.basename(tarGzPath), '-C', srcDir, ...topEntries]);
    const tarBytes = fs.readFileSync(tarGzPath);
    if (tarBytes.length < 2 || tarBytes[0] !== 0x1f || tarBytes[1] !== 0x8b) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: 'created archive is not gzip' };
    }
    const origTarHash = sha256(tarBytes);

    // 4. Encrypt with age (-e -r <pub1> -r <pub2>) and check age-encryption.org/v1 X25519 header.
    const encPath = path.join(workDir, 'paperclip-synthetic.tar.gz.age');
    runTool(ageBin, 'age', ['-e', '-r', key1.recipient, '-r', key2.recipient, '-o', encPath, tarGzPath]);
    const encBytes = fs.readFileSync(encPath);
    if (encBytes.length < 64) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: `encrypted archive unexpectedly small (${encBytes.length} bytes)` };
    }
    const headerHead = encBytes.subarray(0, 1024).toString('latin1');
    if (!headerHead.startsWith('age-encryption.org/v1\n')) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: 'encrypted archive missing age-encryption.org/v1 header' };
    }
    const x25519Stanzas = (headerHead.match(/^-> X25519 /gm) || []).length;
    if (x25519Stanzas < 2) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: `expected 2 X25519 recipient stanzas, found ${x25519Stanzas}` };
    }

    // 5. Decrypt with both recipient keys and verify exact archive hash match.
    const decPath1 = path.join(workDir, 'decrypted-1.tar.gz');
    const decPath2 = path.join(workDir, 'decrypted-2.tar.gz');
    runTool(ageBin, 'age', ['-d', '-i', key1.keyPath, '-o', decPath1, encPath]);
    if (sha256(fs.readFileSync(decPath1)) !== origTarHash) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: 'decrypted tar.gz hash mismatch (primary key)' };
    }
    runTool(ageBin, 'age', ['-d', '-i', key2.keyPath, '-o', decPath2, encPath]);
    if (sha256(fs.readFileSync(decPath2)) !== origTarHash) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: 'decrypted tar.gz hash mismatch (escrow key)' };
    }

    // 6. Inspect tar listing for safe member paths, extract to a fresh folder, and verify every file hash.
    const listRes = runTool(tarBin, 'tar', ['-tzf', path.basename(decPath1)]);
    const members = listRes.stdout.toString('utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!members.length) {
      return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: 'decrypted tar archive has no members' };
    }
    for (const m of members) {
      if (!isSafeTarMember(m)) {
        return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: `unsafe tar member path: ${m}` };
      }
    }

    const restoredDir = path.join(workDir, 'restored');
    fs.mkdirSync(restoredDir);
    runTool(tarBin, 'tar', ['-xzf', path.basename(decPath1), '-C', path.basename(restoredDir)]);

    const restoredHashes = collectFiles(restoredDir);
    const want = [...expectedHashes.keys()].sort();
    const got = [...restoredHashes.keys()].sort();
    if (want.join('\n') !== got.join('\n')) {
      return { kind, ok: false, files: got.length, msElapsed: Date.now() - t0, reason: `file list mismatch: expected ${want.join(',')} got ${got.join(',')}` };
    }
    for (const rel of want) {
      if (restoredHashes.get(rel) !== expectedHashes.get(rel)) {
        return { kind, ok: false, files: got.length, msElapsed: Date.now() - t0, reason: `sha256 mismatch: ${rel}` };
      }
    }

    // 7. Negative checks: tampered ciphertext and wrong key must both be rejected.
    const tamperedPath = path.join(workDir, 'tampered.tar.gz.age');
    const tamperedBytes = Buffer.from(encBytes);
    tamperedBytes[tamperedBytes.length - 32] ^= 0x01;
    fs.writeFileSync(tamperedPath, tamperedBytes);
    const tamperRes = runTool(ageBin, 'age', ['-d', '-i', key1.keyPath, '-o', path.join(workDir, 'tampered.out'), tamperedPath], { allowFail: true });
    if (tamperRes.status === 0) {
      return { kind, ok: false, files: got.length, msElapsed: Date.now() - t0, reason: 'tampered ciphertext was NOT rejected' };
    }

    const wrongKeyRes = runTool(ageBin, 'age', ['-d', '-i', wrongKey.keyPath, '-o', path.join(workDir, 'wrong.out'), encPath], { allowFail: true });
    if (wrongKeyRes.status === 0) {
      return { kind, ok: false, files: got.length, msElapsed: Date.now() - t0, reason: 'wrong key was NOT rejected' };
    }

    return {
      kind,
      ok: true,
      files: got.length,
      msElapsed: Date.now() - t0,
      tamperRejected: true,
      wrongKeyRejected: true,
    };
  } catch (e) {
    if (e.missing) {
      return { kind, ok: true, skipped: true, files: 0, msElapsed: Date.now() - t0, reason: e.message };
    }
    return { kind, ok: false, files: 0, msElapsed: Date.now() - t0, reason: e.message };
  } finally {
    if (workDir) {
      try { rmTree(workDir); } catch {}
    }
  }
}

await runDirect(import.meta.url, check);
