// OpenClaw Cloud's text-only answer from the always-on server, straight over TLS and with this line's own paired device.
// The PC's relay does the same sign-in to the hosting page before it opens the gateway. Here it is done directly.
//   node cloud-openclaw.mjs         one question on stdin, one answer on stdout
//   node cloud-openclaw.mjs pair    a one-time code on stdin, once
// SIGTERM cancels. The run's ids are on disk before it can start, so the next question first proves that it ended.
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createPrivateKey } from 'node:crypto';
import { answerOpenClaw, runHold } from './openclaw-answer.mjs';
import { connectGateway } from './openclaw-line.mjs';
import { pair, reason } from './openclaw-pair.mjs';

const MAX_BYTES = 4096;
// The page often takes over 12 seconds. The Paperclip worker allows it 25 too. The limit covers both of its steps together.
const PAGE_TIMEOUT_MS = 25_000;
const DROPPED = ['Gateway closed', 'Gateway timeout', 'Gateway unavailable'];
const CLOUD_KNOWN = ['Unsafe secret file', 'Invalid gateway host', 'Gateway page refused', 'Invalid message'];

// Only fixed reason codes or texts. Anything else could quote a token, URL, or gateway frame.
export function pairReason(error) {
  const text = reason(error);
  return text !== 'unexpected error' ? text : CLOUD_KNOWN.includes(error?.message) ? error.message : 'unexpected error';
}

// Refuses a secret that another user could read.
export function readSecret(file) {
  const info = statSync(file);
  if (!info.isFile() || info.size > 65_536 || info.mode & 0o077) throw new Error('Unsafe secret file');
  return readFileSync(file, 'utf8').trim();
}

export function gatewayOrigin(env) {
  const host = String(env.OPENCLAW_UPSTREAM_HOST ||
    JSON.parse(readFileSync(env.OPENCLAW_CLOUD_CONFIG || '/etc/paperclip/openclaw-cloud.json', 'utf8')).upstream_host).trim().toLowerCase();
  if (host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]*[a-z]$/.test(host)) throw new Error('Invalid gateway host');
  return `https://${host}`;
}

// The hosting page swaps the token for a cookie, then asks once to go on without its own AI keys.
async function pageCookie(origin, token, get, timeoutMs) {
  const jar = new Map();
  const keep = response => {
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=;\s]+)=([^;]*)/.exec(line) ?? [];
      if (name) jar.set(name, value);
    }
    return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  };
  const options = { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) };
  let first;
  try {
    first = await get(`${origin}/?token=${encodeURIComponent(token)}`, options);
  } catch (error) {
    if (options.signal.aborted || error?.name === 'TimeoutError') throw new Error('Gateway timeout');
    throw new Error('Gateway unavailable');
  }
  const cookie = keep(first);
  await first.body?.cancel().catch(() => {});
  if (![200, 302, 303].includes(first.status) || !cookie) throw new Error('Gateway page refused');
  if (options.signal.aborted) throw new Error('Gateway timeout');
  try {
    const second = await get(`${origin}/confirm-no-model-keys`, {
      ...options, method: 'POST', headers: { Cookie: cookie, Origin: origin }, body: new URLSearchParams({ next: '/' }),
    });
    await second.body?.cancel();
    return keep(second);
  } catch { return cookie; } // The page may not ask. The gateway itself still decides.
}

// The page's cookie, kept in a private folder in memory until the line stops, because getting one can take 12 seconds.
export function cookieStore(folder) {
  const file = folder && join(folder, 'page-cookie.json');
  return {
    read(origin) {
      try { const kept = JSON.parse(readSecret(file)); return kept.origin === origin ? kept.cookie : undefined; } catch { return undefined; }
    },
    save(origin, cookie) {
      if (file) try { writeFileSync(`${file}.new`, JSON.stringify({ origin, cookie }), { mode: 0o600 }); renameSync(`${file}.new`, file); } catch {}
    },
  };
}

export function openGateway({ origin, token, get = fetch, store = cookieStore() }) {
  let cookie = store.read(origin);
  let fresh = false;
  const sign = async (timeoutMs = PAGE_TIMEOUT_MS) => {
    cookie = await pageCookie(origin, token, get, timeoutMs);
    fresh = true;
    store.save(origin, cookie);
  };
  return async (device, options = {}) => {
    const remaining = cap => {
      const ms = Math.min(cap, (options.deadline ?? Infinity) - Date.now());
      if (!(ms > 0)) throw new Error('Gateway timeout');
      return ms;
    };
    if (!cookie) await sign(remaining(PAGE_TIMEOUT_MS));
    const connect = () => {
      const Cookie = cookie;
      class Socket extends WebSocket {
        constructor(url) { super(url, { headers: { Cookie, Origin: origin } }); }
      }
      return connectGateway(device, { ...options, Socket, connectTimeoutMs: remaining(options.connectTimeoutMs ?? 15_000) });
    };
    try { return await connect(); }
    catch (error) {
      // The gateway's own refusal stands. Otherwise a kept cookie may have run out, so get a new one and try once more.
      // Nothing has been asked yet, and a one-time code is never sent twice.
      if (fresh || error.code || error.details || device.bootstrapToken) {
        if (!error.code && !error.details && DROPPED.includes(error?.message)) { cookie = undefined; fresh = false; }
        throw error;
      }
      await sign(remaining(PAGE_TIMEOUT_MS));
      return connect();
    }
  };
}

export function readCloudDevice(file, origin) {
  const { url, privateKey, token } = JSON.parse(readSecret(file));
  if (url !== origin.replace(/^http/, 'ws') || typeof token !== 'string' || !token) throw new Error('Invalid device');
  return { url, token, privateKey: createPrivateKey(privateKey) };
}

async function readInput() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > MAX_BYTES) throw new Error('Invalid message');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

async function main(mode, env = process.env) {
  const origin = gatewayOrigin(env);
  const open = openGateway({
    origin,
    token: readSecret(env.OPENCLAW_CLOUD_TOKEN_FILE || '/run/paperclip-secrets/openclaw-cloud.token'),
    store: mode === 'pair' ? cookieStore() : cookieStore(env.SWITCHBOARD_RUN),
  });
  const file = join(env.SWITCHBOARD_STATE, 'openclaw-device.json');
  if (mode === 'pair') {
    // Both sign-ins share one page cookie. The second only proves the new login, so it may be tried again.
    const connect = async (device, options) => {
      for (let left = device.token ? 3 : 1; ; left--) {
        try { return await open(device, options); }
        catch (error) { if (left < 2 || error.code || error.details || !DROPPED.includes(error?.message)) throw error; }
      }
    };
    return process.stdout.write(`${await pair(await readInput(), file, { url: origin.replace(/^http/, 'ws'), connect, tell: text => process.stderr.write(`${text}\n`) })}\n`);
  }

  const controller = new AbortController();
  process.once('SIGTERM', () => {
    controller.abort();
    if (!process.stdin.readableEnded) process.stdin.destroy();
  });
  const question = await readInput();
  const connect = () => open(readCloudDevice(file, origin));
  const hold = runHold(env.SWITCHBOARD_STATE);
  if (!await hold.release(connect)) throw new Error('An earlier run may still be active');
  let held = false;
  let uncertain = false;
  try {
    const answer = await answerOpenClaw(question, connect, {
      signal: controller.signal,
      onDispatch: run => { if (run) { hold.save(run); held = true; } },
      onUnconfirmed: () => { uncertain = true; },
    });
    controller.signal.throwIfAborted();
    process.stdout.write(`${JSON.stringify(answer)}\n`);
  } finally {
    // Every certain ending clears the record. If that fails, the next question asks the gateway instead.
    if (held && !uncertain) try { hold.clear(); } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  if (process.argv.length > 3 || (mode !== undefined && mode !== 'pair')) process.exitCode = 1;
  else await main(mode).catch(error => {
    // Pairing says why, by fixed reason code or text only. Never the code, a key, a token or a message.
    if (mode === 'pair') process.stderr.write(`Not paired: ${pairReason(error)}\n`);
    process.exitCode = [75, 77].includes(error?.exitCode) ? error.exitCode : 1;
  });
}
