import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const MCP_PKG = 'C:\\Users\\joshs\\.paperclip\\runtime\\node_modules\\@paperclipai\\mcp-server\\dist\\index.js';
const TRANSPORT_PKG = 'C:\\Users\\joshs\\.paperclip\\runtime\\node_modules\\@modelcontextprotocol\\sdk\\dist\\esm\\server\\streamableHttp.js';

function loadUserEnv(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return '';
  try {
    const out = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', name], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = out.match(new RegExp(`^\\s*${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'im'));
    return m ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function hydratePaperclipEnv(envKey = 'PAPERCLIP_KEY_HERMES_LOCAL') {
  for (const key of ['PAPERCLIP_API_URL', 'PAPERCLIP_COMPANY_ID', envKey]) {
    if (!process.env[key]) {
      const val = loadUserEnv(key);
      if (val) process.env[key] = val;
    }
  }
  if (!process.env.PAPERCLIP_API_KEY && process.env[envKey]) {
    process.env.PAPERCLIP_API_KEY = process.env[envKey];
  }
}

function parseArgs(argv) {
  let port = Number(process.env.PAPERCLIP_MCP_HTTP_PORT || 3101);
  let smokeTest = false;
  let idleReapMinutes = 15;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && i + 1 < argv.length) port = Number(argv[++i]);
    else if (argv[i] === '--idle-reap-min' && i + 1 < argv.length) idleReapMinutes = Number(argv[++i]);
    else if (argv[i] === '--smoke-test') smokeTest = true;
  }
  return { port, smokeTest, idleReapMinutes };
}

// Provision a dedicated random client token in a user-only file. Client and server read the
// same file. Never expose the upstream agent credential to MCP clients.
export function readClientToken(file) {
  if (!file) throw new Error('Configure PAPERCLIP_MCP_HTTP_TOKEN_FILE');
  const token = readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token) || token === process.env.PAPERCLIP_API_KEY) {
    throw new Error('Expected a dedicated random base64url client token');
  }
  return token;
}

export function authorizeLocalRequest(req, port, token) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  const { host, origin, authorization } = req.headers;
  if (!hosts.includes(host) || (origin !== undefined && origin !== `http://${host}`)) return 403;
  if (req.method === 'GET' && req.url === '/health') return 200;
  const expected = Buffer.from(`Bearer ${token}`);
  const supplied = Buffer.from(authorization ?? '');
  if (!token || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return 401;

  // The transport can read raw headers as well as Node's normalized header map.
  const agentHeader = 'x-paperclip-agent-id';
  delete req.headers[agentHeader];
  for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
    if (req.rawHeaders[i].toLowerCase() === agentHeader) req.rawHeaders.splice(i, 2);
  }
  return 200;
}

async function main() {
  const { port, smokeTest, idleReapMinutes } = parseArgs(process.argv.slice(2));
  if (!existsSync(MCP_PKG) || !existsSync(TRANSPORT_PKG)) {
    throw new Error('Missing @paperclipai/mcp-server or @modelcontextprotocol/sdk runtime');
  }
  hydratePaperclipEnv();
  const token = readClientToken(process.env.PAPERCLIP_MCP_HTTP_TOKEN_FILE);

  const { createPaperclipMcpServer } = await import(pathToFileURL(MCP_PKG).href);
  const { StreamableHTTPServerTransport } = await import(pathToFileURL(TRANSPORT_PKG).href);

  const sessions = new Map(); // sid -> { server, transport, lastSeen }
  const startedAt = Date.now();
  const reapTtlMs = Math.max(60_000, idleReapMinutes * 60_000);

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of sessions.entries()) {
      if (now - entry.lastSeen > reapTtlMs) {
        entry.transport?.close?.().catch?.(() => {});
        sessions.delete(sid);
      }
    }
  }, 60_000);
  reaper.unref?.();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const localPort = req.socket.localPort;
      const status = authorizeLocalRequest(req, localPort, token);
      if (status !== 200) {
        req.resume();
        res.writeHead(status);
        res.end();
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          service: 'paperclip-mcp-http',
          uptime_s: Math.round((Date.now() - startedAt) / 1000),
          active_sessions: sessions.size,
        }));
        return;
      }
      if (url.pathname !== '/mcp') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }

      const sid = req.headers['mcp-session-id'];
      let entry = sid ? sessions.get(String(sid)) : null;
      if (entry) {
        entry.lastSeen = Date.now();
        await entry.transport.handleRequest(req, res);
        return;
      }
      if (req.method === 'POST') {
        const transport = new StreamableHTTPServerTransport({
          enableDnsRebindingProtection: true,
          allowedHosts: [`127.0.0.1:${localPort}`, `localhost:${localPort}`],
          allowedOrigins: [`http://127.0.0.1:${localPort}`, `http://localhost:${localPort}`],
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSid) => {
            sessions.set(newSid, { server, transport, lastSeen: Date.now() });
          },
        });
        const { server } = createPaperclipMcpServer();
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        await server.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing valid mcp-session-id' }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err?.message || 'Internal Server Error' }));
      }
    }
  });

  const listenPort = smokeTest ? 0 : port;
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(listenPort, '127.0.0.1', resolve);
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;

  if (smokeTest) {
    const r = await fetch(`http://127.0.0.1:${actualPort}/health`);
    const body = await r.json();
    clearInterval(reaper);
    await new Promise((resolve) => httpServer.close(resolve));
    console.log(JSON.stringify({ ok: r.status === 200 && body.ok === true, port: actualPort, health: body }));
    process.exit(r.status === 200 ? 0 : 2);
  }

  console.log(JSON.stringify({ ok: true, listening: `http://127.0.0.1:${actualPort}/mcp` }));
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.on(sig, () => {
      clearInterval(reaper);
      httpServer.close(() => process.exit(0));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err?.message || String(err) }));
  process.exit(1);
});
