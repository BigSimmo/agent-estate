import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { cancelOldClaim, chooseFallback, CLOUD_SEATS, moveHold, movedLabels, movesSoFar, PC_SEATS, pcOnlyJob, readOnlyJob, recoverDecision, stayPut } from './paperclip-fallback-chooser.mjs';

// Synthetic data only.
const NOW = Date.parse('2026-12-22T02:00:00Z');
const iso = (h) => new Date(NOW - h * 3600_000).toISOString();
const agent = (name, extra = {}) => ({ id: `id-${name}`, name, status: 'idle', lastHeartbeatAt: iso(0.1), ...extra });
const task = (extra = {}) => ({ id: 'i1', title: 'List the open links', description: '', status: 'todo', assigneeAgentId: 'id-codex', updatedAt: iso(3), kvLabels: {}, ...extra });
const names = ['codex', 'claude-cli', 'hermes-local', 'hermes-cloud', 'openclaw-cloud'];
const order = ['claude-cli', 'hermes-local', 'hermes-cloud']; // stands in for the sweeper's own order, PC first
const select = (pool) => ({ agent: [...pool.values()].filter((a) => a.id !== 'id-codex' && order.includes(a.name)).sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name))[0] });
const choose = (issue = {}, over = {}, args = {}) => chooseFallback({ issue: task(issue), nowMs: NOW, pcState: 'healthy', select,
  agentsById: new Map(names.map((n) => [`id-${n}`, agent(n, over[n])])), ...args })?.agent.name ?? null;

test('seat lists match the lease service', () => {
  const source = fs.readFileSync(new URL('./paperclip-lease-sidecar.mjs', import.meta.url), 'utf8');
  const list = (name) => [...new RegExp(`${name} = new Set\\(\\[([^\\]]*)\\]`).exec(source)[1].matchAll(/'([\w-]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...PC_SEATS].sort(), [...list('DEFAULT_PC_AGENTS'), 'claude-desktop'].sort());
  assert.deepEqual([...CLOUD_SEATS].sort(), list('CLOUD_RUN_AGENTS').sort());
});

test('cloud first when the PC is down or the seat is unclaimed; only healthy, reachable agents', () => {
  assert.equal(choose(), 'claude-cli');
  assert.equal(choose({}, {}, { pcState: 'down' }), 'hermes-cloud');
  assert.equal(choose({}, {}, { seatUnclaimed: true }), 'hermes-cloud');
  for (const bad of [{ status: 'error' }, { lastHeartbeatAt: iso(7) }, { lastHeartbeatAt: null }]) {
    assert.equal(choose({}, { 'hermes-cloud': bad }, { pcState: 'down' }), null);
    assert.equal(choose({}, { 'hermes-cloud': bad }, { seatUnclaimed: true }), 'claude-cli');
  }
  assert.equal(choose({}, {}, { pcState: 'down', outOfUsage: (a) => a.name === 'hermes-cloud' }), null);
});

test('PC-only work never goes to a cloud agent', () => {
  for (const mark of [{ kvLabels: { requires: 'pc' } }, { description: 'Read C:\\Temp\\x.txt' }, { title: "Check Josh's PC" }, { description: 'run tidy.ps1' }]) {
    assert.equal(pcOnlyJob(task(mark)), true);
    assert.equal(choose(mark, {}, { pcState: 'down' }), null);
    assert.equal(choose(mark, {}, { seatUnclaimed: true }), 'claude-cli');
  }
  assert.equal(pcOnlyJob(task({ description: 'Read https://example.test/a', kvLabels: { pc: 'ok' } })), false);
});

test('OpenClaw Cloud takes short jobs when Hermes Cloud is busy or away', () => {
  const small = { kvLabels: { size: 'small' } };
  assert.equal(choose(small, {}, { pcState: 'down' }), 'hermes-cloud');
  assert.equal(choose(small, { 'hermes-cloud': { status: 'running' } }, { pcState: 'down' }), 'openclaw-cloud');
  assert.equal(choose(small, { 'hermes-cloud': { status: 'paused' } }, { pcState: 'down' }), 'openclaw-cloud');
  assert.equal(choose({}, { 'hermes-cloud': { status: 'paused' } }, { pcState: 'down' }), null);
});

test('OpenClaw Cloud is the last resort for a short job whose agent is out of usage', () => {
  const out = { 'codex': { availability: { blocked: true } }, 'hermes-cloud': { status: 'paused' } };
  const small = { kvLabels: { size: 'small' } };
  assert.equal(choose(small, out, { pcState: 'down' }), 'openclaw-cloud');
  assert.equal(choose(small, out), 'claude-cli');
  assert.equal(choose({}, out, { pcState: 'down' }), null);
  assert.equal(choose({ kvLabels: { size: 'small', requires: 'pc' } }, out, { pcState: 'down' }), null);
  assert.equal(choose(small, out, { pcState: 'down', outOfUsage: (a) => a.name === 'openclaw-cloud' }), null);
});

test('one move per task, counted across every mover', () => {
  assert.equal(movesSoFar(task()), 0);
  for (const [issue, state] of [[{ kvLabels: { handovers: '1' } }, {}], [{ kvLabels: { handovers: 'x' } }, {}], [{ kvLabels: { handoff_reassigned: 'true' } }, {}],
    [{}, { reassignments: { i1: { count: 1 } } }], [{}, { freshness: { i1: { handoff_reassign: 5 } } }]]) {
    assert.equal(movesSoFar(task(issue), state), 1);
    assert.equal(recoverDecision({ action: 'reassign', reason: 'owner_cannot_run(x)' }, { issue: task(issue), state, nowMs: NOW }).reason, 'already_moved_once');
    const kept = { action: 'escalate', reason: 'queue_unclaimed' };
    assert.equal(recoverDecision(kept, { issue: task(issue), owner: agent('codex'), state, nowMs: NOW }), kept);
  }
  assert.deepEqual(movedLabels(task({ kvLabels: { a: 'b', handoff_from: 'dot' } }), {}), { a: 'b', handoff_from: 'dot', handovers: '1', handoff_reassigned: 'true' });
});

test('only a PC seat that never took the job becomes a move; a time-out never does', () => {
  const go = (decision, extra = {}) => recoverDecision(decision, { issue: task(), owner: agent('codex'), pcState: 'down', state: {}, nowMs: NOW, ...extra });
  const unclaimed = { action: 'escalate', reason: 'queue_unclaimed' };
  const wake = { action: 'rewake', reason: 'stale_agent_work' };
  assert.equal(go(unclaimed).action, 'reassign');
  assert.equal(go(wake).reason, 'pc_route_down');
  for (const [decision, extra] of [[{ action: 'escalate', reason: 'run_timed_out' }], [wake, { pcState: 'unknown' }], [wake, { issue: task({ updatedAt: iso(1.5) }) }],
    [wake, { owner: agent('hermes-cloud') }], [unclaimed, { owner: agent('hermes-cloud') }], [unclaimed, { enabled: false }], [unclaimed, { issue: task({ status: 'blocked' }) }]]) {
    assert.equal(go(decision, extra), decision);
  }
});

test('read-only needs an explicit mark, and limited jobs stay put', () => {
  assert.equal(readOnlyJob(task()), false);
  assert.equal(readOnlyJob(task({ labels: [{ name: 'Read-Only' }] })), true);
  assert.equal(stayPut(task(), NOW), null);
  assert.equal(stayPut(task({ kvLabels: { handover: 'auto' } }), NOW), 'review_handover');
  assert.equal(stayPut(task({ description: '[hermes-cloud-only] go' }), NOW), 'limited_to_one_agent');
  assert.equal(stayPut(task({ description: 'Open the private repo' }), NOW), 'private_material');
});

test('the old claim must be proved gone', async () => {
  const run = { runId: 'q1', agentId: 'id-codex', status: 'queued', startedAt: null };
  const attempt = async ({ runs = [run], after = [{ ...run, status: 'cancelled' }], issue = task({ executionRunId: 'q1' }), fresh = task(), leases = [], cancel = 200 } = {}) => {
    const sent = [];
    const call = async (method, route) => {
      if (method === 'POST') { sent.push(route); return { statusCode: cancel, json: {} }; }
      return { statusCode: 200, json: route.endsWith('/runs') ? (sent.length ? after : runs) : fresh };
    };
    return [await cancelOldClaim({ issue, call, readLeases: async () => leases, estopFile: '/nonexistent/ESTOP' }), sent.length];
  };
  assert.deepEqual(await attempt(), [null, 1]);
  assert.deepEqual(await attempt({ runs: [], issue: task() }), [null, 0]);
  assert.deepEqual(await attempt({ runs: [{ ...run, startedAt: iso(0) }] }), ['run_active_or_unknown', 0]);
  assert.deepEqual(await attempt({ leases: [{ issueId: 'i1' }] }), ['lease_present', 0]);
  assert.deepEqual(await attempt({ leases: null }), ['lease_state_unavailable', 0]);
  assert.deepEqual(await attempt({ cancel: 500 }), ['old_run_not_cancelled', 1]);
  assert.deepEqual(await attempt({ after: [run] }), ['old_run_not_ended', 1]);
  assert.deepEqual(await attempt({ after: [{ ...run, status: 'cancelled', startedAt: iso(0) }] }), ['old_run_had_started', 1]);
  assert.deepEqual(await attempt({ fresh: task({ assigneeAgentId: 'id-other' }) }), ['issue_changed', 1]);
});

// PAPERCLIP_WORKING_AGENTS
test('switched on, cloud comes first and a sleeping agent or a PC that may be down gets nothing', () => {
  const on = (issue, over, args) => choose(issue, over, { workingMode: 'on', ...args });
  assert.equal(on(), 'hermes-cloud');
  assert.equal(on({}, { 'hermes-cloud': { lastHeartbeatAt: iso(7) } }), 'claude-cli');
  assert.equal(on({ kvLabels: { requires: 'pc' } }), 'claude-cli');
  assert.equal(on({ kvLabels: { requires: 'pc' } }, { 'hermes-local': { lastHeartbeatAt: iso(1) } }, { pcState: 'unknown' }), null);
  for (const workingMode of ['off', 'report']) assert.equal(choose({}, {}, { workingMode }), 'claude-cli');
});

test('a job that never started may leave an agent that is not working', () => {
  const asleep = agent('hermes-cloud', { lastHeartbeatAt: iso(7) });
  const hold = (extra = {}, args = {}) => moveHold(task(extra), { owner: asleep, nowMs: NOW, pcState: 'healthy', mode: 'on', ...args });
  assert.equal(hold(), null);
  assert.equal(hold({}, { owner: agent('codex'), pcState: 'down' }), null);
  assert.equal(hold({}, { mode: 'off' }), 'not_marked_read_only');
  assert.equal(hold({}, { mode: 'report' }), 'never_started_report_only');
  assert.equal(hold({ labels: ['read-only'] }, { mode: 'off' }), null);
  for (const [extra, args] of [[{}, { owner: agent('hermes-cloud') }], [{}, { owner: agent('claude-duet', { lastHeartbeatAt: iso(9) }) }], [{}, { owner: undefined }],
    [{ status: 'in_progress' }], [{ startedAt: iso(1) }], [{ checkoutRunId: 'r' }], [{ kvLabels: { lane: 'clinical' } }], [{ assigneeUserId: 'josh' }],
    [{ labels: ['pinned'] }], [{ kvLabels: { pin: 'true' } }], [{ kvLabels: { needs: 'josh' } }]]) assert.equal(hold(extra, args), 'not_marked_read_only', JSON.stringify(extra));
  const wake = { action: 'rewake', reason: 'stale_agent_work' };
  const go = (extra = {}, workingMode = 'on') => recoverDecision(wake, { issue: task(extra), owner: asleep, pcState: 'healthy', state: {}, nowMs: NOW, workingMode });
  assert.equal(go().reason, 'owner_not_working');
  assert.equal(go({ kvLabels: { handovers: '1' } }), wake);
  assert.equal(go({}, 'off'), wake);
  assert.equal(go({}, 'report'), wake);
});

test('never started is proved from the full history before anything is cancelled', async () => {
  const run = { runId: 'q1', agentId: 'id-codex', status: 'queued', startedAt: null };
  const attempt = async ({ runs = [run], activity = [], issue = task({ executionRunId: 'q1' }) } = {}) => {
    const sent = [];
    const call = async (method, route) => {
      if (method === 'POST') { sent.push(route); return { statusCode: 200, json: {} }; }
      if (route.endsWith('/activity')) return activity ? { statusCode: 200, json: activity } : { statusCode: 500 };
      return { statusCode: 200, json: route.endsWith('/runs') ? (sent.length ? runs.map((r) => ({ ...r, status: 'cancelled' })) : runs) : task() };
    };
    return [await cancelOldClaim({ issue, call, readLeases: async () => [], estopFile: '/nonexistent/ESTOP', neverStarted: true }), sent.length];
  };
  const given = (actorType) => [{ action: 'issue.updated', actorType, createdAt: iso(5), details: { changes: { assigneeAgentId: { from: null, to: 'id-codex' } } } }];
  assert.deepEqual(await attempt(), [null, 1]);
  assert.deepEqual(await attempt({ activity: given('agent') }), [null, 1]);
  assert.deepEqual(await attempt({ activity: given('user') }), ['assigned_by_person', 0]);
  assert.deepEqual(await attempt({ issue: task({ createdByUserId: 'u' }) }), ['assigned_by_person', 0]);
  assert.deepEqual(await attempt({ runs: [run, { runId: 'old', status: 'failed', startedAt: iso(9) }] }), ['has_started_before', 0]);
  assert.deepEqual(await attempt({ runs: [{ runId: 'old', status: 'failed' }] }), ['has_started_before', 0]);
  assert.deepEqual(await attempt({ activity: [{ action: 'issue.checked_out', createdAt: iso(4) }] }), ['has_started_before', 0]);
  assert.deepEqual(await attempt({ activity: null }), ['activity_unavailable', 0]);
});
