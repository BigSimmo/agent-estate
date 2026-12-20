import crypto from 'node:crypto';
import fs from 'node:fs';
import { normalizePem } from './pem.mjs';

const BLOCK = 1024 * 1024;
const HEADER_LIMIT = 64 * 1024;
const HERMES_MAGIC = Buffer.from('manifest.txt\0');
const LANEF_MAGIC = Buffer.from('{"format":');
const HERMES_MEMBERS = ['manifest.txt', 'aes.key.oaep', 'hmac.key.oaep', 'iv', 'ciphertext.hmac', 'ciphertext.bin'];

function requireValid(valid) {
  if (!valid) throw new Error('invalid W5 envelope');
}

function uint32(n) {
  const field = Buffer.alloc(4);
  field.writeUInt32BE(n);
  return field;
}

function unwrap(key, wrapped) {
  return crypto.privateDecrypt({ key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, wrapped);
}

function* blocks(read, offset, size) {
  for (let end = offset + size; offset < end; offset += BLOCK) {
    yield read(offset, Math.min(BLOCK, end - offset));
  }
}

function restoreLanef(read, size, key, fingerprint, write) {
  const headerSize = read(0, 4).readUInt32BE();
  requireValid(headerSize > 0 && headerSize <= HEADER_LIMIT);
  const header = JSON.parse(read(4, headerSize).toString('utf8'));
  const { format, cipher, chunk, plaintext_bytes: length, plaintext_sha256: digest } = header;
  requireValid(format === 'lanef-backup-v1' && cipher === 'AES-256-GCM chunked');
  requireValid(header.pub_sha256_der === fingerprint.toString('hex') && /^[0-9a-f]{16}$/.test(header.nonce_prefix));
  requireValid(Number.isSafeInteger(length) && length > 0 && length < size);
  requireValid(Number.isInteger(chunk) && chunk > 0 && chunk <= 0xffffffff - 16);
  const aes = unwrap(key, Buffer.from(header.wrapped_key, 'base64'));
  const prefix = Buffer.from(header.nonce_prefix, 'hex');

  let offset = 4 + headerSize;
  for (let index = 0, remaining = length; remaining > 0; index++) {
    const bytes = Math.min(chunk, remaining);
    requireValid(read(offset, 4).readUInt32BE() === bytes + 16);
    const counter = uint32(index);
    const decipher = crypto.createDecipheriv('aes-256-gcm', aes, Buffer.concat([prefix, counter]));
    decipher.setAAD(Buffer.concat([Buffer.from('lanef-v1|'), counter, Buffer.from([Number(bytes === remaining)])]));
    offset += 4;
    decipher.setAuthTag(read(offset + bytes, 16));
    for (const block of blocks(read, offset, bytes)) write(decipher.update(block));
    write(decipher.final());
    offset += bytes + 16;
    remaining -= bytes;
  }
  requireValid(offset === size);
  return { length, digest };
}

// Only read the format's fixed regular members. Never extract paths from the outer tar.
function hermesMembers(read, size) {
  const members = new Map();
  for (let offset = 0; offset + 512 <= size;) {
    const header = read(offset, 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('ascii').split('\0', 1)[0];
    const octal = (start, end) => {
      const text = header.subarray(start, end).toString('ascii').replaceAll('\0', '').trim();
      requireValid(/^[0-7]+$/.test(text));
      return Number.parseInt(text, 8);
    };
    const checksum = header.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0);
    requireValid(checksum === octal(148, 156));
    const bytes = octal(124, 136);
    const start = offset + 512;
    offset = start + Math.ceil(bytes / 512) * 512;
    requireValid(offset <= size);
    if (!HERMES_MEMBERS.includes(name)) continue;
    requireValid(!members.has(name) && (header[156] === 0 || header[156] === 48));
    members.set(name, { start, bytes });
  }
  requireValid(members.size === HERMES_MEMBERS.length);
  return members;
}

function restoreHermes(read, size, key, fingerprint, write) {
  const members = hermesMembers(read, size);
  const small = (name) => {
    const { start, bytes } = members.get(name);
    requireValid(bytes <= HEADER_LIMIT);
    return read(start, bytes);
  };
  const manifest = small('manifest.txt');
  const fields = new Map(manifest.toString('utf8').split(/\r?\n/).map((line) => {
    const separator = line.indexOf(': ');
    return [line.slice(0, separator), line.slice(separator + 2)];
  }));
  requireValid(fields.get('format') === 'HERMES-BACKUP-V1');
  requireValid(fields.get('pubkey-sha256')?.toLowerCase() === fingerprint.toString('hex'));
  const aesWrapped = small('aes.key.oaep'), macWrapped = small('hmac.key.oaep');
  const iv = small('iv'), tag = small('ciphertext.hmac');
  requireValid(iv.length === 16 && tag.length === 32);
  const { start, bytes } = members.get('ciphertext.bin');
  const signedHeader = Buffer.concat([Buffer.from('HBE1\x01'), fingerprint, uint32(manifest.length), manifest, aesWrapped, macWrapped, iv]);
  const macKey = unwrap(key, macWrapped);
  const mac = crypto.createHmac('sha256', macKey).update(signedHeader);
  for (const block of blocks(read, start, bytes)) mac.update(block);
  requireValid(crypto.timingSafeEqual(mac.digest(), tag));

  const decipher = crypto.createDecipheriv('aes-256-cbc', unwrap(key, aesWrapped), iv);
  // Recheck the ciphertext as it is read for decryption, in case the file changed between passes.
  const restoreMac = crypto.createHmac('sha256', macKey).update(signedHeader);
  for (const block of blocks(read, start, bytes)) {
    restoreMac.update(block);
    write(decipher.update(block));
  }
  requireValid(crypto.timingSafeEqual(restoreMac.digest(), tag));
  write(decipher.final());
  return { length: Number(fields.get('payload-bytes')), digest: fields.get('payload-sha256')?.toLowerCase() };
}

// The caller owns and wipes the drill scratch directory, including any partial payload on failure.
// W5 authenticates one opaque payload per envelope. Return one restored file, or zero for OCENC fallback.
export function restoreW5Envelope(file, output, privateKeyPem) {
  const input = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(input).size;
    const read = (offset, bytes) => {
      requireValid(offset + bytes <= size);
      const data = Buffer.alloc(bytes);
      for (let n = 0; n < bytes;) {
        const count = fs.readSync(input, data, n, bytes - n, offset + n);
        requireValid(count > 0);
        n += count;
      }
      return data;
    };
    const prefix = read(0, Math.min(size, 16));
    const format = prefix.subarray(0, HERMES_MAGIC.length).equals(HERMES_MAGIC) ? restoreHermes
      : prefix.subarray(4, 4 + LANEF_MAGIC.length).equals(LANEF_MAGIC) ? restoreLanef : null;
    if (!format) return 0;

    const key = crypto.createPrivateKey(normalizePem(privateKeyPem));
    const publicDer = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
    const fingerprint = crypto.createHash('sha256').update(publicDer).digest();
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const out = fs.openSync(output, 'wx', 0o600);
    try {
      const { length, digest } = format(read, size, key, fingerprint, (data) => {
        hash.update(data);
        for (let n = 0; n < data.length;) {
          const count = fs.writeSync(out, data, n, data.length - n);
          requireValid(count > 0);
          n += count;
        }
        bytes += data.length;
      });
      requireValid(bytes > 0 && bytes === length && hash.digest('hex') === digest);
      return 1;
    } finally {
      fs.closeSync(out);
    }
  } finally {
    fs.closeSync(input);
  }
}
