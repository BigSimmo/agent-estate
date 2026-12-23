// JOSA-1123: loaded first in the rebuilt setup's start probe by check.mjs, so a setup that needs the network fails.
// Node 24's permission model limits files, child processes and workers but not networking, so the network calls
// are replaced here. Each one fails with ERR_ACCESS_DENIED, the same code the permission model uses for files.
import dgram from 'node:dgram';
import dns from 'node:dns';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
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
const DNS = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx',
  'resolveNs', 'resolveSrv', 'resolveTxt', 'reverse'];
block(dns, DNS, 'dns');
block(dns.promises, DNS, 'dns.promises');
// A Resolver asks a DNS server directly, so its own methods are blocked too.
block(dns.Resolver?.prototype, DNS, 'dns.Resolver');
block(dns.promises.Resolver?.prototype, DNS, 'dns.promises.Resolver');
for (const name of ['fetch', 'WebSocket', 'EventSource']) {
  if (!(name in globalThis)) continue;
  const value = name === 'fetch' ? async () => { throw denied('fetch'); } : refuse(name);
  Object.defineProperty(globalThis, name, { value, writable: false, configurable: false });
}
// Named ES imports (import { lookup } from 'node:dns') keep the original functions until this runs.
syncBuiltinESMExports();
