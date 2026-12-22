// Shared quiet-hours check (Build Guide Package 11, Task 33, JOSA-1330).
// Reads quiet-hours.json (default: sibling file beside this module).
// Fails open (returns false = do not hold) when the config is missing, unreadable, or corrupt.
// Never holds ESTOP, safety, security, outage or failed-backup alerts, replies to Josh, or an alert with no category.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const AWST_OFFSET_MS = 8 * 60 * 60 * 1000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const DEFAULT_QUIET_HOURS_PATH = join(dirname(fileURLToPath(import.meta.url)), 'quiet-hours.json');

export const NEVER_HOLD_CATEGORIES = new Set([
  'estop',
  'safety',
  'safety_alert',
  'safety-alert',
  'red',
  'critical',
  'direct_reply',
  'direct-reply',
  'reply',
  // Same list as the hub's src/quietHours.ts in edge-platform. Keep the two the same.
  'security',
  'reply_to_josh',
  'reply-to-josh',
  'owner_reply',
  'owner-reply',
  'outage',
  'dead_man',
  'guard_trip',
  'phi_stop',
  'secret_leak',
  'failed_backup',
  'failed_restore',
  'unknown',
]);

function parseMinutes(value) {
  if (typeof value !== 'string') return null;
  const m = HHMM_RE.exec(value.trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function loadQuietHours(configPath = DEFAULT_QUIET_HOURS_PATH) {
  try {
    const raw = readFileSync(configPath, 'utf8');
    const cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    if (String(cfg.tz || '').toUpperCase() !== 'AWST') return null;
    const startMin = parseMinutes(cfg.start);
    const endMin = parseMinutes(cfg.end);
    if (startMin === null || endMin === null) return null;
    if (startMin === endMin) return null;
    const shifts = Array.isArray(cfg.shifts) ? cfg.shifts : [];
    return { tz: 'AWST', start: cfg.start.trim(), end: cfg.end.trim(), startMin, endMin, shifts };
  } catch {
    return null;
  }
}

export function awstMinutesOfDay(now) {
  const ms = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(String(now));
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms + AWST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function shouldHold(category, now = Date.now(), configPath = DEFAULT_QUIET_HOURS_PATH) {
  const normCat = String(category ?? '').trim().toLowerCase();
  if (!normCat || NEVER_HOLD_CATEGORIES.has(normCat)) return false;

  const cfg = loadQuietHours(configPath);
  if (!cfg) return false; // fail-open when missing or corrupt

  const minute = awstMinutesOfDay(now);
  if (minute === null) return false;

  if (cfg.startMin > cfg.endMin) {
    // Overnight window, e.g. 21:00 -> 07:00
    return minute >= cfg.startMin || minute < cfg.endMin;
  }
  return minute >= cfg.startMin && minute < cfg.endMin;
}
