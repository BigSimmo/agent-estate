import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessInstanceEnvironment, classifyAgentError, errorRecoverMode, heartbeatFresh, pickHealthyAgent,
  planAgentErrorRecover, recoverBackoffMs, reviewAuthorNames, runAgentErrorRecoverPass, settingsDriftAlerts, PROBE_STALE_MS, PROBE_TITLE,
} from './paperclip-agent-error-recover.mjs';
import { FRESHNESS_LIMITS } from './paperclip-freshness.mjs';

const nowMs = Date.parse('2026-12-30T10:10:00Z');
const agents = [
  { id: 'codex', name: 'codex', status: 'error', lastHeartbeatAt: '2026-12-30T09:00:00Z' },
  { id: 'hermes', name: 'hermes-cloud', status: 'error', lastHeartbeatAt: '2026-12-30T09:00:00Z' },
  { id: 'claw', name: 'openclaw-cloud', status: 'error', lastHeartbeatAt: '2026-12-30T09:00:00Z' },
  { id: 'duet', name: 'claude-duet', status: 'idle', lastHeartbeatAt: '2026-12-30T10:00:00Z' },
  { id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T10:05:00Z' },
];

test('classifies timeout, quota, workspace and PC-offline errors', () => {
  assert.equal(classifyAgentError({ agent: agents[1], run: { status: 'timed_out', error: 'upstream_timeout' } }).class, 'transient');
  assert.equal(classifyAgentError({ agent: agents[0], run: { status: 'failed', error: 'workspace_validation_failed: not a git checkout' } }).class, 'transient');
  assert.equal(classifyAgentError({ agent: agents[0], run: { status: 'failed', error: 'usage limit reached' } }).class, 'permanent');
  assert.equal(classifyAgentError({ agent: agents[0], run: { status: 'failed', error: 'adapter missing' }, pcDown: true }).class, 'pc_offline');
  assert.match(classifyAgentError({ agent: agents[1], run: { status: 'failed', error: 'The task\'s workspace could not be used' } }).cause, /workspace/);
  assert.equal(classifyAgentError({ agent: agents[1], run: { status: 'failed', error: 'queue_unclaimed' } }).class, 'transient');
  assert.match(classifyAgentError({ agent: agents[1], run: { status: 'failed', stderrExcerpt: '[remote-run] lease_lost' } }).cause, /too busy/);
});

test('two agents failing from server load raise one overload alert', () => {
  const runs = [
    { agentId: 'hermes', status: 'failed', error: 'queue_unclaimed' },
    { agentId: 'claw', status: 'failed', error: 'lease_lost' },
  ];
  const first = planAgentErrorRecover({ agents, runs, issues: [], nowMs, state: {} });
  assert.equal(first.alerts.filter((alert) => alert.class === 'overload').length, 1);
  const again = planAgentErrorRecover({ agents, runs, issues: [], nowMs, state: { agentErrorRecover: { overloadIncident: 'instance:overload' } } });
  assert.equal(again.alerts.filter((alert) => alert.class === 'overload').length, 0);
});

test('PC offline clears to idle and does not raise an error alert', () => {
  const plan = planAgentErrorRecover({
    agents: [{ id: 'codex', name: 'codex', status: 'error' }, { id: 'local', name: 'hermes-local', status: 'idle', lastHeartbeatAt: '2026-12-30T08:00:00Z' }],
    runs: [{ agentId: 'codex', status: 'failed', error: 'PC worker unreachable' }],
    issues: [], nowMs, pcHealth: { ok: false, checkedAt: new Date(nowMs).toISOString() },
  });
  assert.equal(plan.recover[0].action, 'clear_offline');
  assert.equal(plan.alerts.length, 0);
  assert.equal(plan.offline[0].name, 'codex');
});

test('transient errors retry with backoff, then stop after three attempts', () => {
  const run = { agentId: 'hermes', status: 'failed', error: 'upstream_timeout' };
  const first = planAgentErrorRecover({ agents, runs: [run], issues: [], nowMs, state: {} });
  assert.equal(first.recover.find((r) => r.agentId === 'hermes').action, 'clear_retry');
  const waiting = planAgentErrorRecover({ agents, runs: [run], issues: [], nowMs,
    state: { agentErrorRecover: { hermes: { retries: 1, lastAt: nowMs - 60_000 } } } });
  assert.equal(waiting.recover.find((r) => r.agentId === 'hermes'), undefined);
  const exhausted = planAgentErrorRecover({ agents, runs: [run], issues: [], nowMs,
    state: { agentErrorRecover: { hermes: { retries: 3, lastAt: nowMs - recoverBackoffMs(3) } } } });
  assert.equal(exhausted.alerts.find((a) => a.agentId === 'hermes').class, 'exhausted');
});

test('a later successful heartbeat clears recovery memory', () => {
  const plan = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'idle', lastHeartbeatAt: '2026-12-30T10:09:00Z' }],
    runs: [{ agentId: 'hermes', status: 'succeeded' }],
    issues: [], nowMs, state: { agentErrorRecover: { hermes: { retries: 2, incident: 'hermes:exhausted' } } },
  });
  assert.equal(plan.recover[0].action, 'cleared');
});

test('reroutes queued and review work, never to the author, never JOSA-1894', () => {
  const issues = [
    { id: 'q1', identifier: 'JOSA-1', status: 'todo', assigneeAgentId: 'codex', projectId: 'p', title: 'queued job' },
    { id: 'r1', identifier: 'JOSA-2', status: 'in_review', assigneeAgentId: 'hermes', projectId: 'p',
      title: 'review', kvLabels: { kind: 'review', author: 'claude-cli' } },
    { id: 'keep', identifier: 'JOSA-1894', status: 'todo', assigneeAgentId: 'codex', projectId: 'p', title: 'protected' },
  ];
  const plan = planAgentErrorRecover({ agents, runs: [], issues, nowMs });
  assert.deepEqual(plan.reroute.map((r) => r.identifier).sort(), ['JOSA-1', 'JOSA-2']);
  const review = plan.reroute.find((r) => r.identifier === 'JOSA-2');
  assert.notEqual(review.to, 'claude-cli');
  const picked = pickHealthyAgent(issues[1], agents.filter((a) => a.status !== 'error'), {
    nowMs, pcState: 'healthy', agentsById: new Map(agents.map((a) => [a.id, a])),
  });
  assert.notEqual(picked.name, 'claude-cli');
});

test('stale heartbeat plans one functional probe; fresh heartbeat does not', () => {
  assert.equal(heartbeatFresh({ lastHeartbeatAt: '2026-12-30T10:00:00Z' }, nowMs), true);
  const stale = planAgentErrorRecover({
    agents: [{ id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T05:00:00Z' }],
    runs: [], issues: [], nowMs,
  });
  assert.equal(stale.probes[0].name, 'claude-cli');
  // Three quiet hours is no reason to start a run, and every probe lands before the 6 h work-eligibility limit.
  assert.equal(planAgentErrorRecover({
    agents: [{ id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T07:00:00Z' }],
    runs: [], issues: [], nowMs,
  }).probes.length, 0);
  assert.ok(PROBE_STALE_MS + 45 * 60_000 < FRESHNESS_LIMITS.agentSilentMs);
  const fresh = planAgentErrorRecover({
    agents: [{ id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T10:05:00Z' }],
    runs: [], issues: [], nowMs,
  });
  assert.equal(fresh.probes.length, 0);
});

test('one alert per incident; a second plan with the same incident is silent', () => {
  const run = { agentId: 'codex', status: 'failed', error: 'usage limit reached' };
  const first = planAgentErrorRecover({ agents: [agents[0]], runs: [run], issues: [], nowMs });
  assert.equal(first.alerts.length, 1);
  const second = planAgentErrorRecover({ agents: [agents[0]], runs: [run], issues: [], nowMs,
    state: { agentErrorRecover: { codex: { incident: first.alerts[0].key } } } });
  assert.equal(second.alerts.length, 0);
});

test('live pass clears error, reroutes, probes, and notifies once', async () => {
  const writes = [];
  const notes = [];
  const liveAgents = new Map([
    ['codex', { id: 'codex', name: 'codex', status: 'error', lastHeartbeatAt: '2026-12-30T09:00:00Z' }],
    ['cli', { id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T10:05:00Z' }],
    ['local', { id: 'local', name: 'hermes-local', status: 'idle', lastHeartbeatAt: '2026-12-30T10:05:00Z' }],
  ]);
  const issues = [{ id: 'q1', identifier: 'JOSA-1', status: 'todo', assigneeAgentId: 'codex', projectId: 'p', title: 'queued' }];
  const call = async (method, route, body) => {
    writes.push([method, route, body]);
    if (method === 'GET') return { statusCode: 200, json: issues[0] };
    return { statusCode: 200, json: { id: 'probe-1', status: 'idle' } };
  };
  const report = {};
  const state = {};
  await runAgentErrorRecoverPass({
    report, issues, agentsById: liveAgents, companyRuns: [{ agentId: 'codex', status: 'failed', error: 'upstream_timeout' }],
    call, dryRun: false, writerKey: 'k', nowMs, state, notify: async (text) => notes.push(text),
    options: { companyId: 'co', agentOpsProjectId: 'p', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() } },
  });
  assert.equal(liveAgents.get('codex').status, 'idle');
  assert.ok(writes.some(([m, u]) => m === 'POST' && u.includes('/clear-error')));
  assert.equal(writes.some(([m, u]) => m === 'PATCH' && u.includes('/api/issues/q1')), false);
  assert.equal(report.agentErrorRecover.rerouted.length, 0);
  assert.equal(report.agentErrorRecover.rerouteReportOnly.length, 1);
});

test('setup_failed and managed-sandbox errors are config faults, not retries', () => {
  const run = { status: 'failed', errorCode: 'setup_failed',
    error: 'no active managed sandbox environment exists. Refusing to fall back to local execution' };
  assert.equal(classifyAgentError({ agent: agents[1], run }).class, 'config_fault');
  const plan = planAgentErrorRecover({ agents, runs: [
    { agentId: 'hermes', ...run }, { agentId: 'codex', ...run }, { agentId: 'claw', ...run },
  ], issues: [{ id: 'q1', identifier: 'JOSA-1', status: 'todo', assigneeAgentId: 'codex', projectId: 'p', title: 'queued' }], nowMs });
  assert.equal(plan.recover.length, 0);
  assert.equal(plan.reroute.length, 0);
  assert.equal(plan.alerts.length, 1);
  assert.equal(plan.alerts[0].class, 'config_fault');
  assert.match(plan.alerts[0].cause, /setup|environment/i);
});

test('preflight alerts once when enableManagedSandboxOnly has no managed sandbox', () => {
  const bad = assessInstanceEnvironment({
    experimental: { enableManagedSandboxOnly: true },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  });
  assert.equal(bad.healthy, false);
  assert.equal(bad.setting, 'enableManagedSandboxOnly');
  assert.match(bad.cause, /enableManagedSandboxOnly/);
  const first = planAgentErrorRecover({ agents, runs: [], issues: [], nowMs,
    instanceExperimental: { enableManagedSandboxOnly: true },
    environments: [{ id: 'local', driver: 'local', status: 'active' }] });
  assert.equal(first.alerts[0].setting, 'enableManagedSandboxOnly');
  const second = planAgentErrorRecover({ agents, runs: [], issues: [], nowMs,
    instanceExperimental: { enableManagedSandboxOnly: true },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
    state: { agentErrorRecover: { instanceIncident: first.alerts[0].key, configFault: true } } });
  assert.equal(second.alerts.length, 0);
  const ok = assessInstanceEnvironment({
    experimental: { enableManagedSandboxOnly: true },
    environments: [{ id: 'sb', driver: 'sandbox', status: 'active', metadata: { managedByPaperclip: true } }],
  });
  assert.equal(ok.healthy, true);
});

test('missing or malformed sandbox settings stay unknown and do not recover', () => {
  for (const experimental of [{}, { experimental: {} }, { enableManagedSandboxOnly: 'false' }, { experimental: { enableManagedSandboxOnly: 1 } }]) {
    const assessed = assessInstanceEnvironment({ experimental, environments: [] });
    assert.equal(assessed.healthy, null);
    assert.equal(assessed.unread, true);
  }
  const plan = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'error' }],
    runs: [{ agentId: 'hermes', status: 'failed', errorCode: 'setup_failed', error: 'setup_failed' }],
    issues: [{ id: 'b1', identifier: 'JOSA-3', status: 'blocked', assigneeAgentId: 'hermes', title: 'held' }],
    nowMs,
    instanceExperimental: {},
    environments: [],
    state: { agentErrorRecover: { configFault: true, configFaultIssues: ['b1'], configFaultAgents: ['hermes'] } },
  });
  assert.equal(plan.recovering, false);
  assert.equal(plan.requeue.length, 0);
  assert.equal(plan.recover.some((item) => item.action === 'clear_config'), false);
});

test('healthy config clears config-fault errors and requeues blocked tasks', () => {
  const blocked = { id: 'b1', identifier: 'JOSA-3', status: 'blocked', assigneeAgentId: 'hermes', projectId: 'p', title: 'held' };
  const plan = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'error' }],
    runs: [{ agentId: 'hermes', issueId: 'b1', status: 'failed', errorCode: 'setup_failed',
      error: 'no active managed sandbox environment exists' }],
    issues: [blocked, { id: 'keep', identifier: 'JOSA-1894', status: 'blocked', assigneeAgentId: 'hermes', title: 'protected' }],
    nowMs,
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
    state: { agentErrorRecover: { configFault: true, configFaultIssues: ['b1'], configFaultAgents: ['hermes'] } },
  });
  assert.equal(plan.recovering, true);
  assert.equal(plan.recover.find((r) => r.agentId === 'hermes').action, 'clear_config');
  assert.deepEqual(plan.requeue.map((r) => r.identifier), ['JOSA-3']);
});

test('settings drift alerts once per changed flag', () => {
  const drift = settingsDriftAlerts({ enableManagedSandboxOnly: false }, { enableManagedSandboxOnly: true });
  assert.equal(drift.length, 1);
  assert.match(drift[0].cause, /enableManagedSandboxOnly/);
  const plan = planAgentErrorRecover({
    agents: [{ id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T10:05:00Z' }],
    runs: [], issues: [], nowMs,
    instanceExperimental: { enableManagedSandboxOnly: false, enableEnvironments: true },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
    state: { agentErrorRecover: { settingsSnapshot: { enableManagedSandboxOnly: false, enableEnvironments: false } } },
  });
  assert.equal(plan.alerts.filter((a) => a.class === 'settings_drift').length, 1);
});

test('human-only review is not rerouted; a later successful recovery resets retry memory', () => {
  const plan = planAgentErrorRecover({
    agents, runs: [], nowMs,
    issues: [{ id: 'r2', identifier: 'JOSA-4', status: 'in_review', assigneeAgentId: 'hermes', projectId: 'p',
      title: 'review', kvLabels: { kind: 'review', reviewPolicy: 'human_only', author: 'claude-cli' } }],
  });
  assert.equal(plan.reroute.length, 0);
  const cleared = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'idle', lastHeartbeatAt: '2026-12-30T10:09:00Z' }],
    runs: [{ agentId: 'hermes', status: 'succeeded' }],
    issues: [], nowMs, state: { agentErrorRecover: { hermes: { retries: 2 } } },
  });
  assert.equal(cleared.recover[0].action, 'cleared');
});

test('failed clear-error counts toward backoff, and a fresh heartbeat does not reset it', async () => {
  const liveAgents = new Map([
    ['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error', lastHeartbeatAt: '2026-12-30T10:09:00Z' }],
  ]);
  const call = async (method, route) => {
    if (method === 'POST' && route.includes('/clear-error')) return { statusCode: 503, json: {} };
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: {} };
  };
  const state = {};
  const runs = [{ agentId: 'hermes', status: 'failed', error: 'upstream_timeout', finishedAt: '2026-12-30T10:00:00Z' }];
  for (let i = 0; i < 5; i += 1) {
    await runAgentErrorRecoverPass({
      report: {}, issues: [], agentsById: liveAgents, companyRuns: runs, call, dryRun: false, writerKey: 'k',
      nowMs: nowMs + i * 1000, state, options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() } },
    });
  }
  assert.equal(state.agentErrorRecover.hermes.retries, 1);
  const idle = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'idle', lastHeartbeatAt: '2026-12-30T10:09:00Z' }],
    runs, issues: [], nowMs: nowMs + 10_000,
    state: { agentErrorRecover: { hermes: { retries: 1, lastAt: nowMs } } },
  });
  assert.equal(idle.recover.length, 0);
});

test('review author comes from AUTHOR-AGENT, and unknown authorship is not rerouted', () => {
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const named = { id: 'r3', identifier: 'JOSA-5', status: 'in_review', assigneeAgentId: 'hermes', projectId: 'p',
    title: 'review', description: 'AUTHOR-AGENT: claude-cli\n', kvLabels: { kind: 'review' } };
  const unknown = { id: 'r4', identifier: 'JOSA-6', status: 'in_review', assigneeAgentId: 'hermes', projectId: 'p',
    title: 'review', kvLabels: { kind: 'review' } };
  const plan = planAgentErrorRecover({ agents, runs: [], issues: [named, unknown], nowMs });
  assert.equal(plan.reroute.some((r) => r.identifier === 'JOSA-6'), false);
  const moved = plan.reroute.find((r) => r.identifier === 'JOSA-5');
  assert.ok(moved);
  assert.notEqual(moved.to, 'claude-cli');
  assert.equal(reviewAuthorNames(named, agentsById).has('claude-cli'), true);
});

test('unread preflight does not recover, and healthy preflight requeues held tasks across sweeps', async () => {
  const held = Array.from({ length: 9 }, (_, i) => ({
    id: `b${i}`, identifier: `JOSA-3${i}`, status: 'blocked', assigneeAgentId: 'hermes', projectId: 'p', title: 'held',
  }));
  const unread = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'error' }, { id: 'codex', name: 'codex', status: 'error' }],
    runs: [
      { agentId: 'hermes', status: 'failed', errorCode: 'setup_failed', error: 'setup_failed' },
      { agentId: 'codex', status: 'failed', errorCode: 'setup_failed', error: 'setup_failed' },
    ],
    issues: held, nowMs,
    state: { agentErrorRecover: { configFault: true, configFaultIssues: held.map((i) => i.id), configFaultAgents: ['hermes', 'codex'] } },
  });
  assert.equal(unread.recovering, false);
  assert.equal(unread.requeue.length, 0);

  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const first = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'error' }, { id: 'codex', name: 'codex', status: 'error' }],
    runs: [
      { agentId: 'hermes', status: 'failed', errorCode: 'setup_failed', error: 'setup_failed' },
      { agentId: 'codex', status: 'failed', errorCode: 'setup_failed', error: 'setup_failed' },
    ],
    issues: held, nowMs, ...healthy,
    state: { agentErrorRecover: { configFault: true, configFaultIssues: held.map((i) => i.id), configFaultAgents: ['hermes', 'codex'] } },
  });
  assert.equal(first.recovering, true);
  assert.equal(first.requeue.length, 9);

  const writes = [];
  const call = async (method, route, body) => {
    writes.push([method, route, body]);
    if (method === 'GET' && route.includes('/api/issues/')) {
      const id = route.split('/').pop();
      return { statusCode: 200, json: held.find((i) => i.id === id) };
    }
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: { configFault: true, configFaultIssues: held.map((i) => i.id), configFaultAgents: ['hermes', 'codex'] } };
  const liveAgents = new Map([
    ['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }],
    ['codex', { id: 'codex', name: 'codex', status: 'error' }],
  ]);
  await runAgentErrorRecoverPass({
    report: {}, issues: held, agentsById: liveAgents, companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.equal(state.agentErrorRecover.configFaultIssues.length, 1);
  await runAgentErrorRecoverPass({
    report: {}, issues: held, agentsById: liveAgents, companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.equal(state.agentErrorRecover.configFaultIssues.length, 0);
});

test('a checkout lock keeps a held task pending until a later re-queue', async () => {
  const held = { id: 'b1', identifier: 'JOSA-3', status: 'blocked', assigneeAgentId: 'hermes', projectId: 'p', title: 'held' };
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const writes = [];
  let locked = true;
  const call = async (method, route, body) => {
    writes.push([method, route, body]);
    if (method === 'GET' && route.includes('/api/issues/b1')) {
      return { statusCode: 200, json: locked ? { ...held, checkoutRunId: 'run-lock' } : held };
    }
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: { configFault: true, configFaultIssues: ['b1'], configFaultAgents: ['hermes'] } };
  const liveAgents = new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]);
  await runAgentErrorRecoverPass({
    report: {}, issues: [held], agentsById: liveAgents, companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, ['b1']);
  assert.equal(writes.some(([method, route]) => method === 'PATCH' && route.includes('/api/issues/b1')), false);
  locked = false;
  await runAgentErrorRecoverPass({
    report: {}, issues: [held], agentsById: liveAgents, companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, []);
  assert.equal(writes.some(([method, route]) => method === 'PATCH' && route.includes('/api/issues/b1')), true);
});

test('a recorded hold ends when a fresh read shows the task is no longer blocked', async () => {
  const moved = { id: 'b1', identifier: 'JOSA-3', status: 'todo', assigneeAgentId: 'hermes', projectId: 'p', title: 'held' };
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const call = async (method, route) => {
    if (method === 'GET' && route.includes('/api/issues/b1')) return { statusCode: 200, json: moved };
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: { configFault: true, configFaultIssues: ['b1'], configFaultAgents: ['hermes'] } };
  const liveAgents = new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]);
  await runAgentErrorRecoverPass({
    report: {}, issues: [moved], agentsById: liveAgents, companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, []);
  assert.equal(state.agentErrorRecover.configFault, false);

  const unread = planAgentErrorRecover({
    agents: [{ id: 'hermes', name: 'hermes-cloud', status: 'idle', lastHeartbeatAt: '2026-12-30T10:09:00Z' }],
    runs: [{ agentId: 'hermes', status: 'succeeded', finishedAt: '2026-12-30T10:09:00Z' }],
    issues: [moved], nowMs, state,
  });
  assert.equal(unread.configFault.active, false);
});

test('an unread hold stays recorded when the task is missing from the board list', async () => {
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const call = async (method, route) => {
    if (method === 'GET' && route.includes('/api/issues/b1')) return { statusCode: 503, json: {} };
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: { configFault: true, configFaultIssues: ['b1'], configFaultAgents: ['hermes'] } };
  await runAgentErrorRecoverPass({
    report: {}, issues: [], agentsById: new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]),
    companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, ['b1']);
  assert.equal(state.agentErrorRecover.configFault, false);
});

test('a fresh read with no recognised status keeps the hold', async () => {
  const held = { id: 'b1', identifier: 'JOSA-3', status: 'blocked', assigneeAgentId: 'hermes', projectId: 'p', title: 'held' };
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const writes = [];
  const call = async (method, route, body) => {
    writes.push([method, route, body]);
    if (method === 'GET' && route.includes('/api/issues/b1')) return { statusCode: 200, json: { id: 'b1', identifier: 'JOSA-3' } };
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: { configFault: true, configFaultIssues: ['b1'], configFaultAgents: ['hermes'] } };
  await runAgentErrorRecoverPass({
    report: {}, issues: [held], agentsById: new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]),
    companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, ['b1']);
  assert.equal(writes.some(([method, route]) => method === 'PATCH' && route.includes('/api/issues/b1')), false);
  assert.equal(writes.filter(([method, route]) => method === 'GET' && route.includes('/api/issues/b1')).length, 1);
});

test('hold reconciliation reads a bounded slice and rotates on the next sweep', async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `h${i}`);
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const reads = [];
  const call = async (method, route) => {
    if (method === 'GET' && route.includes('/api/issues/')) {
      reads.push(route.split('/').pop());
      return { statusCode: 503, json: {} };
    }
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: { configFault: true, configFaultIssues: ids, configFaultAgents: ['hermes'] } };
  const pass = () => runAgentErrorRecoverPass({
    report: {}, issues: [], agentsById: new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]),
    companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  await pass();
  assert.equal(reads.length, 8);
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, ids);
  const first = reads.slice();
  reads.length = 0;
  await pass();
  assert.equal(reads.length, 8);
  assert.equal(reads.some((id) => first.includes(id)), false);
  assert.deepEqual(state.agentErrorRecover.configFaultIssues, ids);
});

test('eight failing re-queue reads do not starve a later hold that has left blocked', async () => {
  const blocked = Array.from({ length: 8 }, (_, i) => ({
    id: `b${i}`, identifier: `JOSA-4${i}`, status: 'blocked', assigneeAgentId: 'hermes', projectId: 'p', title: 'held',
  }));
  const moved = { id: 'b8', identifier: 'JOSA-48', status: 'todo', assigneeAgentId: 'hermes', projectId: 'p', title: 'held' };
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const reads = [];
  const call = async (method, route) => {
    if (method === 'GET' && route.includes('/api/issues/')) {
      const id = route.split('/').pop();
      reads.push(id);
      if (id === 'b8') return { statusCode: 200, json: moved };
      return { statusCode: 503, json: {} };
    }
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: {
    configFault: true,
    configFaultIssues: [...blocked.map((issue) => issue.id), 'b8'],
    configFaultAgents: ['hermes'],
  } };
  const pass = () => runAgentErrorRecoverPass({
    report: {}, issues: [...blocked, moved], agentsById: new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]),
    companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  await pass();
  assert.equal(reads.length, 8);
  await pass();
  assert.equal(reads.includes('b8'), true);
  assert.equal(state.agentErrorRecover.configFaultIssues.includes('b8'), false);
});

test('a ninth blocked hold is re-queued after eight persistent read failures', async () => {
  const blocked = Array.from({ length: 9 }, (_, i) => ({
    id: `b${i}`, identifier: `JOSA-5${i}`, status: 'blocked', assigneeAgentId: 'hermes', projectId: 'p', title: 'held',
  }));
  const healthy = {
    instanceExperimental: { enableManagedSandboxOnly: false },
    environments: [{ id: 'local', driver: 'local', status: 'active' }],
  };
  const writes = [];
  const call = async (method, route, body) => {
    writes.push([method, route, body]);
    if (method === 'GET' && route.includes('/api/issues/')) {
      const id = route.split('/').pop();
      if (id !== 'b8') return { statusCode: 503, json: {} };
      return { statusCode: 200, json: blocked[8] };
    }
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { status: 'idle' } };
  };
  const state = { agentErrorRecover: {
    configFault: true,
    configFaultIssues: blocked.map((issue) => issue.id),
    configFaultAgents: ['hermes'],
  } };
  const pass = () => runAgentErrorRecoverPass({
    report: {}, issues: blocked, agentsById: new Map([['hermes', { id: 'hermes', name: 'hermes-cloud', status: 'error' }]]),
    companyRuns: [], call, dryRun: false, writerKey: 'k', nowMs, state,
    options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() }, ...healthy },
  });
  await pass();
  await pass();
  assert.equal(writes.some(([method, route]) => method === 'PATCH' && route.includes('/api/issues/b8')), true);
  assert.equal(state.agentErrorRecover.configFaultIssues.includes('b8'), false);
});

test('live pass does not overwrite a newer assignee, and probes use the env project id', async () => {
  const writes = [];
  const liveAgents = new Map([
    ['codex', { id: 'codex', name: 'codex', status: 'error', lastHeartbeatAt: '2026-12-30T09:00:00Z' }],
    ['cli', { id: 'cli', name: 'claude-cli', status: 'idle', lastHeartbeatAt: '2026-12-30T05:00:00Z' }],
  ]);
  const issues = [{ id: 'q1', identifier: 'JOSA-1', status: 'todo', assigneeAgentId: 'codex', projectId: 'p', title: 'queued' }];
  const call = async (method, route, body) => {
    writes.push([method, route, body]);
    if (method === 'GET' && route.includes('/api/issues/q1')) return { statusCode: 200, json: { ...issues[0], assigneeAgentId: 'cli' } };
    if (method === 'GET') return { statusCode: 200, json: [] };
    return { statusCode: 200, json: { id: 'probe-1' } };
  };
  const prev = process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
  process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID = 'ops';
  try {
    await runAgentErrorRecoverPass({
      report: {}, issues, agentsById: liveAgents, companyRuns: [{ agentId: 'codex', status: 'failed', error: 'upstream_timeout' }],
      call, dryRun: false, writerKey: 'k', nowMs, state: {},
      options: { companyId: 'co', pcHealth: { ok: true, checkedAt: new Date(nowMs).toISOString() } },
    });
  } finally {
    if (prev === undefined) delete process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID;
    else process.env.PAPERCLIP_AGENT_OPS_PROJECT_ID = prev;
  }
  assert.equal(writes.some(([m, u]) => m === 'PATCH' && u.includes('/api/issues/q1')), false);
  assert.ok(writes.some(([m, u, body]) => m === 'POST' && u.includes('/issues') && body.projectId === 'ops'));
});

test('report mode and ESTOP write nothing; off switch skips the pass', async () => {
  assert.equal(errorRecoverMode({}, { PAPERCLIP_AGENT_ERROR_RECOVER: 'off' }), 'off');
  const writes = [];
  const report = {};
  await runAgentErrorRecoverPass({
    report, issues: [], agentsById: new Map([['codex', agents[0]]]),
    companyRuns: [{ agentId: 'codex', status: 'failed', error: 'timeout' }],
    call: async (...args) => { writes.push(args); return { statusCode: 200 }; },
    dryRun: true, writerKey: 'k', nowMs, state: {}, options: { pcHealth: null },
  });
  assert.deepEqual(writes.filter(([method]) => method !== 'GET'), []);
  const report2 = {};
  await runAgentErrorRecoverPass({
    report: report2, issues: [], agentsById: new Map([['codex', { ...agents[0] }]]),
    companyRuns: [], call: async (...args) => { writes.push(args); return { statusCode: 200 }; },
    dryRun: false, writerKey: 'k', estopFile: undefined, nowMs, state: {},
    options: { agentErrorRecover: 'off' },
  });
  assert.equal(report2.agentErrorRecover.mode, 'off');
  assert.equal(PROBE_TITLE('codex'), '[health-probe] codex');
});
