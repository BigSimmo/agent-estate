import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HANDOFF_NOTE_MAX, autoHandoffNote, buildHandoffNote, checkHandoff, handoffBySkillEnabled, handoffNoteMode,
  isoWeekLabel, loungeEnabled, loungeTitle, nextMilestoneMs, onPlan, pickAgentBySkill, planHoldEnabled,
  planLounge, requiredSkills, LOUNGE_DESCRIPTION, validateHandoffNote,
} from './paperclip-discipline.mjs';
import { classifyStaleIssue } from './paperclip-sweeper.mjs';

test('switches default off', () => {
  assert.equal(handoffNoteMode({}, {}), 'off');
  assert.equal(handoffBySkillEnabled({}, {}), false);
  assert.equal(planHoldEnabled({}, {}), false);
  assert.equal(loungeEnabled({}, {}), false);
  assert.equal(handoffNoteMode({}, { PAPERCLIP_HANDOFF_NOTE: 'require' }), 'require');
  assert.equal(loungeEnabled({}, { PAPERCLIP_AGENT_LOUNGE: '1' }), true);
});

test('buildHandoffNote is within 600 chars and validates', () => {
  const n = buildHandoffNote({ done: 'x'.repeat(2000), left: 'y', evidence: 'z' });
  assert.ok(n.length <= HANDOFF_NOTE_MAX);
  assert.equal(validateHandoffNote(n).ok, true);
});

test('validateHandoffNote rejects missing, long and incomplete notes', () => {
  assert.deepEqual(validateHandoffNote('').reasons, ['missing']);
  assert.ok(validateHandoffNote('Done: a\nLeft: b').reasons.includes('no_evidence'));
  assert.ok(validateHandoffNote(`Done: a\nLeft: b\nEvidence: c ${'x'.repeat(600)}`).reasons.includes('too_long'));
});

test('checkHandoff: off allows, flag allows with flag, require refuses', () => {
  assert.deepEqual(checkHandoff('off', ''), { allow: true, flag: false, reasons: [] });
  assert.equal(checkHandoff('flag', '').allow, true);
  assert.equal(checkHandoff('flag', '').flag, true);
  assert.equal(checkHandoff('require', '').allow, false);
  assert.equal(checkHandoff('require', autoHandoffNote({ identifier: 'JOSA-1', reason: 'owner_cannot_run', oldOwnerName: 'a', newOwnerName: 'b' })).allow, true);
});

test('requiredSkills reads labels and metadata', () => {
  assert.deepEqual(requiredSkills({ labels: ['skill:repo-write', { name: 'skill:Node-Tests' }, 'x'], metadata: { skills: ['repo-write'] } }).sort(), ['node-tests', 'repo-write']);
  assert.deepEqual(requiredSkills({}), []);
});

test('pickAgentBySkill picks a capable agent and logs the reason', () => {
  const agents = [
    { id: 'a', name: 'hermes-cloud', status: 'idle' },
    { id: 'b', name: 'codex', status: 'idle' },
    { id: 'c', name: 'claude-cli', status: 'running' },
  ];
  const pick = pickAgentBySkill({ assigneeAgentId: 'z', labels: ['skill:repo-write', 'skill:node-tests'] }, agents);
  assert.equal(pick.agent.id, 'b');
  assert.equal(pick.reason, 'chose codex: has repo-write + node-tests');
  assert.equal(pickAgentBySkill({ labels: ['skill:nonexistent'] }, agents), null);
  assert.equal(pickAgentBySkill({}, agents), null);
  assert.equal(pickAgentBySkill({ labels: ['skill:repo-write'] }, [{ id: 'b', name: 'codex', capabilities: ['x'] }]), null);
  assert.equal(pickAgentBySkill({ assigneeAgentId: 'b', labels: ['skill:repo-write'] }, agents.filter((a) => a.id === 'b')), null);
});

test('plan milestone parsing and onPlan', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  const issue = { description: 'Plan: x\nMilestones:\n- M1 2026-12-22: a\nNext milestone: 2026-12-22' };
  assert.ok(nextMilestoneMs(issue) > now);
  assert.equal(onPlan(issue, now), true);
  assert.equal(onPlan(issue, Date.parse('2026-12-23T00:00:00Z')), false);
  assert.equal(onPlan({ description: 'Next milestone: 2026-12-22' }, now), false);
  assert.equal(onPlan({ metadata: { plan: { nextMilestoneAt: '2026-12-22T00:00:00Z' } } }, now), true);
  assert.equal(onPlan({}, now), false);
});

test('sweeper does not nag a task on plan only when the switch is on', () => {
  const nowMs = Date.parse('2026-12-20T00:00:00Z');
  const agents = new Map([['a', { id: 'a', name: 'codex', status: 'idle' }]]);
  const issue = { id: 'i', status: 'in_progress', assigneeAgentId: 'a', updatedAt: '2026-12-17T00:00:00Z',
    description: 'Milestones:\n- M1\nNext milestone: 2026-12-25' };
  const off = classifyStaleIssue(issue, agents, nowMs, { rewakes: {} }, new Map(), {});
  assert.notEqual(off.action, null);
  const on = classifyStaleIssue(issue, agents, nowMs, { rewakes: {} }, new Map(), { planHoldEnabled: true });
  assert.equal(on.action, null);
});

test('ISO week label and lounge title', () => {
  assert.equal(isoWeekLabel(Date.parse('2026-12-20T05:00:00Z')), '2026-W51');
  assert.equal(isoWeekLabel(Date.parse('2026-12-31T00:00:00Z')), '2026-W53');
  assert.equal(isoWeekLabel(Date.parse('2027-01-01T00:00:00Z')), '2026-W53');
  assert.equal(loungeTitle(Date.parse('2026-12-21T00:00:00Z')), 'Agent lounge 2026-W52');
});

test('planLounge creates once and closes older weeks (idempotent)', () => {
  const nowMs = Date.parse('2026-12-21T01:00:00Z'); // Monday W52
  const issues = [
    { id: '1', projectId: 'p', title: 'Agent lounge 2026-W51', status: 'todo', description: LOUNGE_DESCRIPTION },
    { id: '2', projectId: 'other', title: 'Agent lounge 2026-W49', status: 'todo', description: LOUNGE_DESCRIPTION },
  ];
  const first = planLounge({ issues, projectId: 'p', nowMs });
  assert.equal(first.create, 'Agent lounge 2026-W52');
  assert.deepEqual(first.close.map((i) => i.id), ['1']);
  const after = [{ id: '3', projectId: 'p', title: 'Agent lounge 2026-W52', status: 'todo', description: LOUNGE_DESCRIPTION }];
  assert.deepEqual(planLounge({ issues: after, projectId: 'p', nowMs }), { create: null, close: [] });
});

test('onPlan caps far-future milestones at 14 days and expires stale plans', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const plan = (date, updatedAt) => ({ updatedAt, description: `Milestones:\n- M1\nNext milestone: ${date}` });
  assert.ok(nextMilestoneMs(plan('2099-01-01'), now) <= now + 14 * 86400_000);
  assert.equal(onPlan(plan('2026-12-10', '2026-11-30T00:00:00Z'), now), true);
  assert.equal(onPlan(plan('2099-01-01', '2026-11-30T00:00:00Z'), now), true);
  assert.equal(onPlan(plan('2099-01-01', '2026-11-10T00:00:00Z'), now), false); // not updated in 14 days
  assert.equal(onPlan(plan('2026-12-10', '2026-11-10T00:00:00Z'), now), false);
});

test('planLounge only cancels real lounge tasks (prefix + marker)', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  const base = { projectId: 'p', status: 'todo' };
  const real = { ...base, id: 'a', title: 'Agent lounge 2026-W01', description: LOUNGE_DESCRIPTION };
  const lookalike = { ...base, id: 'b', title: 'Agent lounge planning doc', description: 'real work' };
  const plan = planLounge({ issues: [real, lookalike], projectId: 'p', nowMs: now });
  assert.deepEqual(plan.close.map((i) => i.id), ['a']);
  assert.ok(LOUNGE_DESCRIPTION.includes('<!-- agent-lounge -->'));
});

test('checkHandoff: auto-generated notes are flagged (flag) and refused (require)', () => {
  const auto = autoHandoffNote({ identifier: 'J-1', reason: 'stuck', oldOwnerName: 'a', newOwnerName: 'b' });
  assert.deepEqual(checkHandoff('flag', auto, { provided: false }), { allow: true, flag: true, reasons: ['auto_generated'] });
  assert.equal(checkHandoff('require', auto, { provided: false }).allow, false);
  assert.equal(checkHandoff('require', auto, { provided: true }).allow, true);
  assert.equal(checkHandoff('off', '', { provided: false }).flag, false);
});
