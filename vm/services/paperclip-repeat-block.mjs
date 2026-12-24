// Repeated results: when the last three runs of one task ended the same way, block it once and say what it needs.
//
// PAPERCLIP_REPEAT_BLOCK: report (default; lists candidates, writes nothing), apply, off.
// PAPERCLIP_REPEAT_BLOCK_MAX_PER_RUN: blocks per sweep in apply mode (default 2).
// Undo: paperclip-sweeper.mjs --repeat-block-undo [--apply]
//
// Why report is the default: Paperclip has no write that says "block this only if no run has started". An earlier
// version blocked from the sweeper and could land on top of a run that began a moment before, so it was removed.
// Apply mode narrows that gap and repairs it, but cannot close it: leases, runs and the task are all read again just
// before the write, then again after it, and a run that slipped in gets its status back at once.
//
// The note goes in the task's own "what unblocks this" field, in the same write as the status. A comment is not used
// because it can wake the assigned agent, which would restart the loop.
import { createHash } from 'node:crypto';
import { readEstop } from './paperclip-ops-common.mjs';
import { redactForStoreSend } from './paperclip-phi.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf, lower, runIdOf } from './paperclip-recovery-guards.mjs';

export const REPEAT_COUNT = 3;
export const REPEAT_MARKER = '[repeat-block]';
const MAX_CHECKS = 20; // tasks looked at closely in one sweep
const KEEP_MS = 60 * 86400_000;
const ACTIVE = new Set(['todo', 'in_progress']);

export function repeatBlockConfig(options = {}, env = process.env) {
  const raw = lower(options.repeatBlock ?? env.PAPERCLIP_REPEAT_BLOCK ?? 'report');
  const max = options.repeatBlockMaxPerRun ?? env.PAPERCLIP_REPEAT_BLOCK_MAX_PER_RUN;
  return { mode: ['apply', 'off'].includes(raw) ? raw : 'report', max: /^\d+$/.test(String(max ?? '')) ? Number(max) : 2 };
}

const timeOf = (run) => Date.parse(run?.createdAt ?? run?.startedAt ?? '');

/** The parts of a result that would differ if anything had moved on. Times and run ids always differ, so they go. */
function plain(value) {
  return String(value ?? '').toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?/g, '<time>')
    .replace(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/g, '<id>')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|mins?|minutes?)\b/g, '<duration>')
    .replace(/\s+/g, ' ').trim();
}

/** What one run ended with, or null when it left nothing to compare (silence is not a repeated result). */
export function resultOf(run, comments = [], nextStart = Infinity) {
  if (isLive(run) || /^cancell?ed$/.test(run.status)) return null;
  const id = runIdOf(run);
  // A comment belongs to the run it names, or failing that to the run its author had most recently begun.
  const said = comments.filter((c) => {
    if (c.deletedAt || !c.authorAgentId || c.authorAgentId !== run.agentId) return false;
    const named = c.createdByRunId ?? c.runId;
    const at = Date.parse(c.createdAt);
    return named ? named === id : at >= timeOf(run) && at < nextStart;
  }).map((c) => c.body);
  const result = run.resultJson ?? {};
  const words = [run.errorCode, run.error, run.errorMessage, run.stderrExcerpt, run.stdoutExcerpt,
    result.summary, result.result, result.message, ...said].map((part) => plain(typeof part === 'object' && part ? JSON.stringify(part) : part));
  const failed = run.status === 'failed' || run.status === 'timed_out';
  if (!words.some(Boolean) && !(failed && run.exitCode != null)) return null;
  return JSON.stringify([run.status, run.exitCode ?? null, ...words].map((part) => (typeof part === 'string' && id ? part.replaceAll(lower(id), '<id>') : part)));
}

/** The shared result of the newest three runs (newest first), or null. */
function repeated(runs, comments = []) {
  const last = runs.slice(0, REPEAT_COUNT);
  if (last.length < REPEAT_COUNT || new Set(last.map((r) => r.agentId ?? null)).size > 1) return null;
  const times = last.map(timeOf);
  if (times.some((at, i) => !Number.isFinite(at) || (i > 0 && at >= times[i - 1]))) return null; // order must be certain
  const [first, ...rest] = last.map((r, i) => resultOf(r, comments, i ? times[i - 1] : Infinity));
  return first && rest.every((one) => one === first) ? first : null;
}
const keyOf = (result) => createHash('sha256').update(result).digest('hex').slice(0, 12);

function needOf(run) {
  const text = plain([run.errorCode, run.error, run.errorMessage, run.stderrExcerpt].filter((v) => typeof v === 'string').join(' '));
  if (/\b40[13]\b|unauthori[sz]ed|forbidden|sign[- ]?in|log ?in|permission denied/.test(text)) return 'a working sign-in or permission for the step that was refused';
  if (/enoent|not found|no such file|missing/.test(text)) return 'the missing file, tool or input';
  if (/time[d]?[ _-]?out|deadline/.test(text)) return 'a smaller step or a longer time limit';
  if (run.status === 'failed') return 'the cause of the error fixed';
  return 'a changed brief, or a plain finish with proof if the work is complete';
}

export function repeatNote(run, priorStatus, key) {
  const exit = /^\d+$/.test(String(run.exitCode ?? '')) ? `, exit ${run.exitCode}` : '';
  return redactForStoreSend(`${REPEAT_MARKER} prior_status=${priorStatus} key=${key}. The last ${REPEAT_COUNT} runs ended the same way ` +
    `(${run.status}${exit}). Needs: ${needOf(run)}. Then set the task back to ${priorStatus}.`);
}

export async function runRepeatBlockPass({ report, issues, runsByIssue, leases, readLeases, call, dryRun, writerKey, estopFile, nowMs, state,
  skipIds = new Set(), issueHold = () => null, waiting = () => false, options = {} }) {
  const { mode, max } = repeatBlockConfig(options);
  const out = report.repeatBlock = { mode, candidates: [], blocked: [], held: [], failures: [] };
  if (mode === 'off') return;
  const write = mode === 'apply' && !dryRun;
  const done = write ? (state.repeatBlocks ??= {}) : { ...(state.repeatBlocks ?? {}) };
  for (const [id, entry] of Object.entries(done)) if (nowMs - entry.at > KEEP_MS) delete done[id];
  const live = issues.filter((i) => ACTIVE.has(i.status) && i.assigneeAgentId && !skipIds.has(i.id) && repeated(runsByIssue.get(i.id) ?? []));
  if (live.length > MAX_CHECKS) out.held.push({ issueId: '*', reason: 'check_limit' });
  for (const issue of live.slice(0, MAX_CHECKS)) {
    const id = issue.identifier || issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    const hold = (reason) => out.held.push({ issueId: issue.id, reason });
    const feed = runsByIssue.get(issue.id);
    const get = (path) => call('GET', path).catch(() => null);
    /** Null when nothing is running or attached and the newest runs are still these three; otherwise why not. */
    const busy = async (currentLeases) => {
      if (!currentLeases) return 'lease_state_unavailable';
      if (currentLeases.some((l) => l.issueId === issue.id)) return 'lease_present';
      const runs = fullList(await get(`${route}/runs`), 'runs');
      if (!runs) return 'run_history_unavailable';
      if (runs.some(isLive)) return 'run_active_or_unknown';
      return feed.slice(0, REPEAT_COUNT).every((r, i) => runIdOf(r) === runIdOf(runs[i]) && r.status === runs[i].status) ? null : 'run_changed';
    };
    try {
      const off = handsOff(issue, nowMs) ?? (kvOf(issue).handover ? 'review_handover' : null) ??
        (waiting(feed[0]) ? 'waiting_for_usage_or_worker' : null) ?? issueHold(issue) ?? (isLocked(issue) ? 'issue_locked' : null) ??
        await busy(leases);
      if (off) { hold(off); continue; }
      const comments = fullList(await get(`${route}/comments`), 'comments');
      if (!comments) { hold('comments_unavailable'); continue; }
      const result = repeated(feed, comments);
      if (!result) continue; // the runs ended alike, but their own comments show different work
      // Anything a person or another agent has written since the last run began is new input: let it be tried.
      if (comments.some((c) => !c.deletedAt && Date.parse(c.createdAt) >= timeOf(feed[0]) && (c.authorUserId || (c.authorAgentId && c.authorAgentId !== issue.assigneeAgentId)))) {
        hold('new_input'); continue;
      }
      const key = keyOf(result);
      const prior = done[issue.id];
      if (prior) {
        const since = feed.filter((r) => timeOf(r) > prior.at);
        const changed = since.some((r, i) => { const one = resultOf(r, comments, i ? timeOf(since[i - 1]) : Infinity); return one && keyOf(one) !== prior.key; });
        if (!changed && key === prior.key) { hold('already_blocked_once'); continue; }
        if (since.length < REPEAT_COUNT) continue;
      }
      out.candidates.push({ issueId: issue.id, identifier: id, status: issue.status, key });
      if (!write) continue;
      if (out.blocked.length >= max) { hold('per_run_cap'); continue; }
      if (!writerKey) { out.failures.push({ issueId: issue.id, reason: 'writer credential required' }); break; }

      const late = await busy(await readLeases());
      if (late) { hold(late); continue; }
      const read = await get(route);
      const fresh = read?.json?.issue ?? read?.json;
      if (read?.statusCode !== 200 || fresh?.id !== issue.id) { hold('issue_state_unavailable'); continue; }
      const why = handsOff(fresh, nowMs) ?? (isLocked(fresh) ? 'issue_locked' : null) ?? issueHold(fresh);
      if (why) { hold(why); continue; }
      if (['status', 'assigneeAgentId', 'updatedAt', 'statusVersion'].some((f) => (fresh[f] ?? null) !== (issue[f] ?? null))) { hold('issue_changed'); continue; }
      if (readEstop(estopFile).active) { out.failures.push({ issueId: issue.id, reason: 'estop_active' }); break; }
      const action = repeatNote(feed[0], issue.status, key);
      const res = await call('PATCH', route, { status: 'blocked', unblockDescriptor: { owner: 'board', action } }).catch(() => null);
      const refused = res && (res.statusCode < 200 || res.statusCode >= 300) && res.statusCode < 500;
      if (refused) {
        out.failures.push({ issueId: issue.id, reason: `HTTP ${res.statusCode}` });
        if (res.statusCode === 401 || res.statusCode === 403) break;
        continue;
      }
      done[issue.id] = { key, at: nowMs }; // also when the answer was lost: it may have landed, and once is the limit
      const again = await get(route);
      const after = again?.json?.issue ?? again?.json;
      const slipped = isLocked(after) || ['lease_present', 'run_active_or_unknown', 'run_changed'].includes(await busy(await readLeases()));
      if (again?.statusCode === 200 && after?.status === 'blocked' && after.unblockDescriptor?.action === action && slipped) {
        // A run began between the last read and the write. Give the task back rather than leave live work blocked.
        const stopped = readEstop(estopFile).active;
        const back = stopped ? null : await call('PATCH', route, { status: isLocked(after) ? 'in_progress' : issue.status, unblockDescriptor: null }).catch(() => null);
        out.failures.push({ issueId: issue.id, reason: back?.statusCode >= 200 && back.statusCode < 300 ? 'run_started_block_undone' : 'run_started_block_not_undone' });
        continue;
      }
      if (again?.statusCode !== 200 || after?.status !== 'blocked') { out.failures.push({ issueId: issue.id, reason: 'block_unconfirmed' }); continue; }
      out.blocked.push({ issueId: issue.id, identifier: id, priorStatus: issue.status, key });
    } catch (error) {
      out.failures.push({ issueId: issue.id, reason: String(error?.message ?? error).slice(0, 80) });
    }
  }
}

/** Put back the status of tasks this pass blocked and nobody has changed since. A preview unless apply is true. */
export async function runRepeatBlockUndo({ report, issues, call, apply, writerKey, estopFile, nowMs }) {
  const out = report.repeatBlockUndo = { apply: Boolean(apply), candidates: [], restored: [], held: [], failures: [] };
  const priorOf = (i) => (i?.status === 'blocked' ? /^\[repeat-block\] prior_status=(todo|in_progress) /.exec(i.unblockDescriptor?.action ?? '')?.[1] : null);
  for (const issue of issues.filter(priorOf)) {
    const row = { issueId: issue.id, identifier: issue.identifier || issue.id, restoreTo: priorOf(issue) };
    out.candidates.push(row);
    if (!apply) continue;
    if (!writerKey) { out.failures.push({ issueId: issue.id, reason: 'writer credential required' }); break; }
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    const read = await call('GET', route).catch(() => null);
    const fresh = read?.json?.issue ?? read?.json;
    const why = read?.statusCode !== 200 || fresh?.id !== issue.id ? 'issue_state_unavailable'
      : priorOf(fresh) !== row.restoreTo ? 'issue_changed' : isLocked(fresh) ? 'issue_locked' : handsOff(fresh, nowMs);
    if (why) { out.held.push({ issueId: issue.id, reason: why }); continue; }
    if (readEstop(estopFile).active) { out.failures.push({ issueId: issue.id, reason: 'estop_active' }); break; }
    const res = await call('PATCH', route, { status: row.restoreTo, unblockDescriptor: null }).catch(() => null);
    if (res?.statusCode >= 200 && res.statusCode < 300) out.restored.push(row);
    else {
      out.failures.push({ issueId: issue.id, reason: res ? `HTTP ${res.statusCode}` : 'request failed' });
      if (res?.statusCode === 401 || res?.statusCode === 403) break;
    }
  }
}
