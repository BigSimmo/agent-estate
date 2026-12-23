// JOSA-1123: loaded first in the rebuilt setup's start probe by check.mjs, so a setup that needs the network fails.
// Node 24's permission model limits files, child processes and workers but not networking, so the network calls
// are replaced here. Each one fails with ERR_ACCESS_DENIED, the same code the permission model uses for files.
// Listening on a port still works, and so does looking up an IP address or localhost, because Node's listen()
// looks up its host. Connecting anywhere, the setup's own port included, is refused: a probe can't tell its own
// server from someone else's. This guards against a setup that quietly needs the network, not one built to evade it.
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import http2 from 'node:http2';
import { syncBuiltinESMExports } from 'node:module';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

const denied = what => {
  const error = new Error(`network access is not allowed in the portable rebuild check (${what})`);
  error.code = 'ERR_ACCESS_DENIED';
  return error;
};
const refuse = what => function refused() { throw denied(what); };
const block = (target, names, label) => {
  for (const name of names) {
    if (typeof target?.[name] !== 'function') continue;
    Object.defineProperty(target, name, { value: refuse(`${label}.${name}`), writable: false, configurable: false });
  }
};

block(net.Socket.prototype, ['connect'], 'net.Socket');
block(net, ['connect', 'createConnection'], 'net');
block(tls, ['connect'], 'tls');
block(http, ['request', 'get'], 'http');
block(https, ['request', 'get'], 'https');
block(http2, ['connect'], 'http2');
block(dgram, ['createSocket'], 'dgram');
block(dgram.Socket.prototype, ['bind', 'connect', 'send'], 'dgram.Socket');

// listen() looks up its host, so an IP address or localhost still resolves. Every other name is refused.
const local = host => typeof host === 'string' && (net.isIP(host) !== 0 || host.toLowerCase() === 'localhost');
const lookupOnly = (target, label) => {
  const real = target.lookup;
  Object.defineProperty(target, 'lookup', {
    value: function lookup(host, ...rest) {
      if (!local(host)) throw denied(`${label}.lookup ${String(host)}`);
      return real.call(this, host, ...rest);
    },
    writable: false, configurable: false,
  });
};
const RESOLVE = ['lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname',
  'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'];
lookupOnly(dns, 'dns');
lookupOnly(dns.promises, 'dns.promises');
block(dns, RESOLVE, 'dns');
block(dns.promises, RESOLVE, 'dns.promises');
block(dns.Resolver.prototype, RESOLVE, 'dns.Resolver');
block(dns.promises.Resolver.prototype, RESOLVE, 'dns.promises.Resolver');
for (const name of ['fetch', 'WebSocket', 'EventSource']) {
  if (!(name in globalThis)) continue;
  const value = name === 'fetch' ? async () => { throw denied('fetch'); } : refuse(name);
  Object.defineProperty(globalThis, name, { value, writable: false, configurable: false });
}
// Named ESM imports (import { lookup } from 'node:dns') keep the original functions unless they are synced.
syncBuiltinESMExports();
