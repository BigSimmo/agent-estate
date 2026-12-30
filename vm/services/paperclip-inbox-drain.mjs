#!/usr/bin/env node
// Cloud path for draining the Edge Hub inbox without Josh's PC. Uses the existing hub token file.
// If the hub's inboxDrainCompletedAt is fresh, this is a no-op. Otherwise POST /api/inbox/flush.
// Never prints the token. Dry-run is the default.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const HUB = 'https://edge.joshsimpson.me';
export const STALE_MS = 30 * 60_000;

export function readHubToken(env = process.env) {
  if (env.EDGE_HUB_TOKEN) return env.EDGE_HUB_TOKEN.trim();
  const file = env.EDGE_HUB_TOKEN_FILE || '/etc/paperclip/edge-hub.token';
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

export async function drainInbox({
  apply = false,
  nowMs = Date.now(),
  hub = process.env.EDGE_HUB_URL || HUB,
  token = readHubToken(),
  fetchImpl = fetch,
} = {}) {
  const out = { ok: false, apply, stale: false, flushed: false };
  if (!token) { out.reason = 'hub_token_unset'; return out; }
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  try {
    const health = await fetchImpl(`${hub.replace(/\/$/, '')}/health`, { headers, signal: AbortSignal.timeout(15_000) });
    const body = await health.json().catch(() => ({}));
    const at = Date.parse(body.inboxDrainCompletedAt || '');
    out.inboxDrainCompletedAt = Number.isFinite(at) ? new Date(at).toISOString() : null;
    out.stale = !Number.isFinite(at) || nowMs - at > STALE_MS;
    if (!out.stale) { out.ok = true; out.reason = 'fresh'; return out; }
    if (!apply) { out.ok = true; out.reason = 'dry_run'; return out; }
    const flush = await fetchImpl(`${hub.replace(/\/$/, '')}/api/inbox/flush`, {
      method: 'POST', headers, body: '{}', signal: AbortSignal.timeout(30_000),
    });
    out.flushed = flush.ok;
    out.ok = flush.ok;
    if (!flush.ok) out.reason = `HTTP ${flush.status}`;
    return out;
  } catch (err) {
    out.reason = err?.name || 'request_failed';
    return out;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = await drainInbox({ apply: process.argv.includes('--apply') });
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
