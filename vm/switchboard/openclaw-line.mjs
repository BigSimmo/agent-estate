// One small gateway connection for the everyday answers, with this service's own device and nothing else of OpenClaw's.
// It uses only Node, so there is no other program or package to trust. The device may read and send, never administer.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const SCOPES = Object.freeze(['operator.read', 'operator.write']);
const CLIENT = Object.freeze({ id: 'cli', version: '2026.12.16', platform: 'win32', mode: 'cli' });
const MAX_FRAME = 8 * 1024 * 1024;

export const deviceFile = (local = process.env.LOCALAPPDATA) => join(local ?? '', 'switchboard', 'openclaw-device.json');

export function publicPart(privateKey) {
  const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { id: createHash('sha256').update(raw).digest('hex'), publicKey: raw.toString('base64url') };
}

// The token is bound to this device's key, so neither is any use without the other.
export function readDevice(file = deviceFile()) {
  const { url, privateKey, token } = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^ws:\/\/127\.0\.0\.1:\d{2,5}$/.test(url) || typeof token !== 'string' || !token) throw new Error('Invalid device');
  return { url, token, privateKey: createPrivateKey(privateKey) };
}

export function connectParams({ privateKey, token, bootstrapToken }, { nonce, ts }) {
  if (typeof nonce !== 'string' || !nonce || !Number.isSafeInteger(ts) || ts < 0) throw new Error('Invalid challenge');
  const { id, publicKey } = publicPart(privateKey);
  const signed = ['v2', id, CLIENT.id, CLIENT.mode, 'operator', SCOPES.join(','), ts, token ?? bootstrapToken ?? '', nonce].join('|');
  return {
    minProtocol: 4, maxProtocol: 4, client: CLIENT, role: 'operator', scopes: SCOPES, caps: [], commands: [], permissions: {},
    auth: token ? { token } : { bootstrapToken },
    device: { id, publicKey, signature: sign(null, Buffer.from(signed), privateKey).toString('base64url'), signedAt: ts, nonce },
  };
}

export async function connectGateway(device = readDevice(), { connectTimeoutMs = 15_000, Socket = WebSocket } = {}) {
  const socket = new Socket(device.url);
  const waiting = new Map();
  let ended;
  let sequence = 0;
  const end = error => {
    ended ??= error;
    for (const { reject } of waiting.values()) reject(ended);
    waiting.clear();
    try { socket.close(); } catch {}
  };

  // requestSent and responsePayload tell the caller whether a run may exist, and what the gateway said about it.
  const request = (method, params, { expectFinal = false, timeoutMs = 45_000 } = {}) => new Promise((resolve, reject) => {
    if (ended || socket.readyState !== 1) return reject(Object.assign(new Error('Gateway unavailable'), { requestSent: false }));
    const id = String(++sequence);
    const settle = action => value => { clearTimeout(timer); waiting.delete(id); action(value); };
    const timer = setTimeout(() => settle(reject)(new Error('Gateway timeout')), timeoutMs);
    waiting.set(id, { expectFinal, resolve: settle(resolve), reject: settle(reject) });
    try { socket.send(JSON.stringify({ type: 'req', id, method, params })); }
    catch { settle(reject)(new Error('Gateway unavailable')); }
  });

  const hello = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('Gateway timeout')); end(new Error('Gateway timeout')); }, connectTimeoutMs);
    const settle = action => value => { clearTimeout(timer); action(value); };
    let greeted = false;
    socket.addEventListener('message', ({ data }) => {
      try {
        if (typeof data !== 'string' || data.length > MAX_FRAME) throw new Error('Invalid gateway frame');
        const frame = JSON.parse(data);
        if (frame.type === 'event' && frame.event === 'connect.challenge' && !greeted) {
          greeted = true;
          request('connect', connectParams(device, frame.payload ?? {}), { timeoutMs: connectTimeoutMs }).then(settle(resolve), settle(reject));
        }
        if (frame.type !== 'res') return;
        const pending = waiting.get(frame.id);
        if (!pending) return;
        if (!frame.ok) {
          pending.reject(Object.assign(new Error('Gateway refused'), { code: frame.error?.code, details: frame.error?.details, responsePayload: frame.payload }));
        } else if (!pending.expectFinal || frame.payload?.status !== 'accepted') pending.resolve(frame.payload);
      } catch (error) { settle(reject)(error); end(error); }
    });
    for (const name of ['close', 'error']) {
      socket.addEventListener(name, () => { const error = new Error('Gateway closed'); settle(reject)(error); end(error); });
    }
  }).catch(error => { end(error); throw error; });

  // A device that was given more than it needs is refused rather than used.
  if (hello?.type !== 'hello-ok' || hello.auth?.role !== 'operator' || [...hello.auth.scopes ?? []].some(scope => !SCOPES.includes(scope))) {
    const error = new Error('Unexpected gateway access');
    end(error);
    throw error;
  }
  return { hello, request, async stop() { end(new Error('Gateway closed')); } };
}
