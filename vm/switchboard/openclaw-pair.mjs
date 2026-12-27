// Pairs this service's own OpenClaw device, once, from a one-time code. Run by the service script's Pair.
// The code comes from the gateway's owner ("openclaw qr --limited --setup-code-only") and lasts ten minutes.
// The gateway may hold the device until its owner approves it. This keeps the same key and asks again until then.
// The gateway then knows a device that may read and send only, and that can be removed without touching any other.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { SCOPES, connectGateway, publicPart } from './openclaw-line.mjs';

export const RELAY = 'ws://127.0.0.1:18889';
const UNCONFIRMED = 'Could not confirm which program holds the line to OpenClaw';
// The new login gets its own time, so a late approval still has time to be proved. The cloud may need three tries of it.
const PROVE_MS = 120_000;
const DROPPED = ['Gateway closed', 'Gateway timeout', 'Gateway unavailable'];
const KNOWN = ['Already paired', 'Invalid code', 'Not paired', 'Unexpected arguments', 'Unexpected gateway access', 'Gateway refused', 'Invalid challenge', 'Not approved in time', UNCONFIRMED, ...DROPPED];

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

// Reads "netstat -ano -p TCP": is the far end of every line this program has to the relay held by that one process?
export function heldBy(text, pid, { self = process.pid, relay = new URL(RELAY).host } = {}) {
  const rows = text.split(/\r?\n/).map(line => line.trim().split(/\s+/)).filter(([type]) => type === 'TCP')
    .map(row => ({ local: row[1], remote: row[2], pid: Number(row.at(-1)) }));
  const mine = rows.filter(row => row.remote === relay && row.pid === self);
  return pid > 0 && mine.length > 0 && mine.every(({ local }) => rows.some(row => row.local === relay && row.remote === local && row.pid === pid));
}

const netstat = () => execFileSync('C:\\Windows\\System32\\netstat.exe', ['-ano', '-p', 'TCP'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });

// The PC's relay is a plain local port, which any program can take once the relay lets go of it. So each line is checked
// while it is open, just before anything is sent on it. If the check fails or can't be made, nothing is sent and that is final.
const connectRelay = (pid, lines) => async (device, options) => {
  let refused = false;
  class Socket extends WebSocket {
    send(data) {
      let held = false;
      try { held = heldBy(lines(), pid, { relay: new URL(device.url).host }); } catch {}
      if (!held) { refused = true; throw new Error(UNCONFIRMED); }
      super.send(data);
    }
  }
  try { return await connectGateway(device, { ...options, Socket }); }
  catch (error) { throw refused ? new Error(UNCONFIRMED) : error; }
};

// relayPid is the process that the service script checked. A caller with its own way to trust the far end gives connect instead.
export async function pair(code, file, { url = RELAY, relayPid, lines = netstat, connect = connectRelay(relayPid, lines), tell = () => {}, waitMs = 240_000, everyMs = 3_000 } = {}) {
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
  let known = false; // The gateway may hold this device, so its owner could still approve it.
  const expire = () => {
    known ||= tried;
    throw new Error('Not approved in time');
  };
  try {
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
        known = true;
        await sleep(Math.min(everyMs, left));
      }
    }
    const expired = !(Date.now() < end);
    await first.stop();
    if (expired) expire();
    const { deviceToken: token, scopes } = first.hello?.auth ?? {};
    if (typeof token !== 'string' || !token || !Array.isArray(scopes) || SCOPES.some(scope => !scopes.includes(scope))) throw new Error('Not paired');
    // Prove the new login works by itself before it is kept.
    await (await connect({ url, privateKey, token }, { connectTimeoutMs: 15_000, deadline: Date.now() + PROVE_MS })).stop();
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ id, url, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), token }), { flag: 'wx', mode: 0o600 });
    return id;
  } catch (error) {
    if (known) tell(`If device ${id} is approved later, remove it`);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    // The service script names the process it checked. Without one there is nothing to check a line against.
    if (process.argv.length !== 4 || !/^[1-9]\d{0,9}$/.test(process.argv[3])) throw new Error('Unexpected arguments');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 8192) throw new Error('Invalid code');
      chunks.push(chunk);
    }
    const code = Buffer.concat(chunks).toString('utf8');
    process.stdout.write(`${await pair(code, process.argv[2], { relayPid: Number(process.argv[3]), tell: text => process.stdout.write(`${text}\n`) })}\n`);
  } catch (error) {
    process.stdout.write(`Not paired: ${reason(error)}\n`);
    process.exitCode = 1;
  }
}
