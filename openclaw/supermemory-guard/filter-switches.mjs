// Zero-dependency hot-reload reader for Josh's unified filter switches (filter-switches.json).
// Reads process.env.JOSH_FILTER_SWITCHES_PATH first, then caller defaultPath, then ~/.config/josh-filters/switches.json.
// Caches by (path, mtimeMs, size, ino) with a 250 ms stat refresh so toggling takes effect live with zero restarts.
// A missing or malformed file means DEFAULT_SWITCHES (the shared table, decided 23 Dec 2026 for ai-rules 823,
// agent-estate 433 and clinical-rag-mcp 65). There is no separate fail-closed set.
// Hard lines: mail_wa_health_draft_only and outbound_secret_filter always read true, whatever the file says. They change
// only in code, with Josh's own words.
// Keep the three copies (vm/services, pc/worker, openclaw/supermemory-guard) byte-identical; a test compares them.

import { existsSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SWITCHES = Object.freeze({
  // Josh #12 (23 Dec 2026): Paperclip has no filter. Public and external route secret guards stay on through
  // outbound_secret_filter.
  paperclip_privacy_filter: false,
  paperclip_secret_filter: false,
  paperclip_upload_scan: false,
  memory_auto_capture: true,
  memory_patient_filter: true,
  documents_cloud_privacy_gate: true,
  documents_unlabelled_strict: false,
  documents_colab_filter: false,
  mail_wa_health_draft_only: true,
  outbound_secret_filter: true,
});

export const HARDLINE_SWITCHES = Object.freeze([
  'mail_wa_health_draft_only',
  'outbound_secret_filter',
]);

export function isHardlineSwitch(name) {
  return HARDLINE_SWITCHES.includes(name);
}

function withHardLines(values) {
  const out = { ...values };
  for (const name of HARDLINE_SWITCHES) out[name] = true;
  return Object.freeze(out);
}

const DEFAULT_VALUES = withHardLines(DEFAULT_SWITCHES);

export const DEFAULT_SWITCHES_PATH = path.join(os.homedir(), '.config', 'josh-filters', 'switches.json');

const STAT_REFRESH_MS = 250;
const _cache = new Map();

export function resolveSwitchesPath(defaultPath = DEFAULT_SWITCHES_PATH) {
  const envPath = process.env.JOSH_FILTER_SWITCHES_PATH;
  if (typeof envPath === 'string' && envPath.trim()) {
    return envPath.trim();
  }
  return defaultPath || DEFAULT_SWITCHES_PATH;
}

export function clearFilterSwitchesCache() {
  _cache.clear();
}

export function hasSwitchesFile(defaultPath = DEFAULT_SWITCHES_PATH) {
  const filePath = resolveSwitchesPath(defaultPath);
  try {
    return existsSync(filePath);
  } catch {
    return false;
  }
}

export function readSwitches(defaultPath = DEFAULT_SWITCHES_PATH) {
  const filePath = resolveSwitchesPath(defaultPath);
  const now = Date.now();
  const cached = _cache.get(filePath);
  if (cached && now - cached.checkedAt < STAT_REFRESH_MS) {
    return cached.values;
  }

  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    const fallback = DEFAULT_VALUES;
    _cache.set(filePath, { checkedAt: now, sig: null, values: fallback });
    return fallback;
  }

  const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
  if (cached && cached.sig === sig) {
    cached.checkedAt = now;
    return cached.values;
  }

  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const fallback = DEFAULT_VALUES;
      _cache.set(filePath, { checkedAt: now, sig, values: fallback });
      return fallback;
    }
    const merged = { ...DEFAULT_SWITCHES };
    for (const [k, v] of Object.entries(parsed)) {
      if (Object.hasOwn(DEFAULT_SWITCHES, k) && typeof v === 'boolean') {
        merged[k] = v;
      }
    }
    const frozen = withHardLines(merged);
    _cache.set(filePath, { checkedAt: now, sig, values: frozen });
    return frozen;
  } catch {
    const fallback = DEFAULT_VALUES;
    _cache.set(filePath, { checkedAt: now, sig: null, values: fallback });
    return fallback;
  }
}

export function isFilterEnabled(name, defaultPath = DEFAULT_SWITCHES_PATH) {
  if (isHardlineSwitch(name)) return true;
  const switches = readSwitches(defaultPath);
  if (Object.hasOwn(switches, name)) {
    return Boolean(switches[name]);
  }
  return Boolean(DEFAULT_SWITCHES[name]);
}
