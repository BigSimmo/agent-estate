// Compares a schedule listing (what a machine's schedulers really hold, in the census format) with the register's
// `known` records. The collector only lists; unlisted and vanished are decided here. Pure apart from one file read.
import fs from 'node:fs';
import { HEADINGS, parseCensus } from './paperclip-automation-census.mjs';
import { checkStoreSendEgress } from './paperclip-phi.mjs';

export const LISTING_JOB = 'server-schedule-listing';
export const LISTING_PATH = '/var/lib/paperclip-schedules/server.md';
export const LISTING_UNREADABLE = 'server schedule listing unreadable';
export const CRON_SOURCES = ['system crontabs', 'user crontabs', 'cron folders'];
export const TIMER_SOURCE = 'systemd timers';
// Anything that could be a path, setting, address or secret. Listings reach an issue and a public register.
const UNSAFE = /[\\/=@]|:\/\/|[A-Za-z0-9+_]{20,}/;

export function isSafeLabel(value, max = 60) {
  const text = String(value ?? '');
  return text !== '' && text.length <= max && !UNSAFE.test(text) && !/[^\p{L}\p{N} .,:()&+_-]/u.test(text)
    && !checkStoreSendEgress(text).blocked;
}
const shownId = (id) => (isSafeLabel(id, 120) ? id : 'unreadable id');
const shownName = (job) => (isSafeLabel(job.name) ? job.name : `unnamed job ${shownId(job.id)}`);
const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The listing on disk, or null when there is none yet (ordinary missing evidence). Throws when it cannot be trusted. */
export function readListing(file, nowMs, maxSkewMs) {
  let body;
  try { body = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  return parseCensus(body, nowMs, maxSkewMs);
}

/** Pair each listed job with at most one known record: ids and aliases first, then the name, each record used once. */
function match(jobs, known) {
  const found = new Map(), used = new Set();
  const pair = (job, record) => { if (record && !used.has(record) && !found.has(job)) { found.set(job, record); used.add(record); } };
  for (const job of jobs) pair(job, known.find((r) => r.labels.some((label) => norm(label) === norm(job.id))));
  for (const job of jobs) pair(job, known.find((r) => !used.has(r) && norm(r.name) === norm(job.name)));
  return { found, used };
}

/** Findings as Markdown lines. `known` undefined skips the comparison; `covered` ids report their own failures. */
export function listingFindings(listing, known, covered = new Set()) {
  const lines = [];
  const section = (title, items) => { if (items.length) lines.push(`**${title}**`, ...items.map((item) => `- ${item}`), ''); };
  const { found, used } = known ? match(listing.jobs, known) : { found: new Map(), used: new Set() };
  const problems = (job) => {
    const record = found.get(job);
    const all = new Set(job.problems);
    all.delete('unlisted');
    // A failure alerts only for a record the checker watches. The page shows the rest.
    if (!record?.checked || record.labels.some((label) => covered.has(norm(label)))) all.delete('failed');
    if (known && !record) all.add('unlisted');
    if (record?.expected && !job.enabled) all.add('not scheduled');
    return all;
  };
  const listed = listing.jobs.map((job) => [job, problems(job)]);
  for (const [problem, title] of HEADINGS) {
    section(title, listed.filter(([, all]) => all.has(problem)).map(([job]) => `${shownName(job)} (${shownId(job.id)})`));
  }
  // A source that was not fully read cannot show that its jobs are gone.
  const unread = (name) => { const source = listing.sources.find((s) => s.name === name); return !source || Boolean(source.problem); };
  const timers = unread(TIMER_SOURCE), cron = CRON_SOURCES.some(unread);
  section('In the automation list but gone from its scheduler', (known ?? []).filter((r) => r.expected && !used.has(r)).flatMap((r) => {
    const label = r.labels.find((l) => (l.startsWith('server-timer-') && !timers) || (l.startsWith('server-cron-') && !cron));
    return label ? [shownId(label)] : [];
  }));
  section('Could not be read', [TIMER_SOURCE, ...CRON_SOURCES].filter(unread).map((name) => {
    const problem = listing.sources.find((s) => s.name === name)?.problem;
    return `${name}: ${problem ? (isSafeLabel(problem) ? problem : 'unreadable') : 'missing from the listing'}`;
  }));
  return lines;
}

/** Page section: when it was read, how much, and what needs attention, including failures that do not alert. */
export function listingSection(listing, known, covered) {
  const failed = listing.jobs.filter((job) => job.problems.includes('failed'));
  return ['## Server timers and cron', '', `Read ${new Date(listing.readAt).toISOString()}. ${listing.jobs.length} listed, ` +
    `${Number(listing.skipped) || 0} system timers skipped.`, '',
  ...(known ? [] : ['Not compared with the automation list: this copy of the list has no `known` section.', '']),
  ...listingFindings(listing, known, covered),
  ...(failed.length ? ['Last run failed (all listed):', ...failed.map((job) => `- ${shownName(job)} (${shownId(job.id)})`), ''] : [])];
}

/** Run evidence for records that ask for it with `evidenceFrom: "listing"`. Only a finished, successful or failed run counts. */
export function listingEvidence(listing, jobs) {
  const out = {};
  for (const job of jobs) {
    if (job.evidenceFrom !== 'listing') continue;
    const labels = [job.id, ...(job.aliases ?? [])].map(norm);
    const row = listing.jobs.find((r) => labels.includes(norm(r.id)));
    const ms = Date.parse(row?.lastRunAt);
    if (Number.isFinite(ms) && ['worked', 'failed'].includes(row.lastResult)) out[job.id] = { lastRunAt: ms, failed: row.lastResult === 'failed' };
  }
  return out;
}
