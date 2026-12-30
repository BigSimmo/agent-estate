import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import {
  HUB_AGENT_ID,
  parseSha256Sidecar,
  reportHub,
  verifyBackups,
} from './paperclip-backup-verify.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT = new URL('./paperclip-backup-verify.mjs', import.meta.url).pathname;

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'backup-verify-test-'));
}

function writeArtifact(dir, name, content, { ageHours = 1, sidecar = 'valid', sidecarName = name } = {}) {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  writeFileSync(filePath, buf);
  const mtime = new Date(Date.now() - ageHours * 3600_000);
  utimesSync(filePath, mtime, mtime);
  const digest = sha256Hex(buf);
  if (sidecar === 'valid') {
    writeFileSync(`${filePath}.sha256`, `${digest}  ${sidecarName}\n`);
  } else if (sidecar === 'mismatch') {
    writeFileSync(`${filePath}.sha256`, `${'0'.repeat(64)}  ${sidecarName}\n`);
  } else if (sidecar === 'corrupt') {
    writeFileSync(`${filePath}.sha256`, 'not-a-valid-sidecar\n');
  }
  return { filePath, digest };
}

test('parseSha256Sidecar handles standard, binary-star, and bare formats', () => {
  const h = 'a'.repeat(64);
  assert.deepEqual(parseSha256Sidecar(`${h}  paperclip.tar.gz.age\n`), { hash: h, filename: 'paperclip.tar.gz.age' });
  assert.deepEqual(parseSha256Sidecar(`${h} *paperclip.tar.gz.age\n`), { hash: h, filename: 'paperclip.tar.gz.age' });
  assert.deepEqual(parseSha256Sidecar(`${h.toUpperCase()}\n`), { hash: h, filename: null });
  assert.equal(parseSha256Sidecar('bad'), null);
});

test('verifies fresh + valid artifacts across R2, Drive, and PC mirror', async () => {
  const tmp = makeTempDir();
  try {
    const r2Dir = path.join(tmp, 'r2');
    const driveDir = path.join(tmp, 'drive');
    const pcDir = path.join(tmp, 'pc');
    writeArtifact(r2Dir, 'paperclip-cloud-20261230-030000.tar.gz.age', 'age-payload-r2', { ageHours: 2 });
    writeArtifact(driveDir, 'paperclip-cloud-20261230-030000.tar.gz.age', 'age-payload-drive', { ageHours: 3 });
    writeArtifact(pcDir, 'paperclip-cloud-20261230-030000.tar.gz.age', 'age-payload-pc', { ageHours: 4 });
    // Older broken file must be ignored in favour of newest artifact.
    writeArtifact(r2Dir, 'paperclip-cloud-20261228-030000.tar.gz.age', '', { ageHours: 50, sidecar: 'none' });

    const report = await verifyBackups({
      targets: [
        { name: 'r2', dir: r2Dir, required: true },
        { name: 'drive', dir: driveDir, required: true },
        { name: 'pc_mirror', dir: pcDir, required: true },
      ],
    });
    assert.equal(report.ok, true);
    assert.deepEqual(report.targets.map((t) => t.status), ['ok', 'ok', 'ok']);
    assert.ok(report.targets.every((t) => t.hashMatch === true && t.sidecarPresent === true));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('classifies stale, missing_sidecar, hash_mismatch, too_small, and missing targets', async () => {
  const tmp = makeTempDir();
  try {
    const staleDir = path.join(tmp, 'stale');
    const noSidecarDir = path.join(tmp, 'nosidecar');
    const badHashDir = path.join(tmp, 'badhash');
    const wrongNameDir = path.join(tmp, 'wrongname');
    const emptyDir = path.join(tmp, 'emptyfile');
    const smallDir = path.join(tmp, 'smallfile');
    const missingDir = path.join(tmp, 'does-not-exist');

    writeArtifact(staleDir, 'a.tar.gz.age', 'payload', { ageHours: 27 });
    writeArtifact(noSidecarDir, 'b.tar.gz.age', 'payload', { ageHours: 1, sidecar: 'none' });
    writeArtifact(badHashDir, 'c.tar.gz.age', 'payload', { ageHours: 1, sidecar: 'mismatch' });
    writeArtifact(wrongNameDir, 'd.tar.gz.age', 'payload', { ageHours: 1, sidecar: 'valid', sidecarName: 'other.tar.gz.age' });
    writeArtifact(emptyDir, 'e.tar.gz.age', '', { ageHours: 1 });
    writeArtifact(smallDir, 'f.tar.gz.age', 'tiny', { ageHours: 1 });

    const report = await verifyBackups({
      targets: [
        { name: 'stale', dir: staleDir, required: true },
        { name: 'no_sidecar', dir: noSidecarDir, required: true },
        { name: 'bad_hash', dir: badHashDir, required: true },
        { name: 'wrong_name', dir: wrongNameDir, required: true },
        { name: 'empty', dir: emptyDir, required: true },
        { name: 'small', dir: smallDir, required: true, minBytes: 100 },
        { name: 'missing', dir: missingDir, required: true },
      ],
    });
    assert.equal(report.ok, false);
    const byName = Object.fromEntries(report.targets.map((t) => [t.name, t.status]));
    assert.deepEqual(byName, {
      stale: 'stale',
      no_sidecar: 'missing_sidecar',
      bad_hash: 'hash_mismatch',
      wrong_name: 'hash_mismatch',
      empty: 'too_small',
      small: 'too_small',
      missing: 'missing',
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('supports JSON manifest and optional target without failing overall result', async () => {
  const tmp = makeTempDir();
  try {
    const r2Dir = path.join(tmp, 'r2');
    const { digest } = writeArtifact(r2Dir, 'snap.age', 'manifest-payload', { ageHours: 1 });
    const manifestPath = path.join(tmp, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({
      targets: [
        {
          name: 'r2',
          required: true,
          artifacts: [{
            name: 'snap.age',
            sizeBytes: 16,
            mtimeMs: Date.now() - 3600_000,
            sha256: digest,
            sidecarText: `${digest}  snap.age\n`,
          }],
        },
        { name: 'pc_mirror', dir: path.join(tmp, 'absent'), required: false },
      ],
    }));

    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, '--manifest', manifestPath]);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.targets[0].status, 'ok');
    assert.equal(parsed.targets[1].status, 'missing');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('hashes local file instead of trusting manifest sha256 when path is supplied', async () => {
  const tmp = makeTempDir();
  try {
    const r2Dir = path.join(tmp, 'r2');
    const claimedDigest = sha256Hex(Buffer.from('original-payload'));
    const { filePath } = writeArtifact(r2Dir, 'snap.age', 'tampered-payload', { ageHours: 1, sidecar: 'none' });
    writeFileSync(`${filePath}.sha256`, `${claimedDigest}  snap.age\n`);

    const report = await verifyBackups({
      targets: [
        {
          name: 'tampered_with_path',
          required: true,
          artifacts: [{
            name: 'snap.age',
            path: filePath,
            sizeBytes: 16,
            mtimeMs: Date.now() - 3600_000,
            sha256: claimedDigest,
          }],
        },
        {
          name: 'missing_with_path',
          required: true,
          artifacts: [{
            name: 'absent.age',
            path: path.join(r2Dir, 'absent.age'),
            sizeBytes: 16,
            mtimeMs: Date.now() - 3600_000,
            sha256: claimedDigest,
            sidecarText: `${claimedDigest}  absent.age\n`,
          }],
        },
      ],
    });
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.targets.map((t) => ({ name: t.name, status: t.status, hashMatch: t.hashMatch })),
      [
        { name: 'tampered_with_path', status: 'hash_mismatch', hashMatch: false },
        { name: 'missing_with_path', status: 'hash_mismatch', hashMatch: false },
      ],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('reports to Edge Hub /api/checkin via CLI and exits 1 on failure without leaking key', async () => {
  const tmp = makeTempDir();
  const canaryKey = 'hub_canary_secret_value_99887766';
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const driveDir = path.join(tmp, 'drive');
    writeArtifact(driveDir, 'old.age', 'x', { ageHours: 30 });
    const manifestPath = path.join(tmp, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify({ targets: [{ name: 'drive', dir: driveDir, required: true }] }));

    let exitCode = 0;
    let stdout = '';
    try {
      const r = await execFileAsync(process.execPath, [SCRIPT, '--manifest', manifestPath, '--report-hub'], {
        env: {
          ...process.env,
          EDGE_HUB_CHECKIN_URL: `http://127.0.0.1:${port}/api/checkin`,
          EDGE_HUB_CHECKIN_KEY: canaryKey,
        },
      });
      stdout = r.stdout;
    } catch (err) {
      exitCode = err.code;
      stdout = err.stdout;
    }
    assert.equal(exitCode, 1);
    assert.ok(!stdout.includes(canaryKey));
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.hubCheckin.sent, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].url, '/api/checkin');
    assert.equal(received[0].auth, `Bearer ${canaryKey}`);
    assert.equal(received[0].body.agent, HUB_AGENT_ID);
    assert.equal(received[0].body.kind, 'service');
    assert.equal(received[0].body.status, 'fail');
    assert.ok(received[0].body.note.length <= 200);
    assert.ok(!received[0].body.note.includes(canaryKey));
    assert.match(received[0].body.note, /drive=stale/);

    // Verify redirect: 'error' passed to fetch
    let seenInit = null;
    await reportHub(parsed, {
      env: { EDGE_HUB_CHECKIN_URL: 'http://127.0.0.1:9/api/checkin', EDGE_HUB_CHECKIN_KEY: canaryKey },
      fetchFn: async (_url, init) => { seenInit = init; return { ok: true, status: 200, body: { cancel: async () => {} } }; },
    });
    assert.equal(seenInit.redirect, 'error');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});
