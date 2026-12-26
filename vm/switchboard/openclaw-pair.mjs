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
  while (!first) {
    try { first = await connect({ url, privateKey, bootstrapToken }); } catch (error) {
      const code = error?.details?.code;
      // Only a wait for approval is worth another try, or a dropped line during one. Any other refusal is final.
      if (code ? code !== 'PAIRING_REQUIRED' : !waiting) throw error;
      if (!waiting) tell(`Waiting for approval of device ${id}`);
      waiting = true;
      if (Date.now() + everyMs > end) throw new Error(`device ${id} was not approved in time. If it is approved later, remove it`);
      await sleep(everyMs);
    }
  }
  const { deviceToken: token, scopes } = first.hello.auth;
  await first.stop();
  if (typeof token !== 'string' || !token || SCOPES.some(scope => !scopes.includes(scope))) throw new Error('Not paired');
  // Prove the new login works by itself before it is kept.
  await (await connect({ url, privateKey, token })).stop();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id, url, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), token }), { flag: 'wx', mode: 0o600 });
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Unexpected arguments');
    let code = '';
    for await (const chunk of process.stdin) code += chunk;
    process.stdout.write(`${await pair(code, process.argv[2], { tell: text => process.stdout.write(`${text}\n`) })}\n`);
  } catch (error) {
    // The gateway's own reason code only. Never the code, the key or the token.
    process.stdout.write(`Not paired: ${error?.details?.code ?? error?.message ?? 'unknown'}\n`);
    process.exitCode = 1;
  }
}
