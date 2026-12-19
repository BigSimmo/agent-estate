import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentRunnable, applyFreshness, freshnessEnabled, pcRouteHealthy, pickReviewer, planFreshness,
  pruneFreshnessState, reviewPolicyFor,
} from './paperclip-freshness.mjs';

const NOW = Date.parse('2026-12-19T04:00:00Z');
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const agent = (id, name, beatHoursAgo = 0.05, status = 'idle') => ({ id, name, status, lastHeartbeatAt: ago(beatHoursAgo) });
const AGENTS = [
  agent('a-codex', 'codex'),
  agent('a-cli', 'claude-cli'),
  agent('a-local', 'hermes-local'),
  agent('a-cloud', 'hermes-cloud'),
  agent('a-ocl', 'openclaw-local', 23, 'running'),
  agent('a-occ', 'openclaw-cloud'),
];
const REVIEWED = { stages: [{ type: 'review', participants: [{ type: 'agent', agentId: 'a-cli' }] }] };
const issue = (over) => ({ id: 'i1', identifier: 'JOSA-1', status: 'todo', assigneeAgentId: 'a-codex',
  updatedAt: ago(3), kvLabels: {}, executionPolicy: REVIEWED, ...over });
const plan = (issues, agents = AGENTS, state = {}) => planFreshness({ issues, agents, nowMs: NOW, state });

test('off switch', () => {
  assert.equal(freshnessEnabled({ PAPERCLIP_FRESHNESS: 'off' }), false);
  assert.equal(freshnessEnabled({}), true);
});

test('a "running" agent with a 23 h old heartbeat is not runnable', () => {
  assert.equal(agentRunnable(AGENTS[4], NOW), false);
  assert.equal(agentRunnable(AGENTS[0], NOW), true);
});

test('PC route health follows the hermes-local heartbeat', () => {
  assert.equal(pcRouteHealthy(AGENTS, NOW), true);
  assert.equal(pcRouteHealthy([agent('a-local', 'hermes-local', 1)], NOW), false);
});

test('reviewer routing never picks the author and skips silent reviewers', () => {
  const byName = new Map(AGENTS.map((a) => [a.name, a]));
  assert.equal(pickReviewer('codex', byName, NOW).name, 'claude-cli');
  assert.equal(pickReviewer('claude-cli', byName, NOW).name, 'codex');
  assert.equal(pickReviewer('openclaw-local', byName, NOW).name, 'hermes-cloud');
  byName.set('claude-cli', agent('a-cli', 'claude-cli', 30));
  assert.equal(pickReviewer('codex', byName, NOW).name, 'hermes-cloud');
});

test('review policy keeps existing stages and adds the reviewer', () => {
  const p = reviewPolicyFor({ executionPolicy: { mode: 'auto', stages: [{ type: 'approval', participants: [] }] } }, { id: 'r' });
  assert.equal(p.mode, 'auto');
  assert.equal(p.stages.length, 2);
  assert.deepEqual(p.stages[1], { type: 'review', participants: [{ type: 'agent', agentId: 'r' }] });
});

test('agent-owned task with no review path gets one silently', () => {
  const [a] = plan([issue({ executionPolicy: null })]);
  assert.equal(a.kind, 'review_path');
  assert.equal(a.patch.executionPolicy.stages[0].participants[0].agentId, 'a-cli');
  assert.equal(a.patch.kvLabels.reviewer, 'claude-cli');
  assert.equal(a.patch.comment, undefined);
  assert.equal(a.patch.status, undefined);
});

test('"Needs a reviewer" block is cleared together with the review path (JOSA-859 shape)', () => {
  const [a] = plan([issue({ status: 'blocked', assigneeAgentId: 'a-local', executionPolicy: null,
    unblockDescriptor: { owner: { agentId: 'a-local' }, action: 'Needs a reviewer: assign one or give a review path before resuming.' } })]);
  assert.equal(a.kind, 'review_path');
  assert.equal(a.patch.status, 'todo');
  assert.equal(a.patch.unblockDescriptor, null);
  assert.equal(a.patch.executionPolicy.stages[0].participants[0].agentId, 'a-codex');
});

test('PC-waiting block resumes when the PC route is healthy, at most 3 per sweep', () => {
  const blocked = (n) => issue({ id: `p${n}`, identifier: `JOSA-P${n}`, status: 'blocked',
    unblockDescriptor: { owner: 'board', action: "Waiting on Josh's PC online for codex to finish." } });
  const actions = plan([1, 2, 3, 4].map(blocked));
  assert.deepEqual(actions.map((a) => a.kind), ['pc_resume', 'pc_resume', 'pc_resume', 'pc_owner']);
  assert.equal(actions[3].patch.unblockDescriptor.owner.agentId, 'a-local');
});

test('PC-waiting block is not resumed when hermes-local is silent; owner moves off board', () => {
  const agents = AGENTS.map((a) => (a.name === 'hermes-local' ? agent('a-local', 'hermes-local', 2) : a));
  const [a] = plan([issue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Requires Josh\'s PC online (`requires=pc`)' } })], agents);
  assert.equal(a.kind, 'pc_owner');
});

test('a PC resume is not repeated within 6 h', () => {
  const i = issue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Waiting on Josh\'s PC online' } });
  const state = { freshness: { i1: { pc_resume: NOW - 3600_000, pc_owner: NOW - 3600_000 } } };
  assert.deepEqual(plan([i], AGENTS, state), []);
});

test('block whose dependencies are all closed resumes', () => {
  // Closed blockers are not in the open-issue list the sweeper passes in.
  const blocked = issue({ status: 'blocked', blockedByIssueIds: ['d1'], unblockDescriptor: { owner: { agentId: 'a-codex' }, action: 'finish JOSA-2' } });
  assert.equal(plan([blocked])[0].kind, 'deps_resume');
  assert.equal(plan([blocked, issue({ id: 'd1', status: 'in_progress' })]).length, 0);
});

test('silent block gets owner and action; board ask gets needs=josh', () => {
  const [silent] = plan([issue({ status: 'blocked', unblockDescriptor: null })]);
  assert.equal(silent.kind, 'silent_block');
  assert.equal(silent.patch.unblockDescriptor.owner.agentId, 'a-codex');
  const [ask] = plan([issue({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'Josh to confirm the DMARC policy.' } })]);
  assert.equal(ask.kind, 'needs_josh');
  assert.equal(ask.patch.kvLabels.needs, 'josh');
});

test('handoff watch: re-wake at 2 h, reassign at 6 h when the receiver is silent, Josh at 24 h', () => {
  const h = (hours, assignee = 'a-codex') => issue({ assigneeAgentId: assignee, updatedAt: ago(hours), kvLabels: { handoff_from: 'hermes-cloud' } });
  assert.equal(plan([h(3)])[0].kind, 'handoff_rewake');
  const re = plan([h(7, 'a-ocl')])[0];
  assert.equal(re.kind, 'handoff_reassign');
  assert.equal(re.patch.assigneeAgentId, 'a-occ');
  assert.equal(plan([h(25)])[0].kind, 'handoff_escalate');
});

test('held, tracker and owner-only tasks are never touched', () => {
  assert.deepEqual(plan([issue({ executionPolicy: null, kvLabels: { owner_only: 'true' } }),
    issue({ id: 'i2', executionPolicy: null, kvLabels: { kind: 'tracker' } })]), []);
});

test('apply re-reads, skips changed issues, records memory; dry run writes nothing', async () => {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push([method, route, body]);
    if (method === 'GET') return { statusCode: 200, json: { id: route.endsWith('i2') ? 'i2' : 'i1', status: route.endsWith('i2') ? 'done' : 'todo' } };
    return { statusCode: 200, json: {} };
  };
  const actions = [{ issueId: 'i1', identifier: 'JOSA-1', kind: 'review_path', patch: { kvLabels: {} } },
    { issueId: 'i2', identifier: 'JOSA-2', kind: 'pc_resume', patch: { status: 'todo' } }];
  const dry = await applyFreshness({ actions, call, nowMs: NOW, state: {}, dryRun: true });
  assert.equal(calls.length, 0);
  assert.equal(dry.planned.length, 2);
  const state = {};
  const r = await applyFreshness({ actions, call, nowMs: NOW, state, dryRun: false });
  assert.deepEqual(r.applied, ['JOSA-1:review_path']);
  assert.deepEqual(r.skipped, ['JOSA-2:changed']);
  assert.equal(state.freshness.i1.review_path, NOW);
  pruneFreshnessState(state, new Set());
  assert.deepEqual(state.freshness, {});
});
