#!/usr/bin/env node
// Safety-filter switch health monitor (F10).
// Reads filter-switches.json directly (without readSwitches() fallback masking) so missing, corrupt, or tampered
// files are caught even for hardlines that filter-switches.mjs forces true in memory.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

import {
  DEFAULT_SWITCHES,
  HARDLINE_SWITCHES,
  resolveSwitchesPath,
} from './filter-switches.mjs';

export const HUB_AGENT_ID = 'paperclip-filter-health';
export const DEFAULT_CHECKIN_KEY_FILE = '/run/paperclip-secrets/edge-hub-checkin.key';
export const REQUIRED_ON_SWITCHES = Object.freeze([
  'mail_wa_health_draft_only',
  'outbound_secret_filter',
  'memory_patient_filter',
  'documents_cloud_privacy_gate',
]);
export const PAPERCLIP_SWITCHES = Object.freeze([
  'paperclip_privacy_filter',
  'paperclip_secret_filter',
  'paperclip_upload_scan',
]);
const HUB_TIMEOUT_MS = 5000;

class InputError extends Error {}

function readKeyFile(file) {
  try { return readFileSync(file, 'utf8').trim(); } catch { return ''; }
}

function safeHost() {
  return os.hostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63) || 'unknown';
}

function errorClassOf(err) {
  if (!err) return 'ERROR';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'TIMEOUT';
  return 'EXCEPTION';
}

export function checkFilterSwitches({
  filePath = null,
  requirePaperclipFilters = false,
  env = process.env,
  nowMs = Date.now(),
} = {}) {
  const resolvedPath = filePath ? String(filePath).trim() : resolveSwitchesPath();
  const requirePc = Boolean(requirePaperclipFilters || env.PAPERCLIP_REQUIRE_FILTERS === '1');

  const base = {
    status: 'fail',
    checkedAt: new Date(nowMs).toISOString(),
    path: resolvedPath,
    fileStatus: 'ok',
    requirePaperclipFilters: requirePc,
    violations: [],
    warnings: [],
    requiredSwitches: {},
    paperclipSwitches: {},
    otherSwitches: {},
    unknownKeys: [],
  };

  let rawText;
  try {
    rawText = readFileSync(resolvedPath, 'utf8');
  } catch (err) {
    const code = err?.code || 'READ_ERROR';
    return {
      ...base,
      fileStatus: code === 'ENOENT' ? 'missing' : 'unreadable',
      violations: [`file_${code.toLowerCase()}`],
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    return {
      ...base,
      fileStatus: 'corrupt',
      violations: ['invalid_json'],
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ...base,
      fileStatus: 'corrupt',
      violations: ['json_not_object'],
    };
  }

  const violations = [];
  const warnings = [];
  const requiredSwitches = {};
  for (const name of REQUIRED_ON_SWITCHES) {
    const present = Object.hasOwn(parsed, name);
    const rawValue = present ? parsed[name] : undefined;
    const isHardline = HARDLINE_SWITCHES.includes(name);
    const effectiveValue = isHardline ? true : (typeof rawValue === 'boolean' ? rawValue : Boolean(DEFAULT_SWITCHES[name]));
    let state = 'ok';
    if (present && typeof rawValue !== 'boolean') {
      state = 'invalid_type';
      violations.push(`${name}:invalid_type`);
    } else if (present && rawValue === false) {
      state = isHardline ? 'hardline_tampered_false' : 'disabled';
      violations.push(name);
    } else if (!present) {
      state = 'defaulted_on';
      warnings.push(`${name}:omitted_using_default`);
    }
    requiredSwitches[name] = { present, rawValue: present ? rawValue : null, effectiveValue, hardline: isHardline, state };
  }

  const paperclipSwitches = {};
  for (const name of PAPERCLIP_SWITCHES) {
    const present = Object.hasOwn(parsed, name);
    const rawValue = present ? parsed[name] : undefined;
    const effectiveValue = typeof rawValue === 'boolean' ? rawValue : Boolean(DEFAULT_SWITCHES[name]);
    let state;
    if (present && typeof rawValue !== 'boolean') {
      state = 'invalid_type';
      violations.push(`${name}:invalid_type`);
    } else if (effectiveValue === true) {
      state = 'enabled';
    } else if (requirePc) {
      state = 'required_but_off';
      violations.push(`${name}:required_but_off`);
    } else {
      state = 'intentional_off_per_josh_12';
    }
    paperclipSwitches[name] = { present, rawValue: present ? rawValue : null, effectiveValue, state };
  }

  const otherSwitches = {};
  for (const [name, defaultVal] of Object.entries(DEFAULT_SWITCHES)) {
    if (REQUIRED_ON_SWITCHES.includes(name) || PAPERCLIP_SWITCHES.includes(name)) continue;
    const present = Object.hasOwn(parsed, name);
    const rawValue = present ? parsed[name] : undefined;
    const validType = !present || typeof rawValue === 'boolean';
    if (!validType) warnings.push(`${name}:invalid_type`);
    otherSwitches[name] = {
      present,
      rawValue: present ? rawValue : null,
      effectiveValue: validType && present ? rawValue : defaultVal,
    };
  }

  const unknownKeys = Object.keys(parsed).filter((k) => !Object.hasOwn(DEFAULT_SWITCHES, k)).sort();
  if (unknownKeys.length) warnings.push(`unknown_keys:${unknownKeys.length}`);

  return {
    ...base,
    status: violations.length === 0 ? 'ok' : 'fail',
    fileStatus: 'ok',
    violations,
    warnings,
    requiredSwitches,
    paperclipSwitches,
    otherSwitches,
    unknownKeys,
  };
}

export function buildHubNote(report) {
  if (report.status !== 'ok') {
    const detail = report.violations.length ? report.violations.join(',') : report.fileStatus;
    return `status=fail file=${report.fileStatus} violations=${detail}`.slice(0, 200);
  }
  const pcOn = Object.values(report.paperclipSwitches).filter((s) => s.effectiveValue === true).length;
  const pcNote = pcOn === PAPERCLIP_SWITCHES.length
    ? `pc=${pcOn}/${PAPERCLIP_SWITCHES.length}`
    : `pc=${pcOn}/${PAPERCLIP_SWITCHES.length}(josh12_off)`;
  return `status=ok core=${REQUIRED_ON_SWITCHES.length}/${REQUIRED_ON_SWITCHES.length} ${pcNote}`.slice(0, 200);
}

export async function reportHub(report, { env = process.env, fetchFn = globalThis.fetch, keyFile } = {}) {
  const url = String(env.EDGE_HUB_CHECKIN_URL || '').trim();
  const key = String(env.EDGE_HUB_CHECKIN_KEY || readKeyFile(keyFile ?? env.EDGE_HUB_CHECKIN_KEY_FILE ?? DEFAULT_CHECKIN_KEY_FILE)).trim();
  if (!url || !key) return { sent: false, reason: 'unconfigured' };
  const payload = {
    agent: HUB_AGENT_ID,
    kind: 'service',
    status: report.status === 'ok' ? 'ok' : 'fail',
    lane: 'system',
    interval_min: 120,
    host: safeHost(),
    note: buildHubNote(report),
  };
  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    });
    await res.body?.cancel?.();
    if (!res.ok) return { sent: false, reason: `HTTP_${res.status}` };
    return { sent: true, status: res.status };
  } catch (err) {
    return { sent: false, reason: errorClassOf(err) };
  }
}

export function formatSummary(report) {
  const lines = [
    `filter-health: ${report.status.toUpperCase()} (file=${report.fileStatus})`,
    `path: ${report.path}`,
  ];
  if (report.violations.length) lines.push(`violations: ${report.violations.join(', ')}`);
  if (Object.keys(report.paperclipSwitches).length) {
    const pc = Object.entries(report.paperclipSwitches).map(([k, v]) => `${k}=${v.state}`).join(', ');
    lines.push(`paperclip: ${pc}`);
  }
  if (report.warnings.length) lines.push(`warnings: ${report.warnings.join(', ')}`);
  return lines.join('\n');
}

export function parseArgs(argv) {
  const opts = { filePath: null, requirePaperclipFilters: false, json: false, reportHub: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--require-paperclip-filters') opts.requirePaperclipFilters = true;
    else if (a === '--report-hub') opts.reportHub = true;
    else if (a === '--path') {
      const val = argv[++i];
      if (!val) throw new InputError('--path needs a value');
      opts.filePath = val;
    } else {
      throw new InputError(`unknown argument: ${a}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const report = checkFilterSwitches({
    filePath: opts.filePath,
    requirePaperclipFilters: opts.requirePaperclipFilters,
  });
  if (opts.reportHub) {
    report.hubCheckin = await reportHub(report);
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatSummary(report));
  }
  process.exit(report.status === 'ok' ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
