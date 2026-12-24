// A new todo or backlog task whose title closely matches a recently done or already open task gets one silent note,
// in a task document: nothing is blocked, no status changes, nobody is woken. Each task is looked at once.
//
// PAPERCLIP_SEEN_BEFORE: off (default), report (plan only, no writes), on.
import { ownerClosesOnly, readEstop } from './paperclip-ops-common.mjs';
import { handsOff, isLocked, labelNames, lower } from './paperclip-recovery-guards.mjs';
import { isRecurring } from './paperclip-blocked-sort.mjs';

export const SEEN_BEFORE_DOC = 'sweeper-seen-before';
export const SEEN_BEFORE_MAX_PER_PASS = 10;
const HEADING = 'Seen before (recorded by the sweeper):';
const DAY_MS = 86400_000;
const DONE_WINDOW_MS = 30 * DAY_MS;
const MIN_SHARED = 4;
const MIN_OVERLAP = 0.75;
const OPEN = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked']);
const STOP = new Set(('a an and are as at be by do for from get in into is it its no not of on one only or per so ' +
  'that the then this to up via was we with josa task job please now new').split(' '));
// Two jobs that differ only in which agent or machine they are for are two jobs.
const WHO = new Set('codex claude hermes openclaw dot grok grokbot antigravity duet cloud local desktop pc vm cli'.split(' '));
const DATE = /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2} (jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b20\d{6}\b/i;

export function seenBeforeMode(options = {}, env = process.env) {
  const raw = lower(options.seenBefore ?? env.PAPERCLIP_SEEN_BEFORE);
  return raw === 'on' || raw === 'report' ? raw : 'off';
}

export function titleTokens(title) {
  return new Set(lower(title).replace(/[^a-z0-9]+/g, ' ').split(' ')
    .filter((w) => (w.length > 1 || /\d/.test(w)) && !STOP.has(w)));
}

/** { shared, total } when two titles are close enough to mention, else null. */
export function likeness(a, b) {
  const x = titleTokens(a);
  const y = titleTokens(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  const total = x.size + y.size - shared;
  if (shared < MIN_SHARED || shared / total < MIN_OVERLAP) return null;
  // Numbers (PR, task, version) and agent names must agree exactly.
  const differs = [...x, ...y].filter((w) => !(x.has(w) && y.has(w)));
  return differs.some((w) => /\d/.test(w) || WHO.has(w)) ? null : { shared, total };
}

export const skipTitle = (issue) => isRecurring(issue) || labelNames(issue).includes('test') || /^\s*\[test\]/i.test(issue.title ?? '') ||
  (DATE.test(issue.title ?? '') && /\b(brief|report|digest|summary|review|check)\b/i.test(issue.title ?? ''));

/** The best earlier task for a new one, or null. Done within 30 days, or open and older. */
export function findMatch(issue, open, done, nowMs) {
  if (skipTitle(issue)) return null;
  const born = Date.parse(issue.createdAt);
  const pool = [
    ...done.filter((o) => o.status === 'done' && nowMs - Date.parse(o.completedAt) <= DONE_WINDOW_MS),
    ...open.filter((o) => OPEN.has(o.status) && Date.parse(o.createdAt) < born),
  ];
  let best = null;
  for (const other of pool) {
    // A parent and its own sub-task often share wording.
    if (other.id === issue.id || other.id === issue.parentId || other.parentId === issue.id || skipTitle(other)) continue;
    const like = likeness(issue.title, other.title);
    if (like && (!best || like.shared / like.total > best.shared / best.total)) best = { other, ...like };
  }
  return best;
}

export const isNew = (issue, nowMs) => ['todo', 'backlog'].includes(issue.status) && nowMs - Date.parse(issue.createdAt) < DAY_MS;

export function noteBody({ other, shared, total }) {
  const done = other.status === 'done';
  return `${HEADING}\n${done ? 'may already be done' : 'may already be open'}: ${other.identifier}, ` +
    `title words ${shared} of ${total} shared, check before starting.`;
}

const bodyOf = (res) => res?.json?.issue ?? res?.json;

export async function runSeenBeforePass(ctx) {
  const mode = seenBeforeMode(ctx.options);
  if (mode === 'off') return;
  const out = ctx.report.seenBefore = { mode, planned: [], done: [], held: [], failures: [] };
  try {
    await look(ctx, out, mode);
  } catch (error) {
    out.failures.push({ issueId: '*', reason: String(error?.message ?? error).slice(0, 80) });
  }
}

async function look({ issues, call, dryRun, writerKey, estopFile, nowMs, state, readIssues, readLeases, companyPath }, out, mode) {
  const write = mode === 'on' && !dryRun;
  const seen = { ...(state.seenBefore?.[mode] ?? {}) };
  for (const [id, at] of Object.entries(seen)) if (nowMs - at > 2 * DAY_MS) delete seen[id];
  const fresh = issues.filter((i) => isNew(i, nowMs) && !seen[i.id]);
  const keep = () => { if (!dryRun) (state.seenBefore ??= {})[mode] = seen; };
  if (!fresh.length) return keep();
  const done = await readIssues('done');
  const get = (path) => call('GET', path).catch(() => null);
  const projectList = await get(`${companyPath}/projects`);
  const projects = new Map((Array.isArray(projectList?.json) ? projectList.json : []).map((p) => [p.id, p]));
  if (!projects.size) { out.failures.push({ issueId: '*', reason: 'projects_unavailable' }); return; }
  const withProject = (i) => ({ ...i, project: i.project ?? projects.get(i.projectId) });
  const owners = (i) => ownerClosesOnlyByMarks(withProject(i));
  let matches = 0;
  for (const issue of fresh) {
    const match = findMatch(issue, issues, done, nowMs);
    if (!match) { seen[issue.id] = nowMs; continue; }
    if (matches >= SEEN_BEFORE_MAX_PER_PASS) { out.held.push({ issueId: issue.id, reason: 'per_pass_cap' }); continue; }
    matches += 1;
    const row = { issueId: issue.id, matchId: match.other.id };
    out.planned.push(row);
    const hold = (reason) => out.held.push({ issueId: issue.id, reason });
    if (owners(issue) || owners(match.other)) { hold('josh_or_clinical'); seen[issue.id] = nowMs; continue; }
    if (!write) { seen[issue.id] = nowMs; continue; }
    if (!writerKey) { out.failures.push({ issueId: issue.id, reason: 'writer credential required' }); break; }
    if (readEstop(estopFile).active) { out.failures.push({ issueId: issue.id, reason: 'estop_active' }); break; }
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    try {
      const leases = await readLeases();
      if (!leases) { hold('lease_state_unavailable'); continue; }
      if (leases.some((l) => l.issueId === issue.id)) { hold('lease_present'); continue; }
      const read = await get(route);
      const now = bodyOf(read);
      if (read?.statusCode !== 200 || now?.id !== issue.id) { hold('issue_state_unavailable'); continue; }
      if (['status', 'assigneeAgentId', 'assigneeUserId', 'updatedAt', 'statusVersion'].some((f) => (now[f] ?? null) !== (issue[f] ?? null))) { hold('issue_changed'); continue; }
      const why = handsOff(withProject(now), nowMs) ?? (isLocked(now) ? 'issue_locked' : null);
      // An unassigned task made under josh's login is held by the general rule, but a note changes nothing about it.
      if (why && !(why === 'josh_or_clinical' && !owners(now))) { hold(why); continue; }
      const found = await call('GET', `${route}/documents/${SEEN_BEFORE_DOC}`);
      if (found.statusCode === 200) { hold('already_noted'); seen[issue.id] = nowMs; continue; }
      if (found.statusCode !== 404) { hold('document_unavailable'); continue; }
      if (readEstop(estopFile).active) { out.failures.push({ issueId: issue.id, reason: 'estop_active' }); break; }
      const saved = await call('PUT', `${route}/documents/${SEEN_BEFORE_DOC}`,
        { title: 'Seen before', format: 'markdown', body: noteBody(match), baseRevisionId: null });
      if (!(saved.statusCode >= 200 && saved.statusCode < 300)) {
        out.failures.push({ issueId: issue.id, reason: `HTTP ${saved.statusCode}` });
        if (saved.statusCode === 401 || saved.statusCode === 403) break;
        continue;
      }
      seen[issue.id] = nowMs;
      const back = await get(`${route}/documents/${SEEN_BEFORE_DOC}`);
      if (back?.statusCode !== 200) { out.failures.push({ issueId: issue.id, reason: 'write_unconfirmed' }); continue; }
      out.done.push(row);
    } catch (error) {
      out.failures.push({ issueId: issue.id, reason: String(error?.message ?? error).slice(0, 80) });
    }
  }
  keep();
}

/** Clinical, private, held or on josh. Who made it does not count: the connector makes tasks under his login. */
function ownerClosesOnlyByMarks(issue) {
  return ownerClosesOnly({ ...issue, createdByUserId: null }) || /private/i.test(issue.project?.name ?? '') || issue.visibility === 'private';
}
