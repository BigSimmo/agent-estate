#!/usr/bin/env node
// B10 gate test (JOSA-1016): one task list, every open task owned and in a project, no close without
// [PROOF], one open keeper per duplicate family, and a stuck canary rescued by the sweeper within 2 hours.
// Read-only: it changes no task. Output names task identifiers only, never titles or comment text.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const OPEN_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'];
export const DEFAULT_DONE_WINDOW_MS = 7 * 24 * 3600_000;
export const CANARY_RESCUE_MS = 2 * 3600_000;
export const CANARY_LABEL = 'b10_gate';
export const CANARY_VALUE = 'stuck-canary';
// Projects whose tasks are unowned or proof-free by design (see their Paperclip descriptions).
export const DEFAULT_UNOWNED_OK_PROJECTS = ['Deferred'];
export const DEFAULT_PROOF_EXEMPT_PROJECTS = ['Lessons'];
const RESCUER_ACTORS = new Set(['agent', 'system', 'automation', 'plugin']);
// "[agent] [PROOF] ..." or "[PROOF] ..." at the start of a line, with something after it.
const PROOF_LINE = /^[ \t]*(?:\[[\w-]+\][ \t]+)?\[PROOF\][ \t]*\S/im;
// "Status: failed" or "Result: failed" on its own or before punctuation, not "failed checks were fixed".
const FAILED_LINE = /^[ \t]*(?:\[[\w-]+\][ \t]+)?\**(?:status|result)\**[ \t]*:[ \t*]*fail(?:ed|ure)?\**(?=[ \t]*(?:$|[.,;:(\u2013\u2014-]))/i;

const ref = (issue) => (typeof issue?.identifier === 'string' && /^[A-Z]+-\d+$/.test(issue.identifier) ? issue.identifier : issue?.id);
const isOpen = (issue) => OPEN_STATUSES.includes(String(issue?.status || '').toLowerCase());
// The Duet queue is intentionally unassigned. This exemption is for hygiene reporting only.
export const missingReportOwner = (issue) =>
  !issue.assigneeAgentId && !issue.assigneeUserId && issue.kvLabels?.for !== 'claude-duet';

/** Lower-case title with task ids, bracket tags and punctuation removed, so near-identical copies match. */
export function titleKey(title) {
  return String(title ?? '')
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\bjosa-\d+\b/g, ' ')
    .replace(/\(copy\)|\bcopy\b|\bretry\b|\bfresh\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function hasProofComment(comments) {
  return (Array.isArray(comments) ? comments : []).some((c) => !c?.deletedAt && PROOF_LINE.test(String(c?.body ?? '')));
}

// "fail", "success" or null for one comment body. Fenced code is a quoted example, not a result.
function commentResult(body) {
  let fence;
  let proof = false;
  for (const line of String(body ?? '').split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    if (FAILED_LINE.test(line)) return 'fail';
    const isProof = PROOF_LINE.test(line);
    if (!isProof && !/^[ \t]*exit_code\s*=/i.test(line)) continue;
    // Fields only: a flag inside the quoted command is not the run's result.
    const fields = line.replace(/\bcommand\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`)/gi, '');
    const exit = [...fields.matchAll(/(?<![-\w])exit_code\s*=\s*(-?\d+)/gi)].at(-1);
    if ((exit && Number(exit[1]) !== 0) || /(?<![-\w])(?:status|result)\s*=\s*fail(?:ed|ure)?\b/i.test(fields)) return 'fail';
    proof ||= isProof;
  }
  return proof ? 'success' : null;
}

/**
 * True when the latest reported result is a failure that conflicts with a proof marker or nonzero exit.
 * A thread with no marker at all is left to the missing-proof check.
 */
export function hasFailedFinalResult(comments) {
  const live = (Array.isArray(comments) ? comments : []).filter((c) => !c?.deletedAt)
    .sort((a, b) => (Date.parse(a?.createdAt) || 0) - (Date.parse(b?.createdAt) || 0));
  const final = live.map((c) => commentResult(c?.body)).filter(Boolean).at(-1);
  return final === 'fail' && live.some((c) => PROOF_LINE.test(String(c?.body ?? '')) || /exit_code\s*=/i.test(String(c?.body ?? '')));
}

export function isCanary(issue) {
  return issue?.kvLabels?.[CANARY_LABEL] === CANARY_VALUE;
}

/**
 * The canary is a test task left stuck on purpose. It is rescued when an agent or the system (not a person)
 * changes its status or assignee, or an agent checks it out again, within 2 hours of the moment it was left stuck.
 */
export function canaryResult(issue, activity, nowMs) {
  if (!issue) return { status: 'missing' };
  const stalledAt = Date.parse(issue.kvLabels?.b10_stalled_at || issue.createdAt);
  if (!Number.isFinite(stalledAt)) return { status: 'fail', id: ref(issue), reason: 'no_stalled_time' };
  const deadline = stalledAt + CANARY_RESCUE_MS;
  const rescue = (Array.isArray(activity) ? activity : []).find((e) => {
    const at = Date.parse(e?.createdAt);
    const raw = e?.details?.changes;
    const changes = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const moved = e?.action === 'issue.updated' ? ('status' in changes || 'assigneeAgentId' in changes)
      : e?.action === 'issue.checked_out'; // a re-woken agent picking the task up again
    return moved && RESCUER_ACTORS.has(String(e?.actorType || '').toLowerCase()) &&
      Number.isFinite(at) && at > stalledAt && at <= deadline;
  });
  if (rescue) return { status: 'pass', id: ref(issue), rescuedAfterMin: Math.round((Date.parse(rescue.createdAt) - stalledAt) / 60_000) };
  return { status: nowMs <= deadline ? 'pending' : 'fail', id: ref(issue) };
}

/**
 * Evaluate the gate on a snapshot.
 * @param {object} s
 * @param {object[]} s.issues all issues (open and recently done)
 * @param {Record<string, object[]>} s.commentsByIssue comments for done issues, keyed by issue id
 * @param {object[]} [s.canaryActivity] activity of the canary issue
 * @param {object[]} [s.projects] [{id, name}] to resolve exempt project names
 */
export function evaluateGate({ issues = [], commentsByIssue = {}, canaryActivity = [], projects = [], nowMs = Date.now(),
  doneWindowMs = DEFAULT_DONE_WINDOW_MS, unownedOkProjects = DEFAULT_UNOWNED_OK_PROJECTS,
  proofExemptProjects = DEFAULT_PROOF_EXEMPT_PROJECTS } = {}) {
  const idsFor = (names) => new Set(projects.filter((p) => p?.id && names.includes(p.name)).map((p) => p.id));
  const unownedOk = idsFor(unownedOkProjects);
  const proofExempt = idsFor(proofExemptProjects);
  const open = issues.filter((i) => isOpen(i) && !isCanary(i));

  const noProject = open.filter((i) => !i.projectId).map(ref).sort();
  // Backlog is where work is parked on purpose, so a task there needs no owner until it is picked up.
  const noOwner = open.filter((i) => missingReportOwner(i) && String(i.status).toLowerCase() !== 'backlog' && !unownedOk.has(i.projectId)).map(ref).sort();

  const recentDone = issues.filter((i) => {
    if (String(i?.status).toLowerCase() !== 'done' || isCanary(i) || proofExempt.has(i.projectId)) return false;
    const at = Date.parse(i.completedAt || i.updatedAt);
    return Number.isFinite(at) && nowMs - at <= doneWindowMs;
  });
  const doneNoProof = recentDone.filter((i) => !hasProofComment(commentsByIssue[i.id])).map(ref).sort();
  const doneFailed = recentDone.filter((i) => hasFailedFinalResult(commentsByIssue[i.id])).map(ref).sort();

  const families = new Map();
  for (const i of open) {
    if (unownedOk.has(i.projectId)) continue;
    const key = titleKey(i.title);
    if (key.length < 8) continue;
    families.set(key, [...(families.get(key) ?? []), ref(i)]);
  }
  const duplicateFamilies = [...families.values()].filter((ids) => ids.length > 1).map((ids) => ids.sort());

  const canary = canaryResult(issues.find(isCanary), canaryActivity, nowMs);
  const checks = {
    noProject: { pass: noProject.length === 0, count: noProject.length, ids: noProject },
    noOwner: { pass: noOwner.length === 0, count: noOwner.length, ids: noOwner },
    doneWithoutProof: { pass: doneNoProof.length === 0, count: doneNoProof.length, ids: doneNoProof },
    doneFailedResult: { pass: doneFailed.length === 0, count: doneFailed.length, ids: doneFailed },
    duplicateFamilies: { pass: duplicateFamilies.length === 0, count: duplicateFamilies.length, families: duplicateFamilies },
    // With no test task on the board the rescue test was not run: neither a pass nor a fault, and the report says so.
    stuckCanary: { pass: canary.status === 'missing' ? null : canary.status === 'pass', ...canary },
  };
  return { pass: Object.values(checks).every((c) => c.pass !== false), checkedAt: new Date(nowMs).toISOString(), checks };
}

export function formatGate(result) {
  const lines = [`B10 gate ${result.pass ? 'PASS' : 'FAIL'} at ${result.checkedAt}`];
  for (const [name, c] of Object.entries(result.checks)) {
    const detail = c.ids ? c.ids.join(' ') : c.families ? c.families.map((f) => `{${f.join(' ')}}`).join(' ') : c.status;
    lines.push(`${c.pass === null ? 'NOT RUN' : c.pass ? 'ok  ' : 'FAIL'} ${name}${c.count !== undefined ? ` ${c.count}` : ''}${detail ? `: ${detail}` : ''}`);
  }
  return lines.join('\n');
}

// Live read: PAPERCLIP_URL, PAPERCLIP_COMPANY_ID and a read key in PAPERCLIP_AUTOMATION_KEY (never printed).
async function readLive(env = process.env, nowMs = Date.now()) {
  const base = String(env.PAPERCLIP_URL || 'http://127.0.0.1:3101').replace(/\/$/, '');
  const company = encodeURIComponent(env.PAPERCLIP_COMPANY_ID || '');
  const headers = { authorization: `Bearer ${env.PAPERCLIP_AUTOMATION_KEY || ''}` };
  const get = async (path) => {
    const res = await fetch(`${base}${path}`, { headers });
    if (!res.ok) throw new Error(`GET ${path.split('?')[0]} -> ${res.status}`);
    const body = await res.json();
    return Array.isArray(body) ? body : body.issues ?? body.comments ?? body.projects ?? body.activity ?? [];
  };
  // Page until a short page, so a server-side default limit can never hide tasks and give a false pass.
  const PAGE = 200;
  const all = async (status) => {
    const out = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await get(`/api/companies/${company}/issues?status=${status}&limit=${PAGE}&offset=${offset}`);
      out.push(...page);
      if (page.length < PAGE) return out;
      if (offset > 50_000) throw new Error('issue paging did not end');
    }
  };
  const [open, done, projects] = await Promise.all([all(OPEN_STATUSES.join(',')), all('done'), get(`/api/companies/${company}/projects`)]);
  const recentDone = done.filter((i) => nowMs - Date.parse(i.completedAt || i.updatedAt) <= DEFAULT_DONE_WINDOW_MS);
  const commentsByIssue = {};
  for (const i of recentDone) commentsByIssue[i.id] = await get(`/api/issues/${i.id}/comments`);
  const issues = [...open, ...recentDone];
  const canary = issues.find(isCanary) ?? done.find(isCanary);
  if (canary && !issues.includes(canary)) issues.push(canary);
  const canaryActivity = canary ? await get(`/api/issues/${canary.id}/activity`) : [];
  return { issues, commentsByIssue, canaryActivity, projects, nowMs };
}

async function main(argv) {
  const at = argv.indexOf('--snapshot');
  const snapshot = at >= 0 ? JSON.parse(readFileSync(argv[at + 1], 'utf8')) : await readLive();
  const result = evaluateGate(snapshot);
  console.log(argv.includes('--json') ? JSON.stringify(result, null, 2) : formatGate(result));
  return result.pass ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err) => {
    console.error(`B10 gate error: ${err.message}`);
    process.exitCode = 2;
  });
}
