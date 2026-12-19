// Kind "browsernode": synthetic BrowserNode .ocbackup restore gate (OpenClawLocalConnectionBackup/v1 + L308ENC1).
// Builds a FAKE BrowserNode state folder (made-up configs, empty file, binary blob, synthetic SQLite DB) and a
// throwaway passphrase in tmpDir, runs the real BrowserNode daily_backup.py producer/restore code paths offline
// (with collect_payloads scoped strictly to tmpDir and all vault/DPAPI/CredMan hooks poisoned), cross-verifies
// the L308ENC1 envelope with an independent Node.js AES-256-GCM + Scrypt decryptor, compares SHA-256 hashes of
// every restored file and synthetic SQLite rows, and confirms tampered copies and wrong keys are rejected.
// Never reads real backups, real device keys, or the agent vault.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { sha256, runDirect, safeEnv, rmTree } from '../lib/kind-util.mjs';

const TOOL_TIMEOUT_MS = 60000;
const L308_MAGIC = Buffer.from('L308ENC1', 'ascii');
const L308_SALT_LEN = 16;
const L308_NONCE_LEN = 12;
const L308_TAG_LEN = 16;
const L308_CHUNK_SIZE = 4 * 1024 * 1024;
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const BROWSER_DB_REL = 'browser/profile/state/openclaw.sqlite';

export function findProducer() {
  if (process.env.BROWSERNODE_PRODUCER !== undefined) {
    const p = process.env.BROWSERNODE_PRODUCER.trim();
    return p && fs.existsSync(p) ? p : undefined;
  }
  const def = path.join(os.homedir(), 'Tools', 'OpenClaw', 'BrowserNode', 'daily_backup.py');
  return fs.existsSync(def) ? def : undefined;
}

export function encryptL308(raw, passphrase, { chunkSize = L308_CHUNK_SIZE } = {}) {
  const plain = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const pass = Buffer.isBuffer(passphrase) ? passphrase : Buffer.from(String(passphrase), 'utf8');
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new Error('chunkSize must be a positive integer');
  }
  const salt = crypto.randomBytes(L308_SALT_LEN);
  const key = crypto.scryptSync(pass, salt, 32, SCRYPT_OPTS);
  const parts = [L308_MAGIC, salt];
  let idx = 0;
  const limit = Math.max(1, plain.length);
  for (let off = 0; off < limit; off += chunkSize) {
    const chunk = plain.subarray(off, Math.min(plain.length, off + chunkSize));
    const nonce = crypto.randomBytes(L308_NONCE_LEN);
    const aad = Buffer.alloc(8);
    aad.writeBigUInt64BE(BigInt(idx), 0);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(chunk), cipher.final(), cipher.getAuthTag()]);
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(ct.length, 0);
    parts.push(lenBuf, nonce, ct);
    idx += 1;
  }
  return Buffer.concat(parts);
}

export function decryptL308(enc, passphrase) {
  const buf = Buffer.isBuffer(enc) ? enc : Buffer.from(enc);
  const pass = Buffer.isBuffer(passphrase) ? passphrase : Buffer.from(String(passphrase), 'utf8');
  if (buf.length < L308_MAGIC.length + L308_SALT_LEN || !buf.subarray(0, L308_MAGIC.length).equals(L308_MAGIC)) {
    throw new Error('Invalid L308ENC1 header');
  }
  let pos = L308_MAGIC.length;
  const salt = buf.subarray(pos, pos + L308_SALT_LEN);
  pos += L308_SALT_LEN;
  const key = crypto.scryptSync(pass, salt, 32, SCRYPT_OPTS);
  const out = [];
  let idx = 0;
  while (pos < buf.length) {
    if (pos + 4 > buf.length) {
      throw new Error('Truncated L308ENC1 chunk header');
    }
    const ctLen = buf.readUInt32BE(pos);
    pos += 4;
    if (ctLen < L308_TAG_LEN) {
      throw new Error('Invalid L308ENC1 chunk length');
    }
    if (pos + L308_NONCE_LEN + ctLen > buf.length) {
      throw new Error('Truncated L308ENC1 chunk payload');
    }
    const nonce = buf.subarray(pos, pos + L308_NONCE_LEN);
    pos += L308_NONCE_LEN;
    const ctWithTag = buf.subarray(pos, pos + ctLen);
    pos += ctLen;
    const ct = ctWithTag.subarray(0, ctLen - L308_TAG_LEN);
    const tag = ctWithTag.subarray(ctLen - L308_TAG_LEN);
    const aad = Buffer.alloc(8);
    aad.writeBigUInt64BE(BigInt(idx), 0);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    out.push(decipher.update(ct), decipher.final());
    idx += 1;
  }
  if (idx === 0) {
    throw new Error('Empty L308ENC1 payload');
  }
  return Buffer.concat(out);
}

const PYTHON_HELPER = `
import hashlib
import importlib.util
import json
import os
import sqlite3
import sys

cfg = json.loads(sys.stdin.read())

try:
    import cryptography  # noqa: F401
except ModuleNotFoundError:
    print(json.dumps({"skipped": True, "reason": "python cryptography package not installed"}))
    sys.exit(0)

try:
    spec = importlib.util.spec_from_file_location("daily_backup_gate", cfg["producer"])
    if spec is None or spec.loader is None:
        raise RuntimeError("unable to load daily_backup.py spec")
    db = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(db)
except AttributeError as exc:
    if "WinDLL" in str(exc):
        print(json.dumps({"skipped": True, "reason": "daily_backup.py requires Windows WinDLL bindings"}))
        sys.exit(0)
    raise

def _forbid(*_a, **_kw):
    raise RuntimeError("real system, vault, or DPAPI access is forbidden in backup-gate")

db.load_l308_passphrase = _forbid
db._read_credman_token = _forbid
db._find_op_exe = _forbid
db.dpapi_protect = _forbid
db.dpapi_unprotect = _forbid
db.DEFAULT_BACKUP_DIR = os.path.join(cfg["workDir"], "unused-backup-dir")
db.DEFAULT_LOG_PATH = os.path.join(cfg["workDir"], "unused-daily-backup.log")

# Build synthetic SQLite database inside fakeStateDir.
fake_state_dir = cfg["fakeStateDir"]
sqlite_rel = cfg["sqliteRel"]
sqlite_full = os.path.join(fake_state_dir, *sqlite_rel.split("/"))
os.makedirs(os.path.dirname(sqlite_full), exist_ok=True)
conn = sqlite3.connect(sqlite_full)
try:
    conn.execute("CREATE TABLE synthetic_state (k TEXT PRIMARY KEY, v TEXT NOT NULL)")
    conn.executemany("INSERT INTO synthetic_state (k, v) VALUES (?, ?)", cfg["expectedRows"])
    conn.commit()
finally:
    conn.close()

sqlite_snapshot_sha256 = None

def _collect_fake_payloads():
    global sqlite_snapshot_sha256
    payloads = []
    for root, dirs, files in os.walk(fake_state_dir):
        dirs.sort()
        for fn in sorted(files):
            full = os.path.join(root, fn)
            if os.path.islink(full):
                raise RuntimeError(f"unexpected symlink in fake state: {full}")
            rel = os.path.relpath(full, fake_state_dir).replace(os.sep, "/")
            if not db.VALID_PATH_RE.fullmatch(rel):
                raise ValueError(f"invalid synthetic archive path: {rel}")
            if rel.lower().endswith(db.DATABASE_SUFFIXES):
                raw = db._sqlite_backup_bytes(full)
                if rel == sqlite_rel:
                    sqlite_snapshot_sha256 = hashlib.sha256(raw).hexdigest()
            else:
                with open(full, "rb") as f:
                    raw = f.read()
            payloads.append((rel, raw))
    return payloads

db.collect_payloads = _collect_fake_payloads

pass_bytes = cfg["passphrase"].encode("utf-8")
wrong_bytes = cfg["wrongPassphrase"].encode("utf-8")
archive_path = cfg["archivePath"]
restore_dir = cfg["restoreDir"]

archive_bytes, payload_count = db.build_ocbackup(
    archive_path,
    fmt="l308-aead",
    passphrase=pass_bytes,
    op_vault="synthetic-gate",
    op_item="throwaway-key",
)

with open(archive_path, "rb") as f:
    enc = f.read()

fmt = db.detect_ocbackup_format(enc)
if fmt != "l308-aead":
    raise RuntimeError(f"unexpected format detected: {fmt}")

raw_zip = db.l308_decrypt_bytes(enc, pass_bytes)
inner_zip_sha256 = hashlib.sha256(raw_zip).hexdigest()

restore_result = db.restore_ocbackup(
    archive_path,
    dst_dir=restore_dir,
    passphrase=pass_bytes,
    verify_only=False,
)

# Verify restored SQLite DB opens read-only and returns exact synthetic rows.
restored_db_path = os.path.join(restore_dir, *sqlite_rel.split("/"))
rconn = sqlite3.connect(f"file:{restored_db_path.replace(os.sep, '/')}?mode=ro", uri=True)
try:
    sqlite_rows = [list(row) for row in rconn.execute("SELECT k, v FROM synthetic_state ORDER BY k").fetchall()]
finally:
    rconn.close()

# Negative checks against real restore_ocbackup & l308_decrypt_bytes.
tampered_ct = bytearray(enc)
ct_flip_idx = len(tampered_ct) - 20 if len(tampered_ct) > 48 else len(tampered_ct) - 1
tampered_ct[ct_flip_idx] ^= 0x01
tampered_ct_path = os.path.join(cfg["workDir"], "tampered-ct.ocbackup")
with open(tampered_ct_path, "wb") as f:
    f.write(tampered_ct)

tamper_rejected = False
try:
    db.restore_ocbackup(tampered_ct_path, passphrase=pass_bytes, verify_only=True)
except Exception:
    tamper_rejected = True

tampered_salt = bytearray(enc)
tampered_salt[10] ^= 0x01
tampered_salt_path = os.path.join(cfg["workDir"], "tampered-salt.ocbackup")
with open(tampered_salt_path, "wb") as f:
    f.write(tampered_salt)

salt_tamper_rejected = False
try:
    db.restore_ocbackup(tampered_salt_path, passphrase=pass_bytes, verify_only=True)
except Exception:
    salt_tamper_rejected = True

wrong_key_rejected = False
try:
    db.restore_ocbackup(archive_path, passphrase=wrong_bytes, verify_only=True)
except Exception:
    wrong_key_rejected = True

print(json.dumps({
    "ok": True,
    "archiveBytes": archive_bytes,
    "payloadCount": payload_count,
    "format": fmt,
    "innerZipSha256": inner_zip_sha256,
    "sqliteSnapshotSha256": sqlite_snapshot_sha256,
    "restoreResult": restore_result,
    "sqliteRows": sqlite_rows,
    "tamperRejected": tamper_rejected,
    "saltTamperRejected": salt_tamper_rejected,
    "wrongKeyRejected": wrong_key_rejected,
}))
`;

function sanitizeText(text, secrets = []) {
  let s = String(text || '');
  for (const secret of secrets) {
    if (secret) s = s.split(secret).join('<redacted>');
  }
  return s.trim().slice(0, 300);
}

function collectRestoredFiles(rootDir, relPrefix = '', out = new Map()) {
  for (const name of fs.readdirSync(rootDir).sort()) {
    const full = path.join(rootDir, name);
    const st = fs.lstatSync(full);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    if (st.isDirectory()) {
      collectRestoredFiles(full, rel, out);
    } else if (st.isFile()) {
      const data = fs.readFileSync(full);
      out.set(rel, { size: data.length, sha256: sha256(data) });
    } else {
      throw new Error(`unexpected non-regular entry in restored archive: ${rel}`);
    }
  }
  return out;
}

function buildPythonEnv(workDir) {
  const userBase = process.env.PYTHONUSERBASE
    || (process.env.APPDATA ? path.join(process.env.APPDATA, 'Python') : undefined);
  return safeEnv({
    HOME: workDir,
    USERPROFILE: workDir,
    TEMP: workDir,
    TMP: workDir,
    PYTHONIOENCODING: 'utf-8',
    ...(userBase ? { PYTHONUSERBASE: userBase } : {}),
  });
}

function runPythonHelper(pythonBins, inputJson, cwd, env) {
  let lastMissing = null;
  for (const bin of pythonBins) {
    const r = spawnSync(bin, ['-c', PYTHON_HELPER], {
      cwd,
      env,
      input: inputJson,
      encoding: 'utf8',
      timeout: TOOL_TIMEOUT_MS,
    });
    if (r.error?.code === 'ENOENT') {
      lastMissing = bin;
      continue;
    }
    return { bin, result: r };
  }
  throw Object.assign(new Error(`python binary not installed (${lastMissing || pythonBins.join('/')})`), { missing: true });
}

export async function check({ tmpDir, pythonBin, producerPath } = {}) {
  const t0 = Date.now();
  const kind = 'browsernode';
  const fail = (reason, files = 0) => ({ kind, ok: false, files, msElapsed: Date.now() - t0, reason });
  const skip = (reason) => ({ kind, ok: true, skipped: true, files: 0, msElapsed: Date.now() - t0, reason });

  const producer = producerPath !== undefined
    ? (producerPath && fs.existsSync(producerPath) ? producerPath : undefined)
    : findProducer();
  if (!producer) {
    return skip('producer daily_backup.py not found (set BROWSERNODE_PRODUCER)');
  }

  const baseDir = tmpDir || os.tmpdir();
  let workDir = null;
  const passphrase = crypto.randomBytes(32).toString('hex');
  let wrongPassphrase = crypto.randomBytes(32).toString('hex');
  if (wrongPassphrase === passphrase) wrongPassphrase = `${wrongPassphrase}0`;
  const secrets = [passphrase, wrongPassphrase];

  try {
    fs.mkdirSync(baseDir, { recursive: true });
    workDir = fs.realpathSync(fs.mkdtempSync(path.join(baseDir, 'browsernode-')));

    // 1. Build FAKE BrowserNode state folder with made-up files (never touches real state or keys).
    const fakeStateDir = path.join(workDir, 'fake-state');
    const origFiles = {
      'connector/config.json': Buffer.from(JSON.stringify({ synthetic: true, mode: 'offline-gate' }) + '\n'),
      'browser/config.json': Buffer.from(JSON.stringify({ fixture: 'browsernode-v1', synthetic: true }) + '\n'),
      'browser/profile/openclaw.json': Buffer.from(JSON.stringify({ profile: 'made-up', tabs: 0 }) + '\n'),
      'windows/settings.json': Buffer.from(JSON.stringify({ tray: 'synthetic', theme: 'neutral' }) + '\n'),
      'browser/backups/synthetic/empty.txt': Buffer.alloc(0),
      'browser/backups/synthetic/blob.bin': crypto.randomBytes(70000),
    };
    const expectedHashes = new Map();
    const expectedSizes = new Map();
    for (const [rel, data] of Object.entries(origFiles)) {
      const full = path.join(fakeStateDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, data);
      expectedHashes.set(rel, sha256(data));
      expectedSizes.set(rel, data.length);
    }
    const expectedRows = [
      ['fixture', 'browsernode-synthetic-v1'],
      ['synthetic', 'true'],
    ];

    const archivePath = path.join(workDir, 'OpenClaw-BrowserNode-synthetic.ocbackup');
    const restoreDir = path.join(workDir, 'restored');

    // 2. Run real daily_backup.py producer & restore code paths offline in a bounded Python child.
    const pythonBins = pythonBin !== undefined
      ? [pythonBin]
      : (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']);
    const payload = JSON.stringify({
      producer,
      workDir,
      fakeStateDir,
      archivePath,
      restoreDir,
      passphrase,
      wrongPassphrase,
      sqliteRel: BROWSER_DB_REL,
      expectedRows,
    });

    const { result: py } = runPythonHelper(pythonBins, payload, workDir, buildPythonEnv(workDir));
    if (py.error || py.signal) {
      return fail(`python did not finish: ${py.error?.code || py.signal}`);
    }
    if (py.status !== 0) {
      return fail(`python helper failed (exit ${py.status}): ${sanitizeText(py.stderr || py.stdout, secrets)}`);
    }

    let pyRes;
    try {
      const lastLine = String(py.stdout || '').trim().split(/\r?\n/).pop();
      pyRes = JSON.parse(lastLine);
    } catch {
      return fail(`python helper returned invalid JSON: ${sanitizeText(py.stdout, secrets)}`);
    }
    if (pyRes.skipped) {
      return skip(pyRes.reason || 'python prerequisite missing');
    }
    if (!pyRes.ok) {
      return fail(sanitizeText(pyRes.reason || 'python helper reported failure', secrets));
    }

    // 3. Validate real producer & restore results.
    if (pyRes.format !== 'l308-aead') {
      return fail(`unexpected ocbackup format: ${pyRes.format}`);
    }
    const rr = pyRes.restoreResult || {};
    if (!rr.ok || !rr.archive_verified || !rr.browser_database_checked || rr.quick_check !== 'ok' || rr.dbs_checked < 1) {
      return fail(`restore_ocbackup did not verify cleanly: ${JSON.stringify(rr)}`);
    }
    if (!pyRes.tamperRejected || !pyRes.saltTamperRejected) {
      return fail('tampered .ocbackup was NOT rejected by restore_ocbackup');
    }
    if (!pyRes.wrongKeyRejected) {
      return fail('wrong key was NOT rejected by restore_ocbackup');
    }
    if (JSON.stringify(pyRes.sqliteRows) !== JSON.stringify(expectedRows)) {
      return fail('restored SQLite synthetic rows did not match expected rows');
    }
    if (!pyRes.sqliteSnapshotSha256) {
      return fail('missing SQLite snapshot sha256');
    }

    // 4. Independently decrypt the .ocbackup in Node.js to cross-verify L308ENC1 format & tamper rejection.
    const encBuf = fs.readFileSync(archivePath);
    let nodeZip;
    try {
      nodeZip = decryptL308(encBuf, passphrase);
    } catch (e) {
      return fail(`Node L308ENC1 cross-decrypt failed: ${sanitizeText(e.message, secrets)}`);
    }
    if (nodeZip.length < 4 || nodeZip[0] !== 0x50 || nodeZip[1] !== 0x4b || nodeZip[2] !== 0x03 || nodeZip[3] !== 0x04) {
      return fail('decrypted L308ENC1 payload does not start with ZIP local header');
    }
    if (sha256(nodeZip) !== pyRes.innerZipSha256) {
      return fail('Node L308ENC1 decrypt SHA-256 differs from daily_backup.py decrypt');
    }

    const tamperedCt = Buffer.from(encBuf);
    const ctFlipIdx = tamperedCt.length > 48 ? tamperedCt.length - 20 : tamperedCt.length - 1;
    tamperedCt[ctFlipIdx] ^= 0x01;
    let nodeTamperRejected = false;
    try { decryptL308(tamperedCt, passphrase); } catch { nodeTamperRejected = true; }
    if (!nodeTamperRejected) {
      return fail('tampered ciphertext was NOT rejected by Node L308ENC1 decryptor');
    }

    let nodeWrongKeyRejected = false;
    try { decryptL308(encBuf, wrongPassphrase); } catch { nodeWrongKeyRejected = true; }
    if (!nodeWrongKeyRejected) {
      return fail('wrong key was NOT rejected by Node L308ENC1 decryptor');
    }

    // 5. Verify manifest.json and every extracted file's SHA-256 hash on disk.
    const restoredAll = collectRestoredFiles(restoreDir);
    if (!restoredAll.has('manifest.json')) {
      return fail('restored archive missing manifest.json', restoredAll.size);
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(restoreDir, 'manifest.json'), 'utf8'));
    if (manifest.Format !== 'OpenClawLocalConnectionBackup/v1' || manifest.Encryption !== 'l308-aead') {
      return fail(`unexpected manifest metadata: ${manifest.Format}/${manifest.Encryption}`);
    }

    restoredAll.delete('manifest.json');
    expectedHashes.set(BROWSER_DB_REL, pyRes.sqliteSnapshotSha256);

    const want = [...expectedHashes.keys()].sort();
    const got = [...restoredAll.keys()].sort();
    if (want.join('\n') !== got.join('\n')) {
      return fail(`file list mismatch: expected ${want.join(',')} got ${got.join(',')}`, got.length);
    }

    for (const rel of want) {
      const entry = restoredAll.get(rel);
      if (entry.sha256 !== expectedHashes.get(rel)) {
        return fail(`sha256 mismatch: ${rel}`, got.length);
      }
      if (expectedSizes.has(rel) && entry.size !== expectedSizes.get(rel)) {
        return fail(`byte size mismatch: ${rel}`, got.length);
      }
    }

    const manifestByPath = new Map((manifest.Files || []).map((f) => [f.Path, f]));
    if (manifestByPath.size !== want.length) {
      return fail(`manifest file count mismatch: expected ${want.length} got ${manifestByPath.size}`, got.length);
    }
    for (const rel of want) {
      const m = manifestByPath.get(rel);
      const entry = restoredAll.get(rel);
      if (!m || m.Bytes !== entry.size || String(m.SHA256 || '').toLowerCase() !== entry.sha256) {
        return fail(`manifest entry mismatch for ${rel}`, got.length);
      }
    }

    return {
      kind,
      ok: true,
      files: got.length,
      msElapsed: Date.now() - t0,
      producerMode: 'real-daily-backup',
      tamperRejected: true,
      wrongKeyRejected: true,
    };
  } catch (e) {
    if (e.missing) {
      return skip(e.message);
    }
    return fail(sanitizeText(e?.message ?? e, secrets));
  } finally {
    if (workDir) {
      try { rmTree(workDir); } catch {}
    }
  }
}

await runDirect(import.meta.url, check);
