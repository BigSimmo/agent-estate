// One made-up job a day, followed from start to finish, to show that the whole chain works:
// created -> picked_up -> ran -> proof -> done. PAPERCLIP_DAILY_CHECK_JOB: off (default), report, on.
//
// The B10 gate's canary is different: it only reads one task that was left stuck by hand, to see that the sweeper rescues it.
// The next working agent in turn gets the job (PAPERCLIP_DAILY_CHECK_AGENTS, a comma list, replaces the default turn list).
// If it is not finished in 2 hours the broken link is reported once and this pass cancels its own job, never any other.
// The "[test]" title also puts it under the sweeper's 24-hour test expiry, should this pass be switched off part-way.
import { randomUUID } from 'node:crypto';
import { textHasValidProof } from './paperclip-ops-common.mjs';
import { inNightWindow, isPaidTask, paidAgentNames } from './paperclip-discipline.mjs';
import { fullList, handsOff, isLive, kvOf, lower } from './paperclip-recovery-guards.mjs';
import { switchMode, workingAgents } from './paperclip-working-agents.mjs';
import { checkBeforeWrite, issueRoute, ok, patchAndConfirm, readIssue, stopReason } from './paperclip-write-check.mjs';

export const DEADLINE_MS = 2 * 3600_000;
export const LINKS = ['created', 'picked_up', 'ran', 'proof', 'done'];
// Agents on an included allowance (subscription), not pay-per-use.
export const DEFAULT_TURNS = ['hermes-cloud', 'codex', 'claude-cli', 'antigravity', 'hermes-local'];
const DAYTIME = { startMin: 9 * 60, endMin: 18 * 60 }; // so the 2-hour answer always lands before quiet hours
const CLOSED = new Set(['done', 'cancelled']);
const TITLE = '[test] Daily check job ';
const perthDate = (nowMs) => new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);

export const dailyCheckMode = (options = {}, env = process.env) => switchMode(options.dailyCheckJob, env?.PAPERCLIP_DAILY_CHECK_JOB);
export function turnList(options = {}, env = process.env) {
  const names = String(options.dailyCheckAgents ?? env?.PAPERCLIP_DAILY_CHECK_AGENTS ?? '').split(',').map(lower).filter(Boolean);
  const paid = paidAgentNames(options, env);
  return (names.length ? names : DEFAULT_TURNS).filter((n) => !paid.has(n) && !(options.claudeAllowanceOk === false && n.startsWith('claude')));
}

/** The next idle, working agent after the one that had the last turn, or null. */
export function nextAgent({ agents, turns, last, nowMs, pcState, options = {} }) {
  const paid = paidAgentNames(options);
  const free = new Map(workingAgents(agents, { nowMs, pcState }).filter((a) => a.status === 'idle' && !isPaidTask({}, a, paid)).map((a) => [lower(a.name), a]));
  const from = turns.indexOf(last) + 1;
  const name = [...turns.slice(from), ...turns.slice(0, from)].find((n) => free.has(n));
  return name ? free.get(name) : null;
}

export const jobBody = ({ date, token }) => ({
  title: `${TITLE}${date}`,
  description: 'This is an automatic test (canary), not real work. Use no tools, and change and send nothing.\n' +
    `Add one comment with exactly this line, then finish the task:\n[PROOF] command=daily-check-${token} exit_code=0 scope=assignment`,
  kvLabels: { daily_check: date, canary: 'daily', size: 'small' },
});

/** Still exactly the job this pass made. */
export const isOurs = (issue, job) => Boolean(issue && issue.id === job.id && issue.title === `${TITLE}${job.date}` &&
  kvOf(issue).daily_check === job.date && String(issue.description ?? '').includes(job.token));

/** The first link that did not hold, or null when the whole chain did. */
export function brokenLink({ issue, runs, comments, token, agentId }) {
  if (!issue) return 'created';
  const mine = runs.filter((r) => r.agentId === agentId);
  if (!mine.some((r) => r.startedAt)) return 'picked_up';
  if (!mine.some((r) => ['succeeded', 'completed'].includes(r.status))) return 'ran';
  const proven = comments.some((c) => !c.deletedAt && c.authorAgentId === agentId &&
    String(c.body ?? '').split(/\r?\n/).some((line) => line.includes(token) && textHasValidProof(line).valid));
  if (!proven) return 'proof';
  return issue.status === 'done' ? null : 'done';
}

async function follow(ctx, job, out, write) {
  const { call, issues, nowMs } = ctx;
  if (!job.id) { // the answer to the create was lost: look for the job before deciding that it was never made
    const same = (i) => kvOf(i).daily_check === job.date && String(i.description ?? '').includes(job.token);
    job.id = (issues.find(same) ?? (await ctx.readIssues('done').catch(() => [])).find(same))?.id ?? null;
  }
  const late = nowMs - job.at >= DEADLINE_MS;
  let link = job.link;
  let issue = null;
  if (job.id) {
    issue = await readIssue(call, job.id);
    const runs = fullList(await call('GET', `${issueRoute(job.id)}/runs`).catch(() => null), 'runs');
    const comments = fullList(await call('GET', `${issueRoute(job.id)}/comments`).catch(() => null), 'comments');
    if (!issue || !runs || !comments) {
      out.held.push({ issueId: job.id, reason: 'check_unreadable' });
      return;
    }
    if (!job.reported) link = brokenLink({ issue, runs, comments, token: job.token, agentId: job.agentId });
    if (!link) { job.closed = true; job.passed = true; out.done.push({ issueId: job.id, action: 'passed', agentId: job.agentId }); return; }
    if (runs.some((r) => isLive(r) && r.startedAt)) out.running = true;
  } else if (!link) link = 'created';
  if (!late && !job.refused) { out.waitingFor = link; return; }
  if (!job.reported) {
    out.broken = { issueId: job.id, agentId: job.agentId, link };
    if (!write) return;
    job.reported = true;
    job.link = link;
    ctx.newEscalations?.push({ identifier: issue?.identifier ?? 'daily check', title: 'Daily check job', reason: `chain broke at ${link}`, firstAt: nowMs });
  }
  if (!issue || CLOSED.has(issue.status)) { job.closed = true; return; }
  if (!write) return;
  const check = await checkBeforeWrite(ctx, issue, (fresh) => (isOurs(fresh, job) && fresh.assigneeAgentId === job.agentId ? handsOff(fresh, nowMs) : 'not_our_job'), { queuedOk: true });
  if (!check.fresh) {
    (check.stop ? out.failures : out.held).push({ issueId: job.id, reason: check.reason });
    if (check.reason === 'not_our_job') job.closed = true; // someone made it theirs
    return;
  }
  const saved = await patchAndConfirm(call, job.id, { status: 'cancelled' }, (after) => after.status === 'cancelled');
  if (!saved.after) { out.failures.push({ issueId: job.id, reason: saved.reason }); return; }
  job.closed = true;
  out.done.push({ issueId: job.id, action: 'cancelled' });
}

export async function runDailyCheckJobPass(ctx) {
  const { report, call, dryRun, nowMs, options = {}, state, agentsById, companyPath } = ctx;
  const mode = dailyCheckMode(options);
  if (mode === 'off') return;
  const out = report.dailyCheckJob = { mode, planned: [], done: [], held: [], failures: [] };
  try {
    const write = mode === 'on' && !dryRun;
    const memo = write ? (state.dailyCheckJob ??= {}) : structuredClone(state.dailyCheckJob ?? {});
    if (memo.job && !memo.job.closed) { await follow(ctx, memo.job, out, write); return; }
    const date = perthDate(nowMs);
    if (memo.job?.date === date || !inNightWindow(nowMs, DAYTIME)) return;
    const projectId = options.agentOpsProjectId ?? process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
    if (!projectId) { out.held.push({ issueId: null, reason: 'project_not_set' }); return; }
    const agent = nextAgent({ agents: [...agentsById.values()], turns: turnList(options), last: memo.last, nowMs, pcState: ctx.pcState, options });
    if (!agent) { out.held.push({ issueId: null, reason: 'no_working_agent' }); return; }
    out.planned.push({ action: 'create', agentId: agent.id });
    if (!write) return;
    const stop = stopReason(ctx);
    if (stop) { out.failures.push({ issueId: null, reason: stop }); return; }
    // Recorded before the write, so a lost answer can never lead to a second job today.
    const job = memo.job = { id: null, date, token: randomUUID().slice(0, 8), agentId: agent.id, at: nowMs };
    memo.last = lower(agent.name);
    ctx.saveState?.();
    const made = await call('POST', `${companyPath}/issues`, { ...jobBody(job), status: 'todo', projectId, assigneeAgentId: agent.id, assigneeUserId: null }).catch(() => null);
    const id = made?.json?.issue?.id ?? made?.json?.id;
    if (ok(made) && id) { job.id = id; ctx.saveState?.(); out.done.push({ issueId: id, action: 'created', agentId: agent.id }); return; }
    out.failures.push({ issueId: null, reason: made ? `HTTP ${made.statusCode}` : 'request failed' });
    if (made && made.statusCode >= 400 && made.statusCode < 500) job.refused = true; // certain: nothing was made
  } catch (error) {
    out.failures.push({ issueId: '*', reason: String(error?.message ?? error).slice(0, 80) });
  }
}
