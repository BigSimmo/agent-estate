import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { normalizePem } from './pem.mjs';
import { decryptOcenc } from './ocenc-decrypt.mjs';

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const match = /^(-----BEGIN [A-Z ]+-----)([\s\S]*?)(-----END [A-Z ]+-----)\s*$/.exec(pem);
const body = match[2].replace(/\s+/g, '');
const flatSpaces = `${match[1]} ${body} ${match[3]}`;
const flatNone = `${match[1]}${body}${match[3]}`;
const flatSpacedBody = `${match[1]} ${body.match(/.{1,50}/g).join(' ')} ${match[3]}`;

for (const [name, flat] of [['spaces', flatSpaces], ['no spaces', flatNone], ['spaces inside the body', flatSpacedBody], ['literal \\n', pem.trim().replace(/\n/g, '\\n')]]) {
  test(`one-line PEM (${name}) is re-wrapped at 64 and equals the original`, () => {
    assert.ok(!flat.includes('\n'));
    const out = normalizePem(flat);
    assert.equal(out, pem.replace(/\r/g, ''));
    for (const l of out.trim().split('\n').slice(1, -1)) assert.ok(l.length <= 64);
    crypto.createPrivateKey(out); // parses
  });
}
test('already-good PEM, CRLF PEM, non-PEM and non-strings are handled', () => {
  assert.equal(normalizePem(pem), pem);
  assert.equal(normalizePem(pem.replace(/\n/g, '\r\n')), pem);
  assert.equal(normalizePem('AGE-SECRET-KEY-1ABC'), 'AGE-SECRET-KEY-1ABC');
  assert.equal(normalizePem(undefined), undefined);
  const enc = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: X,Y\n\nQUJD\n-----END RSA PRIVATE KEY-----\n';
  assert.equal(normalizePem(enc), enc);
});

function frame(h, data) { const j = Buffer.from(JSON.stringify(h)); const l = Buffer.alloc(4); l.writeUInt32BE(j.length); return Buffer.concat([l, j, data || Buffer.alloc(0)]); }
function encrypt(files) {
  const parts = [Buffer.from('OCBK1\n')];
  for (const [p, d] of Object.entries(files)) parts.push(frame({ p, t: 'f', s: d.length }, d));
  parts.push(Buffer.alloc(4));
  const key = crypto.randomBytes(32), iv = crypto.randomBytes(12);
  const wrapped = crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, key);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(zlib.gzipSync(Buffer.concat(parts))), c.final()]);
  const wl = Buffer.alloc(2); wl.writeUInt16BE(wrapped.length);
  return Buffer.concat([Buffer.from('OCENC1'), wl, wrapped, iv, ct, c.getAuthTag()]);
}
for (const [name, flat] of [['spaces', flatSpaces], ['no spaces', flatNone]]) {
  test(`OCENC1 archive decrypts with a one-line key (${name})`, () => {
    const m = decryptOcenc(encrypt({ 'a.txt': Buffer.from('synthetic') }), flat);
    assert.equal(m.get('a.txt').toString(), 'synthetic');
  });
}
