// Paperclip freshness pass (JOSA-871, josh 19 Dec 2026: "ensure paperclip is setup so it will never be
// stale ... and they all communicate with each other seamlessly via paperclip").
//
// Runs inside the sweeper after the stale-issue pass. It only plans small, reversible board edits:
// 1. Review path: every agent-owned open task gets a Paperclip review stage with the routed reviewer
//    (josa-board-rules rule 15), so moving to in_review never fails with "needs a review path".
// 2. "Needs a reviewer" blocks: once a review stage exists, the task is resumed.
// 3. PC-waiting blocks: resumed when the PC route is healthy (hermes-local heartbeat fresh), a few per sweep.
// 4. Dependency blocks: resumed once every blocking task is closed.
// 5. Silent blocks (no unblockDescriptor): given owner = assignee and a concrete action.
// 6. Board-owned blocks without needs=josh: labelled needs=josh so they reach the morning Needs-you list.
// 7. Handoffs (handoff_from=...): re-woken if not picked up in 2 h, reassigned to the fallback at 6 h,
//    labelled needs=josh at 24 h.
// Off switch: PAPERCLIP_FRESHNESS=off. Every write is a PATCH on one issue with an audit comment.

const HOUR_MS = 60 * 60 * 1000;

export const FRESHNESS_LIMITS = {
  pcHeartbeatFreshMs: 15 * 60 * 1000,
  agentSilentMs: 6 * HOUR_MS,
  resumeEveryMs: 6 * HOUR_MS,
  maxPcResumesPerSweep: 3, // do not flood a PC that has just come back
  silentBlockAfterMs: HOUR_MS,
  handoffRewakeMs: 2 * HOUR_MS,
  handoffReassignMs: 6 * HOUR_MS,
  handoffEscalateMs: 24 * HOUR_MS,
  maxWritesPerSweep: 25,
};

// josa-board-rules rule 15. Keys and values are agent names (lower case).
export const REVIEW_ROUTES = {
  codex: ['claude-cli', 'hermes-cloud'],
  'claude-cli': ['codex', 'claude-cli'],
  antigravity: ['codex', 'claude-cli'],
  'hermes-local': ['codex', 'claude-cli'],
  'hermes-cloud': ['codex', 'claude-cli'],
  'claude-desktop': ['codex', 'claude-cli'],
  'openclaw-local': ['hermes-cloud', 'codex'],
  'openclaw-cloud': ['hermes-cloud', 'codex'],
  dot: ['hermes-cloud', 'codex'],
};

// Who takes over a handoff the receiver never picked up (receiver -> fallback).
export const HANDOFF_FALLBACK = {
  codex: 'claude-cli',
  'claude-cli': 'codex',
  antigravity: 'codex',
  'hermes-local': 'claude-cli',
  'hermes-cloud': 'codex',
  'openclaw-local': 'openclaw-cloud',
  'openclaw-cloud': 'openclaw-local',
  dot: 'hermes-cloud',
  'claude-desktop': 'codex',
};

const NEEDS_REVIEWER = /needs a reviewer|review path/i;
const PC_WAIT = /\bPC (?:is )?online\b|\bPC route\b|requires=pc|Josh's PC|PC worker/i;
const CLOSED = new Set(['done', 'cancelled']);
const ACTIVE = new Set(['todo', 'in_progress', 'blocked']);

export function freshnessEnabled(env = process.env) {
  return !/^(off|0|false|no)$/i.test(String(env?.PAPERCLIP_FRESHNESS ?? '').trim());
}

function ms(iso) {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? t : NaN;
}

function labels(issue) {
  return issue?.kvLabels && typeof issue.kvLabels === 'object' ? issue.kvLabels : {};
}

function isHeld(issue) {
  const kv = labels(issue);
  return String(kv.owner_only) === 'true' || String(kv['tracking-only']) === 'true' || kv.kind === 'tracker' ||
    /tracking only, no automatic dispatch, retry or closure/i.test(issue?.description ?? '');
}

/** An agent can take work: not paused/error and its last heartbeat is recent. */
export function agentRunnable(agent, nowMs, limits = FRESHNESS_LIMITS) {
  if (!agent || ['paused', 'error', 'terminated', 'pending_approval'].includes(agent.status)) return false;
  const beat = ms(agent.lastHeartbeatAt);
  return Number.isFinite(beat) && nowMs - beat <= limits.agentSilentMs;
}

export function pcRouteHealthy(agents, nowMs, limits = FRESHNESS_LIMITS) {
  const local = agents.find((a) => String(a?.name || '').toLowerCase() === 'hermes-local');
  if (!local || local.status === 'error' || local.status === 'paused') return false;
  const beat = ms(local.lastHeartbeatAt);
  return Number.isFinite(beat) && nowMs - beat <= limits.pcHeartbeatFreshMs;
}

/** Pick the reviewer for work done by `authorName`; never the author, and skip agents that cannot run. */
export function pickReviewer(authorName, agentsByName, nowMs, limits = FRESHNESS_LIMITS) {
  const author = String(authorName || '').toLowerCase();
  const route = REVIEW_ROUTES[author] || ['codex', 'claude-cli'];
  const candidates = route.filter((name) => name !== author);
  for (const name of candidates) {
    const agent = agentsByName.get(name);
    if (agent && agentRunnable(agent, nowMs, limits)) return agent;
  }
  // Nobody fresh: keep the primary so the review is queued rather than lost.
  return agentsByName.get(candidates[0]) || null;
}

function hasReviewStage(issue) {
  const stages = issue?.executionPolicy?.stages;
  return Array.isArray(stages) && stages.some((s) => s && (s.type === 'review' || s.type === 'approval') &&
    Array.isArray(s.participants) && s.participants.length > 0);
}

export function reviewPolicyFor(issue, reviewer) {
  const current = issue?.executionPolicy && typeof issue.executionPolicy === 'object' ? issue.executionPolicy : {};
  const stages = Array.isArray(current.stages) ? current.stages : [];
  return {
    mode: current.mode || 'normal',
    commentRequired: true,
    ...(current.maxReviewRounds != null ? { maxReviewRounds: current.maxReviewRounds } : {}),
    stages: [...stages, { type: 'review', participants: [{ type: 'agent', agentId: reviewer.id }] }],
  };
}

function descriptorText(issue) {
  const d = issue?.unblockDescriptor;
  return d ? String(d.action || '') : '';
}

function descriptorOwnerIsBoard(issue) {
  return issue?.unblockDescriptor?.owner === 'board';
}

/**
 * Plan freshness writes. Pure: returns [{ issueId, identifier, kind, patch }] in priority order.
 * `state` is sweeper state; `state.freshness[issueId][kind]` holds the last time a kind was applied.
 */
export function planFreshness({ issues, agents, nowMs, state = {}, limits = FRESHNESS_LIMITS }) {
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const agentsByName = new Map(agents.map((a) => [String(a.name || '').toLowerCase(), a]));
  const byId = new Map(issues.map((i) => [i.id, i]));
  const memory = state.freshness || {};
  const recently = (id, kind, windowMs) => nowMs - (memory[id]?.[kind] || 0) < windowMs;
  const pcHealthy = pcRouteHealthy(agents, nowMs, limits);
  const actions = [];
  let pcResumes = 0;

  for (const issue of issues) {
    if (!ACTIVE.has(issue.status) || isHeld(issue)) continue;
    const kv = labels(issue);
    const owner = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) : null;
    const ownerName = String(owner?.name || '').toLowerCase();
    const age = nowMs - ms(issue.updatedAt || issue.createdAt);
    const text = descriptorText(issue);
    const id = issue.id;
    const push = (kind, patch) => actions.push({ issueId: id, identifier: issue.identifier || id, kind, patch });

    // 1 + 2. Review path for agent-owned work.
    if (owner && !hasReviewStage(issue) && !recently(id, 'review_path', 24 * HOUR_MS)) {
      const reviewer = pickReviewer(ownerName, agentsByName, nowMs, limits);
      if (reviewer && reviewer.id !== owner.id) {
        const needsReviewerBlock = issue.status === 'blocked' && NEEDS_REVIEWER.test(text);
        // Silent unless it also clears a block: a comment would wake the owner for nothing.
        push('review_path', {
          executionPolicy: reviewPolicyFor(issue, reviewer),
          kvLabels: { ...kv, reviewer: String(reviewer.name || '').toLowerCase() },
          ...(needsReviewerBlock ? {
            status: 'todo',
            unblockDescriptor: null,
            comment: `Sweeper: review path set (reviewer ${reviewer.name}, josa-board-rules rule 15). ` +
              'The "needs a reviewer" block is cleared; resume and move to in_review when done.',
          } : {}),
        });
        continue; // one write per issue per sweep
      }
    }

    if (issue.status === 'blocked') {
      // 4. Dependencies all closed.
      const deps = Array.isArray(issue.blockedByIssueIds) ? issue.blockedByIssueIds : [];
      if (deps.length && deps.every((d) => !byId.has(d) || CLOSED.has(byId.get(d)?.status)) &&
          !recently(id, 'deps_resume', limits.resumeEveryMs)) {
        push('deps_resume', { status: 'todo', unblockDescriptor: null,
          comment: 'Sweeper: every blocking task is closed, so this task is resumed.' });
        continue;
      }
      // 3. PC-waiting blocks.
      const pcWait = String(kv.requires) === 'pc' && /PC|route|online/i.test(text) || PC_WAIT.test(text);
      if (pcWait && owner && !descriptorOwnerIsUser(issue)) {
        if (pcHealthy && pcResumes < limits.maxPcResumesPerSweep && agentRunnable(owner, nowMs, limits) &&
            !recently(id, 'pc_resume', limits.resumeEveryMs)) {
          pcResumes += 1;
          push('pc_resume', { status: 'todo', unblockDescriptor: null,
            comment: `Sweeper: PC route healthy at ${new Date(nowMs).toISOString()} (hermes-local heartbeat fresh); resumed.` });
          continue;
        }
        if (descriptorOwnerIsBoard(issue) && !recently(id, 'pc_owner', 24 * HOUR_MS)) {
          const local = agentsByName.get('hermes-local');
          if (local) {
            push('pc_owner', { kvLabels: { ...kv, requires: 'pc' },
              unblockDescriptor: { owner: { agentId: local.id }, action: 'Resume when the PC route is healthy.' } });
            continue;
          }
        }
      }
      // 5. Silent block.
      if (!issue.unblockDescriptor && age >= limits.silentBlockAfterMs && !recently(id, 'silent_block', 24 * HOUR_MS)) {
        if (owner) {
          push('silent_block', {
            unblockDescriptor: { owner: { agentId: owner.id }, action: 'State the blocker and who owns it, or resume this task.' },
            comment: `Sweeper: ${owner.name}, this task was blocked without a reason. Name the blocker and its owner, or resume it.`,
          });
          continue;
        }
      }
      // 6. Board-owned asks become visible asks of Josh.
      if (descriptorOwnerIsBoard(issue) && kv.needs !== 'josh' && !pcWait && !recently(id, 'needs_josh', 24 * HOUR_MS)) {
        push('needs_josh', { kvLabels: { ...kv, needs: 'josh' } });
        continue;
      }
    }

    // 7. Handoff watch: a handoff still in todo was never picked up.
    if (kv.handoff_from && issue.status === 'todo' && Number.isFinite(age)) {
      if (age >= limits.handoffEscalateMs && kv.needs !== 'josh' && !recently(id, 'handoff_escalate', 24 * HOUR_MS)) {
        push('handoff_escalate', { kvLabels: { ...kv, needs: 'josh' },
          comment: 'Sweeper: this handoff has not been picked up for 24 h. Listed for Josh.' });
      } else if (age >= limits.handoffReassignMs && owner && !agentRunnable(owner, nowMs, limits) &&
          !recently(id, 'handoff_reassign', limits.handoffReassignMs)) {
        const fallback = agentsByName.get(HANDOFF_FALLBACK[ownerName] || '');
        if (fallback && fallback.id !== owner.id && agentRunnable(fallback, nowMs, limits)) {
          push('handoff_reassign', { assigneeAgentId: fallback.id,
            comment: `Sweeper: ${owner.name} has not picked this handoff up in 6 h and is not responding; reassigned to ${fallback.name}.` });
        }
      } else if (age >= limits.handoffRewakeMs && !recently(id, 'handoff_rewake', limits.handoffRewakeMs)) {
        push('handoff_rewake', { comment: `Sweeper: ${owner?.name || 'owner'}, please ACK this handoff (josa-board-rules rule 13).` });
      }
    }
  }
  return actions.slice(0, limits.maxWritesPerSweep);
}

function descriptorOwnerIsUser(issue) {
  return Boolean(issue?.unblockDescriptor?.owner && typeof issue.unblockDescriptor.owner === 'object' &&
    issue.unblockDescriptor.owner.userId);
}

/**
 * Apply planned writes with the writer credential. `call(method, route, body)` is the sweeper's HTTP helper.
 * Re-reads each issue first and skips it if it changed since planning. Returns a report.
 */
export async function applyFreshness({ actions, call, nowMs, state, dryRun }) {
  const report = { planned: actions.map((a) => `${a.identifier}:${a.kind}`), applied: [], skipped: [], failed: [] };
  if (dryRun) return report;
  state.freshness = state.freshness || {};
  for (const action of actions) {
    const route = `/api/issues/${encodeURIComponent(action.issueId)}`;
    try {
      const current = await call('GET', route);
      if (current.statusCode !== 200 || current.json?.id !== action.issueId) throw new Error(`HTTP ${current.statusCode}`);
      if (!ACTIVE.has(current.json.status) || isHeld(current.json)) { report.skipped.push(`${action.identifier}:changed`); continue; }
      const result = await call('PATCH', route, action.patch);
      if (result.statusCode < 200 || result.statusCode >= 300) throw new Error(`HTTP ${result.statusCode}`);
      state.freshness[action.issueId] = { ...(state.freshness[action.issueId] || {}), [action.kind]: nowMs };
      report.applied.push(`${action.identifier}:${action.kind}`);
    } catch (error) {
      report.failed.push({ id: action.identifier, kind: action.kind,
        reason: /^HTTP \d+$/.test(error.message) ? error.message : 'request failed' });
    }
  }
  return report;
}

/** Drop memory for issues that are no longer open. */
export function pruneFreshnessState(state, openIds) {
  if (!state?.freshness) return;
  for (const id of Object.keys(state.freshness)) if (!openIds.has(id)) delete state.freshness[id];
}
