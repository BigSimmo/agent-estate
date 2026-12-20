import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDrill } from '../real-drill.mjs';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const payload = Buffer.from('synthetic restore payload split into multiple chunks');
const sha = (data) => crypto.createHash('sha256').update(data).digest();
const fingerprint = sha(publicKey.export({ type: 'spki', format: 'der' }));
const wrap = (key) => crypto.publicEncrypt({ key: publicKey, oaepHash: 'sha256' }, key);
const u32 = (number) => Buffer.from(number.toString(16).padStart(8, '0'), 'hex');

function lanefFixture() {
  const key = crypto.randomBytes(32), prefix = crypto.randomBytes(8), chunk = 17;
  const header = Buffer.from(JSON.stringify({
    format: 'lanef-backup-v1', cipher: 'AES-256-GCM chunked', chunk,
    nonce_prefix: prefix.toString('hex'), wrapped_key: wrap(key).toString('base64'),
    pub_sha256_der: fingerprint.toString('hex'), plaintext_sha256: sha(payload).toString('hex'), plaintext_bytes: payload.length,
  }));
  const frames = [];
  for (let offset = 0; offset < payload.length; offset += chunk) {
    const counter = u32(offset / chunk);
    const nonce = Buffer.concat([prefix, counter]);
    const final = offset + chunk >= payload.length ? 1 : 0;
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.concat([Buffer.from('lanef-v1|'), counter, Buffer.from([final])]));
    const encrypted = Buffer.concat([cipher.update(payload.subarray(offset, offset + chunk)), cipher.final(), cipher.getAuthTag()]);
    frames.push(Buffer.concat([u32(encrypted.length), encrypted]));
  }
  const bytes = Buffer.concat([u32(header.length), header, ...frames]);
  return { bytes, tamperAt: bytes.length - 1, truncated: bytes.subarray(0, -frames.at(-1).length) };
}

function tarMember(name, data) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write(data.length.toString(8).padStart(11, '0'), 124);
  header.fill(32, 148, 156);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}

function hermesFixture() {
  const aes = crypto.randomBytes(32), mac = crypto.randomBytes(32), iv = crypto.randomBytes(16);
  const aesWrapped = wrap(aes), macWrapped = wrap(mac);
  const manifest = Buffer.from([
    'format: HERMES-BACKUP-V1', `pubkey-sha256: ${fingerprint.toString('hex')}`,
    `payload-bytes: ${payload.length}`, `payload-sha256: ${sha(payload).toString('hex')}`, '',
  ].join('\n'));
  const cipher = crypto.createCipheriv('aes-256-cbc', aes, iv);
  const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
  const tag = crypto.createHmac('sha256', mac)
    .update(Buffer.concat([Buffer.from('HBE1\x01'), fingerprint, u32(manifest.length), manifest, aesWrapped, macWrapped, iv, encrypted]))
    .digest();
  const entries = Object.entries({
    'manifest.txt': manifest, 'aes.key.oaep': aesWrapped, 'hmac.key.oaep': macWrapped, iv, 'ciphertext.hmac': tag,
  }).map(([name, data]) => tarMember(name, data));
  const ciphertextHeader = entries.reduce((length, entry) => length + entry.length, 0);
  const bytes = Buffer.concat([...entries, tarMember('ciphertext.bin', encrypted), Buffer.alloc(1024)]);
  return { bytes, tamperAt: ciphertextHeader + 512, truncated: bytes.subarray(0, ciphertextHeader + 512) };
}

for (const [name, fixture] of [['Hermes W5', hermesFixture], ['OpenClaw W5', lanefFixture]]) {
  test(`${name} restores a synthetic payload and rejects tampering and truncation`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w5-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'fixture.enc');
    const { bytes, tamperAt, truncated } = fixture();
    let restored;
    async function apply(input) {
      restored = undefined;
      fs.writeFileSync(file, input);
      const report = await runDrill({
        locations: { ocenc: dir }, apply: true, keyProvider: async () => pem,
        rm: (scratch) => {
          try {
            const output = path.join(scratch, 'f0');
            if (fs.existsSync(output)) restored = fs.readFileSync(output);
          } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
          }
        },
      });
      return report.kinds.find(({ kind }) => kind === 'ocenc');
    }

    const good = await apply(bytes);
    assert.equal(good.ok, true);
    assert.equal(good.files, 1);
    assert.deepEqual(restored, payload);
    const tampered = Buffer.from(bytes);
    tampered[tamperAt] ^= 1;
    for (const bad of [tampered, truncated]) {
      const result = await apply(bad);
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'decrypt failed');
    }
  });
}
