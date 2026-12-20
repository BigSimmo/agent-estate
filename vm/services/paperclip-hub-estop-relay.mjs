#!/usr/bin/env node
// Pull relay: mirrors the cloud hub's global emergency stop onto this VM's ESTOP marker.
// Run by paperclip-hub-estop-relay.timer every 60 s. The hub endpoint is public and read-only; no credentials are sent.
//  - Hub stopped (or its state is corrupt): write the local marker with by="hub-relay" (writeEstop never weakens a stop).
//  - Hub clear: remove ONLY a marker whose `by` is exactly "hub-relay" (renamed aside, evidence kept).
//  - Anything unclear (network error, non-200, bad JSON, missing fields, unreadable marker): change nothing, exit 0.
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { estopFile, readEstop, writeEstop } from './paperclip-ops-common.mjs';

export const DEFAULT_HUB_ESTOP_URL = 'https://edge.joshsimpson.me/api/estop';
export const RELAY_BY = 'hub-relay';
const ALLOWED_HOSTS = new Set(['edge.joshsimpson.me', 'hub.joshsimpson.me']);
const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

/** Returns the URL when it is https and on an allowed host; otherwise null. Env PAPERCLIP_HUB_ESTOP_ALLOW_HOST adds one host. */
export function checkHubUrl(raw, env = process.env) {
  let url;
  try { url = new URL(String(raw)); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const extra = String(env?.PAPERCLIP_HUB_ESTOP_ALLOW_HOST || '').trim().toLowerCase();
  if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase()) && !(extra && url.hostname.toLowerCase() === extra)) return null;
  return url;
}

export function sanitiseReason(value, max = 150) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/** Reads the local marker. { exists, by, active } where by is null when absent, unreadable or unparsable. */
export function readMarker(file = estopFile()) {
  if (!existsSync(file)) return { exists: false, by: null, active: false };
  let by = null;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8').trim());
    if (j && typeof j === 'object' && typeof j.by === 'string') by = j.by;
  } catch { /* unreadable or unparsable: by stays null, so it is never cleared */ }
  return { exists: true, by, active: readEstop(file).active };
}

/**
 * Pure decision. hub = parsed JSON body (or null when the fetch failed); marker = readMarker() result.
 * Returns { action: 'stop'|'clear'|'none', reason, ... }.
 */
export function decideRelay({ hub, marker, nowMs = Date.now() }) {
  if (!hub || typeof hub !== 'object') return { action: 'none', reason: 'hub_state_unavailable' };
  const stopped = hub.stopped === true || hub.corrupt === true;
  const clear = hub.stopped === false && hub.corrupt === false;
  if (!stopped && !clear) return { action: 'none', reason: 'hub_fields_missing' };
  if (stopped) {
    // Never overwrite a stop set by anyone else (writeEstop would relabel its `by`), or one already mirrored and active.
    if (marker?.exists && marker.by !== RELAY_BY) return { action: 'none', reason: 'local_stop_present' };
    if (marker?.exists && marker.active) return { action: 'none', reason: 'already_mirrored' };
    const text = sanitiseReason(hub.reason) || (hub.corrupt === true ? 'hub state corrupt' : 'stopped');
    const expMs = hub.effective_expiry ? Date.parse(String(hub.effective_expiry)) : NaN;
    const expiresAt = Number.isFinite(expMs) && expMs > nowMs ? new Date(expMs).toISOString() : null;
    return { action: 'stop', reason: `hub-estop: ${text}`.slice(0, 200), expiresAt };
  }
  if (!marker?.exists) return { action: 'none', reason: 'no_local_marker' };
  if (marker.by !== RELAY_BY) return { action: 'none', reason: marker.by === null ? 'marker_unreadable' : 'local_stop_not_ours' };
  return { action: 'clear', reason: 'hub_clear' };
}

export async function fetchHub(url, fetchImpl = globalThis.fetch) {
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', credentials: 'omit',
      headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status !== 200) return { hub: null, error: `http_${res.status}` };
    const text = await res.text();
    if (text.length > MAX_BODY_BYTES) return { hub: null, error: 'body_too_large' };
    try { return { hub: JSON.parse(text), error: null }; } catch { return { hub: null, error: 'bad_json' }; }
  } catch (error) {
    return { hub: null, error: error?.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

/** One relay run. Never throws for network or marker problems. */
export async function relayOnce({ env = process.env, file = estopFile(), dryRun = false, nowMs = Date.now(), fetchImpl } = {}) {
  const url = checkHubUrl(env.PAPERCLIP_HUB_ESTOP_URL || DEFAULT_HUB_ESTOP_URL, env);
  if (!url) return { action: 'none', reason: 'hub_url_not_allowed', applied: false };
  const { hub, error } = await fetchHub(url, fetchImpl);
  if (!hub) return { action: 'none', reason: error, applied: false };
  const decision = decideRelay({ hub, marker: readMarker(file), nowMs });
  if (dryRun || decision.action === 'none') return { ...decision, applied: false };
  try {
    if (decision.action === 'stop') {
      writeEstop(decision.reason, RELAY_BY, file, decision.expiresAt);
    } else {
      // Re-check just before the rename: only ever move aside a marker that is still ours.
      if (readMarker(file).by !== RELAY_BY) return { action: 'none', reason: 'marker_changed', applied: false };
      renameSync(file, `${file}.cleared-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}`);
    }
    return { ...decision, applied: true };
  } catch {
    return { action: 'none', reason: 'write_failed', applied: false };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dryRun = process.argv.includes('--dry-run');
  const r = await relayOnce({ dryRun }).catch(() => ({ action: 'none', reason: 'unexpected_error', applied: false }));
  console.log(`hub-estop-relay ${dryRun ? 'dry-run ' : ''}action=${r.action} applied=${r.applied} reason=${sanitiseReason(r.reason, 200)}`);
  process.exit(0);
}
