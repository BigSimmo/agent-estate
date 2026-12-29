#!/usr/bin/env node
/**
 * Single-writer sync for personal/billing renewals (Josh, 29 Dec 2026 3-home task separation).
 *
 * Reads registry/renewals/*.json (never technical credentials/connections) plus an optional
 * local extra-dates file (--extra-dates JSON array) and ensures:
 *   1. Todoist "Renewals & bills" (6j9HPRfRMHRWMJVC) has one date-only action task for every
 *      item expiring within 30 days (or up to 7 days overdue), deduplicated by [renewal:<slug>]
 *      OR normalized name match against live open tasks. Never completes or deletes Josh's tasks.
 *   2. Google Calendar "Subscriptions" has one quiet all-day marker (--all-day --no-reminders
 *      --transparency transparent --send-updates none) per dated renewal, deduplicated by
 *      [renewal:<slug>] + YYYY-MM-DD.
 *
 * Usage:
 *   node pc/scripts/sync-personal-renewals.mjs [--dry-run] [--apply] [--as-of YYYY-MM-DD] [--extra-dates FILE]
 *
 * Checks local ESTOP (%LOCALAPPDATA%\hermes\ESTOP) before any live write.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TODOIST_PROJECT_ID = '6j9HPRfRMHRWMJVC';
export const TODOIST_SECTIONS = Object.freeze({
  medical: '6jH29X74PFJFhF2j', // Medical & Legal
  subscriptions: '6jH29Xw6JFxW8jgC', // Subscriptions & AI Plans
  domains: '6jH29cgcrCG53J5C', // Domains & Hosting
  action: '6jH29fPf9WHh82Gj', // Action / Failed Payments
});
export const GCAL_SUBSCRIPTIONS_ID = 'e13f56147b108c20e1487077bc37846a948fbb60fe4fe3da74e5b2c8b95b1218@group.calendar.google.com';
export const GCAL_COMPOSIO_ACCOUNT = 'googlecalendar_romaic-agar';

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(HERE, '..', '..');
const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
export const DEFAULT_STATE_PATH = path.join(LOCAL, 'personal-tasks', 'renewals-sync-state.json');

export function perthToday(now = new Date()) {
  return new Date(now.getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
}

export function addDays(ymd, days) {
  const dt = new Date(`${ymd}T00:00:00Z`);
  return new Date(dt.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

export function daysUntil(fromYmd, toYmd) {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS);
}

export function estopPath(env = process.env) {
  const override = String(env.HERMES_ESTOP_PATH ?? '').trim();
  if (override) return override;
  const local = String(env.LOCALAPPDATA ?? '').trim();
  if (local) return path.join(local, 'hermes', 'ESTOP');
  return path.join(os.homedir(), 'AppData', 'Local', 'hermes', 'ESTOP');
}

export function isEstopActive(env = process.env, { lstat = lstatSync, read = readFileSync } = {}) {
  const p = estopPath(env);
  try {
    lstat(p);
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
  try {
    const obj = JSON.parse(String(read(p, 'utf8')).replace(/^\uFEFF/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return true;
    const v = obj.active;
    if (v === false || v === 0) return false;
    if (typeof v === 'string' && ['false', 'no', 'n', '0', 'off', 'inactive', 'released'].includes(v.trim().toLowerCase())) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

export function pickSectionKey(item) {
  const hay = `${item.id || ''} ${item.name || ''} ${item.category || ''}`.toLowerCase();
  if (item.section && Object.hasOwn(TODOIST_SECTIONS, item.section)) return item.section;
  if (/\b(avant|ahpra|cpd|medicare|medical|indemnity|insurance)\b/.test(hay)) return 'medical';
  if (/\b(domain|bluehost|hostinger|workspace|dns|ssl|hosting|peakbodyandmind)\b/.test(hay)) return 'domains';
  if (/\b(failed|declining|card|overdue)\b/.test(hay)) return 'action';
  return 'subscriptions';
}

export function loadRenewals(repoRoot = DEFAULT_REPO_ROOT, extraDatesPath = null) {
  const dir = path.join(repoRoot, 'registry', 'renewals');
  const items = [];
  if (existsSync(dir)) {
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
      const id = file.slice(0, -'.json'.length);
      const raw = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
      if (raw.status === 'retired' || raw.retired === true) continue;
      if (typeof raw.expiresOn !== 'string' || !DATE_RE.test(raw.expiresOn)) continue;
      items.push({ id, name: String(raw.name || id).trim(), expiresOn: raw.expiresOn, kind: raw.kind || 'subscription' });
    }
  }
  if (extraDatesPath && existsSync(extraDatesPath)) {
    const extras = JSON.parse(readFileSync(extraDatesPath, 'utf8'));
    if (Array.isArray(extras)) {
      const seen = new Set(items.map((x) => x.id));
      for (const raw of extras) {
        if (!raw || raw.status === 'retired' || !raw.id || typeof raw.expiresOn !== 'string' || !DATE_RE.test(raw.expiresOn)) continue;
        if (seen.has(raw.id)) continue;
        seen.add(raw.id);
        items.push({ id: String(raw.id), name: String(raw.name || raw.id).trim(), expiresOn: raw.expiresOn, kind: raw.kind || 'personal', section: raw.section });
      }
    }
  }
  return items;
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const MARKER_RE = /\[renewal:([a-z0-9._-]+)\]/gi;
const extractMarkers = (text) => [...String(text || '').toLowerCase().matchAll(MARKER_RE)].map((m) => m[1]);

// Key tokens from a renewal name (drop filler and generic TLD words) for conservative word-level duplicate detection.
function matchTokens(item) {
  const stop = new Set([
    'plan', 'plans', 'renewal', 'renewals', 'individual', 'apple', 'billing', 'org',
    'and', 'the', 'for', 'check', 'confirm', 'review', 'via', 'annual', 'add', 'ons',
    'off', 'access', 'ends', 'requirement', 'research', 'medical', 'com', 'net', 'edu', 'gov',
  ]);
  const nameParts = [...new Set(norm(item.name).split(' ').filter((w) => w.length >= 3 && !stop.has(w)))];
  if (nameParts.length > 0) return nameParts;
  return [...new Set(norm(item.id).split(' ').filter((w) => w.length >= 3 && !stop.has(w)))];
}

export function todoistHasMatch(item, openTasks) {
  const wantId = String(item.id || '').toLowerCase();
  const toks = matchTokens(item);
  // Special case: keep Claude Duet Pro and Claude Ultra distinct even though both contain "claude".
  const isClaudePro = item.id === 'claude-pro-apple-plan';
  const isClaudeUltra = item.id === 'claude-ultra-apple-plan';
  for (const t of openTasks) {
    const raw = `${t.content || ''} ${t.description || ''}`;
    const markers = extractMarkers(raw);
    if (markers.includes(wantId)) return true;
    // Never let a task explicitly tagged for a different renewal suppress this one.
    if (markers.length > 0) continue;
    const text = norm(raw);
    const words = new Set(text.split(' ').filter(Boolean));
    if (isClaudePro) {
      if (words.has('claude') && (text.includes('duet pro') || text.includes('claude pro'))) return true;
      continue;
    }
    if (isClaudeUltra) {
      if (words.has('claude') && words.has('ultra')) return true;
      continue;
    }
    // Require exact word match on 2 distinctive tokens (or all if fewer than 2), avoiding TLD collisions.
    const hits = toks.filter((w) => words.has(w));
    const needed = Math.min(2, toks.length);
    if (toks.length > 0 && hits.length >= needed) return true;
  }
  return false;
}

export function calendarHasMatch(item, events) {
  const wantId = String(item.id || '').toLowerCase();
  const wantTitle = norm(`Renews: ${item.name}`);
  const toks = matchTokens(item);
  const isClaudePro = item.id === 'claude-pro-apple-plan';
  const isClaudeUltra = item.id === 'claude-ultra-apple-plan';
  for (const e of events) {
    const start = e.start?.date || (typeof e.start?.dateTime === 'string' ? e.start.dateTime.slice(0, 10) : '');
    if (!start || Math.abs(daysUntil(start, item.expiresOn)) > 1) continue;
    const raw = `${e.summary || ''} ${e.description || ''}`;
    const markers = extractMarkers(raw);
    if (markers.includes(wantId)) return true;
    if (markers.length > 0) continue;
    const summary = norm(e.summary || '');
    if (summary === wantTitle) return true;
    const words = new Set(summary.split(' ').filter(Boolean));
    if (isClaudePro) {
      if (words.has('claude') && (words.has('pro') || words.has('duet'))) return true;
      continue;
    }
    if (isClaudeUltra) {
      if (words.has('claude') && words.has('ultra')) return true;
      continue;
    }
    const hits = toks.filter((w) => words.has(w));
    const needed = Math.min(2, toks.length);
    if (toks.length > 0 && hits.length >= needed) return true;
  }
  return false;
}

export function planSync({ renewals, openTasks, events, asOf, state = {} }) {
  const todoistCreates = [];
  const calendarCreates = [];
  const syncedTodoist = new Set(Array.isArray(state.todoistSynced) ? state.todoistSynced : []);
  const syncedCalendar = new Set(Array.isArray(state.calendarSynced) ? state.calendarSynced : []);

  for (const item of renewals) {
    const remaining = daysUntil(asOf, item.expiresOn);
    const todoKey = `${item.id}:${item.expiresOn}`;
    const calKey = `${item.id}:${item.expiresOn}`;

    // Todoist action tasks: items due within 30 days ahead or up to 7 days past due.
    if (remaining <= 30 && remaining >= -7 && !syncedTodoist.has(todoKey) && !todoistHasMatch(item, openTasks)) {
      const leadDate = addDays(item.expiresOn, -14);
      const dueDate = leadDate < asOf ? asOf : leadDate;
      const sectionKey = pickSectionKey(item);
      todoistCreates.push({
        key: todoKey,
        item,
        payload: {
          project_id: TODOIST_PROJECT_ID,
          section_id: TODOIST_SECTIONS[sectionKey],
          content: `Check ${item.name} renewal (${item.expiresOn})`,
          description: `Expiry ${item.expiresOn}. Verify renewal or cancel in the originating service. [renewal:${item.id}]`,
          due_date: dueDate,
          priority: 3,
        },
      });
    }

    // Google Calendar quiet all-day markers: upcoming renewals (within 400 days) or up to 7 days past due.
    if (remaining <= 400 && remaining >= -7 && !syncedCalendar.has(calKey) && !calendarHasMatch(item, events)) {
      calendarCreates.push({
        key: calKey,
        item,
        event: {
          summary: `Renews: ${item.name}`,
          start: item.expiresOn,
          end: addDays(item.expiresOn, 1), // Google Calendar all-day end date is exclusive.
          description: `Renewal date for ${item.name}. Action checklist lives in Todoist -> Renewals & bills. [renewal:${item.id}]`,
        },
      });
    }
  }
  return { todoistCreates, calendarCreates };
}

function defaultComposioExec(slug, payload, account = null) {
  const args = ['execute', slug];
  if (account) args.push('--account', account);
  args.push('-d', '-');
  const out = execFileSync('composio', args, {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 45_000,
    windowsHide: true,
  });
  let parsed = JSON.parse(out);
  if (parsed?.storedInFile && typeof parsed?.outputFilePath === 'string' && existsSync(parsed.outputFilePath)) {
    parsed = JSON.parse(readFileSync(parsed.outputFilePath, 'utf8'));
  }
  if (parsed?.successful === false) throw new Error(`${slug}: ${parsed.error || 'failed'}`);
  return parsed;
}

function defaultGcalList(asOf) {
  const resp = defaultComposioExec('GOOGLECALENDAR_EVENTS_LIST', {
    calendarId: GCAL_SUBSCRIPTIONS_ID,
    timeMin: `${addDays(asOf, -14)}T00:00:00+08:00`,
    timeMax: `${addDays(asOf, 420)}T00:00:00+08:00`,
    singleEvents: true,
    maxResults: 250,
  }, GCAL_COMPOSIO_ACCOUNT);
  return Array.isArray(resp?.data?.items) ? resp.data.items : [];
}

function defaultGcalCreate(event) {
  defaultComposioExec('GOOGLECALENDAR_CREATE_EVENT', {
    calendar_id: GCAL_SUBSCRIPTIONS_ID,
    summary: event.summary,
    start_date: event.start,
    end_date: event.end,
    description: event.description,
    reminders: { useDefault: false, overrides: [] },
    transparency: 'transparent',
    send_updates: 'none',
    create_meeting_room: false,
  }, GCAL_COMPOSIO_ACCOUNT);
}

export function parseArgs(argv) {
  const o = { apply: false, asOf: perthToday(), extraDates: null, statePath: DEFAULT_STATE_PATH };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') o.apply = false;
    else if (a === '--apply') o.apply = true;
    else if (a === '--as-of') o.asOf = argv[++i];
    else if (a === '--extra-dates') o.extraDates = argv[++i];
    else if (a === '--state') o.statePath = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!DATE_RE.test(o.asOf)) throw new Error('invalid --as-of date');
  return o;
}

export function runSync(opts, {
  repoRoot = DEFAULT_REPO_ROOT,
  composioExec = defaultComposioExec,
  gcalList = defaultGcalList,
  gcalCreate = defaultGcalCreate,
  env = process.env,
} = {}) {
  if (opts.apply && isEstopActive(env)) {
    throw new Error('ESTOP active or unreadable; refusing live writes');
  }
  const state = existsSync(opts.statePath) ? JSON.parse(readFileSync(opts.statePath, 'utf8')) : {};
  const renewals = loadRenewals(repoRoot, opts.extraDates);
  const todoResp = composioExec('TODOIST_GET_ALL_TASKS', { project_id: TODOIST_PROJECT_ID });
  const openTasks = Array.isArray(todoResp?.data?.tasks) ? todoResp.data.tasks : [];
  const events = gcalList(opts.asOf);
  const plan = planSync({ renewals, openTasks, events, asOf: opts.asOf, state });

  const result = {
    asOf: opts.asOf,
    apply: opts.apply,
    renewalsScanned: renewals.length,
    todoistPlanned: plan.todoistCreates.length,
    calendarPlanned: plan.calendarCreates.length,
    todoistCreated: 0,
    calendarCreated: 0,
    todoistItems: plan.todoistCreates.map((x) => ({ id: x.item.id, due_date: x.payload.due_date, content: x.payload.content })),
    calendarItems: plan.calendarCreates.map((x) => ({ id: x.item.id, date: x.event.start, summary: x.event.summary })),
  };

  if (!opts.apply) return result;

  const todoistSynced = new Set(Array.isArray(state.todoistSynced) ? state.todoistSynced : []);
  const calendarSynced = new Set(Array.isArray(state.calendarSynced) ? state.calendarSynced : []);

  const persistState = () => {
    mkdirSync(path.dirname(opts.statePath), { recursive: true });
    const nextState = {
      lastRun: new Date().toISOString(),
      asOf: opts.asOf,
      todoistSynced: [...todoistSynced].slice(-2000),
      calendarSynced: [...calendarSynced].slice(-2000),
    };
    const tmp = `${opts.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    renameSync(tmp, opts.statePath);
  };

  let completed = false;
  try {
    for (const t of plan.todoistCreates) {
      if (isEstopActive(env)) throw new Error('ESTOP active or unreadable; aborting remaining live writes');
      composioExec('TODOIST_CREATE_TASK', t.payload);
      todoistSynced.add(t.key);
      result.todoistCreated += 1;
    }
    for (const c of plan.calendarCreates) {
      if (isEstopActive(env)) throw new Error('ESTOP active or unreadable; aborting remaining live writes');
      gcalCreate(c.event);
      calendarSynced.add(c.key);
      result.calendarCreated += 1;
    }
    completed = true;
  } finally {
    if (completed || result.todoistCreated > 0 || result.calendarCreated > 0) {
      persistState();
    }
  }
  return result;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = runSync(opts);
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`sync-personal-renewals: ${err.message}`);
    process.exit(1);
  }
}
