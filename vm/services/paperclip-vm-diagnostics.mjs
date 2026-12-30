#!/usr/bin/env node
// Read-only VM diagnostics over Tailscale. Authenticated with an existing worker or hub credential
// file. Never prints secrets. GET only.
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 8743;
export const DEFAULT_KEY_FILES = [
  '/run/paperclip-secrets/cloud-worker.key',
  '/etc/paperclip/diagnostics.key',
];

const SECRETISH = /(AGE-SECRET-KEY-|BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+\S+|api[_-]?key\s*[:=]\s*\S+)/gi;

export function redact(text) {
  return String(text ?? '').replace(SECRETISH, '<redacted>').slice(0, 4000);
}

function readKey(files = DEFAULT_KEY_FILES, env = process.env) {
  if (env.PAPERCLIP_DIAGNOSTICS_KEY) return env.PAPERCLIP_DIAGNOSTICS_KEY.trim();
  const named = env.PAPERCLIP_DIAGNOSTICS_KEY_FILE;
  for (const file of [named, ...files].filter(Boolean)) {
    try { const v = readFileSync(file, 'utf8').trim(); if (v) return v; } catch { /* next */ }
  }
  return '';
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function sh(bin, args, timeout = 4000) {
  try {
    return redact(execFileSync(bin, args, { encoding: 'utf8', timeout, maxBuffer: 200_000 }));
  } catch (err) {
    return redact(err?.stdout || err?.message || 'unavailable');
  }
}

function disk() {
  try {
    const out = execFileSync('df', ['-P', '-B1', '/'], { encoding: 'utf8', timeout: 3000 });
    const line = out.trim().split('\n')[1] || '';
    const parts = line.split(/\s+/);
    return { totalBytes: Number(parts[1]) || null, usedBytes: Number(parts[2]) || null, availBytes: Number(parts[3]) || null };
  } catch { return { unavailable: true }; }
}

function dbSize() {
  const candidates = ['/var/lib/postgresql', '/var/lib/paperclip-data'];
  const sizes = {};
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    try { sizes[dir] = Number(execFileSync('du', ['-sb', dir], { encoding: 'utf8', timeout: 5000 }).split('\t')[0]); }
    catch { sizes[dir] = null; }
  }
  return sizes;
}

function recentDurations(ledgerPath = process.env.PAPERCLIP_COST_LEDGER || '/var/lib/paperclip-cost/ledger.jsonl') {
  if (!existsSync(ledgerPath)) return [];
  const rows = [];
  for (const line of readFileSync(ledgerPath, 'utf8').trim().split('\n').slice(-20)) {
    try {
      const r = JSON.parse(line);
      rows.push({ runId: r.runId, durationMs: r.durationMs, outcome: r.outcome, tier: r.tier });
    } catch { /* skip */ }
  }
  return rows;
}

export function collectDiagnostics() {
  const load = os.loadavg();
  return {
    ok: true,
    bootTime: new Date(Date.now() - os.uptime() * 1000).toISOString(),
    uptimeSec: Math.round(os.uptime()),
    cpu: { load1: load[0], load5: load[1], load15: load[2], cores: os.cpus().length },
    mem: { totalBytes: os.totalmem(), freeBytes: os.freemem() },
    disk: disk(),
    dbSize: dbSize(),
    services: {
      paperclip: sh('systemctl', ['is-active', 'paperclip.service']),
      sweeper: sh('systemctl', ['is-active', 'paperclip-sweeper.service']),
      cloudWorker: sh('systemctl', ['is-active', 'paperclip-cloud-worker.service']),
    },
    oom: sh('journalctl', ['-k', '-g', 'oom', '-n', '15', '--no-pager', '-o', 'short-iso']),
    journal: sh('journalctl', ['-u', 'paperclip.service', '-n', '30', '--no-pager', '-o', 'short-iso']),
    recentRuns: recentDurations(),
  };
}

export function authorized(req, key) {
  if (!key) return false;
  const hdr = String(req.headers.authorization || '');
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
  return Boolean(token) && safeEqual(token, key);
}

export function createDiagnosticsServer({ key = readKey(), collect = collectDiagnostics } = {}) {
  return createServer((req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { ok: false, error: 'method_not_allowed' });
    if (req.url === '/health') return send(200, { ok: true, service: 'paperclip-vm-diagnostics' });
    if (!authorized(req, key)) return send(401, { ok: false, error: 'unauthorized' });
    if (req.url === '/diagnostics' || req.url === '/') return send(200, collect());
    return send(404, { ok: false, error: 'not_found' });
  });
}

export function listenHost(env = process.env) {
  if (env.PAPERCLIP_DIAGNOSTICS_HOST) return env.PAPERCLIP_DIAGNOSTICS_HOST;
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal && String(addr.address).startsWith('100.')) return addr.address;
    }
  }
  return '127.0.0.1';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PAPERCLIP_DIAGNOSTICS_PORT) || DEFAULT_PORT;
  const host = listenHost();
  const key = readKey();
  if (!key) {
    console.error('[paperclip-vm-diagnostics] no existing credential file found; refusing to listen');
    process.exit(1);
  }
  createDiagnosticsServer({ key }).listen(port, host, () => {
    console.log(`[paperclip-vm-diagnostics] listening on ${host}:${port}`);
  });
}
