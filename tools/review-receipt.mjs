// Read-only preflight. Inputs must come from trusted dispatch, Paperclip and GitHub reads.
// Never use a PR-supplied claim. This has no write capability and is not a merge gate.
import { createHash } from 'node:crypto';
import { findVerdict } from '../vm/services/paperclip-review-handover.mjs';

function requireMatch(ok, reason) {
  if (!ok) throw new Error(reason);
}

export function reviewReceipt({ claim, issue, run, comment, pr }) {
  const { companyId, issueId, runId, agentId, reviewer, repo, number, head,
    contributors, publisherId, authorId, attempt, round, baseRef, baseSha, draftPilot = false } = claim;
  requireMatch([companyId, issueId, runId, agentId, comment.id].every(id =>
    typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)), 'missing identity');
  requireMatch(/^[a-z][a-z0-9-]*$/.test(reviewer) && typeof reviewer === 'string' &&
    Number.isSafeInteger(attempt) && attempt > 0 && [1, 2].includes(round), 'invalid attempt');
  // The dispatcher resolves aliases and supplies every contributor, including delegated writers.
  requireMatch(Array.isArray(contributors) && contributors.length &&
    contributors.every(id => typeof id === 'string' && id && id !== agentId), 'author conflict');
  requireMatch(Number.isSafeInteger(authorId) && authorId > 0 && Number.isSafeInteger(publisherId) &&
    publisherId > 0 && authorId !== publisherId && pr.user.id === authorId, 'GitHub author conflict');
  requireMatch(typeof draftPilot === 'boolean' && pr.draft === draftPilot && (!draftPilot || pr.auto_merge === null) &&
    baseRef && pr.base.ref === baseRef && /^[a-f0-9]{40}$/.test(baseSha) && pr.base.sha === baseSha &&
    pr.state === 'open' && pr.merged === false && pr.base.repo.full_name === repo &&
    Number.isSafeInteger(number) && number > 0 && pr.number === number &&
    /^[a-f0-9]{40}$/.test(head) && pr.head.sha === head, 'PR changed');
  requireMatch([issue, run, comment].every(x => x.companyId === companyId) &&
    issue.id === issueId && issue.assigneeAgentId === agentId && issue.assigneeUserId === null &&
    issue.executionBlocker === null && issue.executionRunId === null &&
    issue.checkoutRunId === null && issue.executionLockedAt === null &&
    ['in_review', 'done'].includes(issue.status),
    'assignment changed or unfinished');
  const ctx = run.contextSnapshot;
  requireMatch(run.id === runId && run.issueId === issueId && run.agentId === agentId &&
    run.status === 'succeeded' && ctx?.issueId === issueId &&
    [ctx.executionIdentityRunId, ctx.taskId, ctx.paperclipIssue?.id].every((id, i) =>
      id == null || id === (i === 0 ? runId : issueId)), 'wrong or failed run');
  const url = 'https://github.com/' + repo + '/pull/' + number;
  function targetMatches(s) {
    if (typeof s !== 'string') return false;
    const urls = new Set(s.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\b/gi));
    const heads = new Set(s.match(/\b[a-f0-9]{40}\b/gi));
    return urls.size === 1 && urls.has(url) && heads.size === 1 && heads.has(head);
  }
  requireMatch([issue.description, ctx.paperclipIssue?.description].every(targetMatches), 'assignment target mismatch');
  // Paperclip records the responsible user separately from the native agent author.
  // This field never supplies the agent identity or an owner's decision.
  const responsible = issue.responsibleUserId;
  requireMatch((responsible === null || (typeof responsible === 'string' && responsible.trim().length > 0)) &&
    run.responsibleUserId === responsible && comment.onBehalfOfUserId === responsible,
    'inconsistent responsible user');
  requireMatch(comment.issueId === issueId && comment.authorType === 'agent' &&
    comment.authorUserId === null && comment.deletedAt === null &&
    comment.authorAgentId === agentId && comment.createdByRunId === runId &&
    (comment.derivedAuthorAgentId == null || comment.derivedAuthorAgentId === agentId) &&
    (comment.derivedCreatedByRunId == null || comment.derivedCreatedByRunId === runId) &&
    comment.createdAt === comment.updatedAt && Date.parse(comment.createdAt) >= Date.parse(run.startedAt) &&
    Date.parse(run.finishedAt) >= Date.parse(run.startedAt), 'unverified comment');
  // Some adapters publish the final result after the process exits. Require its actual run ID.
  const verdict = findVerdict([comment], { reviewerId: agentId, head });
  const lines = comment.body.trim().split(/\r?\n/);
  const openClaw = /^\[(openclaw-(?:local|cloud))\] Completed(?: \([a-zA-Z0-9_./:+-]{1,160}\))?:$/.exec(lines[0]);
  if (openClaw?.[1] === reviewer || lines[0] === '[' + reviewer + '] Completed run:') lines.shift();
  else if (reviewer === 'hermes-local' && lines[0] === '[hermes-local] Run result:' &&
      lines[1] === 'Status: in_review') lines.splice(0, 2);
  const [line, name, ...rest] = lines;
  // Require a source reference and explanation outside adapter metadata. The
  // coordinator still checks whether that evidence actually supports the verdict.
  const evidence = rest.filter(s => !/^\s*\[PROOF\]/i.test(s)).join(' ');
  const explanation = evidence.replace(/\b[\w./-]+\.[a-z][\w-]*(?::\d+)?\b/gi, ' ');
  requireMatch(verdict && line === 'REVIEW: ' + verdict.verdict.toUpperCase() + ' ' + head &&
    name === 'REVIEWER: ' + reviewer && evidence !== explanation && /\b[a-z]{3,}\b/i.test(explanation) &&
    !rest.some(s => /\[(?!PROOF\])[-\w]+\]\s*(?:Completed\b|Run\b|Reply\b|Still working\b|Original run\b)|^\s*(?:Status:|CANNOT-REVIEW\b)/i.test(s)) &&
    !rest.some(s => /^\s*(?:\[[\w-]+\]\s*)?(?:VERDICT\b|(?:REVIEW(?:ER)?|AUTHOR-AGENT|OWNER[- ][\w-]+|JOSH-WORDS|SELF-REVIEW|MUST-FIX-CLOSED|FOLLOW-UP|RISK|HOLD|SAFETY)\s*:)/i.test(s)),
    'ambiguous or incomplete verdict');
  return { repo, number, head, baseRef, baseSha, draftPilot, round, attempt, agentId, reviewer, runId, issueId,
    commentId: comment.id, verdict: verdict.verdict,
    bodySha256: createHash('sha256').update(comment.body).digest('hex') };
}
