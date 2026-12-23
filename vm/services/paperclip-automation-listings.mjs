// Compares a schedule listing (what a machine's schedulers really hold, in the census format) with the register's
// `known` records. The collector only lists; unlisted and vanished are decided here. Pure apart from one file read.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { HEADINGS, parseCensus } from './paperclip-automation-census.mjs';
import { checkStoreSendEgress } from './paperclip-phi.mjs';

export const LISTING_JOB = 'server-schedule-listing';
export const LISTING_PATH = '/var/lib/paperclip-schedules/server.md';
export const CRON_SOURCES = ['system crontabs', 'user crontabs', 'cron folders'];
export const TIMER_SOURCE = 'systemd timers';
/**
 * One entry per listing. `groups` ties a record's id prefix to the sources that must be fully read before the record
 * can be called gone. `optIn`: the job record must also say `"listing": true`. `native`: ids without the prefix are
 * the scheduler's own, and records may name them bare. `whole`: one source, so every record on the host belongs to it.
 */
export const LISTINGS = {
  server: { job: LISTING_JOB, path: LISTING_PATH, heading: 'Server timers and cron', hosts: ['paperclip-vm'],
    groups: [{ prefix: 'server-timer-', sources: [TIMER_SOURCE] }, { prefix: 'server-cron-', sources: CRON_SOURCES }] },
  'hermes-cloud': { job: 'hermes-cloud-cron-jobs', path: '/var/lib/paperclip-schedules/hermes-cloud.md',
    heading: 'Hermes Cloud cron jobs', hosts: ['hermes-cloud', 'Hermes Cloud'], optIn: true, native: true, whole: true,
    groups: [{ prefix: 'hermes-cloud-', sources: ['Hermes Cloud cron'] }] },
  'openclaw-cloud': { job: 'openclaw-cloud-cron-jobs', path: '/var/lib/paperclip-schedules/openclaw-cloud.md',
    heading: 'OpenClaw Cloud cron jobs', hosts: ['openclaw-cloud', 'OpenClaw Cloud'], optIn: true, native: true, whole: true,
    groups: [{ prefix: 'openclaw-cloud-', sources: ['OpenClaw Cloud cron'] }] },
  // Comparison settings only. How the PC's list reaches the checker is undecided: no path, no job, never read.
  pc: { heading: 'PC scheduled jobs', hosts: ['pc', 'Hermes Local', 'Codex', 'Codex dev', 'codex-automation', 'Claude Desktop'],
    optIn: true, native: true,
    groups: [{ prefix: 'pc-', sources: ['Windows Task Scheduler'] }, { prefix: 'hermes-local-', sources: ['Hermes Local cron'] },
      { prefix: 'codex-', sources: ['Codex automations'] }, { prefix: 'claude-desktop-', sources: ['Claude Desktop scheduled tasks'] }] },
};
export const unreadableReason = (key) => `${key} schedule listing unreadable`;
// Anything that could be a path, setting, address or secret. Listings reach an issue and a public register.
const UNSAFE = /[\\/=@]|:\/\/|[A-Za-z0-9+_]{20,}/;

export function isSafeLabel(value, max = 60) {
  const text = String(value ?? '');
  return text !== '' && text.length <= max && !UNSAFE.test(text) && !/[^\p{L}\p{N} .,:()&+_-]/u.test(text)
    && !checkStoreSendEgress(text).blocked;
}
// An underscore part that reads as a word or a short number (R2, x64, 2h, a port), never a mixed key-like run.
const WORD_PART = /^(\p{L}+|\d{1,5}|\p{L}\d{1,3}|\d{1,3}\p{L})$/u;

/**
 * The one rule for showing a job name. A safe label that is not a command switch or a sentence (likely a prompt).
 * Task names are often joined by `_`, so a long run of plain words and short numbers is read as separate words.
 */
export function isSafeName(value) {
  const text = String(value ?? '');
  const runs = text.match(/[A-Za-z0-9+_]{20,}/g) ?? [];
  if (!runs.every((run) => run.includes('_') && run.split('_').every((part) => part === '' || WORD_PART.test(part)))) return false;
  const view = text.replace(/_/g, ' ');
  return isSafeLabel(view) && !/(^|\s)-{1,2}\p{L}/u.test(view) && view.trim().split(/\s+/).length <= 8
    && !checkStoreSendEgress(text).blocked;
}

const shownId = (id) => (isSafeLabel(id, 120) ? id : 'unreadable id');
const shownName = (job) => (isSafeName(job.name) ? job.name : `unnamed job ${shownId(job.id)}`);
const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const digest = (value) => createHash('sha256').update(norm(value)).digest('hex').slice(0, 16);
/** Lets a name that may not be shown still match its record: a collector writes this beside the replaced name. */
export const nameKey = (name) => (norm(name) ? { nameKey: digest(name) } : {});
/** The ids a listed row answers to: its own and, for a scheduler's own id, the bare form. */
const rowIds = (id, spec) => {
  const prefix = spec.native && spec.groups.find((g) => id.startsWith(g.prefix))?.prefix;
  return (prefix ? [id, id.slice(prefix.length)] : [id]).map(norm);
};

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
function match(jobs, known, spec) {
  const found = new Map(), used = new Set();
  const pair = (job, record) => { if (record && !used.has(record) && !found.has(job)) { found.set(job, record); used.add(record); } };
  // Recurring jobs go first, so a one-shot namesake cannot take their record.
  const ordered = [...jobs].sort((a, b) => Number(a.oneShot === true) - Number(b.oneShot === true));
  for (const job of ordered) {
    const ids = rowIds(job.id, spec);
    pair(job, known.find((r) => r.labels.some((label) => ids.includes(norm(label)))));
  }
  for (const job of ordered) {
    const key = job.nameKey ?? digest(job.name);
    // Outside the server list an alias may be the task's own name.
    pair(job, known.find((r) => !used.has(r) && [r.name, ...(spec.native ? r.labels : [])].some((name) => digest(name) === key)));
  }
  return { found, used };
}

/** Findings as Markdown lines. `known` undefined skips the comparison; `covered` ids report their own failures. */
export function listingFindings(listing, known, covered = new Set(), spec = LISTINGS.server) {
  const lines = [];
  const section = (title, items) => { if (items.length) lines.push(`**${title}**`, ...items.map((item) => `- ${item}`), ''); };
  const { found, used } = known ? match(listing.jobs, known, spec) : { found: new Map(), used: new Set() };
  const problems = (job) => {
    const record = found.get(job);
    const all = new Set(job.problems);
    all.delete('unlisted');
    // A failure alerts only for a record the checker watches. The page shows the rest.
    if (!record?.checked || record.labels.some((label) => covered.has(norm(label)))) all.delete('failed');
    if (known && !record) all.add('unlisted');
    if (record?.expected && !job.enabled) all.add('not scheduled');
    // A one-shot job comes and goes by design.
    if (job.oneShot === true) { all.delete('unlisted'); all.delete('not scheduled'); }
    return all;
  };
  const listed = listing.jobs.map((job) => [job, problems(job)]);
  for (const [problem, title] of HEADINGS) {
    section(title, listed.filter(([, all]) => all.has(problem)).map(([job]) => `${shownName(job)} (${shownId(job.id)})`));
  }
  // A source that was not fully read cannot show that its jobs are gone.
  const unread = (name) => { const source = listing.sources.find((s) => s.name === name); return !source || Boolean(source.problem); };
  const readable = (group) => !group.sources.some(unread);
  section('In the automation list but gone from its scheduler', (known ?? []).filter((r) => r.expected && !used.has(r)).flatMap((r) => {
    // The listing's own record is not a job in the scheduler.
    const labels = r.labels.filter((l) => l !== spec.job);
    let label = labels.find((l) => spec.groups.some((g) => l.startsWith(g.prefix) && readable(g)));
    if (!label && spec.whole && labels.length === r.labels.length && readable(spec.groups[0])) [label] = labels;
    return label ? [shownId(label)] : [];
  }));
  const names = spec.groups.flatMap((g) => g.sources);
  section('Could not be read', names.filter(unread).map((name) => {
    const problem = listing.sources.find((s) => s.name === name)?.problem;
    return `${name}: ${problem ? (isSafeLabel(problem) ? problem : 'unreadable') : 'missing from the listing'}`;
  }));
  return lines;
}

/** Page section: when it was read, how much, and what needs attention, including failures that do not alert. */
export function listingSection(listing, known, covered, spec = LISTINGS.server) {
  const failed = listing.jobs.filter((job) => job.problems.includes('failed'));
  const skipped = spec === LISTINGS.server ? `, ${Number(listing.skipped) || 0} system timers skipped` : '';
  return [`## ${spec.heading}`, '', `Read ${new Date(listing.readAt).toISOString()}. ${listing.jobs.length} listed${skipped}.`, '',
  ...(known ? [] : ['Not compared with the automation list: this copy of the list has no `known` section.', '']),
  ...listingFindings(listing, known, covered, spec),
  ...(failed.length ? ['Last run failed (all listed):', ...failed.map((job) => `- ${shownName(job)} (${shownId(job.id)})`), ''] : [])];
}

/** Run evidence for records that ask for it with `evidenceFrom: "listing"`. Only a finished, successful or failed run counts. */
export function listingEvidence(listing, jobs, spec = LISTINGS.server) {
  const out = {};
  for (const job of jobs) {
    if (job.evidenceFrom !== 'listing') continue;
    const labels = [job.id, ...(job.aliases ?? [])].map(norm);
    // A bare native id counts only on the listing's own host.
    const row = listing.jobs.find((r) => (spec.hosts.includes(job.host) ? rowIds(r.id, spec) : [norm(r.id)])
      .some((id) => labels.includes(id)));
    const ms = Date.parse(row?.lastRunAt);
    if (Number.isFinite(ms) && ['worked', 'failed'].includes(row.lastResult)) out[job.id] = { lastRunAt: ms, failed: row.lastResult === 'failed' };
  }
  return out;
}
