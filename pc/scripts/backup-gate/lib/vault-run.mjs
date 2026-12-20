// Runs ONE command with vault items injected as environment variables, through the PC's agentvault MCP server.
// The local hub is used when its health check passes; otherwise the launcher is started over stdio.
// NO DOUBLE RUN: the route is chosen once, before the command is sent. After that, any error or timeout is a failure
// and is never retried on the other route, because the first command may still be running.
// Errors are generic: server text could name a vault item, so it is never passed on.
import http from 'node:http';
import { spawn } from 'node:child_process';

export const MAX_RUN_SEC = 600; // agentvault's own cap per call
const REPLY_MARGIN_MS = 60000;  // vault lookups happen inside the call, before the command's own timer starts
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'monthly-restore-drill', version: '1.0' } };
const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

export async function hubAlive(healthUrl) {
  try { return (await fetch(healthUrl, { signal: AbortSignal.timeout(10000) })).ok; } catch { return false; }
}

// node:http, not fetch: fetch gives up after 300 s without response headers, which is shorter than a slow drill.
function postRpc(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('error', () => finish(new Error('vault hub error')));
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(new Error(`vault hub HTTP ${res.statusCode}`));
        try { finish(null, JSON.parse(Buffer.concat(parts).toString('utf8'))); } catch { finish(new Error('vault hub sent an unreadable reply')); }
      });
    });
    const timer = setTimeout(() => { finish(new Error('vault timeout')); req.destroy(); }, timeoutMs);
    const finish = (err, value) => { clearTimeout(timer); if (err) reject(err); else resolve(value); };
    req.on('error', () => finish(new Error('vault hub error')));
    req.end(data);
  });
}

export async function viaHub(vault, args, timeoutMs) {
  await postRpc(vault.hubUrl, rpc(1, 'initialize', INIT), 60000);
  return postRpc(vault.hubUrl, rpc(2, 'tools/call', { name: 'run', arguments: args }), timeoutMs);
}

export function viaStdio(vault, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vault.launcher], { env: { ...process.env, ...vault.launcherEnv }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let buf = '', settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      child.kill();
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('vault timeout')), timeoutMs);
    const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
    child.stdin.on('error', () => finish(new Error('vault launcher error')));
    child.on('error', () => finish(new Error('vault launcher error')));
    child.on('close', () => finish(new Error('vault launcher stopped early')));
    child.stdout.setEncoding('utf8').on('data', (d) => {
      buf += d;
      for (let nl; (nl = buf.indexOf('\n')) !== -1;) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send(rpc(2, 'tools/call', { name: 'run', arguments: args })); }
        else if (msg?.id === 2) finish(null, msg);
      }
    });
    send(rpc(1, 'initialize', INIT));
  });
}

// Resolves to the command's exit code. Throws a generic Error if the call was refused, failed or timed out.
export async function vaultRun(vault, { command, env, timeoutSec = MAX_RUN_SEC }, routes = { hubAlive, viaHub, viaStdio }) {
  const args = { shell: 'powershell', command, env, timeout_sec: Math.min(timeoutSec, MAX_RUN_SEC) };
  const useHub = vault.hubUrl && vault.hubHealthUrl && await routes.hubAlive(vault.hubHealthUrl);
  const reply = await (useHub ? routes.viaHub : routes.viaStdio)(vault, args, args.timeout_sec * 1000 + REPLY_MARGIN_MS);
  const text = reply?.result?.content?.find((c) => c?.type === 'text')?.text;
  if (reply?.error || reply?.result?.isError || !text) throw new Error('vault refused the call');
  let r; try { r = JSON.parse(text); } catch { throw new Error('vault sent an unreadable reply'); }
  if (r.timed_out) throw new Error('timeout');
  if (!Number.isInteger(r.exit_code)) throw new Error('vault sent an unreadable reply');
  return r.exit_code;
}
