// Idle agents take safe, approved jobs overnight, quietly. PAPERCLIP_NIGHT_SAFE_JOBS: off (default), report, on.
//
// The older switches do less than this: PAPERCLIP_NIGHT_SHIFT only makes jobs labelled heavy or night wait for the night
// window, and PAPERCLIP_SELF_ASSIGN hands any unowned, skill-labelled task to an idle agent at any hour with a comment.
// This pass uses the same window (nightWindow, 22:00-06:00 Perth by default) and the same picker (planSelfAssign), and adds
// who approved the job, how risky it is, who may take it, a nightly limit, and silence: it only sets the assignee.
import { takenFromOwner } from './paperclip-ops-common.mjs';
import { inNightWindow, isPaidTask, nightWindow, paidAgentNames, planSelfAssign, requiredSkills } from './paperclip-discipline.mjs';
import { fullList, handsOff, isLive, isLocked, kvOf, labelNames, lower } from './paperclip-recovery-guards.mjs';
import { pcIsUp, switchMode } from './paperclip-working-agents.mjs';
import { checkBeforeWrite, issueRoute, patchAndConfirm } from './paperclip-write-check.mjs';

export const NIGHT_CAP = 3;
const MAX_READS = 10; // tasks whose history is read in one pass
const TAKERS = new Set(['codex', 'antigravity', 'claude-cli', 'hermes-local', 'hermes-cloud', 'openclaw-cloud']);
// Words that suggest the job changes something live or cannot be undone. A false match only leaves the job for the morning.
const RISKY = /\b(deploy\w*|production|prod|live|releas\w+|merg(e|ing)|push|migrat\w+|delet\w+|remov\w+|purg\w+|drop|wip(e|ing)|reset|restart\w*|reboot|install\w*|upgrad\w+|rotat\w+|passwords?|secrets?|credentials?|tokens?|api keys?|billing|payments?|purchas\w+|buy|subscri\w+|send|e-?mails?|publish\w*|dns|firewall|cron|systemd|estop|permissions?)\b/i;

export const nightSafeMode = (options = {}, env = process.env) => switchMode(options.nightSafeJobs, env?.PAPERCLIP_NIGHT_SAFE_JOBS);
/** One name for the whole night, before and after midnight (Perth). */
export const nightKey = (nowMs) => new Date(nowMs - 4 * 3600_000).toISOString().slice(0, 10);

/** Why this job is not safe to start overnight, or null. Says nothing about who approved it. */
export function unsafeReason(issue, nowMs) {
  // handsOff treats any unassigned task made from Josh's login as his. Here those are the jobs he left for the night,
  // so that one clause is stepped over with a stand-in assignee; every mark, clinical word and hold still counts.
  const off = handsOff({ ...issue, assigneeAgentId: 'night-safe' }, nowMs);
  if (off) return off;
  const kv = kvOf(issue);
  const labels = labelNames(issue);
  const text = `${issue.title ?? ''}\n${issue.description ?? ''}`;
  if (isPaidTask(issue)) return 'paid';
  if ((lower(kv.risk) && lower(kv.risk) !== 'low') || labels.some((l) => /^(high|medium|top)[- ]risk$|^risk\s*[:=]\s*(?!low$)/.test(l)) ||
      /\brisk\s*[:=]\s*(?!low\b)\w/i.test(text)) return 'not_low_risk';
  if (['live', 'live_system', 'live-system'].some((k) => !['', 'false', 'no', '0'].includes(lower(kv[k]))) ||
      labels.some((l) => /^live([-_ ]system)?$/.test(l)) || RISKY.test(text)) return 'may_touch_live_system';
  return null;
}

/** A person put night=ok on it. The label alone proves nothing (agents can write labels), nor does the creator: agents share josh's login. */
export function approvedByPerson(issue, activity) {
  if (lower(kvOf(issue).night) !== 'ok') return false;
  const night = (labels) => lower(labels?.night) === 'ok';
  const set = activity.filter((e) => e.action === 'issue.updated' && e.details?.changes?.kvLabels)
    .filter(({ details: { changes: { kvLabels: { from, to } } } }) => night(to) && !night(from))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  return ['user', 'board'].includes(lower(set?.actorType));
}

/** Agents this pass may use. Claude only while its allowance is known to be fine; never one that costs money. */
export function nightTakers(agents, options = {}) {
  const paid = paidAgentNames(options);
  return agents.filter((a) => TAKERS.has(lower(a.name)) && !isPaidTask({}, a, paid) &&
    (options.claudeAllowanceOk === true || !/claude/i.test(`${a.name} ${a.adapterType ?? ''}`)));
}

export async function runNightSafePass(ctx) {
  const { report, issues, call, dryRun, nowMs, options = {}, state, agentsById, runHistoryByIssue = new Map() } = ctx;
  const mode = nightSafeMode(options);
  if (mode === 'off') return;
  const out = report.nightSafe = { mode, planned: [], done: [], held: [], failures: [] };
  try {
    const window = nightWindow(options);
    if (!inNightWindow(nowMs, window)) { out.closed = true; return; }
    const write = mode === 'on' && !dryRun;
    const night = nightKey(nowMs);
    const memo = state.nightSafe?.night === night ? state.nightSafe : { night, taken: [] };
    if (write) state.nightSafe = memo;
    const left = NIGHT_CAP - memo.taken.length;
    if (left <= 0) { out.held.push({ issueId: '*', reason: 'nightly_cap' }); return; }
    const leases = await Promise.resolve(ctx.readLeases()).catch(() => null);
    if (!leases) { out.held.push({ issueId: '*', reason: 'lease_state_unavailable' }); return; }

    const safe = [];
    let reads = 0;
    for (const issue of issues) {
      if (issue.status !== 'todo' || issue.assigneeAgentId || issue.assigneeUserId || memo.taken.includes(issue.id) ||
          !requiredSkills(issue).length || !issue.projectId) continue;
      const hold = (reason) => out.held.push({ issueId: issue.id, reason });
      const why = unsafeReason(issue, nowMs) ?? (isLocked(issue) ? 'issue_locked' : null);
      if (why) { hold(why); continue; }
      if (reads >= MAX_READS) { hold('read_limit'); continue; }
      reads += 1;
      const activity = fullList(await call('GET', `${issueRoute(issue.id)}/activity`).catch(() => null), 'activity');
      if (!activity) hold('activity_unavailable');
      else if (takenFromOwner(issue, activity)) hold('josh_or_clinical');
      else if (!approvedByPerson(issue, activity)) hold('not_approved_by_a_person');
      else safe.push(issue);
    }

    const all = [...agentsById.values()];
    const active = new Map();
    const bump = (id) => id && active.set(id, (active.get(id) ?? 0) + 1);
    for (const runs of runHistoryByIssue.values()) for (const run of runs) if (isLive(run)) bump(run.agentId);
    const leased = new Set(leases.map((l) => l.issueId));
    for (const issue of issues) if (leased.has(issue.id) || isLocked(issue)) bump(issue.executionAgentId ?? issue.assigneeAgentId);
    // An agent the self-assign pass has just used this sweep is no longer idle.
    const used = new Set((report.selfAssign?.assigned ?? []).map((a) => lower(a.agent)));
    for (const a of all) if (used.has(lower(a.name))) bump(a.id);

    const pcUp = pcIsUp({ pcState: ctx.pcState, agents: all, nowMs });
    const { picks, skipped } = planSelfAssign({ issues: safe, agents: nightTakers(all, options), activeByAgent: active, max: left, nowMs,
      allAgents: all, pcUnavailable: !pcUp, pcState: pcUp ? 'healthy' : 'down', nightShift: { window }, workingMode: 'on' });
    const ids = new Map(safe.map((i) => [i.identifier || i.id, i.id]));
    out.held.push(...skipped.map((s) => ({ issueId: ids.get(s.identifier), reason: s.reason })));
    for (const { issue, agent } of picks) {
      out.planned.push({ issueId: issue.id, agentId: agent.id });
      if (!write) continue;
      const check = await checkBeforeWrite(ctx, issue, (fresh) => unsafeReason(fresh, nowMs) ?? (fresh.project?.name ? null : 'project_unavailable'));
      if (!check.fresh) {
        (check.stop ? out.failures : out.held).push({ issueId: issue.id, reason: check.reason });
        if (check.stop) break;
        continue;
      }
      memo.taken.push(issue.id); // before the write: an answer that is lost still counts against the night
      const saved = await patchAndConfirm(call, issue.id, { assigneeAgentId: agent.id, assigneeUserId: null }, (after) => after.assigneeAgentId === agent.id);
      if (saved.after) out.done.push({ issueId: issue.id, agentId: agent.id });
      else out.failures.push({ issueId: issue.id, reason: saved.reason });
      if (saved.stop) break;
    }
  } catch (error) {
    out.failures.push({ issueId: '*', reason: String(error?.message ?? error).slice(0, 80) });
  }
}
