import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HANDOFF_NOTE_MAX, autoHandoffNote, buildHandoffNote, checkHandoff, handoffBySkillEnabled, handoffNoteMode,
  isoWeekLabel, loungeEnabled, loungeTitle, nextMilestoneMs, onPlan, pickAgentBySkill, planHoldEnabled,
  planLounge, requiredSkills, LOUNGE_DESCRIPTION, validateHandoffNote,
  evaluateRepair, inNightWindow, isNightTask, nightShiftEnabled, nightShiftGate, nightWindow, planSelfAssign, recordRepair,
  repairSelfcheckEnabled, selfAssignEnabled, selfAssignExclusion, selfAssignMax, unprovenRepairComment,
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

// ---- F106 night shift / F91 self-assign / F111 self-check ----
const perth = (hhmm) => Date.parse(`2026-12-15T${hhmm}:00+08:00`);

test('sweeper autonomy switches default off', () => {
  assert.equal(nightShiftEnabled({}, {}), false);
  assert.equal(selfAssignEnabled({}, {}), false);
  assert.equal(repairSelfcheckEnabled({}, {}), false);
  assert.equal(selfAssignEnabled({}, { PAPERCLIP_SELF_ASSIGN: 'on' }), true);
  assert.equal(repairSelfcheckEnabled({}, { PAPERCLIP_REPAIR_SELFCHECK: 'on' }), true);
  assert.equal(nightShiftEnabled({}, { PAPERCLIP_NIGHT_SHIFT: 'on' }), true);
  assert.equal(selfAssignMax({}, {}), 3);
  assert.equal(selfAssignMax({}, { PAPERCLIP_SELF_ASSIGN_MAX: '5' }), 5);
  assert.equal(selfAssignMax({}, { PAPERCLIP_SELF_ASSIGN_MAX: 'nope' }), 3);
});

test('inNightWindow is Perth +08:00, wraps midnight, start inclusive and end exclusive', () => {
  assert.equal(inNightWindow(perth('21:59')), false);
  assert.equal(inNightWindow(perth('22:00')), true);
  assert.equal(inNightWindow(perth('23:59')), true);
  assert.equal(inNightWindow(perth('00:00')), true);
  assert.equal(inNightWindow(perth('05:59')), true);
  assert.equal(inNightWindow(perth('06:00')), false);
  assert.equal(inNightWindow(perth('12:00')), false);
  // UTC 14:00 is 22:00 Perth, in January as well (no daylight saving).
  assert.equal(inNightWindow(Date.parse('2027-01-15T14:00:00Z')), true);
  assert.equal(inNightWindow(Date.parse('2027-07-15T13:59:00Z')), false);
  assert.equal(inNightWindow(NaN), false);
});

test('nightWindow reads HH:MM env and falls back to 22:00-06:00; same-day windows work', () => {
  assert.deepEqual(nightWindow({}, {}), { startMin: 1320, endMin: 360 });
  assert.deepEqual(nightWindow({}, { PAPERCLIP_NIGHT_START: '23:30', PAPERCLIP_NIGHT_END: '05:00' }), { startMin: 1410, endMin: 300 });
  assert.deepEqual(nightWindow({}, { PAPERCLIP_NIGHT_START: 'x', PAPERCLIP_NIGHT_END: '05:00' }), { startMin: 1320, endMin: 360 });
  assert.deepEqual(nightWindow({}, { PAPERCLIP_NIGHT_START: '07:00', PAPERCLIP_NIGHT_END: '07:00' }), { startMin: 1320, endMin: 360 });
  const day = nightWindow({}, { PAPERCLIP_NIGHT_START: '01:00', PAPERCLIP_NIGHT_END: '03:00' });
  assert.equal(inNightWindow(perth('02:00'), day), true);
  assert.equal(inNightWindow(perth('23:00'), day), false);
});

test('nightShiftGate holds night work outside the window, prioritises inside, never holds urgent or other work', () => {
  const heavy = { labels: ['heavy'] };
  assert.deepEqual(nightShiftGate(heavy, perth('14:00')), { night: true, hold: true, priority: false });
  assert.deepEqual(nightShiftGate(heavy, perth('23:00')), { night: true, hold: false, priority: true });
  assert.equal(isNightTask({ labels: [{ name: 'Night' }] }), true);
  assert.equal(isNightTask({ labels: ['non-urgent'] }), true);
  assert.equal(isNightTask({ labels: ['heavy'], priority: 'urgent' }), false);
  assert.deepEqual(nightShiftGate({ labels: ['skill:x'] }, perth('14:00')), { night: false, hold: false, priority: false });
});

test('selfAssignExclusion skips no project, held, waiting-on-owner and clinical lane', () => {
  const ok = { projectId: 'p', labels: [] };
  assert.equal(selfAssignExclusion(ok), null);
  assert.equal(selfAssignExclusion({ labels: [] }), 'no_project');
  assert.equal(selfAssignExclusion({ ...ok, projectId: '  ' }), 'no_project');
  assert.equal(selfAssignExclusion({ ...ok, labels: ['hold'] }), 'held');
  assert.equal(selfAssignExclusion({ ...ok, labels: [{ name: 'Waiting-On-Owner' }] }), 'waiting_on_owner');
  assert.equal(selfAssignExclusion({ ...ok, kvLabels: { needs: 'josh' } }), 'waiting_on_owner');
  assert.equal(selfAssignExclusion({ ...ok, labels: ['clinical'] }), 'clinical_lane');
  assert.equal(selfAssignExclusion({ ...ok, kvLabels: { lane: 'clinical' } }), 'clinical_lane');
});

const SA_AGENTS = [
  { id: 'a-codex', name: 'codex', status: 'idle' },
  { id: 'a-cli', name: 'claude-cli', status: 'idle' },
  { id: 'a-local', name: 'hermes-local', status: 'idle' },
  { id: 'a-cloud', name: 'hermes-cloud', status: 'idle' },
];
const saIssue = (n, extra = {}) => ({ id: `i${n}`, identifier: `JOSA-${n}`, status: 'todo', projectId: 'p', labels: ['skill:node-tests'],
  assigneeAgentId: null, assigneeUserId: null, createdAt: `2026-12-1${n}T00:00:00Z`, ...extra });

test('planSelfAssign matches skills, only idle agents under their limit, caps per sweep, logs the F105 reason line', () => {
  const issues = [saIssue(1), saIssue(2), saIssue(3), saIssue(4), saIssue(5, { labels: [] })];
  const r = planSelfAssign({ issues, agents: SA_AGENTS, nowMs: perth('12:00') });
  // Only codex, claude-cli and hermes-local have node-tests? hermes-local does not: pc-ops/devops/scheduling.
  assert.deepEqual(r.picks.map((p) => p.agent.name).sort(), ['claude-cli', 'codex']);
  assert.match(r.picks[0].reason, /^self-assign chose \w[\w-]*: has node-tests$/);
  assert.ok(r.skipped.some((s) => s.reason === 'no_idle_agent_with_skills'));
  const capped = planSelfAssign({ issues, agents: SA_AGENTS, max: 1, nowMs: perth('12:00') });
  assert.equal(capped.picks.length, 1);
  assert.ok(capped.skipped.some((s) => s.reason === 'sweep_cap_reached'));
  const busy = planSelfAssign({ issues: [saIssue(1)], agents: SA_AGENTS, activeByAgent: new Map([['a-codex', 1], ['a-cli', 1]]) });
  assert.equal(busy.picks.length, 0);
  const notIdle = planSelfAssign({ issues: [saIssue(1)], agents: SA_AGENTS.map((a) => ({ ...a, status: 'running' })) });
  assert.equal(notIdle.picks.length, 0);
  assert.equal(planSelfAssign({ issues: [saIssue(1, { assigneeAgentId: 'x' })], agents: SA_AGENTS }).picks.length, 0);
});

test('planSelfAssign skips excluded tasks and reports why', () => {
  const issues = [saIssue(1, { projectId: null }), saIssue(2, { labels: ['skill:node-tests', 'hold'] }), saIssue(3, { labels: ['skill:node-tests', 'waiting-on-owner'] }),
    saIssue(4, { labels: ['skill:node-tests', 'clinical'] })];
  const r = planSelfAssign({ issues, agents: SA_AGENTS });
  assert.equal(r.picks.length, 0);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['no_project', 'held', 'waiting_on_owner', 'clinical_lane']);
});

test('planSelfAssign avoids PC agents when the PC is at its cap of 4 or down, preferring cloud agents', () => {
  const ag = [{ id: 'a-local', name: 'hermes-local', status: 'idle', capabilities: ['research'] }, { id: 'a-cloud', name: 'hermes-cloud', status: 'idle', capabilities: ['research'] }];
  const issue = saIssue(1, { labels: ['skill:research'] });
  const pcFree = planSelfAssign({ issues: [issue], agents: [ag[0]], activeByAgent: new Map([['a-local', 0]]) });
  assert.equal(pcFree.picks[0].agent.name, 'hermes-local'); // PC under its cap: still usable
  const atCap = planSelfAssign({ issues: [issue], agents: [...ag, { id: 'pc2', name: 'openclaw-local', status: 'running', capabilities: [] }],
    activeByAgent: new Map([['pc2', 4]]) });
  assert.equal(atCap.pcOverloaded, true);
  assert.equal(atCap.picks[0].agent.name, 'hermes-cloud');
  const down = planSelfAssign({ issues: [issue], agents: ag, pcUnavailable: true });
  assert.equal(down.picks[0].agent.name, 'hermes-cloud');
});

test('planSelfAssign with night shift holds heavy work by day and puts it first by night', () => {
  const heavy = saIssue(2, { labels: ['skill:node-tests', 'heavy'] });
  const normal = saIssue(1);
  const day = planSelfAssign({ issues: [normal, heavy], agents: SA_AGENTS, nowMs: perth('14:00'), nightShift: { window: nightWindow({}, {}) } });
  assert.deepEqual(day.picks.map((p) => p.issue.identifier), ['JOSA-1']);
  assert.ok(day.skipped.some((s) => s.identifier === 'JOSA-2' && s.reason === 'night_shift_hold'));
  const night = planSelfAssign({ issues: [normal, heavy], agents: SA_AGENTS, max: 1, nowMs: perth('23:00'), nightShift: { window: nightWindow({}, {}) } });
  assert.deepEqual(night.picks.map((p) => p.issue.identifier), ['JOSA-2']);
});

test('evaluateRepair proves on a started run, a held lease or progress; unproven only after the grace; same lock back is unproven', () => {
  const t0 = Date.parse('2026-12-15T00:00:00Z');
  const entry = { kind: 'reassign', issueId: 'i1', at: t0, status: 'todo', assigneeAgentId: 'a-codex', lockRunId: null };
  const issue = { id: 'i1', status: 'todo', assigneeAgentId: 'a-codex' };
  const grace = 30 * 60_000;
  assert.equal(evaluateRepair(entry, { issue: null, nowMs: t0 + 1, graceMs: grace }).outcome, 'proven');
  assert.deepEqual(evaluateRepair(entry, { issue, nowMs: t0 + 60_000, graceMs: grace, liveRunsByIssue: new Map([['i1', [{ startedAt: new Date(t0 + 30_000).toISOString() }]]]) }),
    { outcome: 'proven', evidence: 'run_started' });
  assert.equal(evaluateRepair(entry, { issue, nowMs: t0 + 60_000, graceMs: grace, leasedIds: new Set(['i1']) }).evidence, 'lease_held');
  assert.equal(evaluateRepair(entry, { issue: { ...issue, status: 'in_progress' }, nowMs: t0 + 60_000, graceMs: grace }).evidence, 'status_progressed');
  assert.equal(evaluateRepair(entry, { issue, nowMs: t0 + 60_000, graceMs: grace }).outcome, 'pending');
  assert.deepEqual(evaluateRepair(entry, { issue, nowMs: t0 + grace, graceMs: grace }), { outcome: 'unproven', evidence: 'no_progress' });
  // A run that started before the repair is not proof.
  assert.equal(evaluateRepair(entry, { issue, nowMs: t0 + grace, graceMs: grace, liveRunsByIssue: new Map([['i1', [{ startedAt: new Date(t0 - 1000).toISOString() }]]]) }).outcome, 'unproven');
  const lock = { ...entry, kind: 'lock_release', lockRunId: 'run-old' };
  assert.equal(evaluateRepair(lock, { issue: { ...issue, executionRunId: 'run-old' }, nowMs: t0 + grace, graceMs: grace }).evidence, 'same_lock_back');
  assert.equal(evaluateRepair(lock, { issue: { ...issue, executionRunId: 'run-old' }, nowMs: t0 + 1000, graceMs: grace }).outcome, 'pending');
});

test('evaluateRepair counts a terminal (failed/completed) run that started after the repair as proof', () => {
  const t0 = Date.parse('2026-12-15T00:00:00Z');
  const entry = { kind: 'reassign', issueId: 'i1', at: t0, status: 'todo', assigneeAgentId: 'a-codex', lockRunId: null };
  const issue = { id: 'i1', status: 'todo', assigneeAgentId: 'a-codex' };
  const grace = 30 * 60_000;
  for (const status of ['failed', 'completed']) {
    const allRunsByIssue = new Map([['i1', [{ status, startedAt: new Date(t0 + 60_000).toISOString() }]]]);
    assert.deepEqual(evaluateRepair(entry, { issue, nowMs: t0 + grace, graceMs: grace, allRunsByIssue }), { outcome: 'proven', evidence: 'run_started' });
  }
  const before = new Map([['i1', [{ status: 'failed', startedAt: new Date(t0 - 1000).toISOString() }]]]);
  assert.equal(evaluateRepair(entry, { issue, nowMs: t0 + grace, graceMs: grace, allRunsByIssue: before }).outcome, 'unproven');
});

test('planSelfAssign enforces the shared PC job cap using all PC agents, including ones outside the assignment pool', () => {
  const all = [...SA_AGENTS, { id: 'a-open', name: 'openclaw-local', status: 'running' }];
  const activeByAgent = new Map([['a-open', 4]]);
  const issue = saIssue(1, { labels: ['skill:pc-ops'] });
  const pool = SA_AGENTS.filter((a) => a.name === 'hermes-local');
  const without = planSelfAssign({ issues: [issue], agents: pool, activeByAgent, nowMs: perth('12:00') });
  assert.equal(without.pcOverloaded, false); // pool alone cannot see openclaw-local's jobs
  const withAll = planSelfAssign({ issues: [issue], agents: pool, allAgents: all, activeByAgent, nowMs: perth('12:00') });
  assert.equal(withAll.pcOverloaded, true);
  assert.equal(withAll.picks.length, 0);
});

test('recordRepair stores one entry per issue and kind; unprovenRepairComment is short and PHI-redacted', () => {
  const state = {};
  assert.equal(recordRepair(state, { kind: 'reassign', issueId: 'i1', identifier: 'JOSA-1', nowMs: 5 }), 'i1:reassign');
  recordRepair(state, { kind: 'reassign', issueId: 'i1', identifier: 'JOSA-1', nowMs: 9 });
  assert.equal(Object.keys(state.repairChecks).length, 1);
  assert.equal(state.repairChecks['i1:reassign'].at, 9);
  assert.equal(recordRepair(state, { kind: '', issueId: 'i1', nowMs: 1 }), null);
  const c = unprovenRepairComment({ kind: 'lock_release' }, 'no_progress');
  assert.match(c, /lock release repair .* unproven/);
  assert.ok(c.length <= 400);
});

test('PAPERCLIP_WORKING_AGENTS: self-assign gives nothing to a sleeping agent and tries cloud seats first', () => {
  const nowMs = Date.parse('2026-12-22T02:00:00Z');
  const one = (name, minutes = 1) => ({ id: name, name, status: 'idle', capabilities: ['research'], lastHeartbeatAt: new Date(nowMs - minutes * 60_000).toISOString() });
  const issue = (extra = {}) => ({ id: 'i', projectId: 'p', status: 'todo', labels: ['skill:research'], ...extra });
  const pick = (agents, workingMode, extra, more = {}) => planSelfAssign({ issues: [issue(extra)], agents, nowMs, workingMode, ...more });
  const who = (...args) => pick(...args).picks[0]?.agent.id ?? null;
  const asleep = [one('hermes-cloud', 7 * 60)];
  assert.equal(who(asleep, 'on'), null);
  assert.equal(who(asleep, 'off'), 'hermes-cloud');
  assert.deepEqual(pick(asleep, 'report').notWorking, [{ identifier: 'i', agentId: 'hermes-cloud' }]);
  assert.equal('notWorking' in pick(asleep, 'off'), false);
  const both = [one('claude-cli'), one('hermes-local'), one('hermes-cloud')];
  assert.equal(who(both, 'off'), 'claude-cli');
  assert.equal(who(both, 'on'), 'hermes-cloud');
  assert.equal(who(both, 'on', { kvLabels: { requires: 'pc' } }), 'claude-cli');
  assert.equal(who([one('claude-cli')], 'on'), null); // no sign that the PC is up
  assert.equal(who([one('claude-cli')], 'on', {}, { pcState: 'healthy' }), 'claude-cli');
  assert.equal(who([one('openclaw-cloud')], 'on'), null);
  assert.equal(who([one('openclaw-cloud')], 'on', { kvLabels: { size: 'small' } }), 'openclaw-cloud');
  assert.deepEqual(pick(both, 'off', {}, { exclude: () => 'paid_paused' }).skipped, [{ identifier: 'i', reason: 'paid_paused' }]);
});

test('a skill set as a kvLabel counts, alone or with others, and an empty one adds nothing', () => {
  assert.deepEqual(requiredSkills({ kvLabels: { skill: 'research, Code-Review' } }), ['research', 'code-review']);
  assert.deepEqual(requiredSkills({ kvLabels: { skill: '' } }), []);
  assert.deepEqual(requiredSkills({ kvLabels: {} }), []);
  const issue = { id: 'i', status: 'todo', projectId: 'p', kvLabels: { skill: 'research' } };
  const agents = [{ id: 'h', name: 'hermes-cloud', status: 'idle' }];
  assert.equal(planSelfAssign({ issues: [issue], agents, workingMode: 'off' }).picks[0].agent.id, 'h');
  assert.equal(planSelfAssign({ issues: [{ ...issue, kvLabels: { skill: 'research', lane: 'clinical' } }], agents, workingMode: 'off' }).picks.length, 0);
});

test('night=ok as a kvLabel waits for the night window; night=no and urgent work do not', () => {
  const noon = Date.parse('2027-01-02T04:00:00Z'), night = Date.parse('2027-01-02T15:00:00Z'); // 12:00 and 23:00 Perth
  assert.equal(nightShiftGate({ kvLabels: { night: 'ok' } }, noon).hold, true);
  assert.equal(nightShiftGate({ kvLabels: { night: 'ok' } }, night).priority, true);
  assert.equal(nightShiftGate({ kvLabels: { night: 'no' } }, noon).hold, false);
  assert.equal(nightShiftGate({ priority: 'urgent', kvLabels: { night: 'ok' } }, noon).hold, false);
});
