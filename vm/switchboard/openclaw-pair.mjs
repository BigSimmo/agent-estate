// Pairs this service's own OpenClaw device, once, from a one-time code. Run by the service script's Pair.
// The code comes from the gateway's owner ("openclaw qr --limited --setup-code-only") and lasts ten minutes.
// The gateway then knows a device that may read and send only, and that can be removed without touching any other.
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCOPES, connectGateway, publicPart } from './openclaw-line.mjs';

export const RELAY = 'ws://127.0.0.1:18889';

export async function pair(code, file, { url = RELAY, connect = connectGateway } = {}) {
  if (existsSync(file)) throw new Error('Already paired');
  const { bootstrapToken } = JSON.parse(Buffer.from(String(code).trim(), 'base64url').toString('utf8'));
  if (typeof bootstrapToken !== 'string' || !/^[\w-]{20,200}$/.test(bootstrapToken)) throw new Error('Invalid code');
  const { privateKey } = generateKeyPairSync('ed25519');
  const first = await connect({ url, privateKey, bootstrapToken });
  const { deviceToken: token, scopes } = first.hello.auth;
  await first.stop();
  if (typeof token !== 'string' || !token || SCOPES.some(scope => !scopes.includes(scope))) throw new Error('Not paired');
  // Prove the new login works by itself before it is kept.
  await (await connect({ url, privateKey, token })).stop();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ id: publicPart(privateKey).id, url, privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), token }), { flag: 'wx', mode: 0o600 });
  return publicPart(privateKey).id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Unexpected arguments');
    let code = '';
    for await (const chunk of process.stdin) code += chunk;
    process.stdout.write(`${await pair(code, process.argv[2])}\n`);
  } catch (error) {
    // The gateway's own reason code only. Never the code, the key or the token.
    process.stderr.write(`Not paired: ${error?.details?.code ?? error?.message ?? 'unknown'}\n`);
    process.exitCode = 1;
  }
}
