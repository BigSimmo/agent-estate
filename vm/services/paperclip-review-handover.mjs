// Review handover (owner request, 22 Dec 2026): a review job that is not picked up, dies, or runs out of time moves
// to one other agent by itself, once, and its verdict is recorded on the task so it cannot be lost.
//
// The older review router only sees tasks in `in_review`, or with reviewer + risk=high labels. Review jobs are
// normally opened as their own task, assigned straight to the reviewer, so the router never saw them. This pass
// handles exactly those jobs, and only when the task opts in with labels (docs/review-handover.md):
//   kind=review  handover=auto  author=<agent>  head=<full 40-character commit>
// A recent review task without those labels that plainly states one commit and its author is given them, so it can move
// too (autoEnrolment). Any other is only closed, when the agent it is assigned to posts a verdict for the one commit the
// task names. Everything else is left alone and counted, so it is visible.
//
// Safety: the old run is cancelled and confirmed ended, and its worker lease gone. The job is then taken off the old
// reviewer, and all of that is checked again with nobody assigned, before anyone else gets it: a retry that slips in
// between is caught, never left running beside the replacement.
// A verdict counts only when the agent currently assigned wrote it, for the exact commit.
// A verdict never closes a clinical task or one of Josh's: that is held, with the reason in the report.
// It never posts to GitHub, approves, merges, or moves a job marked for one agent or mentioning private material.
import { allowAgentTaskOps, ownerClosesOnly, ownerMarks, readEstop, takenFromOwner } from './paperclip-ops-common.mjs';
import { handsOff } from './paperclip-recovery-guards.mjs';

const MIN = 60_000;
export const ENDED_GRACE_MS = 10 * MIN; // Paperclip may still continue or retry a run that has just ended
export const MAX_HANDOVERS = 1;
export const MAX_ROUNDS = 2;
export const MAX_JOBS_PER_SWEEP = 30;
export const MAX_MOVES_PER_SWEEP = 3;
export const ENROL_MAX_AGE_MS = 48 * 60 * MIN; // older unlabelled reviews are left for a person to sort out

/** Reviewers in order. start = minutes to begin, finish = minutes from the start to a verdict. */
export const REVIEWERS = Object.freeze({
  'hermes-cloud': { start: 10, finish: 45 },
  'openclaw-cloud': { start: 10, finish: 30, needs: ['size', 'small'] }, // long answers can be lost
  'claude-duet': { start: 75, finish: 45, polls: true, hoursAwst: [7, 21] }, // looks for work hourly, no runs
  codex: { start: 10, finish: 90, needs: ['pc', 'ok'] }, // runs on the owner's PC
});
const DEFAULT_LIMITS = { start: 10, finish: 45 };
const UNUSABLE = new Set(['paused', 'error', 'terminated', 'pending_approval']);
const ENDED = new Set(['succeeded', 'completed', 'interrupted', 'failed', 'cancelled', 'canceled', 'timed_out']);
const OPEN = new Set(['todo', 'in_progress', 'in_review', 'blocked']);
const SENSITIVE = /\bprivate (?:code|repo(?:sitory)?|source|branch)\b|\b(?:real|identifiable) patient\b|\bpatient (?:data|details?|information|records?|names?)\b|\b(?:on )?(?:the |josh'?s )?PC only\b|\bonly on (?:the |josh'?s )?PC\b/i;

// "No patient details" says there are none, so it is not a mention of private material (josh, 31 Dec 2026, 9:41 pm).
// Only a plain statement counts: a sentence with a doubt, a condition or an exception is read in full, and any other
// mention in the text still counts. Mirrored in pc/bridges/paperclip-review-autoclose.py. The patient filter is separate.
const NONE_HEDGED = /\b(?:not|never|isn|aren|wasn|weren|don|doesn|didn|can|cannot|if|whether|unless|until|yet|except\w*|exclud\w*|exception\w*|but|just|apart|aside|save|bar|barring|other\s+than|besides|beyond|although|though|however|still|remains?|should|must|may|might|could|will|would|check|checks|checked|confirm|ensure|verify|make\s+sure|sure|assume|assuming|hopefully|probably|think|longer|more|later|some|claims?|says?|said|claimed)\b|['\u2019]t\b|\?|patient\b[^.!?]*\bonly\b/i;
const NONE_IDENTIFIER = /\b(?:initials?|surnames?|birth\w*|dob|umrn|mrn|address\w*|identif(?:y|ies|ied|iers?))\b|(?<!patient )\bnames?\b/i;
// What follows can take it back too: "No patient details. Except initials."
const NONE_NEXT = /^[\s\-*_`#>\u2022\d.)(]*(?:except\w*|exclud\w*|exception\w*|with|but|apart|aside|save|bar|barring|other|besides|beyond|although|though|however|only|just|unless|if|plus|and|or|also|still|some|yet|not)\b/i;
const NONE_PHRASE = /\b(?:no|without(?: any)?|zero)\s+(?:(?:secrets?|keys?|passwords?|tokens?|credentials?)(?:\s*,\s*|\s+or\s+|\s+and\s+)){0,3}(?:(?:real|identifiable|real or identifiable)\s+)?patient\s+(?:data|details?|information|records?|names?)(?:,?(?:\s+(?:or|and))?\s+(?:secrets?|keys?|passwords?|tokens?|credentials?)){0,3}(?:\s+(?:(?:is|are|was|were)\s+)?(?:involved|used|included|present|touched|needed|here))?(?=\s*(?:[.)\]!]|$))/gi;
// A wrapped line stays in its sentence, so "no patient details,\nexcept initials" keeps its exception. A blank line or list mark ends it, unless a comma or colon runs on.
const NONE_SENTENCE = /(?:[,;:][ \t\r]*\n+|[^.!?\n]|\n(?![ \t\r]*\n|[ \t]*(?:[-*#>\u2022]|\d+[.)])))+[.!?]?/g;
export const withoutNoPatientPhrases = (value) => {
  const text = String(value ?? '');
  return text.replace(NONE_SENTENCE, (sentence, at) => {
    if (NONE_HEDGED.test(sentence) || NONE_IDENTIFIER.test(sentence)) return sentence;
    const next = /^[\s\-*_`#>\u2022\d.)(]*[^.!?\n]*/.exec(text.slice(at + sentence.length, at + sentence.length + 400))[0];
    return NONE_NEXT.test(next) || NONE_IDENTIFIER.test(next) ? sentence : sentence.replace(NONE_PHRASE, ' ');
  });
};

const lower = (v) => String(v ?? '').trim().toLowerCase();
const labelsOf = (issue) => (issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {});
const time = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);
const runId = (r) => r?.runId ?? r?.id;

export function reviewHandoverMode(options = {}, env = process.env) {
  const raw = lower(options.reviewHandover ?? env?.SWEEPER_REVIEW_HANDOVER ?? 'report');
  if (raw === 'on') return 'on';
  return /^(off|0|false|no)$/.test(raw) ? 'off' : 'report';
}

/** True once a task uses the handover labels: the older router and the 24-hour cadence then leave it alone. */
export const usesReviewHandover = (issue) => ['auto', 'stuck'].includes(lower(labelsOf(issue).handover));

/** The task's own rules leave the review to a person: agents never take it, whatever its labels say. */
export function humanReviewOnly(issue) {
  const kv = labelsOf(issue);
  const policy = issue?.reviewPolicy;
  return lower(kv.reviewPolicy || kv.review_policy) === 'human_only' ||
    lower(typeof policy === 'object' && policy ? policy.mode ?? policy.type : policy) === 'human_only' ||
    (issue?.executionPolicy?.stages || []).some((st) => st?.type === 'review' &&
      (st.participants || []).some((p) => p && (p.type !== 'agent' || !p.agentId)));
}

function enrolmentProblem(issue, agentsByName) {
  const kv = labelsOf(issue);
  if (lower(kv.kind) !== 'review') return 'not_marked_review';
  if (!/^[a-f0-9]{40}$/.test(lower(kv.head))) return 'head_missing';
  if (!agentsByName.has(lower(kv.author)) && lower(kv.author) !== 'claude-code') return 'author_unknown';
  // The task text must name the commit it asks about, so a reviewer never works from an out-of-date request.
  if (!String(issue.description ?? '').toLowerCase().includes(lower(kv.head))) return 'text_out_of_date';
  if (!/^\d*$/.test(String(kv.handovers ?? '')) || !/^\d*$/.test(String(kv.round ?? ''))) return 'bad_counter';
  if (Number(kv.round || 1) > MAX_ROUNDS) return 'round_limit';
  if (issue.visibility === 'private' || issue.assigneeUserId || lower(kv.needs) === 'josh' || lower(kv.owner_only) === 'true' || humanReviewOnly(issue)) return 'owner_only';
  return null;
}

/** Why this job must not move by itself, or null. */
export function moveLimit(issue) {
  const kv = labelsOf(issue);
  if (kv.only || lower(kv.private) === 'true') return 'limited_to_one_agent';
  if (SENSITIVE.test(withoutNoPatientPhrases(`${issue.title ?? ''}\n\n${issue.description ?? ''}`))) return 'private_material';
  return null;
}

/** Same, for a task just read again: a clinical, private or owner mark, or a project that can't be named, also keeps it in place. */
const mustStay = (issue) => (ownerMarks(issue).length ? 'josh_or_clinical' : null) ??
  (issue.projectId && !issue.project?.name ? 'project_unavailable' : null) ?? moveLimit(issue);

/** Newest verdict by the assigned reviewer for this exact commit. */
export function findVerdict(comments, { reviewerId, head, since = 0 }) {
  let best = null;
  for (const c of comments) {
    const at = time(c?.createdAt);
    if (c?.deletedAt || c?.authorAgentId !== reviewerId || !(at >= since)) continue;
    // Column 0 only: quoted or indented verdicts do not count. An optional [agent] prefix is the adapters' own.
    const re = /^(?:\[[\w-]+\] )?(?:VERDICT ([a-f0-9]{40}): (APPROVE|CHANGES)|REVIEW: (APPROVE|CHANGES) ([a-f0-9]{40}))[ \t]*\r?$/gim;
    const found = [...String(c.body ?? '').matchAll(re)]
      .filter((m) => lower(m[1] ?? m[4]) === head).map((m) => lower(m[2] ?? m[3]));
    if (!found.length) continue;
    // Two different verdicts in one comment: take the cautious one.
    if (!best || at >= best.at) best = { verdict: found.includes('changes') ? 'changes' : 'approve', at, commentId: c.id };
  }
  return best;
}

// "Review the change", "[hermes-cloud-only] Second review of …"; not "Fix the review comments".
const REVIEW_TITLE = /^\s*(?:\[[^\]]*\]\s*)*(?:(?:code|security|independent|second|short|final|targeted|pr|peer)\s+)*re-?view\b/i;

/** For a review task without the labels: { head } when one verdict could settle it, { reason } to hold it, or null. */
export function unlabelledReview(issue, reviewer, nowMs) {
  const kv = labelsOf(issue);
  if (usesReviewHandover(issue) || !issue.assigneeAgentId || !(kv.kind ? lower(kv.kind) === 'review' : REVIEW_TITLE.test(issue.title ?? ''))) return null;
  const text = `${issue.title ?? ''}\n${issue.description ?? ''}`;
  const heads = new Set([...`${text}\n${kv.head ?? ''}`.toLowerCase().matchAll(/\b[a-f0-9]{40}\b/g)].map((m) => m[0]));
  if (!heads.size) return null;
  const [head] = heads;
  const author = lower(kv.author || /^AUTHOR-AGENT:\s*([\w-]+)/im.exec(text)?.[1]);
  const reason = handsOff(issue, nowMs) ?? (humanReviewOnly(issue) ? 'owner_only' : null) ??
    (heads.size > 1 ? 'several_commits_named' : null) ??
    (!reviewer ? 'reviewer_unknown' : issue.createdByAgentId === reviewer.id || lower(reviewer.name) === author ? 'reviewer_is_author' : null) ??
    ((issue.executionPolicy?.stages || []).some((st) => st?.type === 'review') ? 'review_stage_decides' : null) ??
    (lower(kv.verdict_head) === head ? 'verdict_already_recorded' : null);
  return reason ? { reason } : { head };
}

const NOT_REVIEWERS = new Set(['switchboard', 'summarizer', 'claude-desktop']); // never pick up a job by themselves
const ONE_AGENT = /\bsole(?:ly)? (?:assigned|reviewer)\b|\[[^\]]*\bonly\]|\bonly (?:you|[\w-]+) (?:may|can|should|must|is to|to) (?:do |give )?(?:this |the )?review\b|\bonly reviewer\b|\b(?:by|for|to) [\w-]+ only\b|\b(?:do not|don't|never|must not) (?:be )?(?:reassign|hand (?:it |this )?over|move|moved|pass (?:it |this )?on)\b/i;
// Enrolment is a guess from the text, so any mention of these words leaves the review where it is.
const MAYBE_PRIVATE = /\bprivate\b|\bconfidential\b|\bPHI\b|\bpatients?\b|\bidentifiable\b|\bclinical(?:ly)?\b/i;

/** Labels that let an unlabelled review move, or null unless the task itself plainly gives the commit and the author. */
export function autoEnrolment(issue, reviewer, agentsByName, nowMs) {
  const kv = labelsOf(issue);
  if (kv.handover || !reviewer || !(nowMs - time(issue.createdAt) < ENROL_MAX_AGE_MS)) return null;
  const text = `${issue.title ?? ''}\n${issue.description ?? ''}`;
  const { head, reason } = unlabelledReview(issue, reviewer, nowMs) ?? { reason: 'not_a_review' };
  if (reason || ownerMarks(issue).length || moveLimit(issue) || ONE_AGENT.test(text) || MAYBE_PRIVATE.test(withoutNoPatientPhrases(`${issue.title ?? ''}\n\n${issue.description ?? ''}`))) return null;
  if (issue.projectId && !issue.project?.name) return null; // it could be a clinical or private project
  const authors = [...text.matchAll(/\bAUTHOR-AGENT:[ \t]*([\w-]+)(?=([^\n]{0,9}))/gi)];
  // "claude-code, codex", "claude-code and codex", "claude-code (with codex)": more than one agent may have written it.
  if (/\bco-?author/i.test(text) || authors.some((m) => /^\s*(?:[,/&+(]|and\b|with\b)/i.test(m[2]))) return null;
  const named = new Set(authors.map((m) => lower(m[1])));
  if (kv.author) named.add(lower(kv.author));
  const [author] = named;
  if (named.size !== 1 || author === lower(reviewer.name)) return null;
  const labels = { ...kv, kind: 'review', handover: 'auto', author, head };
  return enrolmentProblem({ ...issue, kvLabels: labels }, agentsByName) ? null : labels;
}

const CANNOT = /^(?:\[[\w-]+\] )?CANNOT-REVIEW:/im;

/** What the evidence says about the current attempt: { due, startedAt } where due is null while it is on time. */
export function attemptState({ reviewer, runs, comments, attempt, nowMs, unavailable }) {
  const limits = REVIEWERS[lower(reviewer.name)] ?? DEFAULT_LIMITS;
  const mine = runs.filter((r) => r?.agentId === reviewer.id && time(r.startedAt ?? r.createdAt) >= attempt.since);
  const live = mine.some((r) => !ENDED.has(r.status));
  const starts = mine.map((r) => time(r.startedAt)).filter(Number.isFinite);
  if (limits.polls) for (const c of comments) {
    if (!c?.deletedAt && c?.authorAgentId === reviewer.id && time(c.createdAt) >= attempt.since) starts.push(time(c.createdAt));
  }
  // A continued job is several runs; the time limit covers all of them.
  const startedAt = starts.length ? Math.min(...starts) : null;
  // The reviewer said it cannot open or judge the change: no point waiting for the time limit.
  if (comments.some((c) => !c?.deletedAt && c?.authorAgentId === reviewer.id && time(c.createdAt) >= attempt.since && CANNOT.test(c.body ?? ''))) {
    return { startedAt, due: 'cannot_review' };
  }
  if (unavailable && !live) return { startedAt, due: 'reviewer_unavailable' };
  if (startedAt === null) return { startedAt, due: nowMs - attempt.at >= limits.start * MIN ? 'not_started' : null };
  if (nowMs - startedAt >= limits.finish * MIN) return { startedAt, due: 'out_of_time' };
  if (mine.length && !live) {
    const ended = Math.max(...mine.map((r) => time(r.finishedAt ?? r.completedAt ?? r.endedAt ?? r.updatedAt)));
    if (nowMs - ended >= ENDED_GRACE_MS) return { startedAt, due: 'ended_without_verdict' };
  }
  return { startedAt, due: null };
}

/** First suitable reviewer: allowed for this job, able to run, not the author or the last reviewer; idle ones first. */
export function chooseReviewer({ issue, agentsByName, outOfUsage, liveRuns, nowMs, notId = null }) {
  const kv = labelsOf(issue);
  const hour = new Date(nowMs + 8 * 60 * MIN).getUTCHours();
  const usable = Object.entries(REVIEWERS).filter(([name, r]) => {
    const agent = agentsByName.get(name);
    return agent && agent.id !== notId && name !== lower(kv.author) && !UNUSABLE.has(lower(agent.status)) && !outOfUsage(agent) &&
      (!r.needs || lower(kv[r.needs[0]]) === r.needs[1]) && (!r.hoursAwst || (hour >= r.hoursAwst[0] && hour < r.hoursAwst[1]));
  }).map(([name]) => agentsByName.get(name));
  const picked = usable.find((a) => !liveRuns.get(a.id)) ?? usable.find((a) => liveRuns.get(a.id) < 2) ?? null;
  if (picked) return picked;
  // No rota reviewer is free: fall back to any other active non-author agent, A–Z by name.
  // Known REVIEWERS keep their route limits (pc=ok, size=small, Duet hours).
  const fallback = [...agentsByName.values()]
    .filter((agent) => {
      const name = lower(agent?.name);
      const limits = REVIEWERS[name];
      return agent?.id && agent.id !== notId && name !== lower(kv.author) &&
        !UNUSABLE.has(lower(agent.status)) && !outOfUsage(agent) &&
        !NOT_REVIEWERS.has(name) &&
        (!limits?.needs || lower(kv[limits.needs[0]]) === limits.needs[1]) &&
        (!limits?.hoursAwst || (hour >= limits.hoursAwst[0] && hour < limits.hoursAwst[1]));
    })
    .sort((a, b) => lower(a.name).localeCompare(lower(b.name), 'en'));
  return fallback.find((a) => !liveRuns.get(a.id)) ?? fallback[0] ?? null;
}

export async function runReviewHandoverPass({ report, issues, call, readLeases, dryRun, writerKey, estopFile, nowMs, state,
  agentsById, companyRuns, outOfUsage = () => false, newEscalations = [], options = {} }) {
  const mode = reviewHandoverMode(options);
  if (mode === 'off') return;
  const out = report.reviewHandover = { mode, enrolled: [], onTime: [], assigned: [], moved: [], verdicts: [], stuck: [], held: [], notEnrolled: [], failures: [] };
  // Without the agent list or the run feed, silence cannot be told apart from an outage: change nothing.
  if (!agentsById.size || !Array.isArray(companyRuns)) { out.failures.push({ reason: 'agent_or_run_feed_unavailable' }); return; }
  const write = mode === 'on' && !dryRun;
  if (write && !writerKey) { out.failures.push({ reason: 'writer credential required' }); return; }

  const agentsByName = new Map([...agentsById.values()].map((a) => [lower(a.name), a]));
  const liveRuns = new Map();
  for (const r of companyRuns) if (r?.agentId && !ENDED.has(r.status)) liveRuns.set(r.agentId, (liveRuns.get(r.agentId) ?? 0) + 1);
  const attempts = dryRun ? { ...(state.reviewHandover ?? {}) } : (state.reviewHandover ??= {});
  const open = issues.filter((i) => OPEN.has(i.status));
  for (const id of Object.keys(attempts)) if (!open.some((i) => i.id === id)) delete attempts[id];
  out.notEnrolled = open.filter((i) => !usesReviewHandover(i) && (lower(labelsOf(i).kind) === 'review' || /\breview\b/i.test(i.title ?? '')))
    .map((i) => i.identifier ?? i.id);

  let moves = 0;
  const send = async (method, route, body) => {
    if (readEstop(estopFile).active) throw new Error('estop_active');
    const res = await call(method, route, body);
    if (!(res?.statusCode >= 200 && res.statusCode < 300)) throw new Error(`HTTP ${res?.statusCode ?? 'none'}`);
    return res;
  };
  const read = async (route, key) => {
    const res = await call('GET', route);
    const json = res?.statusCode === 200 ? res.json : null;
    if (key === 'issue') { const v = json?.issue ?? json; if (!v?.id) throw new Error('issue_unavailable'); return v; }
    const list = Array.isArray(json) ? json : json?.[key];
    if (!Array.isArray(list) || json.hasMore || json.nextCursor) throw new Error(`${key}_unavailable`);
    return list;
  };

  /** Stop every live run of a job and prove nothing still holds it. Returns why not, or null. */
  const clear = async (issue, route) => {
    const live = (await read(`${route}/runs`, 'runs')).filter((r) => !ENDED.has(r.status));
    if (live.some((r) => typeof runId(r) !== 'string')) return 'run_id_missing';
    for (const r of live) await send('POST', `/api/heartbeat-runs/${encodeURIComponent(runId(r))}/cancel`);
    if (live.length && (await read(`${route}/runs`, 'runs')).some((r) => !ENDED.has(r.status))) return 'old_run_not_ended';
    const leases = await readLeases();
    if (!leases) return 'lease_state_unavailable';
    return leases.some((l) => l.issueId === issue.id) ? 'old_worker_still_attached' : null;
  };
  const locked = (i) => Boolean(i.checkoutRunId || i.executionRunId || i.executionLockedAt);
  const nameOf = (agentId) => agentsById.get(agentId)?.name ?? 'the earlier reviewer';
  /** A replaced reviewer's late approval counts for nothing, but a fault it found in this same commit still does. */
  const earlierFault = (issue, comments, head, since) => {
    const reviewerId = labelsOf(issue).earlier_reviewer;
    const found = reviewerId ? findVerdict(comments, { reviewerId, head, since }) : null;
    return found?.verdict === 'changes' ? { ...found, by: nameOf(reviewerId) } : null;
  };
  /** Write the verdict on the task and close it. Returns why not, or null. */
  const record = async ({ issue, route, head, verdict, by, extra = '' }) => {
    const enforceOwnerHold = !allowAgentTaskOps(options);
    // Clinical, private, and waiting-on-Josh marks (ownerMarks) are ALWAYS held for Josh even when allowAgentTaskOps is on.
    if (ownerMarks(issue).length > 0 || (enforceOwnerHold && ownerClosesOnly(issue))) return 'josh_or_clinical';
    if (write) {
      const fresh = await read(route, 'issue');
      if (fresh.projectId && !fresh.project?.name) return 'project_unavailable';
      if (ownerMarks(fresh).length > 0 || (enforceOwnerHold && ownerClosesOnly(fresh))) return 'josh_or_clinical';
      if (!sameJob(issue, fresh)) return 'changed';
      if (enforceOwnerHold && takenFromOwner(fresh, await read(`${route}/activity`, 'activity'))) return 'josh_or_clinical';
      await send('PATCH', route, { status: 'done', kvLabels: { ...labelsOf(fresh), verdict: verdict.verdict, verdict_head: head },
        comment: `Review verdict recorded: ${verdict.verdict} for ${head}, by ${by} (comment ${verdict.commentId}).${extra}\n` +
          `[PROOF] command=review-handover-verdict-check verified_at=${new Date(nowMs).toISOString()}` });
    }
    out.verdicts.push({ id: issue.identifier ?? issue.id, verdict: verdict.verdict, by });
    return null;
  };
  /** Give a job that nobody holds to `next`, after checking again that nothing of it is still running. */
  const assign = async ({ issue, route, head, next, entry, due }) => {
    const id = issue.identifier ?? issue.id;
    const blocked = await clear(issue, route);
    if (blocked) return blocked;
    const since = entry.from ?? entry.at;
    const fault = earlierFault(issue, await read(`${route}/comments`, 'comments'), head, lower(labelsOf(issue).verdict_head) === head ? since : 0);
    if (fault) return record({ issue, route, head, verdict: fault, by: fault.by });
    const fresh = await read(route, 'issue');
    if (!sameJob(issue, fresh)) return 'changed';
    if (mustStay(fresh)) return mustStay(fresh);
    if (locked(fresh)) return 'still_locked';
    const earlier = labelsOf(fresh).earlier_reviewer;
    const labels = { ...labelsOf(fresh) };
    for (const key of ['for', 'reviewer']) if (labels[key]) labels[key] = lower(next.name);
    await send('PATCH', route, { assigneeAgentId: next.id, assigneeUserId: null, status: 'todo', kvLabels: labels,
      ...(earlier && { comment: `Review moved from ${nameOf(earlier)} to ${next.name} (${due}; only move allowed). The earlier run was stopped ` +
        `and an approval from ${nameOf(earlier)} no longer counts. Review ${head} from the start and sign it as ${lower(next.name)}, whatever name the task text gives.` }) });
    attempts[issue.id] = { agentId: next.id, head, at: nowMs, since: nowMs, from: since };
    if ((await read(route, 'issue')).assigneeAgentId !== next.id) throw new Error('move_unconfirmed');
    if (earlier) out.moved.push({ id, from: nameOf(earlier), to: next.name, due });
    else out.assigned.push({ id, to: next.name });
    liveRuns.set(next.id, (liveRuns.get(next.id) ?? 0) + 1);
    // Last look: a run of anyone else on this job is stopped at once.
    for (const r of await read(`${route}/runs`, 'runs')) {
      if (!ENDED.has(r.status) && r.agentId !== next.id) await send('POST', `/api/heartbeat-runs/${encodeURIComponent(runId(r))}/cancel`);
    }
    return null;
  };

  // Label plain reviews first, so the pass below can move them in this same sweep. Only the labels change here.
  for (const [n, issue] of open.entries()) {
    const id = issue.identifier ?? issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    const enrol = (i) => autoEnrolment(i, agentsById.get(i.assigneeAgentId), agentsByName, nowMs);
    // The list may leave out the project's name; the task itself is read again before anything is decided.
    const unnamed = issue.projectId && !issue.project?.name;
    if (!enrol(unnamed ? { ...issue, projectId: null } : issue)) continue;
    try {
      const labels = enrol(unnamed ? await read(route, 'issue') : issue);
      if (!labels) continue;
      if (write) {
        const fresh = await read(route, 'issue');
        if (fresh.assigneeAgentId !== issue.assigneeAgentId) continue;
        const again = enrol(fresh);
        if (!again || !OPEN.has(fresh.status)) continue;
        await send('PATCH', route, { kvLabels: again });
        open[n] = { ...fresh, kvLabels: again };
      } else open[n] = { ...issue, kvLabels: labels };
      out.enrolled.push(id);
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 80);
      out.failures.push({ id, reason });
      if (reason === 'estop_active' || /^HTTP 40[13]$/.test(reason)) return;
    }
  }
  out.notEnrolled = out.notEnrolled.filter((id) => !out.enrolled.includes(id));

  for (const issue of open.filter(usesReviewHandover).slice(0, MAX_JOBS_PER_SWEEP)) {
    const id = issue.identifier ?? issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    const hold = (reason) => out.held.push({ id, reason });
    try {
      const kv = labelsOf(issue);
      const problem = enrolmentProblem(issue, agentsByName);
      if (problem) { hold(problem); continue; }
      const head = lower(kv.head);
      const limit = ownerMarks(issue).length ? 'josh_or_clinical' : moveLimit(issue);

      if (!issue.assigneeAgentId) {
        if (lower(kv.handover) !== 'auto') { hold('stuck'); continue; }
        if (limit) { hold(limit); continue; }
        // Either a new job, or one taken off its reviewer on an earlier sweep and not yet handed on.
        let entry = attempts[issue.id];
        if (!entry || entry.agentId !== null || entry.head !== head) entry = attempts[issue.id] = { agentId: null, head, at: nowMs };
        if (write && nowMs - entry.at >= 60 * MIN && !entry.reported) {
          entry.reported = true;
          newEscalations.push({ identifier: id, title: 'Review has no reviewer', reason: 'unassigned for an hour', firstAt: nowMs });
        }
        // A fault already found settles the job, whether or not anyone is free to take it.
        if (kv.earlier_reviewer) {
          const fault = earlierFault(issue, await read(`${route}/comments`, 'comments'), head, lower(kv.verdict_head) === head ? entry.from ?? entry.at : 0);
          if (fault) {
            const reason = await record({ issue, route, head, verdict: fault, by: fault.by });
            if (reason) hold(reason);
            continue;
          }
        }
        const next = chooseReviewer({ issue, agentsByName, outOfUsage, liveRuns, nowMs, notId: kv.earlier_reviewer ?? null });
        if (!next) { hold('no_reviewer_available'); continue; }
        if (!write) {
          out.assigned.push({ id, to: next.name });
          liveRuns.set(next.id, (liveRuns.get(next.id) ?? 0) + 1);
          continue;
        }
        if (moves >= MAX_MOVES_PER_SWEEP) { hold('sweep_limit'); continue; }
        moves += 1;
        const reason = await assign({ issue, route, head, next, entry, due: entry.due ?? 'resumed' });
        if (reason) hold(reason);
        continue;
      }

      const reviewer = agentsById.get(issue.assigneeAgentId);
      if (!reviewer) { hold('reviewer_unknown'); continue; }
      if (lower(reviewer.name) === lower(kv.author)) { hold('reviewer_is_author'); continue; }
      let attempt = attempts[issue.id];
      if (attempt?.agentId !== reviewer.id || attempt.head !== head) {
        // First sight of a job counts runs that began before this sweep; a new commit or reviewer starts afresh.
        attempt = attempts[issue.id] = { agentId: reviewer.id, head, at: nowMs, since: attempt ? nowMs - 5 * MIN : 0 };
      }
      const [comments, runs] = [await read(`${route}/comments`, 'comments'), await read(`${route}/runs`, 'runs')];
      // A run of the replaced reviewer that could not be stopped before is tried again on every sweep.
      if (write && kv.earlier_reviewer && kv.earlier_reviewer !== reviewer.id) {
        for (const r of runs.filter((x) => x.agentId === kv.earlier_reviewer && !ENDED.has(x.status))) {
          try { await send('POST', `/api/heartbeat-runs/${encodeURIComponent(runId(r))}/cancel`); } catch (error) {
            if (error.message === 'estop_active') throw error;
            out.failures.push({ id, reason: 'earlier_run_not_stopped' });
          }
        }
      }
      // The agent and commit identify a verdict. A job reopened on a commit already judged needs a newer one.
      const mine = { reviewerId: reviewer.id, head, since: lower(kv.verdict_head) === head ? attempt.at : 0 };
      const verdict = findVerdict(comments, mine);
      const fault = earlierFault(issue, comments, head, lower(kv.verdict_head) === head ? attempt.from ?? attempt.at : 0);
      const live = runs.some((r) => !ENDED.has(r.status));
      const unavailable = UNUSABLE.has(lower(reviewer.status)) || outOfUsage(reviewer);
      const { due } = attemptState({ reviewer, runs, comments, attempt, nowMs, unavailable });
      if (verdict) {
        // Let the reviewer finish its own run; closing now would cancel it.
        if (live) { hold('verdict_given_run_finishing'); continue; }
        const overruled = verdict.verdict === 'approve' && fault;
        const reason = await record({ issue, route, head, by: reviewer.name, verdict: overruled ? { ...verdict, verdict: 'changes' } : verdict,
          extra: overruled ? ` It approved, but the earlier reviewer asked for changes to the same commit (comment ${fault.commentId}).` : '' });
        if (reason) hold(reason);
        continue;
      }
      // The commit already has a fault against it. Let a working replacement finish, but never lose the fault waiting for one.
      if (fault && (!live || due)) {
        const reason = await record({ issue, route, head, verdict: fault, by: fault.by });
        if (reason) hold(reason);
        continue;
      }
      if (lower(kv.handover) === 'stuck') { hold('stuck'); continue; }

      if (!due) { out.onTime.push(id); continue; }

      const used = Number(kv.handovers || 0);
      const next = limit || used >= MAX_HANDOVERS ? null
        : chooseReviewer({ issue, agentsByName, outOfUsage, liveRuns, nowMs, notId: reviewer.id });
      if (!next) {
        const reason = limit ?? (used >= MAX_HANDOVERS ? 'already_moved_once' : 'no_reviewer_available');
        if (write) {
          const fresh = await read(route, 'issue');
          if (!sameJob(issue, fresh)) { hold('changed'); continue; }
          // The current reviewer keeps the job, and a late verdict from it is still recorded.
          await send('PATCH', route, { kvLabels: { ...labelsOf(fresh), handover: 'stuck', handover_reason: `${due}:${reason}` } });
          newEscalations.push({ identifier: id, title: 'Review stalled', reason: `${due}, ${reason}`, firstAt: nowMs });
        }
        out.stuck.push({ id, with: reviewer.name, due, reason });
        continue;
      }
      if (!write) { out.moved.push({ id, from: reviewer.name, to: next.name, due }); continue; }
      if (moves >= MAX_MOVES_PER_SWEEP) { hold('sweep_limit'); continue; }
      moves += 1;
      // A move that keeps failing for an hour is reported once; the job stays where it is meanwhile.
      attempt.movingSince ??= nowMs;
      if (nowMs - attempt.movingSince >= 60 * MIN && !attempt.reported) {
        attempt.reported = true;
        newEscalations.push({ identifier: id, title: 'Review could not be moved', reason: due, firstAt: nowMs });
      }

      // 1. End the old run and prove it. 2. Look once more for a verdict. 3. Take the job off the old reviewer.
      // 4. With nobody assigned, check it all again, then assign. If step 4 can't finish, the next sweep carries on from there.
      const before = await read(route, 'issue');
      if (!sameJob(issue, before)) { hold('changed'); continue; }
      if (mustStay(before)) { hold(mustStay(before)); continue; }
      const blocked = await clear(issue, route);
      if (blocked) { hold(blocked); continue; }
      if (findVerdict(await read(`${route}/comments`, 'comments'), mine)) { hold('verdict_arrived'); continue; } // recorded on the next sweep
      const fresh = await read(route, 'issue');
      if (!sameJob(issue, fresh)) { hold('changed'); continue; }
      if (mustStay(fresh)) { hold(mustStay(fresh)); continue; }
      if (locked(fresh)) { hold('still_locked'); continue; }
      const labels = { ...labelsOf(fresh), handovers: String(used + 1), earlier_reviewer: reviewer.id };
      for (const key of ['for', 'reviewer']) if (labels[key]) labels[key] = lower(next.name);
      const parked = { assigneeAgentId: null, assigneeUserId: null, status: 'blocked', kvLabels: labels,
        unblockDescriptor: { owner: 'board', action: `Assign the next reviewer (${lower(next.name)}).` } };
      await send('PATCH', route, parked);
      const entry = attempts[issue.id] = { agentId: null, head, at: nowMs, from: attempt.at, due };
      const reason = await assign({ issue: { ...fresh, ...parked }, route, head, next, entry, due });
      if (reason) hold(reason);
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 80);
      out.failures.push({ id, reason });
      if (reason === 'estop_active' || /^HTTP 40[13]$/.test(reason)) return;
    }
  }

  // Review tasks without the labels: close on a verdict, nothing else. Newest activity first, so a new verdict is seen soon.
  const plainReviews = open.map((issue) => ({ issue, found: unlabelledReview(issue, agentsById.get(issue.assigneeAgentId), nowMs) }))
    .filter(({ found }) => found).sort((a, b) => (time(b.issue.updatedAt) || 0) - (time(a.issue.updatedAt) || 0)).slice(0, MAX_JOBS_PER_SWEEP);
  for (const { issue, found: { head, reason: why } } of plainReviews) {
    const id = issue.identifier ?? issue.id;
    const route = `/api/issues/${encodeURIComponent(issue.id)}`;
    if (why) { out.held.push({ id, reason: why }); continue; }
    try {
      const verdict = findVerdict(await read(`${route}/comments`, 'comments'), { reviewerId: issue.assigneeAgentId, head });
      if (!verdict) continue;
      const live = (await read(`${route}/runs`, 'runs')).some((r) => !ENDED.has(r.status));
      const fresh = await read(route, 'issue');
      const now = unlabelledReview(fresh, agentsById.get(fresh.assigneeAgentId), nowMs);
      const reason = live ? 'verdict_given_run_finishing' : locked(fresh) ? 'still_locked' : now?.reason ?? (now?.head !== head ? 'changed' : null) ??
        await record({ issue, route, head, verdict, by: agentsById.get(issue.assigneeAgentId).name });
      if (reason) out.held.push({ id, reason });
    } catch (error) {
      const reason = String(error?.message ?? error).slice(0, 80);
      out.failures.push({ id, reason });
      if (reason === 'estop_active' || /^HTTP 40[13]$/.test(reason)) return;
    }
  }
}

/** The task still asks for the same review of the same commit by the same agent. */
function sameJob(before, now) {
  const a = labelsOf(before);
  const b = labelsOf(now);
  return before.id === now.id && OPEN.has(now.status) && now.visibility !== 'private' && lower(b.needs) !== 'josh' && !now.assigneeUserId && !humanReviewOnly(now) &&
    (before.assigneeAgentId ?? null) === (now.assigneeAgentId ?? null) && (before.description ?? '') === (now.description ?? '') &&
    ['head', 'author', 'handover', 'handovers', 'round', 'only', 'private', 'owner_only', 'size', 'pc'].every((k) => (a[k] ?? null) === (b[k] ?? null));
}
