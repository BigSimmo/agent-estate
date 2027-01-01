// Automation register checker (cloud side, read-only against the register and the JOSA-770 documents).
// Reads the generated automation register plus the JOSA-770 Schedule directory documents (split by source:
// agents, projects, windows-a-l, windows-m-z by default), raises ONE
// "Automation stale: <id>" issue per active job whose last evidence is older than its expected max gap,
// auto-closes it when fresh again, and refreshes the separate JOSA-770 "Automation freshness" document.
// A job whose last recorded run failed is reported as failed, never as fresh. A cancelled alert only pauses:
// after CANCELLED_ALERT_PAUSE_MS a job that is still failing gets a new alert. An alert closed while the job is still
// late comes back after CLOSED_STALE_PAUSE_MS, or sooner if the job reported and stopped again. A job that has never
// reported and has no first-evidence deadline has nothing to be late against: it is listed, not alerted.
// Called by paperclip-sweeper.mjs on its normal schedule. Dry run writes nothing. Node 24 ESM, zero deps.
import fs from 'node:fs';
import { CENSUS_JOB, CENSUS_KEY, censusEvidence, censusFindings, censusSection, parseCensus } from './paperclip-automation-census.mjs';
import { SIGNIN_JOB, SIGNIN_UNREADABLE, readSignins, signinFindings, signinSection } from './paperclip-connector-signins.mjs';
import { DIRECT_UNREADABLE, directJobs, PROOF_JOB, readDirectChecks } from './paperclip-automation-direct-checks.mjs';
import { LISTINGS, listingEvidence, listingFindings, listingSection, readListing,
  unreadableReason } from './paperclip-automation-listings.mjs';
import { checkStoreSendEgress } from './paperclip-phi.mjs';

export const STALE_TITLE_PREFIX = 'Automation stale: ';
export const DEFAULT_REGISTER_PATH = '/opt/paperclip/automation-register.json';
export const DEFAULT_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const OVERVIEW_KEY = 'automation-freshness';
const HUB_OVERVIEW_KEY = 'overview';
const FLEET_REGISTER_JOB = 'codex-fleet-automation-register';
const LOCAL_CHATS_JOB = 'codex-refresh-local-chats';
const LOCAL_CHATS_RECEIPT_ISSUE = 'JOSA-722';
// Live JOSA-770 holds the Schedule directory as split documents (19 Dec 2026). Override with
// PAPERCLIP_AUTOMATION_DOC_KEYS (comma separated). Every listed document must be readable.
export const DEFAULT_DOC_KEYS = Object.freeze(['agents', 'projects', 'windows-a-l', 'windows-m-z']);
// Directory times without an offset ("2026-12-18 09:38") are Perth local time; Perth has no DST.
export const NAIVE_TIME_OFFSET = '+08:00';
// Evidence later than this past the check time is ignored (a typo cannot keep a job fresh).
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_CREATES_PER_PASS = 5;
// Cancelling an alert means "not now", not "never tell me again".
export const CANCELLED_ALERT_PAUSE_MS = 3 * 24 * 60 * 60 * 1000;
// Closing a late job's alert does not make the job run, so the alert comes back after this long.
export const CLOSED_STALE_PAUSE_MS = 7 * 24 * 60 * 60 * 1000;
// The outside watch is withheld when no complete check has finished for this long.
export const COMPLETE_CHECK_MAX_AGE_MS = 3 * 60 * 60 * 1000;
// The reviewed register on the default branch. Public, read without a key.
export const REVIEWED_REGISTER_URL = 'https://raw.githubusercontent.com/BigSimmo/agent-estate/review-base/docs/automation-register.json';
const MAX_REGISTER_BYTES = 2 * 1024 * 1024;
const FAILED_RUN_RE = /^(?:error|failed|failure|timed out)\b/i;
const NEEDS_ALERT = new Set(['stale', 'failed', 'unreadable', 'attention']);
// A job whose own evidence source cannot be read for this long gets an alert of its own.
export const UNREADABLE_ALERT_MS = 24 * 60 * 60 * 1000;
const UNREADABLE_SOURCES = new Set(['GitHub scheduled runs unreadable', 'scheduled receipt source unreadable', 'schedule census unreadable', ...Object.keys(LISTINGS).map(unreadableReason), SIGNIN_UNREADABLE, ...DIRECT_UNREADABLE]);
// These leave the check itself complete. An unreadable single source is alerted per job instead (UNREADABLE_ALERT_MS).
const REPORTED_ONLY = new Set(['duplicate open alerts require confirmation', 'create cap reached', ...UNREADABLE_SOURCES]);
const OPEN = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'];
const KNOWN = (v) => v !== undefined && v !== null && String(v).toLowerCase() !== 'unknown' && v !== '';
const EDGE_INBOX_JOB = 'edge-hub-inbox-drain';
const AGENT_MERGE_JOB = 'gha-ai-rules-agent-approved-merge';
const AGENT_MERGE_RUNS = 'https://api.github.com/repos/BigSimmo/ai-rules/actions/workflows/agent-approved-merge.yml/runs?event=schedule&status=success&per_page=1';

export async function readEdgeInboxEvidence(nowMs, request = fetch) {
  try {
    const response = await request('https://edge.joshsimpson.me/health', {
      redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (!response.ok) return undefined;
    const body = await response.json();
    const timestamp = typeof body.inboxDrainCompletedAt === 'string' ? Date.parse(body.inboxDrainCompletedAt) : NaN;
    if (body.service === 'josh-edge-hub' && body.ok === true &&
        Number.isFinite(timestamp) && timestamp <= nowMs + 60_000) return timestamp;
  } catch { /* no current evidence */ }
  return undefined;
}

// null means GitHub confirmed there are no successful runs. undefined means the lookup failed.
async function readAgentMergeEvidence(nowMs, request) {
  try {
    const response = await request(AGENT_MERGE_RUNS, {
      redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (!response.ok) return undefined;
    const { total_count, workflow_runs } = await response.json();
    if (!Array.isArray(workflow_runs)) return undefined;
    if (total_count === 0 && workflow_runs.length === 0) return null;
    const run = workflow_runs[0];
    if (run?.event !== 'schedule' || run.status !== 'completed' || run.conclusion !== 'success') return undefined;
    const timestamp = Date.parse(run.created_at);
    if (Number.isFinite(timestamp) && timestamp <= nowMs + MAX_FUTURE_SKEW_MS) return timestamp;
  } catch { /* hold the alert when GitHub cannot be read */ }
  return undefined;
}

export function validateRegister(reg) {
  if (!reg || !Array.isArray(reg.jobs)) throw new Error('register has no jobs array');
  // An empty register would close every open stale issue, so refuse it.
  if (reg.jobs.length === 0) throw new Error('register has an empty jobs array');
  const seen = new Set();
  for (const job of reg.jobs) {
    if (!job.id || seen.has(job.id)) throw new Error(`register id missing or duplicated: ${job.id}`);
    seen.add(job.id);
  }
  return reg;
}

export function loadRegister(file) {
  return validateRegister(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * Prefer the reviewed register over the copy installed on this machine, so a merged change takes effect
 * without a separate install. Data only: nothing in it is executed. Falls back to the installed copy when the
 * reviewed one is unreadable, invalid, or would stop watching more than a quarter of the active jobs at once.
 * Returns { register, check: { source, matches, problem } }; `matches` is null when it could not be confirmed.
 */
export async function resolveRegister(installed, { request = fetch, url = REVIEWED_REGISTER_URL } = {}) {
  const keep = (problem) => ({ register: installed, check: { source: 'installed', matches: null, problem } });
  let reviewed;
  try {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), cache: 'no-store' });
    if (!response.ok) return keep(`reviewed list unreadable (HTTP ${response.status})`);
    const text = await response.text();
    if (text.length > MAX_REGISTER_BYTES) return keep('reviewed list is too large');
    reviewed = validateRegister(JSON.parse(text));
  } catch {
    return keep('reviewed list unreadable or invalid');
  }
  const active = (reg) => reg.jobs.filter((job) => job.status === 'active' && Number(job.maxGapMinutes) > 0).map((job) => job.id);
  const kept = new Set(active(reviewed));
  const before = active(installed);
  const dropped = before.filter((id) => !kept.has(id));
  if (dropped.length > before.length / 4) {
    return keep(`reviewed list stops watching ${dropped.length} of ${before.length} active jobs`);
  }
  const matches = JSON.stringify(reviewed) === JSON.stringify(installed);
  return { register: reviewed, check: { source: 'reviewed', matches, problem: null } };
}

/** Parse PAPERCLIP_AUTOMATION_DOC_KEYS. Invalid or empty input falls back to the defaults. */
export function parseDocKeys(value) {
  const keys = String(value ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  if (!keys.length || keys.some((k) => !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(k))) return [...DEFAULT_DOC_KEYS];
  return [...new Set(keys)];
}

/** Normalise a row label or register id/alias for matching: markdown unescaped, trimmed, case-insensitive. */
export function normaliseKey(value) {
  return String(value ?? '').replace(/\\(.)/g, '$1').replace(/^`|`$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;
const NAIVE_RE = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?![\d.:]|\s*(?:Z|[+-]\d{2}))/g;
const SEPARATOR_RE = /^\|?\s*:?-{3,}/;

/** Every timestamp in a cell, as ms. ISO times keep their offset; bare "YYYY-MM-DD HH:MM" is Perth time. */
function cellTimes(cell) {
  const text = String(cell ?? '');
  const out = [];
  for (const m of text.matchAll(ISO_RE)) out.push(Date.parse(m[0]));
  for (const m of text.replace(ISO_RE, ' ').matchAll(NAIVE_RE)) {
    out.push(Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${NAIVE_TIME_OFFSET}`));
  }
  return out.filter(Number.isFinite);
}

const splitRow = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/**
 * Parse Schedule directory documents into { normalised label -> last evidence ms }.
 * Live shape (JOSA-770, 19 Dec 2026): "| Source and ID | Job | Schedule | State and evidence | Last | Next |"
 * where the first cell is "<Source> <16-hex id>" and Last is Perth local time. Each row is stored under
 * the whole first cell, its 16-hex id and the Job name. Only "Last…" columns (and "Last trigger <ISO>"
 * text) count as evidence; "Next" times never do. Tables without a Last column fall back to the original
 * format: "| id | ... ISO time ... |" (first cell is the id, the newest time in the other cells counts).
 * A fenced JSON block {"jobs":{"id":{"lastEvidenceAt":"..."}}} is also read.
 */
export function parseDirectory(body) {
  return readDirectory(body).evidence;
}

/** parseDirectory plus `failed`: { normalised label -> time } for rows whose newest run is recorded as an error. */
export function readDirectory(body) {
  const out = new Map();
  const failed = new Map();
  const text = String(body ?? '');
  const put = (label, ms, runFailed = false) => {
    const key = normaliseKey(label);
    if (!key || !Number.isFinite(ms)) return;
    if (!out.has(key) || ms > out.get(key)) { out.set(key, ms); failed.delete(key); }
    if (runFailed && ms === out.get(key)) failed.set(key, ms);
  };
  for (const block of text.matchAll(/```json\s*([\s\S]*?)```/g)) {
    try {
      const jobs = JSON.parse(block[1])?.jobs ?? {};
      for (const [id, v] of Object.entries(jobs)) put(id, Date.parse(typeof v === 'string' ? v : v?.lastEvidenceAt));
    } catch { /* malformed block ignored */ }
  }
  const lines = text.split('\n');
  let header = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) { header = null; continue; }
    if (SEPARATOR_RE.test(line.replace(/^\|\s*/, '|'))) continue;
    const cells = splitRow(line);
    if (SEPARATOR_RE.test(String(lines[i + 1] ?? '').trim())) {
      // Header row: remember which columns hold the job name and the last-run evidence.
      const names = cells.map((c) => c.toLowerCase());
      header = {
        job: names.findIndex((n) => /^(job|name|task)$/.test(n)),
        state: names.findIndex((n) => /^(state|status|result)\b/.test(n)),
        last: names.map((n, idx) => (/^last\b/.test(n) ? idx : -1)).filter((idx) => idx > 0),
        next: names.map((n, idx) => (/^next\b/.test(n) ? idx : -1)).filter((idx) => idx > 0),
      };
      if (cellTimes(line).length === 0) continue;
    }
    const evidenceCells = header?.last.length ? header.last.map((idx) => cells[idx])
      : cells.slice(1).filter((_, idx) => !header?.next.includes(idx + 1));
    const times = evidenceCells.flatMap(cellTimes);
    for (const m of line.matchAll(/last (?:trigger|run)[:\s]+(\S+)/gi)) times.push(...cellTimes(m[1]));
    if (!times.length) continue;
    const newest = Math.max(...times);
    // The state cell is " · " separated, for example "observed · Enabled · error as of 2026-12-21 09:32".
    const runFailed = header?.state > 0 &&
      String(cells[header.state] ?? '').split('·').some((part) => FAILED_RUN_RE.test(part.trim()));
    put(cells[0], newest, runFailed);
    for (const hex of cells[0].match(/\b[0-9a-f]{16}\b/gi) ?? []) put(hex, newest, runFailed);
    if (header && header.job > 0) put(cells[header.job], newest, runFailed);
  }
  return { evidence: out, failed };
}

/** The register id plus any aliases, normalised. */
export function jobLabels(job) {
  return [job.id, ...(Array.isArray(job.aliases) ? job.aliases : [])].map(normaliseKey).filter(Boolean);
}

/** Newest directory evidence for a job (id or alias match), ignoring times too far in the future. */
export function directoryEvidence(job, directory, nowMs) {
  const seen = jobLabels(job).map((k) => directory.get(k))
    .filter((ms) => Number.isFinite(ms) && ms <= nowMs + MAX_FUTURE_SKEW_MS);
  return seen.length ? Math.max(...seen) : undefined;
}

/**
 * `selfEvidence` maps job ids to a timestamp or { lastRunAt, missingSettings }. A job named there has its own check,
 * so finding nothing is a fault. So is finding nothing after `firstEvidenceDueAt`.
 * `reported` maps job ids to the last evidence seen on earlier passes.
 */
export function evaluateJobs(register, directory, nowMs, selfEvidence = {}, { ignoreDirectory = new Set(), failedRuns = new Map(), reported = {}, pcOffMs = () => 0 } = {}) {
  const results = [];
  for (const job of register.jobs) {
    const base = { id: job.id, owner: job.owner, host: job.host, status: job.status };
    if (job.status !== 'active') { results.push({ ...base, state: job.status }); continue; }
    const gap = Number(job.maxGapMinutes);
    if (!Number.isFinite(gap) || gap <= 0) { results.push({ ...base, state: 'unmonitored' }); continue; }
    const fromDirectory = ignoreDirectory.has(job.id) ? undefined : directoryEvidence(job, directory, nowMs);
    const evidence = selfEvidence[job.id];
    const seen = [fromDirectory, evidence?.lastRunAt ?? evidence].filter(Number.isFinite);
    if (evidence?.missingSettings?.length) base.missingSettings = evidence.missingSettings;
    if (evidence?.findings?.length) base.findings = evidence.findings;
    // Planned sleep: no new alert, and an open one is left alone.
    if (evidence?.hold) {
      results.push({ ...base, state: 'held', maxGapMinutes: gap,
        lastEvidenceAt: seen.length ? new Date(Math.max(...seen)).toISOString() : null });
      continue;
    }
    if (!seen.length) {
      const due = Date.parse(job.firstEvidenceDueAt);
      const last = reported[job.id];
      if (job.host === 'pc' && Number.isFinite(last) && !Object.hasOwn(selfEvidence, job.id) && (nowMs - last - pcOffMs(last)) / 60000 <= gap && pcOffMs(last) > 0) {
        results.push({ ...base, state: 'held', maxGapMinutes: gap, lastEvidenceAt: new Date(last).toISOString() });
        continue;
      }
      // Time with the PC off, from one gap before the deadline, moves that deadline too. A stale or failed check still shows.
      if (job.host === 'pc' && nowMs >= due && !Number.isFinite(last) && !evidence?.stale && !evidence?.failed && nowMs - pcOffMs(due - gap * 60000) < due) {
        results.push({ ...base, state: 'held', maxGapMinutes: gap, lastEvidenceAt: null });
        continue;
      }
      const state = nowMs < due && !evidence?.stale ? 'awaiting-first-evidence'
        : Number.isFinite(due) || Number.isFinite(last) || Object.hasOwn(selfEvidence, job.id) ? 'stale' : 'never-reported';
      results.push({ ...base, state, maxGapMinutes: gap, ageMinutes: null,
        lastEvidenceAt: Number.isFinite(last) ? new Date(last).toISOString() : null,
        ...(state === 'awaiting-first-evidence' ? { firstEvidenceDueAt: new Date(due).toISOString() } : {}) });
      continue;
    }
    const last = Math.max(...seen);
    const age = Math.max(0, Math.round((nowMs - last) / 60000));
    // A failed run is not a healthy one. Newer direct evidence of a success clears it.
    const runFailed = last === fromDirectory && jobLabels(job).some((k) => failedRuns.get(k) === last);
    // Time with the PC off doesn't count towards a PC job being late. Its own failure or stale check still shows.
    if (job.host === 'pc' && age > gap && age - pcOffMs(last) / 60000 <= gap && !evidence?.stale && !evidence?.failed && !runFailed) {
      results.push({ ...base, state: 'held', maxGapMinutes: gap, lastEvidenceAt: new Date(last).toISOString() });
      continue;
    }
    results.push({ ...base, state: evidence?.stale || age > gap ? 'stale' : runFailed || evidence?.failed ? 'failed' : 'fresh', maxGapMinutes: gap,
      lastEvidenceAt: new Date(last).toISOString(), ageMinutes: age });
  }
  return results;
}

export function staleIssueTitle(id) { return `${STALE_TITLE_PREFIX}${id}`; }

const alertOpening = (id, state) => `Automation \`${id}\` ${{ failed: 'ran, but its last run failed.',
  unreadable: 'could not be checked: its evidence source is unreadable.',
  attention: 'found something that needs attention.' }[state] ?? 'has no fresh evidence.'}`;
// The last one is how `attention` alerts opened before the sign-in tests used them too.
const alertOpenings = (id) => [...[...NEEDS_ALERT].map((state) => alertOpening(id, state)), `Automation \`${id}\` found scheduled jobs that need attention.`];
// Written when the checker itself cancels an alert, so its own cancellation is never mistaken for a person's.
const checkerCancelled = (id) => `Automation \`${id}\` is no longer checked.`;

const LAST_EVIDENCE = /^- Last evidence: (.+)$/m;

/** True when a closed alert was about this same lateness: the job has not reported since. Any doubt is false. */
function sameStaleness(entry, prior) {
  const text = prior.description ?? '';
  if (entry.state !== 'stale' || !text.startsWith(alertOpening(entry.id, 'stale'))) return false;
  const recorded = LAST_EVIDENCE.exec(text)?.[1];
  const since = recorded === 'none recorded' ? -Infinity
    : Date.parse(recorded ?? prior.cancelledAt ?? prior.completedAt ?? prior.updatedAt);
  return !Number.isNaN(since) && !(Date.parse(entry.lastEvidenceAt) > since);
}

export function staleIssueBody(job, entry, register, nowMs) {
  return [
    alertOpening(job.id, entry.state),
    '',
    ...(entry.findings ?? []),
    `- Owner: ${job.owner || 'unknown'} · Host: ${job.host || 'unknown'}`,
    `- Schedule: ${job.schedule?.cron ?? 'unknown'} (${job.schedule?.tz ?? 'unknown'})`,
    `- Purpose: ${job.purpose ?? 'unknown'}`,
    `- Expected max gap: ${entry.maxGapMinutes} min`,
    `- Last evidence: ${entry.lastEvidenceAt ?? 'none recorded'}`,
    ...(entry.missingSettings?.length
      ? [`- Skipped: missing settings ${entry.missingSettings.join(', ')}`]
      : []),
    `- How to tell it ran: ${job.evidence ?? 'unknown'}`,
    `- Undo / disable: ${job.undo ?? 'unknown'}`,
    '',
    // No check time or age here: the body must stay stable between passes so an open issue
    // is only PATCHed when something real changes (new evidence, new schedule, new owner).
    `Checked against the ${register.hubIssue || 'JOSA-770'} Schedule directory documents. ` +
      'Fix the job or retire it in agent-estate/registry/automations/ (PR) and update JOSA-770. ' +
      'This issue closes itself when fresh evidence appears.',
  ].join('\n');
}

/** One line on whether the installed job list matches the reviewed one. */
function registerLine(check) {
  if (!check) return [];
  if (check.problem) return [`Job list: **not confirmed**, using the installed copy (${check.problem}).`, ''];
  return [`Job list: reviewed copy in use${check.matches ? '; the installed copy matches' : '; the installed copy is older and is only a fallback'}.`, ''];
}

export function formatOverview(results, nowMs, { hub = 'JOSA-770', registerCheck = null, paused = [], unreadable = [], census = null, signins = null, server = [] } = {}) {
  const count = (s) => results.filter((r) => r.state === s).length;
  const lines = [
    `# Automation Overview`,
    '',
    `Generated ${new Date(nowMs).toISOString()} by the Paperclip VM automation checker (source: registry/automations/ in agent-estate, evidence: ${hub} Schedule directory and direct checks).`,
    '',
    `Active ${results.filter((r) => r.status === 'active').length} · fresh ${count('fresh')} · stale ${count('stale')} · last run failed ${count('failed')} · could not check ${unreadable.length} · awaiting first evidence ${count('awaiting-first-evidence')} · can't be monitored yet ${count('never-reported')} · unmonitored (max gap unknown) ${count('unmonitored')} · paused ${count('paused')} · retired ${count('retired')}`,
    '',
    ...registerLine(registerCheck),
  ];
  if (census) lines.push(...censusSection(census));
  if (signins) lines.push(...signinSection(signins));
  lines.push(...server);
  const stale = results.filter((r) => r.state === 'stale');
  lines.push('## Stale', '');
  if (!stale.length) lines.push('None.');
  for (const r of stale) lines.push(`- \`${r.id}\` (${r.owner}, ${r.host}): last ${r.lastEvidenceAt ?? 'never recorded'}, allowed ${r.maxGapMinutes} min`);
  const failed = results.filter((r) => r.state === 'failed');
  if (failed.length) lines.push('', '## Last run failed', '',
    ...failed.map((r) => `- \`${r.id}\` (${r.owner}, ${r.host}): failed run at ${r.lastEvidenceAt}`));
  if (unreadable.length) lines.push('', '## Could not check', '', ...unreadable.map((f) => `- \`${f.id}\`: ${f.reason}`));
  if (paused.length) lines.push('', '## Alert closed, still not healthy', '',
    ...paused.map((p) => `- \`${p.id}\`: a new alert is raised after ${p.until} if it is still not healthy`));
  const held = results.filter((r) => r.state === 'held');
  if (held.length) lines.push('', '## Held: planned sleep, or the PC was off', '', ...held.map((r) => `- \`${r.id}\`: last ${r.lastEvidenceAt ?? 'never recorded'}`));
  const awaiting = results.filter((r) => r.state === 'awaiting-first-evidence');
  if (awaiting.length) lines.push('', '## Awaiting first evidence', '',
    ...awaiting.map((r) => `- \`${r.id}\`: first evidence due ${r.firstEvidenceDueAt}`));
  const never = results.filter((r) => r.state === 'never-reported');
  if (never.length) lines.push('', "## Can't be monitored yet", '',
    'These jobs have never reported a run, so nobody can tell whether they work. Each needs something that records its runs.', '',
    ...never.map((r) => `- \`${r.id}\` (${r.owner}, ${r.host})`));
  const un = results.filter((r) => r.state === 'unmonitored');
  lines.push('', '## Unmonitored (needs a max gap or evidence source)', '');
  if (!un.length) lines.push('None.');
  for (const r of un) lines.push(`- \`${r.id}\` (${r.owner}, ${r.host})`);
  lines.push('', '## Fresh', '');
  for (const r of results.filter((x) => x.state === 'fresh')) lines.push(`- \`${r.id}\`: ${r.ageMinutes} min ago (limit ${r.maxGapMinutes})`);
  lines.push('');
  return lines.join('\n');
}

/**
 * One check pass. `call(method, route, body)` is the sweeper's Paperclip caller.
 * `issues` includes prior alerts, including closed records. Returns a report; never throws for a single failed write.
 */
export async function runAutomationCheck({ call, companyPath, issues, agentsById, register, hubIssueId, projectId,
  nowMs, dryRun, selfEvidence = {}, writerKey = true, request = fetch, docKeys = DEFAULT_DOC_KEYS,
  registerCheck = null, unreadableSince = {}, reported = {}, directState = {}, workerStatus = null, listingPaths = {}, pcOffMs = () => 0 }) {
  // `complete` is true only when every source was judged and every write landed. The outside watch depends on it.
  const report = { checked: 0, stale: [], failed: [], unreadable: [], attention: [], neverReported: [], paused: [], created: [], updated: [], closed: [], overviewWritten: false,
    failures: [], skipped: null, complete: false, registerCheck };
  if (!hubIssueId) { report.skipped = 'hub issue not found'; return report; }
  const directory = new Map();
  const failedRuns = new Map();
  let directoryProblem = null;
  for (const key of docKeys) {
    const doc = await call('GET', `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${encodeURIComponent(key)}`)
      .catch(() => ({ statusCode: 0 }));
    if (doc.statusCode !== 200) {
      // A missing split document would make its jobs look stale, so the whole pass is held back.
      directoryProblem ??= `Schedule directory document "${key}" unreadable (HTTP ${doc.statusCode})`;
      continue;
    }
    const read = readDirectory(doc.json?.body ?? doc.json?.latestBody ?? doc.json?.content ?? '');
    for (const [label, ms] of read.evidence) {
      if (directory.has(label) && ms < directory.get(label)) continue;
      if (ms !== directory.get(label)) failedRuns.delete(label);
      directory.set(label, ms);
      if (read.failed.has(label)) failedRuns.set(label, ms);
    }
  }
  const edgeJob = register.jobs.find((job) => job.id === EDGE_INBOX_JOB && job.status === 'active');
  // Direct evidence must not be replaced by a Schedule directory timestamp.
  const ignoreDirectory = new Set([EDGE_INBOX_JOB, FLEET_REGISTER_JOB, LOCAL_CHATS_JOB, AGENT_MERGE_JOB, CENSUS_JOB, SIGNIN_JOB, LISTINGS.server.job]);
  // A listing is read only for its own active job record, and outside the server only when that record opts in.
  const listings = Object.entries(LISTINGS).flatMap(([key, spec]) => {
    const job = register.jobs.find((j) => j.id === spec.job && j.status === 'active' && (!spec.optIn || j.listing === true));
    return job ? [{ key, spec, job, listing: null }] : [];
  });
  for (const { job } of listings) ignoreDirectory.add(job.id);
  const direct = directJobs(register);
  for (const job of direct) ignoreDirectory.add(job.id);
  const matched = register.jobs.filter((job) => !ignoreDirectory.has(job.id) &&
    Number.isFinite(directoryEvidence(job, directory, nowMs))).map((job) => job.id);
  report.evidenceMatched = matched;
  if (!directoryProblem && directory.size === 0) directoryProblem = 'Schedule directory has no parseable evidence rows';
  // Rows that match no register id or alias mean the directory format drifted: hold back, don't mark all stale.
  if (!directoryProblem && matched.length === 0) directoryProblem = 'Schedule directory evidence matches no register id or alias';
  const censusJob = register.jobs.find((job) => job.id === CENSUS_JOB && job.status === 'active');
  let census = null;
  if (censusJob) {
    const doc = await call('GET', `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${CENSUS_KEY}`).catch(() => ({ statusCode: 0 }));
    try {
      if (doc.statusCode === 200) census = parseCensus(doc.json?.body ?? doc.json?.latestBody, nowMs, MAX_FUTURE_SKEW_MS);
      // Not written yet is ordinary missing evidence. Anything else is a source that could not be read.
      else if (doc.statusCode !== 404) throw new Error(`HTTP ${doc.statusCode}`);
    } catch {
      report.failures.push({ id: CENSUS_JOB, reason: 'schedule census unreadable' });
    }
  }
  const minute = (ms) => Math.floor(ms / 60_000);
  for (const [id, ms, failed, started] of census ? censusEvidence(census) : []) {
    const label = normaliseKey(id);
    if (ms < directory.get(label)) continue;
    // "Started" is not "worked": it never clears a failure recorded for that same run under any of the job's labels.
    // Compared by the minute, because directory rows drop the seconds.
    const labels = [label, ...register.jobs.map(jobLabels).filter((found) => found.includes(label)).flat()];
    const runFailed = failed || (started && labels.some((k) => minute(failedRuns.get(k)) === minute(ms)));
    directory.set(label, ms);
    if (runFailed) failedRuns.set(label, ms); else failedRuns.delete(label);
  }
  const signinJob = register.jobs.find((job) => job.id === SIGNIN_JOB && job.status === 'active');
  const signins = signinJob ? await readSignins(call, hubIssueId, nowMs, MAX_FUTURE_SKEW_MS) : {};
  if (signins.unreadable) report.failures.push({ id: SIGNIN_JOB, reason: SIGNIN_UNREADABLE });
  for (const entry of listings) {
    try { entry.listing = readListing(listingPaths[entry.key] ?? entry.spec.path, nowMs, MAX_FUTURE_SKEW_MS); } catch {
      report.failures.push({ id: entry.job.id, reason: unreadableReason(entry.key) });
    }
  }
  const localChatsJob = register.jobs.find((job) => job.id === LOCAL_CHATS_JOB && job.status === 'active');
  const agentMergeJob = register.jobs.find((job) => job.id === AGENT_MERGE_JOB && job.status === 'active');
  const independentJobs = [edgeJob, localChatsJob, agentMergeJob, censusJob, signinJob, ...listings.map((l) => l.job), ...direct].filter(Boolean);
  if (directoryProblem && !independentJobs.length) { report.skipped = directoryProblem; return report; }
  if (directoryProblem) report.directoryProblem = directoryProblem;
  const observed = { ...register, jobs: directoryProblem ? independentJobs : register.jobs };
  const [edgeEvidence, agentMergeEvidence, directRead] = await Promise.all([
    edgeJob && readEdgeInboxEvidence(nowMs, request),
    agentMergeJob && readAgentMergeEvidence(nowMs, request),
    readDirectChecks({ jobs: direct, nowMs, request, call, workerStatus,
      saved: dryRun ? structuredClone(directState) : directState }),
  ]);
  report.failures.push(...directRead.unreadable);
  observed.jobs = observed.jobs.filter((job) => !directRead.unreadable.some((f) => f.id === job.id));
  if (report.failures.some((f) => f.id === CENSUS_JOB)) observed.jobs = observed.jobs.filter((job) => job.id !== CENSUS_JOB);
  if (signins.unreadable) observed.jobs = observed.jobs.filter((job) => job.id !== SIGNIN_JOB);
  for (const { key, job: listed } of listings) {
    if (report.failures.some((f) => f.reason === unreadableReason(key))) observed.jobs = observed.jobs.filter((job) => job.id !== listed.id);
  }
  if (agentMergeJob && agentMergeEvidence === undefined) {
    report.failures.push({ id: AGENT_MERGE_JOB, reason: 'GitHub scheduled runs unreadable' });
    observed.jobs = observed.jobs.filter((job) => job.id !== AGENT_MERGE_JOB);
  }
  let localChatsEvidence;
  if (localChatsJob) {
    const receiptPath = `/api/issues/${LOCAL_CHATS_RECEIPT_ISSUE}`;
    const issue = await call('GET', receiptPath).catch(() => ({ statusCode: 0 }));
    const { id, identifier, responsibleUserId } = issue.json ?? {};
    const comments = issue.statusCode === 200 && identifier === LOCAL_CHATS_RECEIPT_ISSUE && id && responsibleUserId
      ? await call('GET', `/api/issues/${encodeURIComponent(id)}/comments?order=desc&limit=20`).catch(() => ({ statusCode: 0 }))
      : null;
    if (comments?.statusCode === 200 && Array.isArray(comments.json)) {
      for (const comment of comments.json) {
        if (comment.issueId !== id || comment.deletedAt || comment.origin !== 'comment' || comment.authorType !== 'user' ||
            comment.authorUserId !== responsibleUserId || !/(?:^|\r?\n)💻 Codex scheduled refresh\s*$/u.test(comment.body ?? '')) continue;
        const timestamp = Date.parse(comment.createdAt);
        if (Number.isFinite(timestamp) && timestamp <= nowMs && timestamp > (localChatsEvidence ?? 0)) localChatsEvidence = timestamp;
      }
    } else {
      report.failures.push({ id: LOCAL_CHATS_JOB, reason: 'scheduled receipt source unreadable' });
      observed.jobs = observed.jobs.filter((job) => job.id !== LOCAL_CHATS_JOB);
    }
  }
  let fleetEvidence;
  if (observed.jobs.some((job) => job.id === FLEET_REGISTER_JOB && job.status === 'active')) {
    const doc = await call('GET', `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${HUB_OVERVIEW_KEY}`)
      .catch(() => ({ statusCode: 0 }));
    const body = doc.json?.body ?? doc.json?.latestBody ?? '';
    // The publisher writes this stamped overview last. A launch or a later edit time is not publication proof.
    if (doc.statusCode === 200 && !body.includes('Partial directory refresh')) {
      const edition = /^# Automation Hub\r?\n(?:\r?\n)?\*\*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) Perth\*\* · [1-9]\d* tracked records · JOSA-770\r?$/m.exec(body);
      const timestamp = cellTimes(edition?.[1])[0];
      if (Number.isFinite(timestamp) && timestamp <= nowMs + MAX_FUTURE_SKEW_MS) fleetEvidence = timestamp;
    }
  }
  // `reported` is saved between passes. Earlier alerts that name a last run fill it in the first time.
  const known = { ...reported };
  for (const issue of issues) {
    if (!String(issue.title || '').startsWith(STALE_TITLE_PREFIX)) continue;
    const ms = Date.parse(LAST_EVIDENCE.exec(issue.description ?? '')?.[1]);
    const id = issue.title.slice(STALE_TITLE_PREFIX.length);
    if (ms <= nowMs + MAX_FUTURE_SKEW_MS && !(known[id] >= ms)) known[id] = ms;
  }
  const results = evaluateJobs(observed, directory, nowMs, {
    ...selfEvidence, ...directRead.evidence, ...Object.assign({}, ...listings.map((l) => (l.listing ? listingEvidence(l.listing, register.jobs, l.spec) : {}))), [EDGE_INBOX_JOB]: edgeEvidence, [FLEET_REGISTER_JOB]: fleetEvidence,
    [LOCAL_CHATS_JOB]: localChatsEvidence, [AGENT_MERGE_JOB]: agentMergeEvidence,
    [CENSUS_JOB]: census?.readAt, [SIGNIN_JOB]: signins.tests?.readAt, ...Object.fromEntries(listings.map((l) => [l.job.id, l.listing?.readAt])),
  }, { ignoreDirectory, failedRuns, reported: known, pcOffMs });
  for (const [id, findings] of [[CENSUS_JOB, census ? censusFindings(census, new Set(direct.flatMap(jobLabels))) : []], [SIGNIN_JOB, signins.tests ? signinFindings(signins.tests) : []],
    [PROOF_JOB, directRead.evidence[PROOF_JOB]?.missing ?? []]]) {
    const entry = results.find((r) => r.id === id && r.state === 'fresh');
    if (entry && findings.length) Object.assign(entry, { state: 'attention', findings });
  }
  // Jobs with their own check or listing evidence report their own failures.
  const covered = new Set([...direct, ...register.jobs.filter((job) => job.evidenceFrom === 'listing')].flatMap(jobLabels));
  const read = listings.filter((l) => l.listing);
  for (const { key, spec, job, listing } of read) {
    const listed = listingFindings(listing, register.known?.[key], covered, spec);
    const entry = results.find((r) => r.id === job.id && r.state === 'fresh');
    if (entry && listed.length) Object.assign(entry, { state: 'attention', findings: listed });
  }
  // `unreadableSince` is saved between passes: the first time each job's own source could not be read.
  const unreadable = report.failures.filter((f) => UNREADABLE_SOURCES.has(f.reason));
  for (const { id } of unreadable) {
    const since = unreadableSince[id] ?? nowMs;
    if (!dryRun) unreadableSince[id] = since;
    if (nowMs - since < UNREADABLE_ALERT_MS) continue;
    const { owner, host, status, maxGapMinutes } = register.jobs.find((job) => job.id === id);
    results.push({ id, owner, host, status, state: 'unreadable', maxGapMinutes, lastEvidenceAt: null, ageMinutes: null });
  }
  if (!dryRun) for (const id of Object.keys(unreadableSince)) if (!unreadable.some((f) => f.id === id)) delete unreadableSince[id];
  for (const { id, lastEvidenceAt } of results) {
    const ms = Date.parse(lastEvidenceAt);
    if (!dryRun && Number.isFinite(ms) && !(reported[id] >= ms)) reported[id] = ms;
  }
  report.neverReported = results.filter((r) => r.state === 'never-reported').map((r) => r.id);
  report.checked = results.length;
  report.results = results;
  const byId = new Map(register.jobs.map((j) => [j.id, j]));
  const agents = [...agentsById.values()];
  const existing = new Map(), previous = new Map(), duplicates = new Set();
  for (const issue of issues) {
    if (!String(issue.title || '').startsWith(STALE_TITLE_PREFIX)) continue;
    const id = issue.title.slice(STALE_TITLE_PREFIX.length);
    if (OPEN.includes(issue.status)) {
      if (existing.has(id) && existing.get(id).id !== issue.id) duplicates.add(id);
      existing.set(id, issue);
    } else if (['done', 'cancelled'].includes(issue.status) &&
               (!previous.has(id) || issue.issueNumber > previous.get(id).issueNumber)) {
      previous.set(id, issue);
    }
  }
  // Do not pick a winner or close either live duplicate without owner confirmation.
  for (const id of duplicates) {
    existing.delete(id);
    report.failures.push({ id, reason: 'duplicate open alerts require confirmation' });
  }
  const write = async (kind, id, fn) => {
    if (dryRun) { report[kind].push(id); return; }
    if (!writerKey) { report.failures.push({ id, reason: 'writer credential required' }); return; }
    try { await fn(); report[kind].push(id); } catch (e) {
      report.failures.push({ id, reason: /^HTTP \d+$/.test(e.message) ? e.message : 'request failed' });
    }
  };
  const ok = (r) => { if (r.statusCode < 200 || r.statusCode >= 300) throw new Error(`HTTP ${r.statusCode}`); };

  for (const entry of results) {
    const job = byId.get(entry.id);
    if (duplicates.has(entry.id)) continue;
    const open = existing.get(entry.id);
    if (NEEDS_ALERT.has(entry.state)) {
      report[entry.state].push(entry.id);
      const body = staleIssueBody(job, entry, register, nowMs);
      if (checkStoreSendEgress(body).blocked) { report.failures.push({ id: entry.id, reason: 'phi_filter' }); continue; }
      if (open) {
        // One issue per job: refresh the description only when the age moved, never a second issue.
        if (open.description === body) continue;
        await write('updated', entry.id, async () =>
          ok(await call('PATCH', `/api/issues/${encodeURIComponent(open.id)}`, { description: body })));
      } else {
        const prior = previous.get(entry.id);
        const byChecker = prior?.description?.startsWith(checkerCancelled(entry.id));
        const cancelled = prior?.status === 'cancelled';
        const sameLate = prior && sameStaleness(entry, prior);
        if (prior && !byChecker && (cancelled || sameLate)) {
          // Someone chose to stop this alert. Respect that for a while, then raise it again.
          // An unreadable date counts as expired: silence must never be the default.
          const until = Date.parse((cancelled ? prior.cancelledAt : prior.completedAt) ?? prior.updatedAt) +
            (sameLate ? CLOSED_STALE_PAUSE_MS : CANCELLED_ALERT_PAUSE_MS);
          if (nowMs < until) { report.paused.push({ id: entry.id, until: new Date(until).toISOString() }); continue; }
        }
        // A finished alert is reopened. A cancelled one stays as its closer left it, and a new one is raised.
        if ((!cancelled || byChecker) && prior?.projectId && alertOpenings(entry.id).some((opening) => prior.description?.startsWith(opening))) {
          await write('updated', entry.id, async () => ok(await call('PATCH', `/api/issues/${encodeURIComponent(prior.id)}`,
            { status: 'todo', description: body })));
          continue;
        }
        if (!projectId?.trim()) { report.failures.push({ id: entry.id, reason: 'project required' }); continue; }
        // Cap new issues per pass so a bad evidence feed can't flood the board.
        if (report.created.length >= MAX_CREATES_PER_PASS) { report.failures.push({ id: entry.id, reason: 'create cap reached' }); continue; }
        const owner = agents.find((a) => String(a.name || '').toLowerCase() === String(job.owner || '').toLowerCase());
        // An owner that matches no agent name leaves the alert unassigned: say so.
        if (!owner && direct.includes(job)) (report.unassigned ??= []).push(entry.id);
        await write('created', entry.id, async () => ok(await call('POST', `${companyPath}/issues`, {
          title: staleIssueTitle(entry.id), description: body, status: 'todo', priority: 'medium',
          projectId, ...(owner ? { assigneeAgentId: owner.id } : {}),
        })));
      }
    } else if (open && entry.state !== 'fresh' && registerCheck?.problem) {
      // Using the fallback list, which may be out of date: keep the alert until the reviewed list can be read.
      continue;
    } else if (open && !['awaiting-first-evidence', 'held'].includes(entry.state)) {
      // Only fresh evidence is a verified completion; paused, retired or unmonitored jobs are cancelled.
      const fresh = entry.state === 'fresh';
      const checked = new Date(nowMs).toISOString();
      const comment = fresh
        ? `Closed by the automation checker: fresh evidence at ${entry.lastEvidenceAt} (checked ${checked}).\n\n` +
          `[PROOF] command=paperclip-automation-checker job=${entry.id} last_evidence_at=${entry.lastEvidenceAt} verified_at=${checked}`
        : entry.state === 'never-reported'
          ? `Cancelled by the automation checker: this job has never reported a run, so it is listed once under "Can't be monitored yet" on the Automation freshness page instead (checked ${checked}).`
          : `Cancelled by the automation checker: job is now ${entry.state}, so it is no longer monitored (checked ${checked}).`;
      await write('closed', entry.id, async () => ok(await call('PATCH', `/api/issues/${encodeURIComponent(open.id)}`, {
        status: fresh ? 'done' : 'cancelled', comment, ...(fresh ? {} : { description: checkerCancelled(entry.id) }) })));
    }
  }
  if (directoryProblem) return report;

  // Issues for ids no longer in the register are closed too.
  for (const [id, open] of existing) {
    if (byId.has(id) || registerCheck?.problem) continue;
    await write('closed', id, async () => ok(await call('PATCH', `/api/issues/${encodeURIComponent(open.id)}`, {
      // Retired, not proven: cancel rather than claim a verified completion (the guard requires [PROOF] for done).
      status: 'cancelled', description: checkerCancelled(id),
      comment: 'Cancelled by the automation checker: job is no longer in the register.' })));
  }

  const overview = formatOverview(results, nowMs, { hub: register.hubIssue, registerCheck, paused: report.paused, unreadable, census, signins: signins.tests,
    server: read.flatMap((l) => listingSection(l.listing, register.known?.[l.key], covered, l.spec)) });
  const finish = () => { report.complete = report.failures.every((f) => REPORTED_ONLY.has(f.reason)); return report; };
  if (checkStoreSendEgress(overview).blocked) { report.failures.push({ id: OVERVIEW_KEY, reason: 'phi_filter' }); return report; }
  if (dryRun) { report.overview = overview; return report; }
  if (!writerKey) { report.failures.push({ id: OVERVIEW_KEY, reason: 'writer credential required' }); return report; }
  try {
    const path = `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${OVERVIEW_KEY}`;
    const cur = await call('GET', path);
    const base = cur.statusCode === 200 ? (cur.json?.latestRevisionId ?? cur.json?.revisionId ?? null) : null;
    const strip = (t) => String(t ?? '').replace(/^Generated .*$/m, '');
    if (cur.statusCode === 200 && strip(cur.json?.body ?? cur.json?.latestBody) === strip(overview)) return finish();
    ok(await call('PUT', path, { title: 'Automation freshness', format: 'markdown', body: overview, baseRevisionId: base }));
    report.overviewWritten = true;
    return finish();
  } catch (e) {
    report.failures.push({ id: OVERVIEW_KEY, reason: /^HTTP \d+$/.test(e.message) ? e.message : 'request failed' });
  }
  return report;
}

/** Find the hub issue even when it was closed, and put it back in the backlog. Returns { hub, reopened, problem }. */
export async function ensureHubOpen({ call, hubKey, open, dryRun, writerKey, mayReopen }) {
  if (open) return { hub: open, reopened: false, problem: null };
  const res = await call('GET', `/api/issues/${encodeURIComponent(hubKey)}`).catch(() => null);
  const hub = res?.statusCode === 200 ? res.json?.issue ?? res.json : null;
  if (!hub?.id || (hub.identifier !== hubKey && hub.id !== hubKey)) return { hub: null, reopened: false, problem: 'hub issue not found' };
  if (!['done', 'cancelled'].includes(hub.status)) return { hub, reopened: false, problem: null };
  // Checking continues either way: documents on a closed issue stay readable and writable.
  if (dryRun || !writerKey || !mayReopen) return { hub, reopened: false, problem: `hub issue is ${hub.status}` };
  const put = await call('PATCH', `/api/issues/${encodeURIComponent(hub.id)}`,
    { status: 'backlog', reason: 'Standing control record: closing it must not stop automation checks.' }).catch(() => null);
  const reopened = put?.statusCode >= 200 && put.statusCode < 300;
  return { hub, reopened, problem: reopened ? null : `hub issue is ${hub.status} and could not be reopened` };
}

/** True when no complete check has finished for COMPLETE_CHECK_MAX_AGE_MS. `state` is the sweeper's saved state. */
export function completeCheckOverdue(state, nowMs) {
  const since = state?.lastAutomationCompleteAt ?? state?.automationWatchSince ?? nowMs;
  return nowMs - since >= COMPLETE_CHECK_MAX_AGE_MS;
}
