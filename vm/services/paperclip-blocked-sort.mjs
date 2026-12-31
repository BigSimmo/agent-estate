// Once a Perth day, after 07:00, every blocked task goes into exactly one group. In `on` mode only two groups are acted
// on: dependency_cleared (back to todo) and an exact duplicate of an older open task (cancelled). Every other group is
// only listed. Task text is data: it can put a task in a waiting group, it can never make one resumable.
//
// PAPERCLIP_BLOCKED_SORT: off (default), report (plan only, no writes), on.
// Undo: runBlockedSortUndo with the reopen list kept in state.blockedSort.reopen (also in the task document).
import { allowAgentTaskOps, latestHumanStatusChange, ownerMarks, readEstop, takenFromOwner, textHasValidProof } from './paperclip-ops-common.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf, labelNames, lower } from './paperclip-recovery-guards.mjs';

export const GROUPS = ['clinical', 'waiting_on_josh', 'handled_elsewhere', 'proof_present', 'duplicate', 'dated_wait',
  'waiting_on_task', 'dependency_cleared', 'stale_no_reason', 'other'];
export const BLOCKED_SORT_DOC = 'sweeper-blocked-sort';
export const BLOCKED_SORT_MAX_PER_DAY = 5;
const MAX_TASKS = 300;
const HEADING = 'Blocked tasks, sorted (recorded by the sweeper).';
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const STALE_MS = 2 * DAY_MS;
const KEEP_MS = 30 * DAY_MS;
const OPEN = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked']);

export function blockedSortMode(options = {}, env = process.env) {
  const raw = lower(options.blockedSort ?? env.PAPERCLIP_BLOCKED_SORT);
  return raw === 'on' || raw === 'report' ? raw : 'off';
}

export function perthNow(nowMs) {
  const d = new Date(nowMs + 8 * HOUR_MS);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

/** Stricter than the hygiene report's title key: bracket tags and task numbers stay, so two reviews never look alike. */
export function exactTitleKey(title) {
  return lower(title).replace(/\((copy|retry)\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
}
const RECURRING = /\b(daily|weekly|nightly|monthly|hourly|quarterly|scheduled|canary|heartbeat|brief|digest)\b/i;
export const isRecurring = (issue) => RECURRING.test(issue?.title ?? '') || Boolean(issue?.originKind && /routine/i.test(issue.originKind)) ||
  labelNames(issue).some((l) => l === 'canary' || l === 'recurring') || Boolean(issue?.metadata?.isCanary);

/** Same words, same parent and same agent: anything less may be separate work under the same name. */
export const sameWork = (a, b) => exactTitleKey(a.title) === exactTitleKey(b.title) && ['projectId', 'parentId', 'assigneeAgentId']
  .every((key) => (a[key] ?? null) === (b[key] ?? null)) && String(a.description ?? '').trim() === String(b.description ?? '').trim();

/** The older open task that is the same work, or null. */
export function keeperOf(issue, open) {
  const key = exactTitleKey(issue.title);
  const born = Date.parse(issue.createdAt);
  if (key.length < 8 || !Number.isFinite(born) || isRecurring(issue)) return null;
  return open.filter((o) => o.id !== issue.id && OPEN.has(o.status) && sameWork(o, issue) && Date.parse(o.createdAt) < born)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0] ?? null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WAIT_DATE = /\b(?:revisit(?:\s+(?:on|at))?|until|not before|on or after|after|wait(?:ing)? (?:for|until)|due(?: on)?|resume on|next (?:run|fire)(?: recorded)?(?: for| is)?)\b[\s:=*]{0,6}(?:(\d{4}-\d{2}-\d{2})|(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*(?:\s+(\d{4}))?)/gi;

/** A date after today (Perth) that the task is waiting for, from its fields or its stated reason. */
export function futureDate(issue, texts, nowMs) {
  const { day } = perthNow(nowMs);
  const found = [String(kvOf(issue).revisit ?? ''), ...labelNames(issue).filter((l) => l.startsWith('deferred-until:')).map((l) => l.slice(15))];
  for (const text of texts) {
    for (const [, iso, date, month, year] of String(text ?? '').matchAll(WAIT_DATE)) {
      if (iso) { found.push(iso); continue; }
      const at = (y) => Date.UTC(y, MONTHS.indexOf(month.toLowerCase()), Number(date));
      let when = at(Number(year ?? day.slice(0, 4)));
      if (!year && nowMs - when > 180 * DAY_MS) when = at(Number(day.slice(0, 4)) + 1); // "3 Jan", read in December
      found.push(new Date(when).toISOString().slice(0, 10));
    }
  }
  return found.find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d > day) ?? null;
}

const JOSH_TEXT = /\b(?:after|until|once|needs?|await(?:s|ing)?|waiting (?:on|for)|ask)\s+josh\b|\bjosh(?:'s|’s)?\s+(?:explicit(?:ly)?\s+)?(?:yes|go|approv(?:e|al|es)|sign[\s-]?off|decision|to (?:decide|approve|sign))\b|\bjosh[\s-]only\b|\btyped (?:yes|approval)\b/i;
const OFFER_EXPIRED = /did not accept this offer before it expired/i;
const TASK_WAIT = /\b(?:wait(?:ing)? (?:on|for)|blocked (?:on|by)|after|until|once|depends on|resolve|reconcile)\s+(?:(?:task|job)\s+)?(?:JOSA-)?(\d{3,5})\b|\bafter\s+JOSA-(\d{3,5})\b/gi;

export const textRefs = (texts) => [...new Set(texts.flatMap((t) => [...String(t ?? '').matchAll(TASK_WAIT)].map((m) => `JOSA-${m[1] ?? m[2]}`)))];

/** A stated wait ("once JOSA-1/JOSA-2 ...") names every task it is waiting for, not only the first. */
const actionRefs = (action) => [...new Set([...textRefs([action]), ...(/\b(?:once|after|until|wait\w*|resolve|reconcile|clears?)\b/i.test(action)
  ? [...action.matchAll(/\bJOSA-\d+\b/g)].map((m) => m[0]) : [])])];

/** Structured blockers on a single-task read, or null when the answer does not carry them. */
export function blockersOf(detail) {
  for (const key of ['blockedBy', 'blockedByIssueIds']) {
    if (Array.isArray(detail?.[key])) {
      const ids = detail[key].map((row) => (typeof row === 'string' ? row : row?.id));
      return ids.every((id) => typeof id === 'string' && id && id !== detail.id) ? ids : null;
    }
  }
  return null;
}

/** Newest comment an agent or person wrote. The board's own retry notices say nothing about why the task waits. */
const newestSaid = (comments) => comments.filter((c) => !c?.deletedAt && typeof c?.body === 'string' && (c.authorAgentId || c.authorUserId))
  .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0]?.body ?? '';

// Adapters stamp a receipt proof on replies that report being blocked, so only the newest word counts, and only if it
// does not also say the work is unfinished.
const UNFINISHED = /\b(?:blocked|not yet|not complete|incomplete|still open|remains? (?:open|blocked)|not proven|failed)\b|🟡|🔴/i;
const realProof = (body) => !UNFINISHED.test(body) && !/^\s*(?:Closed |Review verdict recorded:|\[sweeper)/.test(body) &&
  body.split(/\r?\n/).some((line) => /^[ \t]*(?:\[[\w-]+\][ \t]+)?\[PROOF\]/.test(line) && textHasValidProof(line).valid);

/**
 * One blocked task, one group. `blockers`: [{ id, status }] or null when unknown. `refStatus`: JOSA-n -> status.
 * `owned`: another sweeper pass already has this task.
 */
export function classifyBlocked({ issue, open, comments = [], blockers = null, refStatus = new Map(), owned = false, nowMs }) {
  const marks = ownerMarks(issue);
  const kv = kvOf(issue);
  const isPrivate = issue.visibility === 'private' || lower(kv.private) === 'true' || /private/i.test(issue.project?.name ?? '') ||
    Boolean(issue.project?.personalOwnerUserId);
  if (marks.some((m) => m === 'text' || /clinical/.test(m) || (m === 'kv:lane' && /clinical/i.test(kv.lane ?? issue.metadata?.lane ?? ''))) ||
      /clinical/i.test(issue.project?.name ?? '')) return { group: 'clinical' };
  const desc = issue.unblockDescriptor ?? null;
  const action = String(desc?.action ?? '');
  const latest = newestSaid(comments);
  const statusOf = (refs) => refs.filter((r) => r !== issue.identifier).map((r) => refStatus.get(r));
  if (action.startsWith('[repeat-block]') || kv.paid_pause_prev) return { group: 'handled_elsewhere' };
  const boardAsk = desc?.owner === 'board' && !OFFER_EXPIRED.test(action);
  const boardOnTask = boardAsk && !JOSH_TEXT.test(action) && statusOf(actionRefs(action)).some((s) => OPEN.has(s));
  if (isPrivate || issue.assigneeUserId || desc?.owner?.userId || issue.needsJosh === true || lower(kv.owner_only) === 'true' ||
      /^(josh|owner)$/.test(lower(kv.needs)) || marks.some((m) => m.startsWith('label:') || m.startsWith('kv:')) ||
      JOSH_TEXT.test(action) || JOSH_TEXT.test(latest) || /\bjosh typed\b|\btyped yes\b/i.test(issue.title ?? '') ||
      (boardAsk && !boardOnTask)) return { group: 'waiting_on_josh' };
  if (owned) return { group: 'handled_elsewhere' };
  if (realProof(latest)) return { group: 'proof_present' };
  const keeper = keeperOf(issue, open);
  if (keeper) return { group: 'duplicate', keeperId: keeper.id, keeper: keeper.identifier };
  if (futureDate(issue, [action, latest, issue.title], nowMs)) return { group: 'dated_wait' };
  if (blockers?.some((b) => b.status !== 'done')) return { group: 'waiting_on_task' };
  if (blockers?.length) return { group: 'dependency_cleared' };
  const refs = statusOf([...actionRefs(action), ...textRefs([latest, issue.description])]);
  if (refs.some((s) => OPEN.has(s))) return { group: 'waiting_on_task' };
  if (!desc && !refs.length && nowMs - Date.parse(issue.updatedAt) > STALE_MS) return { group: 'stale_no_reason' };
  return { group: 'other' };
}

const bodyOf = (res) => res?.json?.issue ?? res?.json;
const sameTask = (a, b) => ['status', 'assigneeAgentId', 'assigneeUserId', 'updatedAt', 'statusVersion'].every((f) => (a[f] ?? null) === (b[f] ?? null));
const ok = (res) => res?.statusCode >= 200 && res.statusCode < 300;

export async function runBlockedSortPass(ctx) {
  const mode = blockedSortMode(ctx.options);
  if (mode === 'off') return;
  const out = ctx.report.blockedSort = { mode, planned: [], done: [], held: [], failures: [] };
  try {
    await sortBlocked(ctx, out, mode);
  } catch (error) {
    out.failures.push({ issueId: '*', reason: String(error?.message ?? error).slice(0, 80) });
  }
}

async function sortBlocked(ctx, out, mode) {
  const { report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, state, agentsById, readIssues, readLeases,
    companyPath, runHistoryByIssue = new Map() } = ctx;
  const { day, hour } = perthNow(nowMs);
  if (hour < 7) return;
  const mine = state.blockedSort ?? {};
  if (mine.lastDay?.[mode] === day) return;
  const write = mode === 'on' && !dryRun;
  const reopen = (mine.reopen ?? []).filter((row) => nowMs - Date.parse(row.time) < KEEP_MS).slice(-200);
  const save = (patch = {}) => {
    if (dryRun) return;
    Object.assign(state.blockedSort ??= {}, { reopen }, patch);
    ctx.saveState?.(); // when given, the reopen list is on disk before the write it undoes
  };
  const get = (path) => call('GET', path).catch(() => null);
  const taskRoute = (id) => `/api/issues/${encodeURIComponent(id)}`;

  const refStatus = new Map(issues.map((i) => [i.identifier, i.status]));
  for (const i of await readIssues('done').catch(() => [])) refStatus.set(i.identifier, i.status);
  const projectList = await get(`${companyPath}/projects`);
  const projects = new Map((Array.isArray(projectList?.json) ? projectList.json : []).map((p) => [p.id, p]));
  if (!projects.size) { out.failures.push({ issueId: '*', reason: 'projects_unavailable' }); return; }

  const ownedByRepeat = new Set([...(report.repeatBlock?.blocked ?? []), ...(report.repeatBlock?.candidates ?? [])].map((r) => r.issueId));
  const failedLately = (id) => (runHistoryByIssue.get(id) ?? []).slice(0, 1).some((r) => ['failed', 'timed_out'].includes(r.status) &&
    nowMs - Date.parse(r.finishedAt ?? r.createdAt) < DAY_MS);
  const all = issues.filter((i) => i.status === 'blocked');
  if (all.length > MAX_TASKS) out.held.push({ issueId: '*', reason: 'check_limit' });
  const groups = Object.fromEntries(GROUPS.map((g) => [g, []]));
  const sorted = [];
  const depStatus = new Map();
  for (const issue of all.slice(0, MAX_TASKS)) {
    const read = await get(taskRoute(issue.id));
    const detail = bodyOf(read);
    const comments = fullList(await get(`${taskRoute(issue.id)}/comments`), 'comments');
    if (read?.statusCode !== 200 || detail?.id !== issue.id || !comments) {
      groups.other.push(issue.identifier);
      out.held.push({ issueId: issue.id, reason: 'detail_unavailable' });
      continue;
    }
    const ids = blockersOf(detail);
    let blockers = null;
    if (ids) {
      blockers = [];
      for (const id of ids) {
        if (!depStatus.has(id)) {
          const dep = await get(taskRoute(id));
          depStatus.set(id, dep?.statusCode === 200 && bodyOf(dep)?.id === id ? bodyOf(dep).status : 'unknown');
        }
        blockers.push({ id, status: depStatus.get(id) });
      }
    }
    const task = { ...issue, ...detail, project: detail.project ?? projects.get(detail.projectId) };
    const verdict = classifyBlocked({ issue: task, open: issues, comments, blockers, refStatus, nowMs,
      owned: ownedByRepeat.has(issue.id) || failedLately(issue.id) });
    groups[verdict.group].push(issue.identifier);
    sorted.push({ issue, verdict, personSpoke: comments.some((c) => c?.authorUserId) });
  }
  out.groups = groups;

  const actions = sorted.filter((s) => s.verdict.group === 'dependency_cleared' || s.verdict.group === 'duplicate')
    .sort((a, b) => Date.parse(a.issue.createdAt) - Date.parse(b.issue.createdAt));
  let used = mine.day === day ? mine.used ?? 0 : 0;
  let stopped = false;
  for (const { issue, verdict, personSpoke } of actions) {
    const to = verdict.group === 'duplicate' ? 'cancelled' : 'todo';
    const row = { issueId: issue.id, to, reason: verdict.group, ...(verdict.keeperId ? { keeperId: verdict.keeperId } : {}) };
    out.planned.push(row);
    if (!write || stopped) continue;
    const hold = (reason) => out.held.push({ issueId: issue.id, reason });
    const fail = (reason) => out.failures.push({ issueId: issue.id, reason });
    if (used >= BLOCKED_SORT_MAX_PER_DAY) { hold('daily_cap'); continue; }
    if (!writerKey) { fail('writer credential required'); stopped = true; continue; }
    if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; continue; }
    const route = taskRoute(issue.id);
    const leases = await readLeases();
    if (!leases) { hold('lease_state_unavailable'); continue; }
    if (leases.some((l) => l.issueId === issue.id)) { hold('lease_present'); continue; }
    const read = await get(route);
    const fresh = bodyOf(read);
    if (read?.statusCode !== 200 || fresh?.id !== issue.id) { hold('issue_state_unavailable'); continue; }
    if (!sameTask(issue, fresh)) { hold('issue_changed'); continue; }
    if (fresh.projectId && !fresh.project?.name) { hold('project_unavailable'); continue; }
    const why = handsOff(fresh, nowMs, { enforceOwnerHold: !allowAgentTaskOps(options) }) ?? (isLocked(fresh) ? 'issue_locked' : null) ??
      (fresh.executionRecovery || fresh.recoveryHold || fresh.executionUncertain ? 'recovery_hold' : null);
    if (why) { hold(why); continue; }
    if (to === 'todo') {
      // A stated unblock action is a second reason to wait: cleared dependencies do not answer it.
      if (fresh.unblockDescriptor) { hold('has_unblock_descriptor'); continue; }
      const agent = fresh.assigneeAgentId ? agentsById.get(fresh.assigneeAgentId) : null;
      if (fresh.assigneeAgentId && (!agent || agent.status === 'paused' || agent.pausedAt)) { hold('agent_paused_or_unknown'); continue; }
    } else {
      if (personSpoke) { hold('person_commented'); continue; }
      const keeper = bodyOf(await get(taskRoute(verdict.keeperId)));
      if (keeper?.id !== verdict.keeperId || !OPEN.has(keeper.status) || !sameWork(keeper, fresh)) {
        hold('keeper_changed'); continue;
      }
    }
    const runs = fullList(await get(`${route}/runs`), 'runs');
    if (!runs || runs.some(isLive)) { hold(runs ? 'run_active_or_unknown' : 'run_history_unavailable'); continue; }
    const activity = fullList(await get(`${route}/activity`), 'activity');
    if (!activity) { hold('activity_unavailable'); continue; }
    // With agent task ops allowed (the default) a task an agent took from a person is no longer held here.
    if (!allowAgentTaskOps(options) && takenFromOwner(fresh, activity)) { hold('owner_closes_only'); continue; }
    if (latestHumanStatusChange(activity)?.status === fresh.status) { hold('status_set_by_person'); continue; }
    if (readEstop(estopFile).active) { fail('estop_active'); stopped = true; continue; }

    const entry = { id: issue.id, from: 'blocked', to, time: new Date(nowMs).toISOString(), reason: verdict.group,
      ...(fresh.unblockDescriptor ? { unblockDescriptor: fresh.unblockDescriptor } : {}) };
    reopen.push(entry); // before the write: a lost answer may still have landed, and it must stay undoable
    used += 1;
    save({ day, used });
    const res = await call('PATCH', route, { status: to }).catch(() => null);
    if (res && res.statusCode >= 400 && res.statusCode < 500) {
      reopen.splice(reopen.indexOf(entry), 1);
      save();
      fail(`HTTP ${res.statusCode}`);
      if (res.statusCode === 401 || res.statusCode === 403) stopped = true;
      continue;
    }
    const after = bodyOf(await get(route));
    if (after?.status !== to) { fail('write_unconfirmed'); continue; }
    out.done.push(row);
  }

  // A stop (ESTOP, no credential, refused write) leaves the day open, so a later sweep tries again within the same cap.
  save({ day, used, ...(stopped ? {} : { lastDay: { ...(mine.lastDay ?? {}), [mode]: day } }) });
  if (write) await writeDocument(ctx, out, { day, groups, reopen });
}

export function documentBody(day, groups, reopen) {
  return [HEADING, `Day (Perth): ${day}`, '', ...GROUPS.map((g) => `- ${g}: ${groups[g].length}${groups[g].length ? ` (${groups[g].join(', ')})` : ''}`),
    '', 'To put back (id, old status, new status, time, reason):',
    ...reopen.map((r) => `- ${r.id} ${r.from} ${r.to} ${r.time} ${r.reason}`)].join('\n');
}

async function writeDocument({ call, writerKey, estopFile, options = {}, readLeases, nowMs }, out, { day, groups, reopen }) {
  const id = options.briefIssueId ?? process.env.PAPERCLIP_DAILY_BRIEF_ISSUE_ID;
  if (!id || !writerKey) return;
  const fail = (reason) => out.failures.push({ issueId: id, reason });
  try {
    if (readEstop(estopFile).active) return fail('estop_active');
    const route = `/api/issues/${encodeURIComponent(id)}`;
    const leases = await readLeases();
    if (!leases || leases.some((l) => l.issueId === id)) return fail(leases ? 'lease_present' : 'lease_state_unavailable');
    const read = await call('GET', route);
    const task = bodyOf(read);
    if (read.statusCode !== 200 || task?.id !== id) return fail('brief_unavailable');
    if (['done', 'cancelled'].includes(task.status) || isLocked(task) || (handsOff(task, nowMs) ?? '') === 'tracking_only') return fail('brief_held');
    const found = await call('GET', `${route}/documents/${BLOCKED_SORT_DOC}`);
    const doc = found.statusCode === 200 ? found.json : null;
    if (found.statusCode !== 404 && !doc?.latestRevisionId) return fail('document_unavailable');
    if (doc && (doc.lockedAt || !doc.body?.startsWith(HEADING))) return fail('document_not_ours');
    const saved = await call('PUT', `${route}/documents/${BLOCKED_SORT_DOC}`, { title: 'Blocked tasks sorted', format: 'markdown',
      body: documentBody(day, groups, reopen), baseRevisionId: doc?.latestRevisionId ?? null });
    if (!ok(saved)) return fail(`HTTP ${saved.statusCode}`);
  } catch (error) {
    fail(String(error?.message ?? error).slice(0, 80));
  }
}

/** Put back what this pass changed and nobody has changed since. A preview unless apply is true. */
export async function runBlockedSortUndo({ report, call, apply, writerKey, estopFile, state, readLeases, nowMs }) {
  const out = report.blockedSortUndo = { apply: Boolean(apply), planned: [], done: [], held: [], failures: [] };
  for (const row of [...(state.blockedSort?.reopen ?? [])]) {
    out.planned.push({ issueId: row.id, to: row.from });
    if (!apply) continue;
    if (!writerKey || readEstop(estopFile).active) { out.failures.push({ issueId: row.id, reason: writerKey ? 'estop_active' : 'writer credential required' }); break; }
    const route = `/api/issues/${encodeURIComponent(row.id)}`;
    const hold = (reason) => out.held.push({ issueId: row.id, reason });
    const leases = await readLeases();
    if (!leases || leases.some((l) => l.issueId === row.id)) { hold(leases ? 'lease_present' : 'lease_state_unavailable'); continue; }
    const read = await call('GET', route).catch(() => null);
    const fresh = bodyOf(read);
    // A resumed task has often been picked up by now; anything but the status this pass set is left alone.
    const why = read?.statusCode !== 200 || fresh?.id !== row.id ? 'issue_state_unavailable'
      : fresh.status !== row.to ? 'issue_changed' : isLocked(fresh) ? 'issue_locked'
      : row.to === 'todo' ? handsOff(fresh, nowMs) : null;
    if (why) { hold(why); continue; }
    const res = await call('PATCH', route, { status: row.from,
      // Paperclip refuses to block a task that names no reason.
      unblockDescriptor: row.unblockDescriptor ?? { owner: 'board', action: 'Put back to blocked by the sweeper undo.' } }).catch(() => null);
    if (!ok(res)) { out.failures.push({ issueId: row.id, reason: res ? `HTTP ${res.statusCode}` : 'request failed' }); continue; }
    state.blockedSort.reopen = state.blockedSort.reopen.filter((r) => r !== row);
    out.done.push({ issueId: row.id, to: row.from });
  }
}
