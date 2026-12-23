#!/usr/bin/env node
// Lists this server's systemd timers and cron jobs into one local file for the automation checker. Read-only apart
// from that file. Only allow-listed fields leave: never arguments, command lines, descriptions, environment or stderr.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCensus } from './paperclip-automation-census.mjs';
import { CRON_SOURCES, isSafeLabel, LISTING_PATH, TIMER_SOURCE } from './paperclip-automation-listings.mjs';

const LATE_MS = 3 * 60 * 60 * 1000;
const FOLDERS = ['hourly', 'daily', 'weekly', 'monthly', 'yearly'];
// cron and run-parts ignore other names (backups, dpkg leftovers, placeholders).
const CRON_FILE = /^[A-Za-z0-9_-]+$/;

const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 8);
const part = (value) => (isSafeLabel(value) ? value : `x${hash(value)}`);
const row = (id, name, schedule, extra = {}) => ({ id, name: isSafeLabel(name) ? name : `unnamed job ${id}`, schedule,
  enabled: true, lastRunAt: null, lastResult: 'unknown', problems: [], ...extra });

/** Jobs in one crontab. `system` files have a user column. `bad` counts lines that could not be understood. */
export function parseCrontab(text, label, system) {
  const jobs = [];
  let bad = 0;
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^[A-Za-z_]\w*\s*=/.test(line)) continue;
    const m = /^(@[a-z]+|[\d*/,-]+\s+[\d*/,-]+\s+[\d*/,?LW-]+\s+[\w*/,-]+\s+[\w*/,#-]+)\s+(.*)$/.exec(line);
    const command = m && (system ? /^\S+\s+(.*)$/.exec(m[2])?.[1] : m[2]);
    if (!command) { bad += 1; continue; }
    const schedule = m[1].replace(/\s+/g, ' ');
    // The program's base name only feeds the hash; settings before it are dropped first.
    const program = command.replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s"'])*\s+)*/, '').split(/\s+/)[0].replace(/["'()]/g, '');
    jobs.push({ label, schedule, key: hash(`${schedule}\n${path.basename(program)}`) });
  }
  return { jobs, bad };
}

/** Rows for parsed crontab lines. Twins (same file, schedule and program) get -2, -3. */
export function cronRows(entries) {
  const seen = new Map();
  return entries.map(({ label, schedule, key }) => {
    const base = `server-cron-${part(label)}-${key}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return row(count > 1 ? `${base}-${count}` : base, `cron ${label}`, schedule);
  });
}

/** `systemctl show` output as one object per unit. */
export function parseShow(text) {
  return String(text).split(/\n\s*\n/).map((block) => Object.fromEntries(block.split('\n').filter((l) => l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))).filter((unit) => unit.Id);
}

// systemd reports microseconds; 0, null and the "never" maximum mean none.
const micros = (value) => (value > 0 && value < 1e17 ? Math.floor(value / 1000) : null);

/** Timer rows from `list-timers --output=json` and `show` for the timers and the units they start. */
export function timerRows({ times, timers, services }, previous, nowMs) {
  const byUnit = new Map(times.map((t) => [t.unit, t]));
  const service = new Map(services.map((s) => [s.Id, s]));
  const jobs = [];
  let skipped = 0;
  for (const unit of new Map(timers.map((t) => [t.Id, t])).values()) {
    if (/^\/(usr\/)?lib\/|^\/run\/systemd\/transient\//.test(unit.FragmentPath ?? '') || unit.Id.startsWith('snap.')) {
      skipped += 1;
      continue;
    }
    const id = `server-timer-${part(unit.Id)}`;
    const next = micros(byUnit.get(unit.Id)?.next), last = micros(byUnit.get(unit.Id)?.last);
    const run = service.get(unit.Unit);
    const enabled = String(unit.UnitFileState).startsWith('enabled') || unit.ActiveState === 'active';
    const failed = Boolean(run?.Result) && run.Result !== 'success';
    const running = ['active', 'activating'].includes(run?.ActiveState);
    const problems = [];
    if (enabled && failed) problems.push('failed');
    if (enabled && next && nowMs - next > LATE_MS) problems.push('late');
    if (enabled && !next && unit.ActiveState !== 'active' && !running) problems.push('not scheduled');
    jobs.push(row(id, unit.Id, 'timer', { enabled,
      // A reboot clears the last trigger of a non-persistent timer, so keep what was seen before.
      lastRunAt: last ? new Date(last).toISOString() : previous.get(id) ?? null,
      // Result reads "success" for a unit that never ran, so it counts only beside a real trigger.
      lastResult: failed ? 'failed' : last && run?.Result === 'success' && !running ? 'worked' : 'unknown', problems }));
  }
  return { jobs, skipped };
}

function readTimers(run) {
  const show = (units, properties) => (units.length ? parseShow(run('show', `--property=${properties}`, '--', ...units)) : []);
  const times = JSON.parse(run('list-timers', '--all', '--output=json', '--no-pager'));
  const files = run('list-unit-files', '--type=timer', '--no-legend', '--plain', '--no-pager').split('\n').map((l) => l.trim().split(/\s+/)[0]);
  // Templates cannot be shown; their running instances are in list-timers.
  const units = [...new Set([...times.map((t) => t.unit), ...files])].filter((u) => u?.endsWith('.timer') && !u.endsWith('@.timer'));
  const timers = show(units, 'Id,FragmentPath,UnitFileState,ActiveState,Unit');
  return { times, timers, services: show([...new Set(timers.map((t) => t.Unit).filter(Boolean))], 'Id,Result,ActiveState') };
}

/** Names in a folder; a folder that does not exist holds nothing. */
function names(dir) {
  try { return fs.readdirSync(dir).sort(); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

const systemctl = (...args) => execFileSync('systemctl', args,
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, env: { PATH: process.env.PATH, LANG: 'C' } });

/** Read every source. A source that fails is marked, so the checker never treats its jobs as vanished. */
export function collect({ run = systemctl, root = '/', previous = new Map(), nowMs = Date.now() } = {}) {
  const at = (file) => path.join(root, file);
  const jobs = [], sources = [];
  let skipped = 0;
  const source = (name, read) => {
    let found = [], problem = null;
    try { ({ jobs: found, problem = null } = read()); } catch { problem = 'unreadable'; }
    jobs.push(...found);
    sources.push({ name, jobs: found.length, problem });
  };
  source(TIMER_SOURCE, () => {
    const read = timerRows(readTimers(run), previous, nowMs);
    skipped = read.skipped;
    return read;
  });
  const crontabs = (files, system) => {
    const entries = [];
    let problem = null;
    for (const [file, label] of files) {
      try {
        const parsed = parseCrontab(fs.readFileSync(file, 'utf8'), label, system);
        entries.push(...parsed.jobs);
        if (parsed.bad) problem ??= 'some lines not understood';
      } catch (e) { if (e.code !== 'ENOENT') problem = 'unreadable'; }
    }
    return { jobs: cronRows(entries), problem };
  };
  source(CRON_SOURCES[0], () => crontabs([[at('etc/crontab'), 'crontab'],
    ...names(at('etc/cron.d')).filter((n) => CRON_FILE.test(n)).map((n) => [at(`etc/cron.d/${n}`), n])], true));
  source(CRON_SOURCES[1], () => crontabs(names(at('var/spool/cron/crontabs')).filter((n) => !n.startsWith('tmp.') && !n.startsWith('.'))
    
    // Ids are copied into a public register, so only root is named.
    .map((n) => [at(`var/spool/cron/crontabs/${n}`), n === 'root' ? n : `user-x${hash(n)}`]), false));
  source(CRON_SOURCES[2], () => ({ jobs: FOLDERS.flatMap((period) => names(at(`etc/cron.${period}`))
    .filter((n) => CRON_FILE.test(n) && fs.statSync(at(`etc/cron.${period}/${n}`)).mode & 0o111)
    .map((n) => row(`server-cron-${period}-${part(n)}`, `${n} (cron.${period})`, `@${period}`))) }));
  jobs.sort((a, b) => a.id.localeCompare(b.id));
  return { version: 1, readAt: new Date(nowMs).toISOString(), sources, vanished: [], jobs, skipped };
}

export function render(payload) {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return `# Server schedules\n\nWritten hourly. Do not edit: a changed copy is refused.\n\n\`\`\`json\n${JSON.stringify({ digest, payload }, null, 1)}\n\`\`\`\n`;
}

/** Replace the file in one step, so the checker never reads half of one. */
export function writeListing(file, payload) {
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, render(payload));
  fs.chmodSync(temporary, 0o644);
  fs.renameSync(temporary, file);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const nowMs = Date.now();
    let previous = new Map();
    try {
      previous = new Map(parseCensus(fs.readFileSync(LISTING_PATH, 'utf8'), nowMs, LATE_MS).jobs.map((j) => [j.id, j.lastRunAt]));
    } catch { /* first run, or a damaged copy that is about to be replaced */ }
    const payload = collect({ previous, nowMs });
    writeListing(LISTING_PATH, payload);
    console.log(`listed ${payload.jobs.length} jobs, skipped ${payload.skipped} system timers, ` +
      `${payload.sources.filter((s) => s.problem).length} sources with problems`);
  } catch {
    console.error('schedule list failed');
    process.exitCode = 1;
  }
}
