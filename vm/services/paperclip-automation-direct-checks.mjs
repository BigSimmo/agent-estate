// Direct checks for six jobs the Schedule directory cannot vouch for. A job is read only when it is active in
// the register. A source that cannot be read is "unreadable", never healthy. Read-only.
import { createHash } from 'node:crypto';

export const BACKUP_JOB = 'github-agent-estate-backup-freshness';
export const LIBRARY_JOB = 'gha-library-daily-test';
export const WEEKLY_JOB = 'github-agent-estate-registry-weekly';
export const DIGEST_JOB = 'paperclip-rules-digest';
export const PC_JOB = 'pc-paperclip-pc-worker';
export const PROOF_JOB = 'claude-daily-job-proof';

const GITHUB_UNREADABLE = 'GitHub run results unreadable';
export const DIRECT_UNREADABLE = Object.freeze([GITHUB_UNREADABLE, 'shared-rules copy unreadable', 'PC worker status unreadable',
  'job proof unreadable']);

const API = 'https://api.github.com/repos/BigSimmo/agent-estate';
const RULES_URL = 'https://raw.githubusercontent.com/BigSimmo/ai-rules/main/core.md';
const PROOF_DOC = '/api/issues/JOSA-770/documents/hub-jobs-claude';
const RULES_DOC = '/api/issues/JOSA-1361/documents/shared-rules';
// The header and marker that paperclip-rules-digest.mjs writes.
const CHECKED = /, checked (\d{4}-\d\d-\d\dT[\d:]+Z)\./;
const MARKER = /<!-- rules-sha256: ([0-9a-f]{64}) -->/;
const DAY_MS = 24 * 60 * 60 * 1000;
const SKEW_MS = 5 * 60 * 1000;
const PERTH_OFFSET_MIN = 8 * 60;

const read = (request, url) => request(url, { redirect: 'error', signal: AbortSignal.timeout(10_000), cache: 'no-store' });
const ageMinutes = (ms, nowMs) => Math.round((nowMs - ms) / 60000);

async function github(request, route) {
  const response = await read(request, `${API}${route}`);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

// The newest finished run that did something. null means GitHub confirmed there is none.
async function latestRun(request, file, nowMs) {
  const { total_count: total, workflow_runs: runs } = await github(request,
    `/actions/workflows/${file}/runs?branch=review-base&status=completed&per_page=20`);
  if (!Array.isArray(runs) || (!runs.length && total !== 0)) throw new Error('bad run list');
  const run = runs.find((r) => ['schedule', 'workflow_dispatch'].includes(r.event) && !['cancelled', 'skipped'].includes(r.conclusion));
  if (!run) return null;
  const at = Date.parse(run.run_started_at ?? run.created_at);
  if (!Number.isFinite(at) || at > nowMs + SKEW_MS) throw new Error('bad run time');
  return { id: run.id, at, failed: run.conclusion !== 'success' };
}

async function workflow(file, { request, nowMs }) {
  const run = await latestRun(request, file, nowMs);
  return run ? { lastRunAt: run.at, failed: run.failed } : {};
}

// The run judges the backup's age when it runs; the job's max gap judges how old that run may be.
async function backup({ request, nowMs }) {
  const run = await latestRun(request, 'backup-freshness.yml', nowMs);
  if (!run) return {};
  const { jobs } = await github(request, `/actions/runs/${run.id}/jobs`);
  let verdict;
  for (const job of jobs) {
    for (const note of await github(request, `/check-runs/${job.id}/annotations`)) {
      if (note.title === 'backup-verdict') verdict ??= /^hermes-r2 (fresh|stale) newest=/.exec(note.message)?.[1];
    }
  }
  if (!verdict) throw new Error('no backup verdict');
  const stale = verdict === 'stale';
  // A failed run with a fresh backup means another source broke; the census no longer reports this run.
  const finding = stale ? 'The newest Hermes Cloud R2 backup was too old, or missing, when the check ran.'
    : run.failed ? 'The Hermes Cloud R2 backup was fresh, but the run failed. Read the run log.' : null;
  return { lastRunAt: run.at, stale, failed: run.failed, findings: finding ? [finding] : [] };
}

async function digest({ job, call, request, nowMs, saved }) {
  const doc = await call('GET', RULES_DOC);
  if (doc.statusCode === 404) return { stale: true, findings: ['The shared-rules document is missing.'] };
  if (doc.statusCode !== 200) throw new Error(`HTTP ${doc.statusCode}`);
  const body = doc.json?.body ?? doc.json?.latestBody;
  const checked = Date.parse(CHECKED.exec(body)?.[1]);
  const copy = MARKER.exec(body)?.[1];
  if (!copy || !Number.isFinite(checked) || checked > nowMs + SKEW_MS) throw new Error('bad header');
  const result = { lastRunAt: checked };
  let current;
  try {
    const response = await read(request, RULES_URL);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    current = createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex');
  } catch (error) {
    // An old copy is stale whatever the source says. A recently checked one cannot be judged without it.
    if (ageMinutes(checked, nowMs) > job.maxGapMinutes) return result;
    throw error;
  }
  if (current === copy) { delete saved.behind; return result; }
  // Timed from when the difference was first seen, not from the last core.md edit, so frequent edits cannot hide a stuck copy.
  if (saved.behind?.copy !== copy || !(saved.behind.since <= nowMs)) saved.behind = { copy, since: nowMs };
  if (nowMs - saved.behind.since <= DAY_MS) return result;
  return { ...result, stale: true, findings: ['The copy has differed from ai-rules core.md for over 24 hours.'] };
}

/**
 * Save the newest sign of life from the PC worker: its polls and the heartbeats on its leases. The sweeper calls
 * this every sweep because the sidecar forgets polls on restart. Returns null when the status cannot be read.
 */
export function notePcLife(saved, status, nowMs) {
  const body = status?.statusCode === 200 ? status.json : null;
  if (!saved || typeof saved !== 'object' || !body?.lastPoll || typeof body.lastPoll !== 'object'
      || !Array.isArray(body.activeLeases)) return null;
  const times = [saved.lastSeenAt];
  let stranger = false;
  const polledAt = [];
  for (const poll of [body.lastPoll.pc, body.lastPoll['pc:cloud']]) {
    if (!poll) continue;
    // Anyone holding the worker token writes the same entry, so only the first worker name seen counts.
    saved.workerId ||= poll.workerId || undefined;
    if (saved.workerId && poll.workerId !== saved.workerId) stranger = true;
    else polledAt.push(poll.at);
  }
  // Leases the sidecar makes or renews by itself (boot reconciliation, remote runs) say nothing about the PC.
  for (const lease of body.activeLeases) {
    if (lease?.workerProfile === 'pc' && !['remote_run', 'reconciled'].includes(lease.kind)) times.push(lease.lastHeartbeatAt);
  }
  const newest = (list) => {
    const seen = list.filter((ms) => Number.isFinite(ms) && ms <= nowMs + SKEW_MS);
    return seen.length ? Math.max(...seen) : undefined;
  };
  saved.lastSeenAt = newest([...times, ...polledAt]);
  // Kept apart: only a poll shows the worker is asking for work.
  saved.lastPollAt = newest(polledAt);
  return { stranger };
}

// True inside a planned sleep window (Perth time), and just after one while the PC has not yet shown life.
function asleep(windows, gap, lastSeenAt, nowMs) {
  const minute = (Math.floor(nowMs / 60000) + PERTH_OFFSET_MIN) % 1440;
  const clock = (text) => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
    return m ? m[1] * 60 + Number(m[2]) : NaN;
  };
  const late = lastSeenAt === undefined || ageMinutes(lastSeenAt, nowMs) > gap;
  return (Array.isArray(windows) ? windows : []).some((window) => {
    const start = clock(window?.start);
    const end = clock(window?.end);
    const length = (end - start + 1440) % 1440;
    // A badly written window never silences anything.
    if (!length) return false;
    return (minute - start + 1440) % 1440 < length || (late && (minute - end + 1440) % 1440 <= gap);
  });
}

async function pc({ job, nowMs, saved, workerStatus }) {
  const noted = notePcLife(saved, workerStatus, nowMs);
  if (!noted) throw new Error('no worker status');
  return {
    lastRunAt: saved.lastSeenAt,
    hold: asleep(job.plannedSleep, Number(job.maxGapMinutes), saved.lastSeenAt, nowMs),
    findings: noted.stranger ? ['A poll under a different worker name was ignored. If the PC was renamed, remove automationDirect.pc from the sweeper state.'] : [],
  };
}

/**
 * The daily proof check looks at what each scheduled job left behind (a file, a count, a dated record), not at whether
 * it says it succeeded, and lists the jobs that left nothing. If that check itself stops, its own job goes late here.
 */
async function proof({ call, nowMs }) {
  const doc = await call('GET', PROOF_DOC);
  if (doc.statusCode !== 200) throw new Error(`HTTP ${doc.statusCode}`);
  const body = doc.json?.body ?? doc.json?.latestBody ?? '';
  const found = JSON.parse(/```json\s*([\s\S]*?)```/.exec(body)?.[1] ?? body).proof;
  // Not written yet is ordinary missing evidence, judged by the job's first due date.
  if (found === undefined) return {};
  const checked = Date.parse(found?.checked);
  const ids = found?.missing;
  // Only plain job ids are passed on. A list that can't be trusted is unreadable, never "nothing missing".
  if (!Number.isFinite(checked) || checked > nowMs + SKEW_MS || !(found.of > 0) || !Array.isArray(ids) || ids.length > 100
      || !ids.every((id) => typeof id === 'string' && /^[a-z0-9][a-z0-9-]{2,59}$/.test(id))) throw new Error('bad proof');
  return { lastRunAt: checked, missing: ids.length
    ? [`No proof of work from: ${[...ids].sort().join(', ')}. Each may have started, but left nothing behind. Read its row in hub-jobs-claude.`] : [] };
}

const CHECKS = new Map([
  [BACKUP_JOB, [backup, GITHUB_UNREADABLE]],
  [LIBRARY_JOB, [(context) => workflow('library-daily-test.yml', context), GITHUB_UNREADABLE]],
  [WEEKLY_JOB, [(context) => workflow('registry-weekly.yml', context), GITHUB_UNREADABLE]],
  [DIGEST_JOB, [digest, DIRECT_UNREADABLE[1]]],
  [PC_JOB, [pc, DIRECT_UNREADABLE[2]]],
  [PROOF_JOB, [proof, DIRECT_UNREADABLE[3]]],
]);

export const directJobs = (register) => register.jobs.filter((job) => CHECKS.has(job.id) && job.status === 'active'
  && Number(job.maxGapMinutes) > 0);

/** Read each job's own source. One failing check never stops another. `saved` persists between passes. */
export async function readDirectChecks({ jobs, nowMs, request, call, saved, workerStatus }) {
  const evidence = {};
  const unreadable = [];
  await Promise.all(jobs.map(async (job) => {
    const [check, reason] = CHECKS.get(job.id);
    try {
      const own = job.id === PC_JOB ? (saved.pc ??= {}) : job.id === DIGEST_JOB ? (saved.digest ??= {}) : undefined;
      evidence[job.id] = await check({ job, nowMs, request, call, saved: own, workerStatus });
    } catch {
      unreadable.push({ id: job.id, reason });
    }
  }));
  return { evidence, unreadable };
}
