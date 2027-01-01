import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentRunnable, applyFreshness, backlogExempt, freshnessEnabled, notePcOff, pcIsOff, pcOffMsBetween, pcRouteState, pickReviewer, planFreshness, readHubPcOff,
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
const PC_OK = { ok: true, checkedAt: ago(0.05) };
const REVIEWED = { stages: [{ type: 'review', participants: [{ type: 'agent', agentId: 'a-cli' }] }] };
const issue = (over) => ({ id: 'i1', identifier: 'JOSA-1', status: 'todo', assigneeAgentId: 'a-codex',
  createdAt: ago(30), updatedAt: ago(3), kvLabels: {}, executionPolicy: REVIEWED, ...over });
const plan = (issues, { agents = AGENTS, state = {}, pcHealth = PC_OK } = {}) =>
  planFreshness({ issues, agents, nowMs: NOW, state, pcHealth });
const pcRow = (over = {}) => issue({ status: 'blocked',
  unblockDescriptor: { owner: 'board', action: "Waiting on Josh's PC online for codex to finish." }, ...over });

const pcBlock = (over = {}) => pcRow({ blockedBy: [], ...over });

test('a paid hold and a job sent to josh after two failed checks are not resumed by closed blockers or a working PC', () => {
  const marks = [{ paid_pause_prev: 'todo', paid_pause_month: '2026-12' }, { second_check: 'failed', needs: 'josh' }];
  for (const extra of [{ blockedBy: [{ id: 'gone' }] }, { blockedBy: [], requires: true }]) {
    const pc = extra.requires ? { requires: 'pc' } : {};
    assert.equal(plan([issue({ status: 'blocked', blockedBy: extra.blockedBy, kvLabels: pc })]).length, 1);
    for (const kv of marks) assert.deepEqual(plan([issue({ status: 'blocked', blockedBy: extra.blockedBy, kvLabels: { ...pc, ...kv } })]), []);
  }
});

test('off switch', () => {
  assert.equal(freshnessEnabled({ PAPERCLIP_FRESHNESS: 'off' }), false);
  assert.equal(freshnessEnabled({}), true);
});

test('a "running" agent with a 23 h old heartbeat is not runnable', () => {
  assert.equal(agentRunnable(AGENTS[4], NOW), false);
  assert.equal(agentRunnable(AGENTS[0], NOW), true);
});

test('PC route needs both a fresh ok health check and a fresh hermes-local heartbeat', () => {
  assert.equal(pcRouteState(AGENTS, PC_OK, NOW), 'healthy');
  assert.equal(pcRouteState(AGENTS, null, NOW), 'unknown');
  assert.equal(pcRouteState(AGENTS, { ok: false, checkedAt: ago(0.05) }, NOW), 'down');
  assert.equal(pcRouteState(AGENTS, { ok: true, checkedAt: ago(1) }, NOW), 'down');
  assert.equal(pcRouteState([agent('a-local', 'hermes-local', 1)], PC_OK, NOW), 'down');
});

test('reviewer routing never picks the author and skips silent reviewers', () => {
  const byName = new Map(AGENTS.map((a) => [a.name, a]));
  assert.equal(pickReviewer('codex', byName, NOW).name, 'claude-cli');
  assert.equal(pickReviewer('claude-cli', byName, NOW).name, 'codex');
  assert.equal(pickReviewer('openclaw-local', byName, NOW).name, 'hermes-cloud');
  byName.set('claude-cli', agent('a-cli', 'claude-cli', 30));
  assert.equal(pickReviewer('codex', byName, NOW).name, 'hermes-cloud');
  byName.set('hermes-cloud', agent('a-cloud', 'hermes-cloud', 30));
  assert.equal(pickReviewer('codex', byName, NOW).name, 'hermes-local', 'route exhausted: first other runnable agent A–Z');
  byName.set('claude-duet', agent('a-duet', 'claude-duet'));
  byName.set('hermes-local', agent('a-local', 'hermes-local', 30));
  assert.equal(pickReviewer('codex', byName, NOW).name, 'openclaw-cloud', 'self-polling claude-duet is never a wake-based reviewer');
});

test('review policy keeps every existing field and stage', () => {
  const p = reviewPolicyFor({ executionPolicy: { mode: 'auto', authorizationPolicy: { x: 1 }, maxReviewRounds: 2,
    stages: [{ type: 'approval', participants: [{ type: 'user', userId: 'josh' }] }] } }, { id: 'r' });
  assert.equal(p.mode, 'auto');
  assert.deepEqual(p.authorizationPolicy, { x: 1 });
  assert.equal(p.maxReviewRounds, 2);
  assert.equal(p.stages[0].participants[0].userId, 'josh');
  assert.deepEqual(p.stages[1], { type: 'review', participants: [{ type: 'agent', agentId: 'r' }] });
});

test('routine tasks without a review stage are left alone', () => {
  assert.deepEqual(plan([issue({ executionPolicy: null }), issue({ id: 'i2', status: 'in_progress', executionPolicy: null })]), []);
});

test('"Needs a reviewer" block older than 1 h gets a review stage and goes to in_review (JOSA-859 shape)', () => {
  const blocked = issue({ status: 'blocked', assigneeAgentId: 'a-local', executionPolicy: null,
    unblockDescriptor: { owner: { agentId: 'a-local' }, action: 'Needs a reviewer: assign one or give a review path before resuming.' } });
  const [a] = plan([blocked]);
  assert.equal(a.kind, 'review_path');
  assert.equal(a.patch.status, 'in_review');
  assert.equal(a.patch.unblockDescriptor, null);
  assert.equal(a.patch.executionPolicy.stages[0].participants[0].agentId, 'a-codex');
  assert.deepEqual(plan([{ ...blocked, updatedAt: ago(0.5) }]), []);
});

test('a finished read-only task gets no reviewer for three hours, then one as before; a patient or stop task gets one at once', () => {
  const block = (over = {}) => issue({ status: 'blocked', assigneeAgentId: 'a-local', executionPolicy: null, title: 'Check the backup list', kvLabels: { read_only: 'true' },
    unblockDescriptor: { owner: { agentId: 'a-local' }, action: 'Needs a reviewer: assign one or give a review path before resuming.' }, ...over });
  assert.deepEqual(plan([block({ updatedAt: ago(2) }), block({ id: 'i2', updatedAt: ago(2), status: 'in_review', unblockDescriptor: null })]), []);
  assert.equal(plan([block({ updatedAt: ago(4) })])[0].kind, 'review_path');
  for (const title of ['Check the patient list', 'Check the emergency stop']) assert.equal(plan([block({ title, updatedAt: ago(2) })])[0].kind, 'review_path', title);
});

test('in_review with no review stage gets one without a status change', () => {
  const [a] = plan([issue({ status: 'in_review', executionPolicy: null })]);
  assert.equal(a.kind, 'review_path');
  assert.equal(a.patch.status, undefined);
});

test('PC-waiting block resumes only with a healthy PC route, at most 3 per sweep', () => {
  const actions = plan([1, 2, 3, 4].map((n) => pcBlock({ id: `p${n}`, identifier: `JOSA-P${n}` })));
  assert.deepEqual(actions.map((a) => a.kind), ['pc_resume', 'pc_resume', 'pc_resume', 'pc_owner']);
  assert.equal(actions[0].reportOnly, undefined);
  assert.equal(actions[3].patch.unblockDescriptor.owner.agentId, 'a-local');
});

test('without an independent PC health check the resume is report-only', () => {
  const [a] = plan([pcBlock()], { pcHealth: null });
  assert.equal(a.kind, 'pc_resume');
  assert.equal(a.reportOnly, 'no_pc_health_check');
});

test('PC down: no resume, owner moves off board', () => {
  const [a] = plan([pcBlock()], { pcHealth: { ok: false, checkedAt: ago(0.05) } });
  assert.equal(a.kind, 'pc_owner');
});

test('blocked again within 6 h of a PC resume escalates once instead of resuming', () => {
  const state = { freshness: { i1: { pc_resume: NOW - 3600_000 } } };
  const [a] = plan([pcBlock()], { state });
  assert.equal(a.kind, 'pc_repeat');
  assert.equal(a.escalate, 'pc_resume_did_not_hold');
  state.freshness.i1.pc_repeat = NOW - 3600_000;
  assert.deepEqual(plan([pcBlock()], { state }), []);
});

test('with no health record, a fresh worker poll resumes PC work; an old or missing one only reports it', () => {
  const resume = (lastPollAt, over) => plan([pcBlock(over)], { pcHealth: null, state: { pcLife: { lastSeenAt: NOW, lastPollAt } } })[0];
  const back = resume(NOW - 60_000);
  assert.deepEqual([back.kind, back.reportOnly], ['pc_resume', undefined]);
  assert.match(back.patch.comment, /PC worker is asking for work again/);
  for (const at of [undefined, NOW - 3600_000, NOW + 3600_000]) assert.equal(resume(at).reportOnly, 'no_pc_health_check');
  const block = (action) => ({ kvLabels: { requires: 'pc' }, unblockDescriptor: { owner: 'board', action } });
  for (const other of ['Hold until the maintenance is finished.', 'PC is online, but hold until maintenance finishes.', 'PC was offline earlier; now hold for the licence renewal.',
    "Waiting on Josh's PC online for maintenance to finish.", 'Waiting for the PC online for approval to continue.', "Waiting on Josh's PC online. Then ask Josh."]) assert.equal(resume(NOW - 60_000, block(other)).reportOnly, 'no_pc_health_check', other);
  const [stopped] = planFreshness({ issues: [pcBlock()], agents: AGENTS, nowMs: NOW, state: { pcLife: { lastPollAt: NOW - 60_000 } }, pcHealth: null, estopActive: true });
  assert.equal(stopped.reportOnly, 'no_pc_health_check', 'nothing new is resumed under the emergency stop');
  assert.equal(resume(NOW - 60_000, block('Resume when the PC is online.')).reportOnly, undefined);
  assert.equal(resume(NOW - 60_000, block('Resume when the PC route is healthy.')).reportOnly, 'no_pc_health_check', 'older sweeps wrote this over any reason');
});

test('moving a PC block off the board keeps a reason of its own, so the PC coming back never lifts it', () => {
  const quiet = AGENTS.map((a) => (a.name === 'hermes-local' ? { ...a, lastHeartbeatAt: ago(5) } : a));
  const poll = { pcHealth: null, state: { pcLife: { lastPollAt: NOW - 60_000 } } };
  for (const [action, held] of [['Hold until maintenance is finished.', 'no_pc_health_check'], ["Waiting on Josh's PC online.", undefined]]) {
    const task = pcBlock({ kvLabels: { requires: 'pc' }, unblockDescriptor: { owner: 'board', action } });
    const [moved] = plan([task], { agents: quiet, pcHealth: { ok: false, checkedAt: ago(0.05) } });
    assert.equal(moved.kind, 'pc_owner');
    if (held) assert.match(moved.patch.unblockDescriptor.action, /Hold until maintenance is finished/);
    const [back] = plan([{ ...task, ...moved.patch }], poll);
    assert.deepEqual([back.kind, back.reportOnly], ['pc_resume', held], action);
  }
});

test('tasks that are only reported leave room for one that waits just for the PC', () => {
  const other = { kvLabels: { requires: 'pc' }, unblockDescriptor: { owner: 'board', action: 'Hold until maintenance is finished.' } };
  const actions = plan([1, 2, 3].map((n) => pcBlock({ id: `p${n}`, identifier: `JOSA-P${n}`, ...other })).concat(pcBlock({ id: 'p4', identifier: 'JOSA-P4' })),
    { pcHealth: null, state: { pcLife: { lastPollAt: NOW - 60_000 } } });
  assert.deepEqual(actions.map((a) => a.reportOnly), ['no_pc_health_check', 'no_pc_health_check', 'no_pc_health_check', undefined]);
  assert.equal(actions[3].kind, 'pc_resume');
});

test('blocked again because the PC went off again just waits; a quiet agent alone still escalates', () => {
  const state = () => ({ freshness: { i1: { pc_resume: NOW - 3600_000 } } });
  const quiet = AGENTS.map((a) => (a.name === 'hermes-local' ? { ...a, lastHeartbeatAt: ago(5) } : a));
  const off = { ok: false, checkedAt: ago(0.05) };
  assert.deepEqual(plan([pcBlock()], { state: state(), agents: quiet, pcHealth: off }), []);
  assert.equal(plan([pcBlock()], { state: state(), agents: quiet })[0].kind, 'pc_repeat');
  assert.equal(plan([pcBlock()], { state: { ...state(), pcLife: { lastSeenAt: NOW - 60_000 } }, agents: quiet, pcHealth: off })[0].kind, 'pc_repeat');
});

test('pcIsOff needs a recent failed check and a silent agent and worker', () => {
  const silent = [{ name: 'hermes-local', lastHeartbeatAt: ago(5) }];
  const off = { ok: false, checkedAt: ago(0.05) };
  assert.equal(pcIsOff(silent, off, NOW), true);
  assert.equal(pcIsOff(silent, off, NOW, NOW - 60_000), false);
  assert.equal(pcIsOff([{ name: 'hermes-local', lastHeartbeatAt: ago(0.01) }], off, NOW), false);
  assert.equal(pcIsOff(silent, { ok: false, checkedAt: ago(48) }, NOW), false);
  assert.equal(pcIsOff(silent, { ok: true, checkedAt: ago(0.05) }, NOW), false);
  assert.equal(pcIsOff(silent, null, NOW), false);
  assert.equal(pcIsOff(silent, { ok: false, checkedAt: ago(-24) }, NOW), false, 'a failure dated in the future proves nothing');
  assert.equal(pcRouteState(AGENTS, { ok: true, checkedAt: ago(-24) }, NOW), 'down');
});

test('time with the PC off is remembered across sweeps, and only that time', () => {
  const state = {};
  const MIN = 60_000;
  for (let m = 0; m <= 240; m += 5) notePcOff(state, m >= 60 && m <= 120, NOW + m * MIN);
  assert.equal(pcOffMsBetween(state.pcOffSpells, NOW, NOW + 240 * MIN), 60 * MIN);
  assert.equal(pcOffMsBetween(state.pcOffSpells, NOW + 90 * MIN, NOW + 240 * MIN), 30 * MIN);
  for (let m = 245; m <= 300; m += 5) notePcOff(state, m % 10 === 0, NOW + m * MIN); // a dropping link adds nothing
  assert.equal(pcOffMsBetween(state.pcOffSpells, NOW, NOW + 300 * MIN), 60 * MIN);
  notePcOff(state, false, NOW + 15 * 24 * 60 * MIN);
  assert.deepEqual(state.pcOffSpells, []);
  assert.equal(pcOffMsBetween(undefined, 0, NOW), 0);
});

test('dependency resume is planned only when blockers are out of the open view, and is verified', () => {
  const blocked = issue({ status: 'blocked', blockedByIssueIds: ['d1'], unblockDescriptor: { owner: { agentId: 'a-codex' }, action: 'finish JOSA-2' } });
  const [a] = plan([blocked]);
  assert.equal(a.kind, 'deps_resume');
  assert.deepEqual(a.verify, { depsClosed: ['d1'] });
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

test('handoff watch measures from creation, not the last edit', () => {
  const h = (createdH, assignee = 'a-codex') => issue({ assigneeAgentId: assignee, createdAt: ago(createdH), updatedAt: ago(0.1),
    kvLabels: { handoff_from: 'hermes-cloud' } });
  const rewake = plan([h(3)])[0];
  assert.equal(rewake.kind, 'handoff_rewake');
  assert.deepEqual(rewake.verify, { noAckFrom: 'a-codex' });
  const re = plan([h(7, 'a-ocl')])[0];
  assert.equal(re.kind, 'handoff_reassign');
  assert.equal(re.patch.assigneeAgentId, 'a-occ');
  assert.equal(plan([h(25)])[0].kind, 'handoff_escalate');
  assert.deepEqual(plan([h(1)]), []);
});

test('held, tracker, owner-only and deferred-until-later tasks are never touched', () => {
  assert.deepEqual(plan([pcBlock({ kvLabels: { owner_only: 'true' } }), pcBlock({ id: 'i2', kvLabels: { kind: 'tracker' } }),
    pcBlock({ id: 'i3', kvLabels: { revisit: '2026-12-20' } })]), []);
  assert.equal(plan([pcBlock({ kvLabels: { revisit: '2026-12-19' } })])[0].kind, 'pc_resume');
});

function fakeApi(issues, comments = {}) {
  const calls = [];
  const call = async (method, route, body) => {
    calls.push([method, route]);
    const m = route.match(/^\/api\/issues\/([^/]+)(\/comments)?$/);
    const id = decodeURIComponent(m[1]);
    if (m[2]) return { statusCode: 200, json: comments[id] || [] };
    if (method === 'PATCH') { Object.assign(issues[id], body); return { statusCode: 200, json: issues[id] }; }
    return issues[id] ? { statusCode: 200, json: { ...issues[id] } } : { statusCode: 404, json: null };
  };
  return { calls, call };
}

test('apply skips a task that changed since planning, and writes nothing on a dry run', async () => {
  const i = pcBlock();
  const [action] = plan([i]);
  const { calls, call } = fakeApi({ i1: { ...i, status: 'in_progress' } });
  const dry = await applyFreshness({ actions: [action], call, nowMs: NOW, state: {}, dryRun: true });
  assert.equal(calls.length, 0);
  assert.equal(dry.planned.length, 1);
  const r = await applyFreshness({ actions: [action], call, nowMs: NOW, state: {}, dryRun: false });
  assert.deepEqual(r.skipped, ['JOSA-1:pc_resume:changed']);
  assert.ok(!calls.some(([m]) => m === 'PATCH'));
});

test('apply resumes a dependency block only when each blocker reads done or cancelled', async () => {
  const blocked = issue({ status: 'blocked', blockedByIssueIds: ['d1'], unblockDescriptor: { owner: { agentId: 'a-codex' }, action: 'finish JOSA-2' } });
  const [action] = plan([blocked]);
  const missing = fakeApi({ i1: { ...blocked } });
  const r1 = await applyFreshness({ actions: [action], call: missing.call, nowMs: NOW, state: {}, dryRun: false });
  assert.deepEqual(r1.skipped, ['JOSA-1:deps_resume:dependency_not_closed']);
  const closed = fakeApi({ i1: { ...blocked }, d1: { id: 'd1', status: 'done' } });
  const state = {};
  const r2 = await applyFreshness({ actions: [action], call: closed.call, nowMs: NOW, state, dryRun: false });
  assert.deepEqual(r2.applied, ['JOSA-1:deps_resume']);
  assert.equal(state.freshness.i1.deps_resume, NOW);
  pruneFreshnessState(state, new Set());
  assert.deepEqual(state.freshness, {});
});

test('apply skips a handoff the receiver already ACKed', async () => {
  const h = issue({ createdAt: ago(3), kvLabels: { handoff_from: 'hermes-cloud' } });
  const [action] = plan([h]);
  const api = fakeApi({ i1: { ...h } }, { i1: [{ authorAgentId: 'a-codex', body: 'ACK' }] });
  const r = await applyFreshness({ actions: [action], call: api.call, nowMs: NOW, state: {}, dryRun: false });
  assert.deepEqual(r.skipped, ['JOSA-1:handoff_rewake:acked']);
});

test('apply reports a write that does not read back, and report-only actions never write', async () => {
  const i = pcBlock();
  const [action] = plan([i]);
  const api = fakeApi({ i1: { ...i } });
  const stuck = async (method, route, body) => (method === 'PATCH' ? { statusCode: 200, json: {} } : api.call(method, route, body));
  const r = await applyFreshness({ actions: [action], call: stuck, nowMs: NOW, state: {}, dryRun: false });
  assert.deepEqual(r.failed, [{ id: 'JOSA-1', kind: 'pc_resume', reason: 'read-back mismatch' }]);
  const [reportOnly] = plan([i], { pcHealth: null });
  const before = api.calls.length;
  const r2 = await applyFreshness({ actions: [reportOnly], call: api.call, nowMs: NOW, state: {}, dryRun: false });
  assert.deepEqual(r2.skipped, ['JOSA-1:pc_resume:no_pc_health_check']);
  assert.equal(api.calls.length, before);
});

test('a silent block is written in two steps, because Paperclip refuses the reason and a comment together', async () => {
  const i = issue({ status: 'blocked', unblockDescriptor: null });
  const [action] = plan([i]);
  const run = async ({ postStatus = 201, ...opts } = {}) => {
    const api = fakeApi({ i1: { ...i } });
    const writes = [];
    const call = async (method, route, body) => {
      if (method !== 'GET') writes.push([method, route, body]);
      if (method === 'PATCH' && body.unblockDescriptor && 'comment' in body) return { statusCode: 422, json: {} };
      if (method === 'POST') return { statusCode: postStatus, json: {} };
      return api.call(method, route, body);
    };
    return { writes, r: await applyFreshness({ actions: [action], call, nowMs: NOW, state: {}, dryRun: false, ...opts }) };
  };
  const ok = await run();
  assert.deepEqual(ok.r.failed, []);
  assert.deepEqual(ok.r.applied, ['JOSA-1:silent_block']);
  assert.deepEqual(ok.writes.map(([m, route]) => [m, route]), [['PATCH', '/api/issues/i1'], ['POST', '/api/issues/i1/comments']]);
  assert.match(ok.writes[1][2].body, /blocked without a reason/);
  assert.deepEqual((await run({ postStatus: 422 })).r.failed, [{ id: 'JOSA-1', kind: 'silent_block', reason: 'HTTP 422' }]);
  const stopped = await run({ estopNow: () => true });
  assert.equal(stopped.writes.length, 1);
  assert.deepEqual(stopped.r.skipped, ['JOSA-1:silent_block:note:estop_active']);
});

// Review round 2 on #78.
const replanWith = (issues, opts = {}) => (fresh) => planFreshness({ issues: issues.map((i) => (i.id === fresh.id ? fresh : i)),
  agents: opts.agents || AGENTS, nowMs: NOW, state: opts.state || {}, pcHealth: opts.pcHealth ?? PC_OK }).find((a) => a.issueId === fresh.id) || null;

test('no runnable reviewer: the review case is reported, never assigned to a stale agent', () => {
  const routePaused = AGENTS.map((a) => (a.name === 'codex' || a.name === 'claude-cli' ? { ...a, status: 'paused' } : a));
  const [fallback] = plan([issue({ status: 'in_review', assigneeAgentId: 'a-local', executionPolicy: null })], { agents: routePaused });
  assert.equal(fallback.kind, 'review_path');
  assert.equal(fallback.patch.kvLabels.reviewer, 'hermes-cloud', 'route paused: first other runnable agent A–Z');
  const none = AGENTS.map((a) => ({ ...a, status: 'paused' }));
  const [a] = plan([issue({ status: 'in_review', assigneeAgentId: 'a-local', executionPolicy: null })], { agents: none });
  assert.equal(a.kind, 'review_path');
  assert.equal(a.reportOnly, 'no_reviewer_available');
});

test('existing review stage without a reviewer label gets the label only', () => {
  const [a] = plan([issue({ status: 'in_review', kvLabels: {} })]);
  assert.equal(a.kind, 'reviewer_label');
  assert.deepEqual(a.patch, { kvLabels: { reviewer: 'claude-cli' } });
});

test('a known open dependency stops every resume, including the PC path', () => {
  const blocked = pcBlock({ blockedByIssueIds: ['d1'] });
  assert.deepEqual(plan([blocked, issue({ id: 'd1', identifier: 'JOSA-2', status: 'in_progress' })]), []);
  const [a] = plan([pcBlock({ blockedByIssueIds: [] })]);
  assert.deepEqual(a.verify, { depsClosed: [] });
});

test('a 7 h unacknowledged handoff to a fresh idle receiver is reassigned to the fallback', () => {
  const h = issue({ createdAt: ago(7), kvLabels: { handoff_from: 'hermes-cloud' } });
  const [a] = plan([h]);
  assert.equal(a.kind, 'handoff_reassign');
  assert.equal(a.patch.assigneeAgentId, 'a-cli');
});

test('re-plan on the fresh read keeps a newer policy and honours a new deferral', async () => {
  const blocked = issue({ status: 'blocked', assigneeAgentId: 'a-local', executionPolicy: null,
    unblockDescriptor: { owner: { agentId: 'a-local' }, action: 'Needs a reviewer before resuming.' } });
  const [action] = plan([blocked]);
  // Someone set an approval gate meanwhile: the write is rebuilt around it, not over it.
  const gated = { ...blocked, executionPolicy: { stages: [] , authorizationPolicy: { owner: 'josh' } } };
  const api = fakeApi({ i1: { ...gated } });
  const r = await applyFreshness({ actions: [action], call: api.call, nowMs: NOW, state: {}, dryRun: false, replan: replanWith([blocked]) });
  assert.deepEqual(r.applied, ['JOSA-1:review_path']);
  const patch = api.calls.find(([m]) => m === 'PATCH');
  assert.ok(patch);
  // Now deferred to a later date: nothing is written.
  const deferred = fakeApi({ i1: { ...blocked, kvLabels: { revisit: '2026-12-30' } } });
  const r2 = await applyFreshness({ actions: [action], call: deferred.call, nowMs: NOW, state: {}, dryRun: false, replan: replanWith([blocked]) });
  assert.deepEqual(r2.skipped, ['JOSA-1:review_path:changed']);
});

test('a task under a live run lock is never written', async () => {
  const i = pcBlock();
  const [action] = plan([i]);
  const api = fakeApi({ i1: { ...i, executionLockedAt: ago(0.01) } });
  const r = await applyFreshness({ actions: [action], call: api.call, nowMs: NOW, state: {}, dryRun: false, replan: replanWith([i]) });
  assert.deepEqual(r.skipped, ['JOSA-1:pc_resume:changed']);
  assert.ok(!api.calls.some(([m]) => m === 'PATCH'));
});

test('a write with an unknown outcome holds the issue for an hour', async () => {
  const i = pcBlock();
  const [action] = plan([i]);
  const api = fakeApi({ i1: { ...i } });
  const flaky = async (method, route, body) => { if (method === 'PATCH') throw new Error('socket hang up'); return api.call(method, route, body); };
  const state = {};
  const r = await applyFreshness({ actions: [action], call: flaky, nowMs: NOW, state, dryRun: false, replan: replanWith([i]) });
  assert.deepEqual(r.failed, [{ id: 'JOSA-1', kind: 'pc_resume', reason: 'write outcome unknown' }]);
  assert.equal(state.freshness.i1.uncertainAt, NOW);
  assert.deepEqual(plan([i], { state }), []);
});

// Review round 3 on #78.
test('a PC-waiting task with closed dependencies still needs a healthy PC route', async () => {
  const blocked = pcBlock({ blockedByIssueIds: ['d1'] });
  const down = { ok: false, checkedAt: ago(0.05) };
  const planned = plan([blocked], { pcHealth: down });
  assert.ok(!planned.some((a) => a.patch?.status === 'todo'));
  const [ok] = plan([blocked]);
  assert.equal(ok.kind, 'pc_resume');
  assert.deepEqual(ok.verify, { depsClosed: ['d1'] });
  // Applying under a down route re-plans and writes nothing that resumes.
  const api = fakeApi({ i1: { ...blocked }, d1: { id: 'd1', status: 'done' } });
  const r = await applyFreshness({ actions: [ok], call: api.call, nowMs: NOW, state: {}, dryRun: false,
    replan: replanWith([blocked], { pcHealth: down }) });
  assert.deepEqual(r.skipped, ['JOSA-1:pc_resume:changed']);
});

test('a checkout held only by checkoutRunId (or executionAgentId) is locked', () => {
  assert.deepEqual(plan([pcBlock({ checkoutRunId: 'run-1' })]), []);
  assert.deepEqual(plan([pcBlock({ executionAgentId: 'a-codex' })]), []);
});

test('human-only reviews and existing reviewer labels are respected', () => {
  const base = { status: 'in_review', executionPolicy: null };
  assert.deepEqual(plan([issue({ ...base, kvLabels: { reviewPolicy: 'human_only' } })]), []);
  assert.deepEqual(plan([issue({ ...base, kvLabels: { reviewer: 'human' } })]), []);
  const [kept] = plan([issue({ ...base, kvLabels: { reviewer: 'hermes-cloud' } })]);
  assert.equal(kept.patch.executionPolicy.stages[0].participants[0].agentId, 'a-cloud');
  assert.equal(kept.patch.kvLabels.reviewer, 'hermes-cloud');
  const agents = AGENTS.map((a) => (a.name === 'hermes-cloud' ? { ...a, status: 'paused' } : a));
  const [held] = plan([issue({ ...base, kvLabels: { reviewer: 'hermes-cloud' } })], { agents });
  assert.equal(held.reportOnly, 'labelled_reviewer_unavailable');
});

test('a handoff is reassigned at most once and never back to its sender', () => {
  const h = (over) => issue({ createdAt: ago(8), kvLabels: { handoff_from: 'hermes-cloud', ...over.kv }, ...over.issue });
  const first = plan([h({ kv: {} })])[0];
  assert.equal(first.kind, 'handoff_reassign');
  assert.equal(first.patch.kvLabels.handoff_reassigned, 'true');
  // Codex -> claude-cli happened; claude-cli is now silent too: no bounce back, a nudge instead.
  const bounced = plan([h({ kv: { handoff_reassigned: 'true' }, issue: { assigneeAgentId: 'a-cli' } })])[0];
  assert.equal(bounced.kind, 'handoff_rewake');
  // Fallback would be the sender itself: nudge, not reassign.
  const toSender = plan([h({ kv: { handoff_from: 'codex' }, issue: { assigneeAgentId: 'a-cli' } })])[0];
  assert.equal(toSender.kind, 'handoff_rewake');
});

test('round 4: requires=pc alone gates every resume on PC health, even with a dependency-only blocker text', () => {
  const blocked = issue({ status: 'blocked', blockedByIssueIds: ['d1'], kvLabels: { requires: 'pc' },
    unblockDescriptor: { owner: { agentId: 'a-codex' }, action: 'finish JOSA-2' } });
  const down = plan([blocked], { pcHealth: { ok: false, checkedAt: ago(0.05) } });
  assert.ok(!down.some((a) => a.patch?.status === 'todo'), 'no resume while the PC route is down');
  const none = plan([blocked], { pcHealth: null });
  assert.ok(none.every((a) => a.patch?.status !== 'todo' || a.reportOnly));
  const [ok] = plan([blocked]);
  assert.equal(ok.kind, 'pc_resume');
  assert.deepEqual(ok.verify.depsClosed, ['d1']);
});

test('round 4: a dry run lists the reason for each report-only action', async () => {
  const [action] = plan([pcBlock()], { pcHealth: null });
  const { calls, call } = fakeApi({});
  const r = await applyFreshness({ actions: [action], call, nowMs: NOW, state: {}, dryRun: true });
  assert.equal(calls.length, 0);
  assert.deepEqual(r.skipped, ['JOSA-1:pc_resume:no_pc_health_check']);
});

test('round 4: trackers and future revisit= backlog are exempt from backlog escalation', () => {
  assert.equal(backlogExempt(issue({ status: 'backlog', kvLabels: { kind: 'tracker' } }), NOW), true);
  assert.equal(backlogExempt(issue({ status: 'backlog', kvLabels: { revisit: '2027-01-15' } }), NOW), true);
  assert.equal(backlogExempt(issue({ status: 'backlog', kvLabels: { revisit: '2026-12-01' } }), NOW), false);
  assert.equal(backlogExempt(issue({ status: 'backlog' }), NOW), false);
});
test('resume rejects unknown, malformed and unresolved dependency evidence', () => {
  for (const shape of [{}, { blockedBy: null }, { blockedBy: [{}] }, { blockedByIssueIds: [''] },
    { blockedBy: [{ id: 'd1', status: 'blocked' }], blockedByIssueIds: [] },
    { blockerAttention: { unresolvedBlockerCount: 2 } },
    { blockedBy: [], blockerAttention: { unresolvedBlockerCount: 1 } }]) {
    assert.deepEqual(plan([pcRow(shape)]), [], JSON.stringify(shape));
  }
});

test('detail relations are checked even outside the open list', () => {
  const [a] = plan([pcRow({ blockedBy: [{ id: 'd1', status: 'done' }] })]);
  assert.deepEqual(a.verify.depsClosed, ['d1']);
});

test('list summary cannot authorise a resume without fresh explicit dependency evidence', async () => {
  const summary = { blockerAttention: { unresolvedBlockerCount: 0 } };
  const actions = plan([pcRow(summary)]);
  assert.equal(actions[0].kind, 'pc_resume');
  for (const [shape, writes] of [[summary, 0], [{ blockedBy: [{ id: 'd1', status: 'blocked' }] }, 0],
    [{ blockedBy: [] }, 1]]) {
    const api = fakeApi({ i1: pcRow(shape) });
    await applyFreshness({ actions, call: api.call, state: {}, nowMs: NOW, dryRun: false,
      replan: fresh => plan([fresh])[0] });
    assert.equal(api.calls.filter(([method]) => method === 'PATCH').length, writes);
  }
});

test('replanning cannot discard list dependencies or accept a different closed issue', async () => {
  const actions = plan([pcRow({ blockedByIssueIds: ['d1'] })]);
  for (const dep of [{ id: 'd1', status: 'blocked' }, { id: 'other', status: 'done' }]) {
    const api = fakeApi({ i1: pcRow({ blockedBy: [] }), d1: dep });
    await applyFreshness({ actions, call: api.call, state: {}, nowMs: NOW, dryRun: false,
      replan: fresh => plan([fresh])[0] });
    assert.ok(!api.calls.some(([method]) => method === 'PATCH'));
  }
});

test('with the review router on, freshness never adds a review stage; human-only issue policy is respected', () => {
  const routed = (issues) => planFreshness({ issues, agents: AGENTS, nowMs: NOW, state: {}, pcHealth: PC_OK, reviewRouter: 'on' });
  assert.deepEqual(routed([issue({ status: 'in_review', executionPolicy: null, description: 'https://github.com/example/repo/pull/2' })]), []);
  assert.deepEqual(routed([issue({ status: 'in_review', executionPolicy: null, kvLabels: { reviewer: 'claude-cli' } })]), []);
  const blocked = issue({ status: 'blocked', assigneeAgentId: 'a-local', executionPolicy: null,
    description: 'PR: https://github.com/example/repo/pull/1',
    unblockDescriptor: { owner: { agentId: 'a-local' }, action: 'Needs a reviewer: assign one or give a review path before resuming.' } });
  // Without a PR link or reviewer label the router cannot see it, so the old stage-adding path still runs.
  const [old] = routed([{ ...blocked, description: '' }]);
  assert.equal(old.kind, 'review_path');
  assert.ok(old.patch.executionPolicy?.stages?.some((st) => st.type === 'review'));
  const [a] = routed([blocked]);
  assert.equal(a.kind, 'review_path');
  assert.equal(a.patch.status, 'in_review');
  assert.equal(a.patch.executionPolicy, undefined);
  const [rep] = planFreshness({ issues: [blocked], agents: AGENTS, nowMs: NOW, state: {}, pcHealth: PC_OK, reviewRouter: 'report' });
  assert.equal(rep.reportOnly, 'review_router_report');
  assert.deepEqual(rep.patch, {});
  const [stop] = planFreshness({ issues: [blocked], agents: AGENTS, nowMs: NOW, state: {}, pcHealth: PC_OK, reviewRouter: 'on', estopActive: true });
  assert.equal(stop.reportOnly, 'estop_active');
  assert.deepEqual(stop.patch, {});
  assert.deepEqual(routed([{ ...blocked, kvLabels: { needs: 'josh' } }]), []);
  assert.deepEqual(routed([{ ...blocked, visibility: 'private' }]), []);
  // Report mode holds the legacy stage-adding path as well (no PR link, no reviewer label).
  const [legacy] = planFreshness({ issues: [{ ...blocked, description: '' }], agents: AGENTS, nowMs: NOW, state: {}, pcHealth: PC_OK, reviewRouter: 'report' });
  assert.equal(legacy.reportOnly, 'review_router_report');
  assert.deepEqual(legacy.patch, {});
  assert.deepEqual(plan([issue({ status: 'in_review', executionPolicy: null, reviewPolicy: 'human_only' })]), []);
});

test('the hub can say the PC is off, and any doubt says nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-pc-')); const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, 'synthetic\n');
  const at = new Date(NOW).toISOString();
  const ask = (body, status = 200, file = tokenFile) => readHubPcOff({ tokenFile: file, now: () => NOW,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://edge.joshsimpson.me/api/health'); assert.equal(init.redirect, 'manual');
      if (body instanceof Error) throw body;
      return new Response(JSON.stringify(body), { status });
    } });
  assert.deepEqual(await ask({ pcOff: true, pc: { status: 'down' }, generatedAt: at }), { ok: false, checkedAt: at });
  for (const [body, status, file] of [[{ pcOff: false, generatedAt: at }], [{ generatedAt: at }], [{ pcOff: true, pc: { status: 'down' }, generatedAt: ago(1) }],
    [{ pcOff: true, pc: { status: 'stale' }, generatedAt: at }], [{ pcOff: true, generatedAt: at }],
    [{ pcOff: true }], [{ pcOff: true, pc: { status: 'down' }, generatedAt: at }, 403], [new Error('network')], [{ pcOff: true, pc: { status: 'down' }, generatedAt: at }, 200, join(dir, 'missing')], [null]]) {
    assert.equal(await ask(body, status, file), null);
  }
  rmSync(dir, { recursive: true });
});

test('an emergency stop set after planning stops a resume that rests only on the worker poll', async () => {
  const i = pcBlock();
  const poll = { pcHealth: null, state: { pcLife: { lastPollAt: NOW - 60_000 } } };
  const actions = plan([i], poll);
  for (const on of [true, false]) {
    const api = fakeApi({ [i.id]: { ...i } });
    const r = await applyFreshness({ actions, call: api.call, nowMs: NOW, state: {}, dryRun: false, replan: (x) => plan([x], poll)[0], estopNow: () => on });
    assert.equal(r.applied.length, on ? 0 : 1);
    assert.equal(api.calls.some(([m]) => m === 'PATCH'), !on);
    if (on) assert.match(r.skipped[0], /estop_active/);
  }
});
