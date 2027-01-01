// Reads the daily cloud census (JOSA-770 document `schedule-census`, written by registry/census.py): every
// scheduled job GitHub and Claude really hold, with its last run and anything wrong. Pure functions, no writes.
import { createHash } from 'node:crypto';

export const CENSUS_KEY = 'schedule-census';
export const CENSUS_JOB = 'cloud-schedule-census';
const RAN = new Set(['worked', 'started', 'failed']);
// Without either of these the census is mostly blind, so a missing one is a finding, not a coverage note.
const CORE_SOURCES = ['GitHub', 'Claude'];
export const HEADINGS = [
  ['unlisted', 'Running but not in the automation list'],
  ['late', 'Missed its last scheduled run'],
  ['stuck', 'Marked as running for far too long, so it does nothing'],
  ['not scheduled', 'No longer scheduled: switched off or no next run'],
  ['failed', 'Last run failed'],
  ['switched off by GitHub', 'Switched off by GitHub because its repository was inactive'],
  ['schedule not understood', 'Schedule not understood, so lateness is unknown'],
];
// Names come from other systems: keep them from breaking the page or carrying markup into an issue.
const plain = (value) => String(value ?? '').replace(/[^\p{L}\p{N} .,:()&+/_-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

/** The census in a document body. Throws when it is missing, altered, malformed or dated in the future. */
export function parseCensus(body, nowMs, maxSkewMs) {
  const block = /```json\n([\s\S]*?)\n```/.exec(String(body ?? ''));
  if (!block) throw new Error('no census block');
  const { digest, payload } = JSON.parse(block[1]);
  if (createHash('sha256').update(JSON.stringify(payload)).digest('hex') !== digest) throw new Error('digest does not match');
  const readAt = Date.parse(payload.readAt);
  if (payload.version !== 1 || !Number.isFinite(readAt) || readAt > nowMs + maxSkewMs) throw new Error('bad version or time');
  if (!Array.isArray(payload.jobs) || !payload.jobs.length || !Array.isArray(payload.sources) || !Array.isArray(payload.vanished)) {
    throw new Error('incomplete census');
  }
  // One malformed row must make the census unreadable, not stop the whole check.
  const text = (value) => typeof value === 'string' && value !== '';
  const textOrNull = (value) => value === null || text(value);
  if (!payload.jobs.every((job) => text(job?.id) && text(job.name) && text(job.lastResult) && textOrNull(job.lastRunAt)
      && Array.isArray(job.problems) && job.problems.every(text))
    || !payload.sources.every((source) => text(source?.name) && textOrNull(source.problem)) || !payload.vanished.every(text)) {
    throw new Error('malformed census row');
  }
  return { ...payload, readAt };
}

/** Last runs the census saw, as [label, ms, failed, only started]. Runs with an unknown result are no evidence. */
export function censusEvidence(census) {
  return census.jobs.map((job) => [job.id, RAN.has(job.lastResult) ? Date.parse(job.lastRunAt) : NaN,
    job.lastResult === 'failed', job.lastResult === 'started'])
    .filter(([, ms]) => Number.isFinite(ms));
}

/** Findings as Markdown lines, or [] when nothing needs doing. Holds no times, so an unchanged finding never rewrites its alert. */
// `covered` holds the names of jobs with their own direct check, so their run problems are not alerted twice.
export function censusFindings(census, covered = new Set()) {
  const lines = [];
  const section = (title, items) => { if (items.length) lines.push(`**${title}**`, ...items.map((item) => `- ${item}`), ''); };
  for (const [problem, title] of HEADINGS) {
    section(title, census.jobs.filter((job) => job.problems?.includes(problem)
      && !(['late', 'failed', 'switched off by GitHub'].includes(problem) && covered.has(job.id.toLowerCase()))).map((job) => `${plain(job.name)} (${plain(job.id)})`));
  }
  section('In the automation list but gone from its scheduler', census.vanished.map(plain));
  section('Could not be read', [
    ...census.sources.filter((source) => source.problem && (CORE_SOURCES.includes(source.name) || !source.problem.startsWith('not read:')))
      .map((source) => `${plain(source.name)}: ${plain(source.problem)}`),
    ...CORE_SOURCES.filter((name) => !census.sources.some((source) => source.name === name)).map((name) => `${name}: missing from the census`),
  ]);
  return lines;
}

/** Page section: what was read, when, and what is still not covered. */
export function censusSection(census) {
  return ['## Read straight from the schedulers', '', `Read ${new Date(census.readAt).toISOString()}.`, '',
    ...census.sources.map((source) => `- ${plain(source.name)}: ${source.problem?.startsWith('not read:') ? plain(source.problem) :
      `${Number(source.jobs) || 0} scheduled jobs${source.problem ? `, partly unreadable (${plain(source.problem)})` : ''}`}`),
    '', ...censusFindings(census)];
}
