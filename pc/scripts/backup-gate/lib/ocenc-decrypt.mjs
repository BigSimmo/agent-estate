// Decryptor for OCENC1 envelopes produced by openclaw-backup.mjs (OCBK1 -> gzip -> AES-256-GCM, RSA-OAEP-SHA256 key wrap).
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { normalizePem } from './pem.mjs';

const BEGIN = '-----BEGIN OPENCLAW BACKUP v1-----';
const END = '-----END OPENCLAW BACKUP v1-----';

export function dearmor(input) {
  const s = Buffer.isBuffer(input) ? input.toString('latin1') : String(input);
  if (!s.trimStart().startsWith(BEGIN)) return Buffer.isBuffer(input) ? input : Buffer.from(input, 'latin1');
  return Buffer.from(s.replace(BEGIN, '').replace(END, '').replace(/\s+/g, ''), 'base64');
}

export function decryptOcenc(input, privateKeyPem) {
  const b = dearmor(input);
  if (b.subarray(0, 6).toString() !== 'OCENC1') throw new Error('not an OCENC1 envelope');
  const wl = b.readUInt16BE(6);
  const wrapped = b.subarray(8, 8 + wl);
  const iv = b.subarray(8 + wl, 20 + wl);
  const ct = b.subarray(20 + wl, b.length - 16);
  const tag = b.subarray(b.length - 16);
  const key = crypto.privateDecrypt({ key: normalizePem(privateKeyPem), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, wrapped);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  const gz = Buffer.concat([d.update(ct), d.final()]); // final() throws if the auth tag does not verify
  return parseOcbk1(zlib.gunzipSync(gz));
}

function parseOcbk1(buf) {
  if (buf.subarray(0, 6).toString() !== 'OCBK1\n') throw new Error('not an OCBK1 archive');
  const files = new Map();
  let o = 6;
  for (;;) {
    const hl = buf.readUInt32BE(o); o += 4;
    if (hl === 0) break;
    const h = JSON.parse(buf.subarray(o, o + hl).toString()); o += hl;
    if (h.t !== 'f') continue;
    if (o + h.s > buf.length) throw new Error('truncated archive');
    files.set(h.p, Buffer.from(buf.subarray(o, o + h.s))); o += h.s;
  }
  return files;
}
