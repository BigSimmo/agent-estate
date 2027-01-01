#!/usr/bin/env node
// Lists the cron jobs Hermes Cloud and OpenClaw Cloud really hold, one local file each, for the automation checker.
// Read-only on both clouds: no model calls and no jobs started. Only allow-listed fields are written: never prompts,
// commands, arguments, descriptions, delivery targets, account names or error text.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REMOTE_COMMAND, sshArgs } from '../worker/adapters/dispatch-cloud.mjs';
import { isSafeLabel, isSafeName, nameKey } from './paperclip-automation-listings.mjs';

const LATE_MS = 3 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** A run that never ended blocks every later one. Usual length allowed ten times over, at least an hour, at most a day. */
const stuckAfter = (usualMs) => Math.min(24 * HOUR_MS, Math.max(HOUR_MS, 10 * (Number(usualMs) || 0)));
/** An "every N minutes" job whose last finished run, or last look by its gate, is over three intervals old (never under LATE_MS) has gone quiet. */
const quiet = (job, nowMs) => {
  const minutes = Number(/^every (\d{1,7})m$/.exec(String(job.schedule ?? ''))?.[1]);
  const seen = Math.max(...[job.lastRunMs, job.lastLookMs].filter(Number.isFinite));
  return minutes > 0 && Number.isFinite(seen) && nowMs - seen > Math.max(LATE_MS, 3 * minutes * 60_000);
};
// The worker owns only this subfolder. The checker reads links to it in the root-owned parent (see the .service file).
const FOLDER = '/var/lib/paperclip-schedules/cloud';
export const CLOUDS = {
  hermes: { prefix: 'hermes-cloud-', source: 'Hermes Cloud cron', title: 'Hermes Cloud schedules', path: `${FOLDER}/hermes-cloud.md` },
  openclaw: { prefix: 'openclaw-cloud-', source: 'OpenClaw Cloud cron', title: 'OpenClaw Cloud schedules', path: `${FOLDER}/openclaw-cloud.md` },
};
// The only problem texts a reader may pass on.
const PROBLEMS = new Set(['some entries not understood', 'some job files unreadable', 'no job files found', 'partly read',
  'listing refused', 'not permitted', 'unreachable']);
const FIELD = /^(?:[\d*/,?LW#-]|sun|mon|tue|wed|thu|fri|sat|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)+$/i;

const hash = (value) => createHash('sha256').update(value).digest('hex').slice(0, 8);

function safeSchedule(value) {
  const text = String(value ?? '');
  if (/^(every \d{1,7}m|once|cron|unknown)$/.test(text)) return text;
  const fields = text.trim().split(/\s+/);
  return fields.length >= 5 && fields.length <= 6 && text.length <= 60 && fields.every((f) => FIELD.test(f))
    ? fields.join(' ') : 'unknown';
}

/** A short label only: long names read like prompts and options read like commands. */
function safeName(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return isSafeName(text) ? text : null;
}

const iso = (ms) => (Number.isFinite(ms) && ms > 0 && ms < 1e14 ? new Date(ms).toISOString() : null);

/** Census rows from a reader's output. Every field is rebuilt here, so nothing else a reader printed can pass. */
export function cloudRows(cloud, jobs, nowMs) {
  const seen = new Map();
  return jobs.map((job) => {
    const native = String(job.id);
    let id = `${cloud.prefix}${native}`;
    if (!/^[\w.-]{1,60}$/.test(native) || !isSafeLabel(id, 120)) id = `${cloud.prefix}x${hash(native)}`;
    const count = (seen.get(id) ?? 0) + 1;
    seen.set(id, count);
    if (count > 1) id = `${id}-${count}`;
    const enabled = job.enabled === true;
    const next = Number.isFinite(job.nextRunMs) ? job.nextRunMs : null;
    const last = iso(job.lastRunMs);
    const failed = ['error', 'delivery_failed', 'blocked_config'].includes(job.lastStatus);
    const problems = [];
    if (enabled && failed) problems.push('failed');
    const stuck = enabled && job.running && Number.isFinite(job.runningSinceMs)
      && nowMs - job.runningSinceMs > stuckAfter(job.lastDurationMs);
    if (stuck) problems.push('stuck');
    else if (enabled && !job.running && ((next && nowMs - next > LATE_MS) || quiet(job, nowMs))) problems.push('late');
    if (enabled && !job.running && (job.broken || (!next && job.oneShot !== true))) problems.push('not scheduled');
    return { id, name: safeName(job.name) ?? `unnamed job ${id}`, ...nameKey(job.name), schedule: safeSchedule(job.schedule), enabled,
      oneShot: job.oneShot === true, lastRunAt: last,
      lastResult: failed ? 'failed' : last && job.lastStatus === 'ok' ? 'worked' : 'unknown', problems };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

/** One cloud's listing. A read that fails or returns nothing is a source problem, never a clean empty list. */
export function listing(cloud, read, nowMs) {
  let jobs = [], problem = null;
  try {
    const answer = read();
    jobs = cloudRows(cloud, answer.jobs, nowMs);
    if (answer.problem !== null) problem = PROBLEMS.has(answer.problem) ? answer.problem : 'unreadable';
  } catch {
    problem = 'unreachable';
  }
  if (!jobs.length) problem ??= 'no jobs found';
  return { version: 1, readAt: new Date(nowMs).toISOString(), sources: [{ name: cloud.source, jobs: jobs.length, problem }],
    vanished: [], jobs };
}

/** Same digest block as the server listing, replaced in one step so the checker never reads half of one. */
export function writeCloudListing(file, title, payload) {
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, `# ${title}\n\nWritten every 6 hours. Do not edit: a changed copy is refused.\n\n` +
    `\`\`\`json\n${JSON.stringify({ digest, payload }, null, 1)}\n\`\`\`\n`);
  fs.chmodSync(temporary, 0o644);
  fs.renameSync(temporary, file);
}

const execute = (command, args, input) => execFileSync(command, args,
  { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
// Login banners may come first; the answer is the last line.
const answerOf = (output) => JSON.parse(output.trim().split('\n').pop());
const beside = (file) => fileURLToPath(new URL(`./${file}`, import.meta.url));

/** The worker's SSH options with a fixed listing command in place of its dispatch command. */
export function hermesCommand(env = process.env) {
  const args = sshArgs(env);
  if (args.at(-1) !== REMOTE_COMMAND) throw new Error('unexpected ssh arguments');
  return [env.HERMES_CLOUD_SSH_EXE || 'ssh', [...args.slice(0, -1), 'python3 -I -']];
}

export function readers({ env = process.env, run = execute } = {}) {
  return {
    hermes: () => answerOf(run(...hermesCommand(env), fs.readFileSync(beside('paperclip_cloud_schedule_hermes.py'), 'utf8'))),
    openclaw: () => answerOf(run('python3', ['-I', '-B', beside('paperclip_cloud_schedule_openclaw.py')], '')),
  };
}

/** Read and write both clouds. Neither one's failure stops the other. */
export function collectClouds({ read = readers(), paths = {}, nowMs = Date.now() } = {}) {
  return Object.entries(CLOUDS).map(([key, cloud]) => {
    const payload = listing(cloud, read[key], nowMs);
    let written = true;
    try { writeCloudListing(paths[key] ?? cloud.path, cloud.title, payload); } catch { written = false; }
    return { key, jobs: payload.jobs.length, problem: payload.sources[0].problem, written };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const { key, jobs, problem, written } of collectClouds()) {
    console.log(`${key}: listed ${jobs} jobs${problem ? `, problem: ${problem}` : ''}${written ? '' : ', NOT written'}`);
    if (!written) process.exitCode = 1;
  }
}
