// Paid work waits once the month's real spend reaches the cap. Included work carries on, and nothing that is running is stopped.
//
// PAPERCLIP_PAID_PAUSE: off (default), report (lists what it would hold), on, release (gives back every held task). Paid means labelled paid=true, or given to an
// agent named in PAPERCLIP_PAID_AGENTS. The cap is the spend meter's own (spendCapAud); this never changes it.
// The amount used is month-to-date spend, never the forecast. A reading with a service missing counts only when it already reaches the cap.
// Undo: set the switch to release until a sweep reports nothing left to restore (20 a sweep), then off. (Off alone leaves held tasks blocked.)
import { inNightWindow, isPaidTask, paidAgentNames } from './paperclip-discipline.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf } from './paperclip-recovery-guards.mjs';
import { collectSpend, spendCapAud, spendPeriod } from './paperclip-spend-meter.mjs';
import { spendReaders } from './paperclip-spend-readers.mjs';
import { switchMode } from './paperclip-working-agents.mjs';
import { checkBeforeWrite, issueRoute, ok, patchAndConfirm, stopReason } from './paperclip-write-check.mjs';

const HOUR_MS = 3600_000;
export const MAX_CHANGES = 20; // tasks held or given back in one pass
export const HOLD_ACTION = 'Paid work is waiting: this month\'s spend has reached the cap. It goes back to its queue by itself when there is room.';
const QUIET = { startMin: 21 * 60, endMin: 7 * 60 };

export const paidPauseMode = (options = {}, env = process.env) => (
  String(options.paidPause ?? env?.PAPERCLIP_PAID_PAUSE ?? '').trim().toLowerCase() === 'release' ? 'release' : switchMode(options.paidPause, env?.PAPERCLIP_PAID_PAUSE));

/** Our own hold, still in place: our label, our wording, still blocked. */
export const heldByPaidPause = (issue) => issue?.status === 'blocked' && kvOf(issue).paid_pause_prev === 'todo' &&
  issue.unblockDescriptor?.action === HOLD_ACTION;

/** Is a new spend reading due? Every 3 hours from 70% of the cap, else daily, and at once in a new month. */
export function readingDue(memo, { nowMs, month, cap }) {
  if (!memo.checkedAt || memo.month !== month) return true;
  return nowMs - memo.checkedAt >= (memo.problem === 'spend_unreadable' || Math.max(memo.total ?? 0, memo.partial ?? 0) >= cap * 0.7 ? 3 : 24) * HOUR_MS;
}

/** Fold a meter reading into the memory. Only a complete reading sets `total`; anything less is kept apart. */
export function takeReading(memo, meter, { nowMs, month, cap }) {
  if (memo.month !== month) { delete memo.total; delete memo.partial; memo.month = month; }
  memo.checkedAt = nowMs;
  const known = Number.isFinite(meter?.total);
  const complete = known && meter.rows.every((row) => row.complete === true);
  if (complete) {
    memo.total = meter.total;
    delete memo.partial;
  } else if (known) {
    memo.partial = meter.total;
    // The bills that could be read already reach the cap; the missing ones cannot bring it back under.
    if (meter.total >= cap) memo.total = Math.max(memo.total ?? 0, meter.total);
  }
  memo.problem = complete ? null : known ? 'spend_incomplete' : 'spend_unreadable';
}

/** Why this paid task is left alone at the cap, or null to hold it. */
export function holdRefusal(issue, { nowMs, month }) {
  if (issue.status !== 'todo') return 'not_todo';
  if (kvOf(issue).paid_pause_month === month) return 'resumed_by_someone'; // held once this month and since put back: their call
  return handsOff(issue, nowMs) ?? (isLocked(issue) ? 'issue_locked' : null);
}

// Paperclip merges a kvLabels patch into what is there; null removes a label.
const NO_MARK = { paid_pause_prev: null, paid_pause_month: null };

/** The spend meter's own 100% alert: same title, project and label, so whichever of the two gets there first is the only one. */
export const alertTitle = (month, cap) => `Spend forecast · ${month} · 100% of AUD ${Number(cap.toFixed(2))}`;
async function alertOnce({ call, companyPath, projectId, month, cap, total }) {
  const title = alertTitle(month, cap);
  const find = async () => {
    const res = await call('GET', `${companyPath}/issues?q=${encodeURIComponent(title)}`);
    const rows = Array.isArray(res.json) ? res.json : res.json?.issues;
    if (res.statusCode !== 200 || !Array.isArray(rows)) throw new Error('alert_list_unavailable');
    return rows.some((i) => i.title === title && i.projectId === projectId);
  };
  if (await find()) return 'already_sent';
  const made = await call('POST', `${companyPath}/issues`, { title, status: 'todo', projectId, assigneeAgentId: null, assigneeUserId: null,
    description: `Month to date AUD ${total.toFixed(2)} has reached the AUD ${cap.toFixed(2)} cap. New paid work waits; included work carries on.`,
    kvLabels: { needs: 'josh' } });
  if (!ok(made)) throw new Error(`alert HTTP ${made.statusCode}`);
  if (!await find()) throw new Error('alert_unconfirmed');
  return 'sent';
}

export async function runPaidPausePass(ctx) {
  const { report, issues, call, dryRun, nowMs, options = {}, state, agentsById, companyPath } = ctx;
  const mode = paidPauseMode(options);
  if (mode === 'off') return;
  const out = report.paidPause = { mode, planned: [], done: [], held: [], failures: [] };
  try {
    const write = ['on', 'release'].includes(mode) && !dryRun;
    const memo = dryRun ? { ...state.paidPause } : (state.paidPause ??= {});
    const cap = spendCapAud();
    const { month } = spendPeriod(nowMs);
    if (mode !== 'release' && readingDue(memo, { nowMs, month, cap })) {
      const meter = await collectSpend(nowMs, options.spendReaders ?? spendReaders(), options.spendFetch).catch(() => null);
      takeReading(memo, meter, { nowMs, month, cap });
    }
    const atCap = mode !== 'release' && Number.isFinite(memo.total) && memo.total >= cap;
    Object.assign(out, { month, cap, total: memo.total ?? null, partial: memo.partial ?? null, problem: memo.problem, atCap });

    const paidNames = paidAgentNames(options);
    const jobs = [];
    for (const issue of issues) {
      if (heldByPaidPause(issue)) {
        // A new month gives work back even if this month's spend cannot be read yet.
        const room = mode === 'release' || Number.isFinite(memo.total) ? !atCap : kvOf(issue).paid_pause_month !== month;
        if (room) jobs.push({ issue, action: 'restore' });
      } else if (atCap && issue.status === 'todo' && issue.assigneeAgentId && isPaidTask(issue, agentsById.get(issue.assigneeAgentId), paidNames)) {
        const why = holdRefusal(issue, { nowMs, month });
        if (why) out.held.push({ issueId: issue.id, reason: why }); else jobs.push({ issue, action: 'hold' });
      }
    }
    if (jobs.length > MAX_CHANGES) out.held.push({ issueId: '*', reason: 'pass_cap' });
    let stopped = false;
    for (const { issue, action } of jobs.slice(0, MAX_CHANGES)) {
      out.planned.push({ issueId: issue.id, action });
      if (!write || stopped) continue;
      const hold = action === 'hold';
      const check = await checkBeforeWrite(ctx, issue, (fresh) => (hold
        ? holdRefusal(fresh, { nowMs, month }) ?? (isPaidTask(fresh, agentsById.get(fresh.assigneeAgentId), paidNames) ? null : 'not_paid')
        : heldByPaidPause(fresh) ? handsOff(fresh, nowMs) : 'changed_by_someone'));
      if (!check.fresh) {
        (check.stop ? out.failures : out.held).push({ issueId: issue.id, reason: check.reason });
        stopped = Boolean(check.stop);
        continue;
      }
      const saved = await patchAndConfirm(call, issue.id, hold
        ? { status: 'blocked', unblockDescriptor: { owner: { agentId: issue.assigneeAgentId }, action: HOLD_ACTION },
          kvLabels: { paid_pause_prev: 'todo', paid_pause_month: month } }
        : { status: 'todo', unblockDescriptor: null, kvLabels: NO_MARK },
      (after) => (hold ? heldByPaidPause(after) : after.status !== 'blocked' && !kvOf(after).paid_pause_prev));
      if (!saved.after) { out.failures.push({ issueId: issue.id, reason: saved.reason }); stopped = Boolean(saved.stop); continue; }
      if (hold) {
        // A run may have begun between the last read and the write: give the task back rather than hold live work.
        const runs = fullList(await call('GET', `${issueRoute(issue.id)}/runs`).catch(() => null), 'runs');
        if (isLocked(saved.after) || runs?.some(isLive)) {
          const back = stopReason(ctx) ? {} : await patchAndConfirm(call, issue.id,
            { status: isLocked(saved.after) ? 'in_progress' : 'todo', unblockDescriptor: null, kvLabels: NO_MARK }, (after) => after.status !== 'blocked');
          out.failures.push({ issueId: issue.id, reason: back.after ? 'run_started_hold_undone' : 'run_started_hold_not_undone' });
          continue;
        }
      }
      out.done.push({ issueId: issue.id, action });
    }

    const title = alertTitle(month, cap);
    if (atCap && memo.alerted !== title) {
      const projectId = options.agentOpsProjectId ?? process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
      const stop = write ? stopReason(ctx) : 'report_only';
      out.alert = stop ?? (inNightWindow(nowMs, QUIET) ? 'waiting_for_morning' : projectId ? null : 'project_not_set');
      if (!out.alert) {
        out.alert = await alertOnce({ call, companyPath, projectId, month, cap, total: memo.total });
        memo.alerted = title;
      }
    }
  } catch (error) {
    out.failures.push({ issueId: '*', reason: String(error?.message ?? error).slice(0, 80) });
  }
}
