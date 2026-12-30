// Paperclip hygiene automation. Assigns an owner to unowned todo/in_review tasks, writes a weekly
// decision list of tasks blocked more than 7 days, and (dry-run by default) closes clearly superseded
// tasks. Never touches JOSA-1894 or JOSA-2092. Never prints titles.
//
// PAPERCLIP_HYGIENE_ASSIGN: on (default) | off
// PAPERCLIP_HYGIENE_CLOSE: report (default, dry-run) | on | off
// PAPERCLIP_HYGIENE_WEEKLY: on (default) | off
import { checkBeforeWrite, ok, patchAndConfirm, stopReason } from './paperclip-write-check.mjs';
import { handsOff, kvOf, lower } from './paperclip-recovery-guards.mjs';
import { humanReviewOnly } from './paperclip-review-handover.mjs';

export const PROTECTED_IDENTIFIERS = new Set(['JOSA-1894', 'JOSA-2092']);
export const ASSIGN_STATUSES = new Set(['todo', 'in_review']);
export const WEEKLY_DOC = 'sweeper-blocked-week';
export const WEEKLY_HEADING = 'Blocked more than 7 days (recorded by the sweeper).';
export const BLOCKED_AGE_MS = 7 * 24 * 3600_000;
export const ASSIGN_MAX_PER_SWEEP = 8;
export const CLOSE_MAX_PER_SWEEP = 3;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const OPEN = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked']);

export const OWNER_RULES = [
  { name: 'review', agent: 'antigravity', words: ['review'] },
  { name: 'code_pr_test', agent: 'codex', words: ['code', 'pr', 'test'] },
  { name: 'pc_windows_outlook_local', agent: 'hermes-local', words: ['pc', 'windows', 'outlook', 'local'] },
  { name: 'coordination_paperclip_cloud_vm', agent: 'hermes-cloud', words: ['coordination', 'paperclip', 'cloud', 'vm'] },
  { name: 'browser_site_phone', agent: 'openclaw-cloud', words: ['browser', 'site', 'phone'] },
];
export const OWNER_DEFAULT = { name: 'default', agent: 'hermes-cloud' };
const REVIEW_FALLBACKS = ['codex', 'claude-cli', 'grokbot', 'hermes-cloud'];
const LIVE_AGENT = new Set(['idle', 'running']);

export function hygieneAssignMode(options = {}, env = process.env) {
  const raw = lower(options.hygieneAssign ?? env.PAPERCLIP_HYGIENE_ASSIGN);
  return raw === 'off' ? 'off' : 'on';
}
export function hygieneCloseMode(options = {}, env = process.env) {
  const raw = lower(options.hygieneClose ?? env.PAPERCLIP_HYGIENE_CLOSE);
  return raw === 'on' || raw === 'off' ? raw : 'report';
}
export function hygieneWeeklyMode(options = {}, env = process.env) {
  const raw = lower(options.hygieneWeekly ?? env.PAPERCLIP_HYGIENE_WEEKLY);
  return raw === 'off' ? 'off' : 'on';
}

export function perthParts(nowMs) {
  const d = new Date(nowMs + 8 * HOUR_MS);
  return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours(), dow: d.getUTCDay() };
}

function matchesWholeWord(text, words) {
  const tokens = new Set(String(text ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  return words.some((word) => tokens.has(word));
}

export function isProtected(issue) {
  const id = String(issue?.identifier || '');
  return PROTECTED_IDENTIFIERS.has(id);
}

export function skipHygiene(issue, nowMs) {
  if (!issue?.id) return 'missing';
  if (isProtected(issue)) return 'protected';
  if (issue.assigneeUserId) return 'person_owned';
  const kv = kvOf(issue);
  if (String(kv.needs) === 'josh' || String(kv.owner_only) === 'true') return 'needs_josh';
  if (humanReviewOnly(issue)) return 'human_review_only';
  const hold = handsOff(issue, nowMs);
  if (hold) return hold;
  return null;
}

function availableAgents(agentsById) {
  const available = new Map();
  for (const agent of agentsById?.values?.() ?? []) {
    const name = lower(agent?.name);
    if (!name || !LIVE_AGENT.has(lower(agent.status))) continue;
    if (!available.has(name)) available.set(name, agent);
  }
  return available;
}

/** Pick an owner for one unowned todo/in_review task. Returns { agent, rule } or null. */
export function pickOwner(issue, agentsById) {
  const available = availableAgents(agentsById);
  const text = `${issue.title ?? ''} ${issue.description ?? ''}`;
  if (issue.status === 'in_review' || matchesWholeWord(text, ['review'])) {
    for (const name of ['antigravity', ...REVIEW_FALLBACKS]) {
      if (available.has(name)) return { agent: available.get(name), rule: 'review' };
    }
  }
  const matched = OWNER_RULES.filter((rule) => matchesWholeWord(text, rule.words));
  const pick = [...matched, OWNER_DEFAULT].find((rule) => available.has(rule.agent));
  return pick ? { agent: available.get(pick.agent), rule: pick.name } : null;
}

export function planAssignments(issues, agentsById, { nowMs = Date.now(), deferredIds = new Set(), max = ASSIGN_MAX_PER_SWEEP } = {}) {
  const planned = [];
  const skipped = [];
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (planned.length >= max) break;
    if (!ASSIGN_STATUSES.has(issue?.status)) continue;
    if (issue.assigneeAgentId || issue.assigneeUserId) continue;
    if (issue.projectId && deferredIds.has(issue.projectId)) { skipped.push({ id: issue.id, identifier: issue.identifier, reason: 'deferred' }); continue; }
    const skip = skipHygiene(issue, nowMs);
    if (skip) { skipped.push({ id: issue.id, identifier: issue.identifier, reason: skip }); continue; }
    const pick = pickOwner(issue, agentsById);
    if (!pick) { skipped.push({ id: issue.id, identifier: issue.identifier, reason: 'no_available_agent' }); continue; }
    planned.push({ issue, agent: pick.agent, rule: pick.rule });
  }
  return { planned, skipped };
}

export function blockedOverWeek(issues, nowMs) {
  return (Array.isArray(issues) ? issues : [])
    .filter((issue) => issue?.status === 'blocked' && !isProtected(issue))
    .map((issue) => {
      const since = Date.parse(issue.updatedAt || issue.createdAt);
      return { identifier: issue.identifier || issue.id, ageDays: Number.isFinite(since) ? Math.floor((nowMs - since) / DAY_MS) : null };
    })
    .filter((row) => row.ageDays !== null && row.ageDays >= 7)
    .sort((a, b) => b.ageDays - a.ageDays);
}

const SUPERSEDED = /\bsuperseded by\s+(JOSA-\d+)\b/i;
const titleKey = (title) => lower(title).replace(/[^a-z0-9]+/g, ' ').trim();

/** Clearly superseded: an explicit "superseded by JOSA-N" whose named task is done, or an exact later duplicate. */
export function supersededCandidates(issues, { nowMs = Date.now() } = {}) {
  const list = Array.isArray(issues) ? issues : [];
  const byIdent = new Map(list.map((i) => [i.identifier, i]));
  const open = list.filter((i) => OPEN.has(i?.status));
  const out = [];
  for (const issue of open) {
    if (skipHygiene(issue, nowMs)) continue;
    const text = `${issue.title ?? ''}\n${issue.description ?? ''}`;
    const named = SUPERSEDED.exec(text);
    if (named) {
      const keeper = byIdent.get(named[1].toUpperCase()) || list.find((i) => i.identifier === named[1].toUpperCase());
      if (keeper && ['done', 'cancelled'].includes(keeper.status) && keeper.id !== issue.id) {
        out.push({ issue, reason: 'superseded_by_closed', keeper: keeper.identifier });
        continue;
      }
    }
    const key = titleKey(issue.title);
    if (key.length < 8) continue;
    const older = open.find((o) => o.id !== issue.id && titleKey(o.title) === key && (o.projectId ?? null) === (issue.projectId ?? null)
      && Date.parse(o.createdAt) < Date.parse(issue.createdAt) && !isProtected(o));
    if (older) out.push({ issue, reason: 'exact_duplicate', keeper: older.identifier || older.id });
  }
  return out;
}

export function weeklyDocumentBody(day, rows) {
  return [WEEKLY_HEADING, `Day (Perth): ${day}`, `Count: ${rows.length}`, '',
    ...rows.map((r) => `- ${r.identifier} (${r.ageDays} days)`),
    '', 'Decision needed: resume, reassign, or leave blocked. This list does not change any task.'].join('\n');
}

async function writeWeekly({ call, writerKey, estopFile, options, nowMs }, rows) {
  const id = options.briefIssueId ?? process.env.PAPERCLIP_DAILY_BRIEF_ISSUE_ID;
  if (!id || !writerKey) return { skipped: !id ? 'no_brief_issue' : 'writer credential required' };
  if (stopReason({ writerKey, estopFile })) return { skipped: stopReason({ writerKey, estopFile }) };
  const { day } = perthParts(nowMs);
  const route = `/api/issues/${encodeURIComponent(id)}/documents/${WEEKLY_DOC}`;
  const found = await call('GET', route).catch(() => null);
  const doc = found?.statusCode === 200 ? found.json : null;
  if (found && found.statusCode !== 404 && found.statusCode !== 200) return { skipped: `HTTP ${found.statusCode}` };
  if (doc && (doc.lockedAt || (doc.body && !String(doc.body).startsWith(WEEKLY_HEADING)))) return { skipped: 'document_not_ours' };
  const saved = await call('PUT', route, {
    title: 'Blocked more than 7 days', format: 'markdown',
    body: weeklyDocumentBody(day, rows), baseRevisionId: doc?.latestRevisionId ?? null,
  }).catch(() => null);
  return ok(saved) ? { wrote: true, day, count: rows.length } : { skipped: saved ? `HTTP ${saved.statusCode}` : 'request failed' };
}

export async function runHygienePass(ctx) {
  const { report, issues, call, dryRun, writerKey, estopFile, nowMs, options = {}, state, agentsById, readLeases } = ctx;
  const out = report.hygiene = {
    assignMode: hygieneAssignMode(options), closeMode: hygieneCloseMode(options), weeklyMode: hygieneWeeklyMode(options),
    plannedAssign: [], assigned: [], plannedClose: [], closed: [], skipped: [], failures: [], weekly: null,
  };
  const deferredIds = ctx.deferredIds ?? new Set();

  if (out.assignMode === 'on') {
    const plan = planAssignments(issues, agentsById, { nowMs, deferredIds });
    out.skipped.push(...plan.skipped);
    for (const pick of plan.planned) {
      const identifier = pick.issue.identifier || pick.issue.id;
      out.plannedAssign.push({ identifier, agent: pick.agent.name, rule: pick.rule });
      if (dryRun) continue;
      const ready = await checkBeforeWrite({ call, writerKey, estopFile, readLeases }, pick.issue, (fresh) => {
        if (fresh.assigneeAgentId || fresh.assigneeUserId) return 'already_owned';
        if (!ASSIGN_STATUSES.has(fresh.status)) return 'status_changed';
        return skipHygiene(fresh, nowMs);
      });
      if (ready.stop) { out.failures.push({ identifier, reason: ready.reason }); break; }
      if (ready.reason) { out.skipped.push({ identifier, reason: ready.reason }); continue; }
      const wrote = await patchAndConfirm(call, pick.issue.id, { assigneeAgentId: pick.agent.id },
        (after) => after.assigneeAgentId === pick.agent.id);
      if (wrote.stop) { out.failures.push({ identifier, reason: wrote.reason }); break; }
      if (wrote.reason) { out.failures.push({ identifier, reason: wrote.reason }); continue; }
      out.assigned.push({ identifier, agent: pick.agent.name });
    }
  }

  const blocked = blockedOverWeek(issues, nowMs);
  out.blockedOverWeek = { count: blocked.length, identifiers: blocked.map((r) => r.identifier) };
  const { day, hour, dow } = perthParts(nowMs);
  const weeklyDue = out.weeklyMode === 'on' && dow === 1 && hour >= 9 && state.lastHygieneWeeklyDate !== day;
  if (weeklyDue) {
    if (dryRun) out.weekly = { dryRun: true, day, count: blocked.length };
    else {
      out.weekly = await writeWeekly({ call, writerKey, estopFile, options, nowMs }, blocked);
      if (out.weekly.wrote) state.lastHygieneWeeklyDate = day;
    }
  }

  if (out.closeMode !== 'off') {
    const candidates = supersededCandidates(issues, { nowMs }).slice(0, CLOSE_MAX_PER_SWEEP);
    for (const row of candidates) {
      const identifier = row.issue.identifier || row.issue.id;
      out.plannedClose.push({ identifier, reason: row.reason, keeper: row.keeper });
      // Dry-run is the default for closing: report mode, or a preview sweep, never writes.
      if (dryRun || out.closeMode !== 'on') continue;
      const ready = await checkBeforeWrite({ call, writerKey, estopFile, readLeases }, row.issue, (fresh) => skipHygiene(fresh, nowMs));
      if (ready.stop) { out.failures.push({ identifier, reason: ready.reason }); break; }
      if (ready.reason) { out.skipped.push({ identifier, reason: ready.reason }); continue; }
      const wrote = await patchAndConfirm(call, row.issue.id, { status: 'cancelled' }, (after) => after.status === 'cancelled');
      if (wrote.stop) { out.failures.push({ identifier, reason: wrote.reason }); break; }
      if (wrote.reason) { out.failures.push({ identifier, reason: wrote.reason }); continue; }
      out.closed.push({ identifier, reason: row.reason });
    }
  }
  return out;
}
