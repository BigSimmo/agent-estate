// A made-up OpenClaw gateway for the tests: real WebSocket frames on this machine only, with scripted replies.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer } from 'node:http';

const frame = text => {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, body]);
};

// refuse(params) may return { error } to turn a connection away, as a real gateway does before a device is approved.
// answer(method, params, socket) returns { payload } or { error, payload }, or undefined to stay silent.
export async function startGateway(answer, { auth = params => ({ role: params.role, scopes: params.scopes }), ts = Date.now(), port = 0, refuse = () => undefined } = {}) {
  const connects = [];
  const upgrades = [];
  const sockets = new Set();
  const server = createServer().on('upgrade', (request, socket) => {
    sockets.add(socket);
    upgrades.push(request.headers);
    socket.on('close', () => sockets.delete(socket)).on('error', () => {});
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const nonce = randomBytes(8).toString('hex');
    const send = value => socket.write(frame(JSON.stringify(value)));
    send({ type: 'event', event: 'connect.challenge', payload: { nonce, ts } });
    let buffer = Buffer.alloc(0);
    socket.on('data', async chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 6) {
        let size = buffer[1] & 127;
        let at = 2;
        if (size === 126) { size = buffer.readUInt16BE(2); at = 4; }
        if (buffer.length < at + 4 + size) return;
        const mask = buffer.subarray(at, at + 4);
        const body = Buffer.from(buffer.subarray(at + 4, at + 4 + size)).map((byte, index) => byte ^ mask[index % 4]);
        const code = buffer[0] & 15;
        buffer = buffer.subarray(at + 4 + size);
        if (code === 8) return socket.end();
        if (code !== 1) continue;
        const { id, method, params } = JSON.parse(body);
        let reply;
        if (method === 'connect') {
          connects.push(params);
          const { device, client, role, scopes, auth: given } = params;
          const signed = ['v2', device.id, client.id, client.mode, role, scopes.join(','), ts, given.token ?? given.bootstrapToken ?? '', nonce].join('|');
          const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(device.publicKey, 'base64url')]), format: 'der', type: 'spki' });
          reply = verify(null, Buffer.from(signed), key, Buffer.from(device.signature, 'base64url'))
            ? refuse(params) ?? { payload: { type: 'hello-ok', auth: auth(params) } } : { error: { code: 'INVALID_REQUEST' } };
        } else reply = await answer(method, params, socket);
        for (const { payload, error } of [reply ?? []].flat()) send({ type: 'res', id, ok: !error, payload, error });
      }
    });
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}`, connects, upgrades,
    peers: () => [...sockets].map(socket => socket.remotePort),
    close() { for (const socket of sockets) socket.destroy(); server.close(); },
  };
}
