#!/usr/bin/env node
// Lists the scheduled jobs that really exist on this PC (Task Scheduler and app schedulers) into one local file,
// in the census format, so the automation checker can spot unregistered or vanished ones. Read-only apart from
// that file and the state stamp. Only allow-listed fields leave: never actions, arguments, paths, descriptions,
// prompts, account names, SIDs or error text. It only lists; `unlisted` and `vanished` are decided by the checker.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isSafeLabel } from '../../../vm/services/paperclip-automation-listings.mjs';

export const TASK_SOURCE = 'Windows Task Scheduler';
export const HERMES_SOURCE = 'Hermes Local cron';
export const CODEX_SOURCE = 'Codex automations';
export const CLAUDE_SOURCE = 'Claude Desktop scheduled tasks';
/** Vendor updaters, matched against the start of the task name. Keep short: whatever matches is never listed. */
export const IGNORED_TASKS = [
  /^GoogleUpdate/i,
  /^MicrosoftEdgeUpdate/i,
  /^OneDrive (Per-Machine )?(Reporting|Standalone Update|Startup) Task/i,
  /^Adobe Acrobat Update Task/i,
  /^Adobe-Genuine-Software-Integrity/i,
  /^(NvTmRep|NvProfileUpdater|NvDriverUpdateCheck|NVIDIA GeForce Experience)/i,
];
const LATE_MS = 3 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 45_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
// Running, never run, queued, terminated: none of these says whether the last run worked.
const UNKNOWN_RESULTS = new Set([0x41301, 0x41303, 0x41325, 0x41306]);
const TRIGGERS = { 0: 'event', 1: 'once', 2: 'daily', 3: 'weekly', 4: 'monthly', 5: 'monthly', 6: 'idle',
  7: 'registration', 8: 'boot', 9: 'logon', 11: 'session change' };

const hash = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 8);
const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const words = (text) => ` ${String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ')} `;

/** A task name without SIDs and GUIDs, which change between users and versions. */
export function cleanName(name) {
  return String(name ?? '')
    .replace(/S-1-\d+(-\d+)+/gi, '')
    .replace(/\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[\s_-]+|[\s_-]+$/g, '');
}

/**
 * Whether a name may be shown. The shared label filter treats `_` as part of one long token, which would hide
 * most Windows task names, so underscores are read as spaces here. Also refused: command switches, sentences
 * (likely a prompt) and this machine's account or host names.
 */
export function isSafeName(name, accounts = []) {
  const view = String(name ?? '').replace(/_/g, ' ');
  return isSafeLabel(view) && !/(^|\s)--?[A-Za-z]/.test(view) && view.trim().split(/\s+/).length <= 8
    && !accounts.some((account) => words(account).trim() && words(view).includes(words(account)));
}

/** One row. An unsafe name gives neither the name nor its slug: the id becomes a hash. */
function row(prefix, idSource, name, accounts, schedule, extra) {
  const safe = isSafeName(name, accounts);
  const part = isSafeName(idSource, accounts) && slug(idSource) ? slug(idSource) : `x${hash(idSource)}`;
  const id = `${prefix}-${part}`;
  return { id, name: safe ? name : `unnamed job ${id}`, schedule, enabled: true, lastRunAt: null, lastResult: 'unknown',
    problems: [], ...extra };
}

/** Two jobs with one id get -2, -3, in the order given. */
function numberTwins(rows) {
  const seen = new Map();
  return rows.map((job) => {
    const count = (seen.get(job.id) ?? 0) + 1;
    seen.set(job.id, count);
    if (count === 1) return job;
    const id = `${job.id}-${count}`;
    return { ...job, id, name: job.name === `unnamed job ${job.id}` ? `unnamed job ${id}` : job.name };
  });
}

const stamp = (value) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).getUTCFullYear() >= 2000 ? new Date(ms).toISOString() : null;
};

export function taskResult(code) {
  if (!Number.isInteger(code)) return 'unknown';
  const unsigned = code >>> 0;
  if (unsigned === 0) return 'worked';
  return UNKNOWN_RESULTS.has(unsigned) ? 'unknown' : 'failed';
}

function triggerWords(triggers) {
  const found = (Array.isArray(triggers) ? triggers : []).map((t) => (t?.type === 1 && t.repeats ? 'repeating'
    : TRIGGERS[t?.type] ?? 'other'));
  return [...new Set(found)].sort().join(', ') || 'no trigger';
}

/** Rows from the PowerShell reader's JSON. Throws when the output as a whole cannot be trusted. */
export function taskRows(text, accounts = []) {
  const read = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  if (read?.version !== 1 || !Array.isArray(read.tasks) || !Number.isInteger(read.errors)) throw new Error('bad output');
  let errors = read.errors, skipped = 0;
  const kept = [];
  for (const task of read.tasks) {
    if (typeof task?.name !== 'string' || !task.name || typeof task.path !== 'string' || typeof task.enabled !== 'boolean') {
      errors += 1;
    } else if (!/^\\Microsoft\\/i.test(task.path)) {
      const name = cleanName(task.name);
      if (IGNORED_TASKS.some((pattern) => pattern.test(name))) skipped += 1;
      else kept.push({ task, name });
    }
  }
  kept.sort((a, b) => (a.task.path < b.task.path ? -1 : a.task.path > b.task.path ? 1 : 0));
  const jobs = kept.map(({ task, name }) => {
    const lastRunAt = stamp(task.lastRunTime);
    const lastResult = lastRunAt ? taskResult(task.lastTaskResult) : 'unknown';
    // Windows always shows a future next run, so a missed run is left to each record's maxGap.
    return row('pc', name || task.name, name, accounts, triggerWords(task.triggers), { enabled: task.enabled, lastRunAt,
      lastResult, problems: task.enabled && lastResult === 'failed' ? ['failed'] : [] });
  });
  const problem = errors ? 'some entries not read' : jobs.length ? null : 'nothing found';
  return { jobs: numberTwins(jobs), problem, skipped };
}

function readText(file) {
  if (fs.statSync(file).size > MAX_FILE_BYTES) throw new Error('too large');
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');

function hermesSchedule(schedule) {
  if (schedule?.kind === 'cron' && /^[\d*/, A-Za-z#?-]{9,40}$/.test(text(schedule.expr))) return `cron ${text(schedule.expr)}`;
  if (schedule?.kind === 'interval' && Number.isInteger(schedule.minutes)) return `every ${schedule.minutes}m`;
  return ['cron', 'interval', 'once'].includes(schedule?.kind) ? schedule.kind : 'unknown';
}

/** One Hermes cron jobs.json (fields as in hermes-agent cron/jobs.py). Prompts are only used to refuse names. */
export function hermesRows(body, accounts, nowMs) {
  const data = JSON.parse(body);
  let list = Array.isArray(data) ? data : data?.jobs;
  if (list && !Array.isArray(list) && typeof list === 'object') {
    list = Object.entries(list).map(([id, job]) => (job && typeof job === 'object' ? { ...job, id: job.id || id } : job));
  }
  if (!Array.isArray(list)) throw new Error('bad shape');
  const jobs = [];
  let bad = 0, oneShot = 0;
  for (const job of list) {
    const id = text(job?.id);
    if (!id) { bad += 1; continue; }
    // A one-shot job comes and goes by design, so it is never listed.
    if (job.schedule?.kind === 'once') { oneShot += 1; continue; }
    // Hermes names an unnamed job after the start of its prompt or script.
    const name = text(job.name);
    const borrowed = [job.prompt, job.script].some((source) => text(source) && text(source).slice(0, 50).trim() === name);
    const enabled = job.enabled !== false && job.state !== 'paused' && !job.paused_at && job.state !== 'completed';
    const lastRunAt = stamp(job.last_run_at);
    const lastResult = !lastRunAt ? 'unknown' : job.last_status === 'ok' ? 'worked'
      : ['error', 'delivery_failed'].includes(job.last_status) ? 'failed' : 'unknown';
    const next = Date.parse(job.next_run_at);
    const problems = [];
    if (enabled && lastResult === 'failed') problems.push('failed');
    if (enabled && Number.isFinite(next) && nowMs - next > LATE_MS) problems.push('late');
    if (enabled && (job.state === 'error' || !Number.isFinite(next))) problems.push('not scheduled');
    const made = row('hermes-local', id, borrowed ? '' : name, accounts, hermesSchedule(job.schedule),
      { enabled, lastRunAt, lastResult, problems });
    jobs.push(made);
  }
  return { jobs, bad, oneShot };
}

/** A Codex automations folder: <dir>/<folder>/automation.toml. Only the name, status and frequency are read. */
export function codexRows(dir, accounts) {
  const jobs = [];
  let bad = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    try {
      // Multi-line strings are dropped first, so a line inside a prompt is never read as a setting.
      const toml = readText(path.join(dir, entry, 'automation.toml')).replace(/("""|''')[\s\S]*?\1/g, '""');
      const value = (key) => new RegExp(`^${key}[ \\t]*=[ \\t]*"([^"\\\\\\r\\n]*)"`, 'm').exec(toml)?.[1] ?? '';
      const status = value('status');
      if (!status) throw new Error('no status');
      const frequency = /FREQ=(MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)/.exec(value('rrule'))?.[1];
      jobs.push(row('codex', entry, value('name') || entry, accounts, frequency?.toLowerCase() ?? 'unknown',
        { enabled: status.toUpperCase() === 'ACTIVE' }));
    } catch { bad += 1; }
  }
  return { jobs, bad };
}

/** A Claude Desktop scheduled tasks folder: <dir>/<name>/SKILL.md. The file holds the prompt, so it is not opened. */
export function claudeRows(dir, accounts) {
  const jobs = [];
  let bad = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
    if (fs.existsSync(path.join(dir, entry, 'SKILL.md'))) {
      jobs.push(row('claude-desktop', entry, entry, accounts, 'unknown', {}));
    } else bad += 1;
  }
  return { jobs, bad };
}

export function runPowerShell() {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'read-tasks.ps1');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: READ_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES,
      windowsHide: true });
}

export function localAccounts() {
  const found = [os.hostname(), process.env.USERNAME, process.env.USERDOMAIN];
  try { found.push(os.userInfo().username); } catch { /* no account entry */ }
  return found.filter(Boolean);
}

/** Read every source. A source that is not fully read is marked, so its jobs are never treated as vanished. */
export function collect({ readTasks = runPowerShell, hermesJobs = [], codexDir, claudeDir, accounts = localAccounts(),
  nowMs = Date.now() } = {}) {
  const jobs = [], sources = [];
  let skipped = 0, skippedOneShot = 0;
  const source = (name, configured, read) => {
    let found = [], problem = 'not configured';
    if (configured) {
      try { ({ jobs: found, problem } = read()); } catch (e) { problem = e?.code === 'ENOENT' && name !== TASK_SOURCE
        ? 'not found' : 'unreadable'; }
    }
    jobs.push(...found);
    sources.push({ name, jobs: found.length, problem });
  };
  const outcome = (found, bad, ignored = 0) => ({ jobs: numberTwins(found),
    problem: bad ? 'some entries not read' : found.length || ignored ? null : 'nothing found' });

  source(TASK_SOURCE, true, () => {
    const read = taskRows(readTasks(), accounts);
    skipped = read.skipped;
    return read;
  });
  source(HERMES_SOURCE, hermesJobs.length, () => {
    const found = [];
    let bad = 0, failure = null;
    for (const file of hermesJobs) {
      try {
        const read = hermesRows(readText(file), accounts, nowMs);
        found.push(...read.jobs);
        bad += read.bad;
        skippedOneShot += read.oneShot;
      } catch (e) { failure = e?.code === 'ENOENT' ? failure ?? 'not found' : 'unreadable'; }
    }
    const result = outcome(found, bad, skippedOneShot);
    return failure ? { ...result, problem: failure } : result;
  });
  for (const [name, dir, read] of [[CODEX_SOURCE, codexDir, codexRows], [CLAUDE_SOURCE, claudeDir, claudeRows]]) {
    source(name, dir, () => {
      const result = read(dir, accounts);
      return outcome(result.jobs, result.bad);
    });
  }
  jobs.sort((a, b) => a.id.localeCompare(b.id));
  return { version: 1, readAt: new Date(nowMs).toISOString(), sources, vanished: [], jobs, skipped, skippedOneShot };
}

export function render(payload) {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  return `# PC schedules\n\nWritten daily. Do not edit: a changed copy is refused.\n\n\`\`\`json\n${JSON.stringify({ digest, payload }, null, 1)}\n\`\`\`\n`;
}

/** Replace a file in one step, so nothing reads half of one. */
function replaceFile(file, body) {
  fs.writeFileSync(`${file}.tmp`, body);
  fs.renameSync(`${file}.tmp`, file);
}

/** NOT BUILT. Which credential may write the Paperclip document `pc-schedules` is undecided; do not add one here. */
export function uploadListingToPaperclip() {
  throw new Error('Upload to Paperclip is not built: the credential to use has not been decided. The listing stays on this PC.');
}

const day = (ms) => new Date(ms).toLocaleDateString('en-CA');

export function parseArgs(argv) {
  const options = { hermesJobs: [], dryRun: false, upload: false };
  const values = { '--out': 'out', '--state': 'state', '--hermes-jobs': 'hermesJobs', '--codex-dir': 'codexDir',
    '--claude-dir': 'claudeDir' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') options.dryRun = true;
    else if (argv[i] === '--upload') options.upload = true;
    else if (Object.hasOwn(values, argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      const key = values[argv[i]];
      i += 1;
      if (key === 'hermesJobs') options.hermesJobs.push(argv[i]);
      else options[key] = argv[i];
    } else return null;
  }
  return options.out || options.dryRun ? options : null;
}

/** Exit code: 0 done, 1 Task Scheduler not fully read or nothing written, 2 bad arguments. */
export function main(argv, { log = console.log, error = console.error, nowMs = Date.now(), ...deps } = {}) {
  const options = parseArgs(argv);
  if (!options) {
    error('usage: pc-schedule-list.mjs (--out FILE | --dry-run) [--state FILE] [--hermes-jobs FILE]... ' +
      '[--codex-dir DIR] [--claude-dir DIR] [--upload]');
    return 2;
  }
  try {
    if (!options.dryRun && options.state && fs.existsSync(options.out)) {
      let last = '';
      try { last = fs.readFileSync(options.state, 'utf8').trim(); } catch { /* first run */ }
      if (last === day(nowMs)) { log('already listed today'); return 0; }
    }
    const payload = collect({ ...deps, hermesJobs: options.hermesJobs, codexDir: options.codexDir,
      claudeDir: options.claudeDir, nowMs });
    const summary = `listed ${payload.jobs.length} jobs, ignored ${payload.skipped} vendor updaters, ` +
      `left out ${payload.skippedOneShot} one-shot jobs, ${payload.sources.filter((s) => s.problem).length} sources with problems`;
    const complete = !payload.sources.find((s) => s.name === TASK_SOURCE).problem;
    if (options.dryRun) {
      log(render(payload));
      log(`dry run, nothing written: ${summary}`);
    } else {
      replaceFile(options.out, render(payload));
      // A partial read is not stamped, so the next start tries again.
      if (complete && options.state) replaceFile(options.state, `${day(nowMs)}\n`);
      log(summary);
      if (options.upload) {
        try { uploadListingToPaperclip(); } catch (e) { error(e.message); return 1; }
      }
    }
    return complete ? 0 : 1;
  } catch {
    error('schedule list failed');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Below normal; the PowerShell child inherits it on Windows.
  try { os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keep the given priority */ }
  process.exitCode = main(process.argv.slice(2));
}
