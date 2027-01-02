// Agent work alerts from the server, so they no longer need Josh's PC: failed agent runs, newly blocked and overdue tasks.
//
// Same rules as the PC's alert sorter (pc/scripts/alert-triage.ps1): 10 or more failed runs in an hour is told at once,
// any hour, at most once a day. Everything smaller is minor: one line a day after 7 am, and only when the PC is off,
// because while it is on its own morning summary already carries the same counts.
// Fixed wording and counts only: never task names, titles or error text. PAPERCLIP_WORK_ALERTS: on (default), report, off.
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
export const MANY_FAILED = 10;
const RUN_LIST_LIMIT = 200; // the sweeper's own cap: a full list may not reach back far enough
const CALM_SWEEPS = 2; // two calm sweeps in a row before saying it is over

const perth = (nowMs) => new Date(nowMs + 8 * HOUR_MS);
const within = (at, nowMs, span) => { const age = nowMs - Date.parse(at ?? ''); return age >= 0 && age <= span; };

export function workAlertsMode(options = {}, env = process.env) {
  const raw = String(options.workAlerts ?? env.PAPERCLIP_WORK_ALERTS ?? 'on').trim().toLowerCase();
  if (/^(off|0|false|no)$/.test(raw)) return 'off';
  return raw === 'on' ? 'on' : 'report';
}

/** A "Due: <date>" line whose time has passed. A date alone is due at the end of that day in Perth. */
export function isOverdue(issue, nowMs) {
  const value = /^Due:\s*(\S+)/m.exec(String(issue?.description ?? ''))?.[1];
  if (!value) return false;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const at = Date.parse(day ? `${value}T00:00:00+08:00` : value);
  return Number.isFinite(at) && at + (day ? DAY_MS : 0) < nowMs;
}

/** Counts, or null where the list could not be read or doesn't cover the time: unknown is never "none". */
export function countWork({ issues, runs, nowMs }) {
  const failed = (span) => (Array.isArray(runs)
    ? runs.filter((r) => ['failed', 'timed_out'].includes(r?.status) && within(r.finishedAt, nowMs, span)).length : null);
  // Newest first, so a full list whose oldest run is still inside the window has left some out.
  const cutShort = (span) => Array.isArray(runs) && runs.length >= RUN_LIST_LIMIT &&
    runs.every((r) => within(r?.finishedAt ?? r?.startedAt ?? r?.createdAt, nowMs, span) || !(r?.finishedAt ?? r?.startedAt ?? r?.createdAt));
  const hourCount = failed(HOUR_MS);
  const open = Array.isArray(issues) ? issues.filter((i) => !['done', 'cancelled'].includes(i?.status)) : null;
  return {
    failedHour: hourCount < MANY_FAILED && cutShort(HOUR_MS) ? null : hourCount,
    failedDay: failed(DAY_MS),
    failedDayIsFloor: cutShort(DAY_MS),
    blocked: open && open.filter((i) => i.status === 'blocked' && within(i.updatedAt, nowMs, DAY_MS)).length,
    overdue: open && open.filter((i) => isOverdue(i, nowMs)).length,
  };
}

const say = (light, head, means, need) => `${light} ${head}\n\n💡 What it means: ${means}\n\n👉 You need to: ${need}`;
export const manyFailedText = (n) => say('🔴', `Many agent jobs are failing: ${n} in the last hour.`,
  'agents may not be getting work done.', 'do nothing if it clears by itself. You will be told when it does. If not, ask Claude to look.');
export const OVER_TEXT = '🟢 Agent jobs have stopped failing in large numbers.';
export function dailyText({ failedDay, failedDayIsFloor, blocked, overdue }) {
  const count = (n, one, many) => (n ? [`${n} ${n === 1 ? one : many}`] : []);
  const parts = [...count(failedDay, 'agent job failed', 'agent jobs failed').map((t) => (failedDayIsFloor ? `at least ${t}` : t)), ...count(blocked, 'task became blocked', 'tasks became blocked'), ...count(overdue, 'task is overdue', 'tasks are overdue')];
  return parts.length ? say('🟡', `In the last day: ${parts.join(', ')}.`, 'agents deal with most of these themselves. This comes from the server because your PC is off.', 'do nothing.') : null;
}

/** What to send now, and the memory to keep once it has gone. */
export function planWorkAlerts(counts, prev = {}, nowMs, pcOff) {
  const next = { ...prev };
  const messages = [];
  if (counts.failedHour === null) next.calm = 0; // not seen is not calm
  else {
    if (counts.failedHour >= MANY_FAILED) {
      next.calm = 0;
      if (!(nowMs - prev.manyAt < DAY_MS)) messages.push({ kind: 'many_failed', text: manyFailedText(counts.failedHour), then: { manyAt: nowMs, open: true } });
    } else if (prev.open) {
      next.calm = (prev.calm ?? 0) + 1;
      const hour = perth(nowMs).getUTCHours();
      if (next.calm >= CALM_SWEEPS && hour >= 7 && hour < 21) messages.push({ kind: 'many_failed_over', text: OVER_TEXT, then: { open: false, calm: 0 } });
    }
  }
  const date = perth(nowMs).toISOString().slice(0, 10);
  const hour = perth(nowMs).getUTCHours();
  if (pcOff && hour >= 7 && hour < 21 && prev.dailyDate !== date) {
    const text = dailyText(counts);
    if (text) messages.push({ kind: 'work_daily', text, then: { dailyDate: date } });
  }
  return { messages, next };
}

export async function runWorkAlertsPass({ report, issues, companyRuns, dryRun, nowMs, state, notify, options = {} }) {
  const mode = workAlertsMode(options);
  if (mode === 'off') return;
  const out = report.workAlerts = { mode };
  try {
    const counts = countWork({ issues, runs: companyRuns, nowMs });
    const { messages, next } = planWorkAlerts(counts, state.workAlerts, nowMs, state.pcOn === false);
    Object.assign(out, counts, { due: messages.map((m) => m.kind), sent: [] });
    if (dryRun || mode !== 'on') return;
    state.workAlerts = next;
    for (const m of messages) {
      const r = await notify(m.text);
      if (!r?.sent) continue; // the next sweep tries again
      Object.assign(state.workAlerts, m.then);
      out.sent.push(m.kind);
    }
  } catch (error) {
    out.error = String(error?.message ?? error).slice(0, 80); // never fails the sweep
  }
}
