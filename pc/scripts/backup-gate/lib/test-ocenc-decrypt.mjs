import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { decryptOcenc, dearmor } from './ocenc-decrypt.mjs';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 3072 });
const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });

function frame(h, data) { const j = Buffer.from(JSON.stringify(h)); const l = Buffer.alloc(4); l.writeUInt32BE(j.length); return Buffer.concat([l, j, data || Buffer.alloc(0)]); }
function encrypt(files, armor) {
  const parts = [Buffer.from('OCBK1\n'), frame({ p: 'd', t: 'd' })];
  for (const [p, d] of Object.entries(files)) parts.push(frame({ p, t: 'f', s: d.length }, d));
  parts.push(Buffer.alloc(4));
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const wrapped = crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(zlib.gzipSync(Buffer.concat(parts))), c.final()]);
  const wl = Buffer.alloc(2); wl.writeUInt16BE(wrapped.length);
  const env = Buffer.concat([Buffer.from('OCENC1'), wl, wrapped, iv, ct, c.getAuthTag()]);
  return armor ? `-----BEGIN OPENCLAW BACKUP v1-----\n${env.toString('base64').replace(/(.{76})/g, '$1\n')}\n-----END OPENCLAW BACKUP v1-----\n` : env;
}
const files = { 'a/b.txt': Buffer.from('hello'), 'bin': crypto.randomBytes(300), 'empty': Buffer.alloc(0) };

for (const armor of [true, false]) {
  test(`round-trips (${armor ? 'armored' : 'binary'})`, () => {
    const m = decryptOcenc(encrypt(files, armor), priv);
    assert.deepEqual([...m.keys()].sort(), Object.keys(files).sort());
    for (const k of Object.keys(files)) assert.ok(m.get(k).equals(files[k]));
  });
}
test('tampered ciphertext is rejected', () => {
  const b = Buffer.from(dearmor(encrypt(files, true)));
  b[b.length - 40] ^= 1;
  assert.throws(() => decryptOcenc(b, priv));
});
test('wrong key is rejected', () => {
  assert.throws(() => decryptOcenc(encrypt(files, false), other.privateKey.export({ type: 'pkcs8', format: 'pem' })));
});
test('garbage is rejected', () => assert.throws(() => decryptOcenc(Buffer.from('nope'), priv), /OCENC1/));
