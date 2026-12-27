// Pairs this service's own OpenClaw device, once, from a one-time code. Run by the service script's Pair.
// The code comes from the gateway's owner ("openclaw qr --limited --setup-code-only") and lasts ten minutes.
// The gateway may hold the device until its owner approves it. This keeps the same key and asks again until then.
// The gateway then knows a device that may read and send only, and that can be removed without touching any other.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SCOPES, connectGateway, publicPart } from './openclaw-line.mjs';

export const RELAY = 'ws://127.0.0.1:18889';
const DROPPED = ['Gateway closed', 'Gateway timeout', 'Gateway unavailable'];
const KNOWN = ['Already paired', 'Invalid code', 'Not paired', 'Unexpected arguments', 'Unexpected gateway access', 'Gateway refused', 'Invalid challenge', 'Not approved in time', ...DROPPED];

const CODES = [
  'PAIRING_REQUIRED', 'PAIRING_REJECTED', 'PAIRING_EXPIRED', 'AUTH_BOOTSTRAP_TOKEN_INVALID', 'AUTH_RATE_LIMITED', 'AUTH_REQUIRED', 'AUTH_UNAUTHORIZED',
  'AUTH_SCOPE_MISMATCH', 'AUTH_TOKEN_MISMATCH', 'AUTH_TOKEN_MISSING', 'AUTH_DEVICE_TOKEN_MISMATCH', 'DEVICE_IDENTITY_REQUIRED', 'DEVICE_AUTH_INVALID',
  'DEVICE_AUTH_SIGNATURE_EXPIRED', 'DEVICE_AUTH_SIGNATURE_INVALID', 'CLIENT_VERSION_MISMATCH', 'PROTOCOL_MISMATCH', 'OPERATOR_ACCESS_DENIED',
];

// Only one of the fixed codes or texts above. Anything else could quote what it was given.
export function reason(error) {
  const code = error?.details?.code;
  if (CODES.includes(code)) return code;
  return KNOWN.includes(error?.message) ? error.message : 'unexpected error';
}

export async function pair(code, file, { url = RELAY, connect = connectGateway, tell = () => {}, waitMs = 240_000, everyMs = 3_000 } = {}) {
  if (existsSync(file)) throw new Error('Already paired');
  let bootstrapToken;
  // Node's own message would quote the code.
  try { ({ bootstrapToken } = JSON.parse(Buffer.from(String(code).trim(), 'base64url').toString('utf8'))); } catch { throw new Error('Invalid code'); }
  if (typeof bootstrapToken !== 'string' || !/^[\w-]{20,200}$/.test(bootstrapToken)) throw new Error('Invalid code');
  const { privateKey } = generateKeyPairSync('ed25519');
  const { id } = publicPart(privateKey);
  const end = Date.now() + waitMs;
  let first;
  let waiting = false;
  let tried = false;
  const expire = () => {
    if (tried) tell(`If device ${id} is approved later, remove it`);
    throw new Error('Not approved in time');
  };
  while (!first) {
    const budget = end - Date.now();
    if (!(budget > 0)) expire();
    const clamped = budget < 15_000;
    const connectTimeoutMs = clamped ? budget : 15_000;
    tried = true;
    try { first = await connect({ url, privateKey, bootstrapToken }, { connectTimeoutMs, deadline: end }); } catch (error) {
      // Only a wait for approval is worth another try, or a line that dropped during one. Any other refusal is final.
      const held = error?.details?.code === 'PAIRING_REQUIRED';
      const transport = !error?.code && !error?.details && DROPPED.includes(error?.message);
      if (!error?.code && !error?.details && error?.message === 'Gateway timeout' && (clamped || !(Date.now() < end))) expire();
      if (!held && !(waiting && transport)) throw error;
      const left = end - Date.now();
      if (!(left > 0)) expire();
      if (!waiting) tell(`Waiting for approval of device ${id}`);
      waiting = true;
      await sleep(Math.min(everyMs, left));
    }
  }
  const expired = !(Date.now() < end);
  await first.stop();
  if (expired) expire();
  const { deviceToken: token, scopes } = first.hello?.auth ?? {};
  if (typeof token !== 'string' || !token || !Array.isArray(scopes) || SCOPES.some(scope => !scopes.includes(scope))) throw new Error('Not paired');
  // Prove the new login works by itself before it is kept.
  await (await connect({ url, privateKey, token })).stop();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id, url, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), token }), { flag: 'wx', mode: 0o600 });
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Unexpected arguments');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 8192) throw new Error('Invalid code');
      chunks.push(chunk);
    }
    const code = Buffer.concat(chunks).toString('utf8');
    process.stdout.write(`${await pair(code, process.argv[2], { tell: text => process.stdout.write(`${text}\n`) })}\n`);
  } catch (error) {
    process.stdout.write(`Not paired: ${reason(error)}\n`);
    process.exitCode = 1;
  }
}
