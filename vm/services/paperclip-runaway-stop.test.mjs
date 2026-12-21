import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { alertText, decide, runawayConfig, runOnce, usageByAgent, windows } from './paperclip-runaway-stop.mjs';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-28T04:00:00Z');
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const cfg = (env = {}) => runawayConfig({ PAPERCLIP_RUNAWAY_BASELINE_SINCE: '2026-12-01T00:00:00Z', ...env });
const use = (tokens, usd = 0) => ({ tokens, usd });
const agents = new Map([[A, { id: A, name: 'codex', status: 'idle' }], [B, { id: B, name: 'claude-cli', status: 'idle' }]]);

test('config defaults to report mode and rejects junk values', () => {
  const c = runawayConfig({});
  assert.equal(c.mode, 'report');
  assert.equal(c.floorTokens, 20_000_000);
  assert.equal(runawayConfig({ PAPERCLIP_RUNAWAY_STOP: 'PAUSE' }).mode, 'pause');
  assert.equal(runawayConfig({ PAPERCLIP_RUNAWAY_STOP: 'kill' }).mode, 'report');
  assert.equal(runawayConfig({ PAPERCLIP_RUNAWAY_FLOOR_TOKENS: '-5' }).floorTokens, 20_000_000);
});

test('usageByAgent sums token kinds and skips rows without an agent', () => {
  const m = usageByAgent([{ agentId: A, inputTokens: 10, cachedInputTokens: 5, outputTokens: 1, costCents: 250 },
    { agentId: A, inputTokens: 4, cachedInputTokens: 0, outputTokens: 0, costCents: 0 }, { inputTokens: 999 }, { agentId: B, inputTokens: -3, outputTokens: 'x' }]);
  assert.deepEqual(m.get(A), { tokens: 20, usd: 2.5, unreadable: false });
  assert.deepEqual(m.get(B), { tokens: 0, usd: 0, unreadable: true }, 'negative and non-numeric counts are unreadable, not zero');
  assert.equal(m.size, 2);
  assert.throws(() => usageByAgent({ nope: 1 }), /not a list/);
});

test('windows: baseline ends where the short window starts and respects the since floor', () => {
  const w = windows(NOW, cfg());
  assert.equal(w.short.to, new Date(NOW).toISOString());
  assert.equal(w.base.to, w.short.from);
  assert.equal(w.baseHours, 7 * 24 - 1);
  const floored = windows(NOW, cfg({ PAPERCLIP_RUNAWAY_BASELINE_SINCE: '2026-12-27T00:00:00Z' }));
  assert.equal(floored.baseHours, 27);
});

test('a normal busy hour does not trip; a burst above floor and 4x usual does', () => {
  const c = cfg();
  const baseHours = 167;
  // codex usually ~6M tokens/hour.
  const base = new Map([[A, use(6_000_000 * baseHours)]]);
  const normal = decide({ short: new Map([[A, use(21_000_000)]]), base, baseHours, agents, state: { trips: {} }, nowMs: NOW, cfg: c });
  assert.deepEqual(normal, [], 'above floor but under 4x usual');
  const burst = decide({ short: new Map([[A, use(30_000_000)]]), base, baseHours, agents, state: { trips: {} }, nowMs: NOW, cfg: c });
  assert.equal(burst.length, 1);
  assert.equal(burst[0].name, 'codex');
  assert.equal(burst[0].by, 'tokens');
});

test('a quiet agent under the floor never trips, however far above its usual rate', () => {
  const trips = decide({ short: new Map([[B, use(5_000_000)]]), base: new Map([[B, use(1000)]]), baseHours: 167,
    agents, state: { trips: {} }, nowMs: NOW, cfg: cfg() });
  assert.deepEqual(trips, []);
});

test('spend alone can trip when costs are priced', () => {
  const trips = decide({ short: new Map([[B, use(1000, 6)]]), base: new Map([[B, use(1000, 1)]]), baseHours: 167,
    agents, state: { trips: {} }, nowMs: NOW, cfg: cfg() });
  assert.equal(trips[0]?.by, 'spend');
});

test('short history raises the floor by the multiple', () => {
  const c = cfg();
  const short = new Map([[A, use(50_000_000)]]);
  assert.deepEqual(decide({ short, base: new Map(), baseHours: 10, agents, state: { trips: {} }, nowMs: NOW, cfg: c }), []);
  assert.equal(decide({ short: new Map([[A, use(80_000_000)]]), base: new Map(), baseHours: 10, agents, state: { trips: {} }, nowMs: NOW, cfg: c }).length, 1);
});

test('cooldown and exemptions suppress repeat trips', () => {
  const short = new Map([[A, use(90_000_000)]]);
  const recent = { trips: { [A]: { alertedAt: new Date(NOW - 2 * HOUR).toISOString() } } };
  assert.deepEqual(decide({ short, base: new Map(), baseHours: 167, agents, state: recent, nowMs: NOW, cfg: cfg() }), []);
  const old = { trips: { [A]: { alertedAt: new Date(NOW - 7 * HOUR).toISOString() } } };
  assert.equal(decide({ short, base: new Map(), baseHours: 167, agents, state: old, nowMs: NOW, cfg: cfg() }).length, 1);
  assert.deepEqual(decide({ short, base: new Map(), baseHours: 167, agents, state: { trips: {} }, nowMs: NOW,
    cfg: cfg({ PAPERCLIP_RUNAWAY_EXEMPT: 'Codex' }) }), []);
});

test('alert text gives numbers, what happened and the undo, without prompt text', () => {
  const trip = { id: A, name: 'codex', tokens: 30_000_000, usd: 0, usualTokens: 6_000_000, enoughHistory: true, by: 'tokens' };
  const { title, description } = alertText(trip, 'paused', cfg());
  assert.match(title, /^Runaway token stop: codex paused \(30,000,000 tokens in 60 min\)$/);
  assert.match(description, /press Resume/);
  assert.match(description, /PAPERCLIP_RUNAWAY_STOP=off/);
  assert.match(alertText(trip, 'flagged', cfg()).description, /Report mode: nothing was paused/);
});

function fakePaperclip({ short, base, agentRows, pauseStatus = 200, issueStatus = 201, agentsStatus = 200, commentStatus = 201 }) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(u.hostname, '127.0.0.1');
    calls.push({ method: init.method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined });
    const reply = (status, json) => ({ status, json: async () => json });
    if (u.pathname.endsWith('/costs/by-agent')) {
      const isShort = Date.parse(u.searchParams.get('to')) - Date.parse(u.searchParams.get('from')) <= 2 * HOUR;
      // Real Paperclip rows carry all four counts; fill zeros unless a test strips one on purpose ({ raw: true }).
      const full = (rows) => rows.map((r) => (r.raw ? r : { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costCents: 0, ...r }));
      return reply(200, full(isShort ? short : base));
    }
    if (u.pathname.endsWith('/agents')) return reply(agentsStatus, agentRows);
    if (u.pathname.endsWith('/pause')) return reply(pauseStatus, {});
    if (u.pathname.endsWith('/comments')) return reply(commentStatus, {});
    if (u.pathname.endsWith('/issues')) return reply(issueStatus, { id: 'issue-1', identifier: 'JOSA-9999' });
    return reply(404, {});
  };
  return { calls, fetcher };
}

const ENV = { PAPERCLIP_SWEEPER_WRITER_KEY: 'k'.repeat(32), PAPERCLIP_COMPANY_ID: 'c1', PAPERCLIP_AGENT_OPS_PROJECT_ID: 'p1',
  PAPERCLIP_RUNAWAY_BASELINE_SINCE: '2026-12-01T00:00:00Z' };
const noEstop = () => ({ active: false });
const OLD = '2026-11-01T00:00:00Z';
const ROSTER = [{ id: A, name: 'codex', status: 'idle', createdAt: OLD }, { id: B, name: 'claude-cli', status: 'idle', createdAt: OLD }];

test('runOnce: off mode and missing settings make no calls', async () => {
  const { calls, fetcher } = fakePaperclip({ short: [], base: [], agentRows: ROSTER });
  assert.deepEqual(await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'off' }, fetcher, nowMs: NOW, estop: noEstop }), { ran: false, reason: 'off' });
  const r = await runOnce({ env: { PAPERCLIP_COMPANY_ID: 'c1' }, fetcher, nowMs: NOW, estop: noEstop });
  assert.equal(r.reason, 'missing setting');
  assert.equal(calls.length, 0);
});

test('runOnce report mode files one unassigned needs=josh alert and does not pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const stateFile = join(dir, 'state.json');
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 40_000_000 }], base: [{ agentId: A, inputTokens: 167_000_000 }],
    agentRows: [{ id: A, name: 'codex', status: 'running' }] });
  const r = await runOnce({ env: ENV, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop, stateFile });
  assert.equal(r.trips[0].action, 'flagged');
  assert.equal(r.trips[0].alert, 'JOSA-9999');
  assert.equal(fake.calls.some((c) => c.path.endsWith('/pause')), false);
  const issue = fake.calls.find((c) => c.path.endsWith('/issues'));
  assert.equal(issue.body.assigneeAgentId, null);
  assert.equal(issue.body.kvLabels.needs, 'josh');
  assert.equal(issue.body.projectId, 'p1');
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A]);
  // Second pass inside the cooldown does nothing.
  const again = await runOnce({ env: ENV, fetcher: fake.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(again.trips.length, 0);
});

test('runOnce pause mode pauses at most maxPausesPerPass agents and never resumes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const ids = [A, B, '33333333-3333-4333-8333-333333333333'];
  const fake = fakePaperclip({ short: ids.map((id, i) => ({ agentId: id, inputTokens: 90_000_000 - i })), base: [],
    agentRows: ids.map((id, i) => ({ id, name: `agent${i}`, status: 'idle', createdAt: OLD })) });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(dir, 's.json') });
  assert.deepEqual(r.trips.map((t) => t.action), ['paused', 'paused', 'pause_capped']);
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/pause')).length, 2);
  assert.equal(fake.calls.some((c) => /resume/.test(c.path)), false);
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/issues')).length, 3);
});

test('runOnce reports a failed pause honestly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, pauseStatus: 403 });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(dir, 's.json') });
  assert.equal(r.trips[0].action, 'pause_rejected');
  assert.match(fake.calls.find((c) => c.path.endsWith('/issues')).body.description, /refused the pause call/);
});

test('runOnce under ESTOP makes no writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW,
    estop: () => ({ active: true }), stateFile: join(dir, 's.json') });
  assert.equal(r.trips[0].action, 'estop_hold');
  assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 0);
});

test('runOnce fails loudly when the costs read fails', async () => {
  const fetcher = async () => ({ status: 401, json: async () => ({}) });
  await assert.rejects(runOnce({ env: ENV, fetcher, nowMs: NOW, estop: noEstop, stateFile: '/nonexistent/x.json' }), /costs read failed \(HTTP 401\)/);
});

test('a new agent gets the raised floor even when the global baseline is long', () => {
  const young = new Map([[A, { id: A, name: 'codex', status: 'idle', createdAt: new Date(NOW - 3 * HOUR).toISOString() }]]);
  const short = new Map([[A, use(30_000_000)]]);
  assert.deepEqual(decide({ short, base: new Map(), baseHours: 167, agents: young, state: { trips: {} }, nowMs: NOW, cfg: cfg() }), []);
  // A two-day-old agent's usual rate is spread over its own 47 hours, not the whole week.
  const twoDays = new Map([[A, { id: A, name: 'codex', status: 'idle', createdAt: new Date(NOW - 48 * HOUR).toISOString() }]]);
  const base = new Map([[A, use(10_000_000 * 47)]]);
  assert.deepEqual(decide({ short, base, baseHours: 167, agents: twoDays, state: { trips: {} }, nowMs: NOW, cfg: cfg() }), []);
});

test('pause mode retries a capped or refused pause inside the cooldown without a second alert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const stateFile = join(dir, 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const failing = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, pauseStatus: 409 });
  assert.equal((await runOnce({ env, fetcher: failing.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'pause_rejected');
  const stillFailing = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, pauseStatus: 409 });
  const r2 = await runOnce({ env, fetcher: stillFailing.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(r2.trips[0].alert, 'already sent');
  assert.equal(stillFailing.calls.filter((c) => c.path.endsWith('/issues')).length, 0);
  const works = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER });
  const r3 = await runOnce({ env, fetcher: works.fetcher, nowMs: NOW + 10 * 60_000, estop: noEstop, stateFile });
  assert.equal(r3.trips[0].action, 'paused');
  assert.equal(r3.trips[0].alert, 'updated');
  assert.equal(works.calls.filter((c) => c.path.endsWith('/issues')).length, 0, 'no second issue inside the cooldown');
  assert.match(works.calls.find((c) => c.path === '/api/issues/issue-1/comments').body.body, /running jobs were cancelled/);
  // Report mode never retries inside the cooldown.

  const s = { trips: { [B]: { alertedAt: new Date(NOW).toISOString(), action: 'pause_failed' } } };
  assert.deepEqual(decide({ short: new Map([[B, use(90_000_000)]]), base: new Map(), baseHours: 167, agents, state: s,
    nowMs: NOW + 60_000, cfg: cfg() }), []);

});

test('Codex P1: a failed roster read stops the pass before any write', async () => {
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: {}, agentsStatus: 503 });
  await assert.rejects(runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW,
    estop: noEstop, stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') }), /agents read failed \(HTTP 503\)/);
  assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 0);
});

test('Codex P1: an agent missing from the roster is flagged, never paused', async () => {
  const other = '44444444-4444-4444-8444-444444444444';
  const fake = fakePaperclip({ short: [{ agentId: other, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(r.trips[0].action, 'pause_unknown_agent');
  assert.equal(fake.calls.some((c) => c.path.endsWith('/pause')), false);
});

test('Codex P2: failed pause attempts count toward the cap', async () => {
  const ids = [A, B, '33333333-3333-4333-8333-333333333333', '55555555-5555-4555-8555-555555555555'];
  const fake = fakePaperclip({ short: ids.map((id) => ({ agentId: id, inputTokens: 90_000_000 })), base: [],
    agentRows: ids.map((id, i) => ({ id, name: `agent${i}`, status: 'idle', createdAt: OLD })), pauseStatus: 504 });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/pause')).length, 2);
  assert.deepEqual(r.trips.map((t) => t.action), ['pause_failed', 'pause_failed', 'pause_capped', 'pause_capped']);
});

test('Codex P2: a pause reported as failed but actually applied is reconciled from the roster, not re-sent', async () => {
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [],
    agentRows: [{ id: A, name: 'codex', status: 'paused', createdAt: OLD }] });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(r.trips[0].action, 'paused');
  assert.equal(fake.calls.some((c) => c.path.endsWith('/pause')), false);
});

test('Codex P2: a failed alert is retried on the next pass', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const down = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, issueStatus: 503 });
  assert.equal((await runOnce({ env: ENV, fetcher: down.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].alert, 'failed 503');
  const up = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER });
  const r = await runOnce({ env: ENV, fetcher: up.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  // The saved alert is filed first and starts the cooldown, so the still-running burst is not filed a second time.
  assert.equal(up.calls.filter((c) => c.path.endsWith('/issues')).length, 1);
  assert.equal(r.trips.length, 0);
});

test('Codex P2: ESTOP arriving mid-pass stops the remaining writes', async () => {
  let checks = 0;
  const estop = () => ({ active: ++checks > 1 });
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }, { agentId: B, inputTokens: 80_000_000 }],
    base: [], agentRows: ROSTER });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/pause')).length, 1, 'first pause went out before the stop');
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/issues')).length, 0, 'no alert after the stop');
  assert.equal(r.trips.length, 1);
  assert.equal(r.trips[0].alert, 'estop_hold');
});

test('Codex P1 (round 3): numeric strings are read; unreadable counts never lead to a pause', async () => {
  const m = usageByAgent([{ agentId: A, inputTokens: '1670000000', cachedInputTokens: 0, outputTokens: ' 5 ', costCents: '0' }]);
  assert.equal(m.get(A).tokens, 1_670_000_005);
  assert.equal(m.get(A).unreadable, false);
  assert.equal(usageByAgent([{ agentId: A, inputTokens: '1.6e9' }]).get(A).unreadable, true);
  assert.equal(usageByAgent([{ agentId: A, inputTokens: { n: 1 } }]).get(A).unreadable, true);
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [{ agentId: A, inputTokens: 'lots' }], agentRows: ROSTER });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(r.trips[0].action, 'pause_unknown_agent');
  assert.equal(fake.calls.some((c) => c.path.endsWith('/pause')), false);
  // A string baseline is honoured: 1.67B over 167 h is 10M/h usual, so 30M is under 4x and does not trip.
  const ok = fakePaperclip({ short: [{ agentId: A, inputTokens: 30_000_000 }], base: [{ agentId: A, inputTokens: '1670000000' }], agentRows: ROSTER });
  const r2 = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: ok.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(r2.trips.length, 0);
});

test('Codex P1 (round 3): exemptions match the full roster name, not the 60-character label', () => {
  const long = 'a'.repeat(61);
  const roster = new Map([[A, { id: A, name: long, status: 'idle', createdAt: OLD }]]);
  assert.deepEqual(decide({ short: new Map([[A, use(90_000_000)]]), base: new Map(), baseHours: 167, agents: roster,
    state: { trips: {} }, nowMs: NOW, cfg: cfg({ PAPERCLIP_RUNAWAY_EXEMPT: long.toUpperCase() }) }), []);
});

test('Codex P2 (round 3): ESTOP before the first write leaves no state file; mid-pass saves only what was done', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const before = join(dir, 'before.json');
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER });
  await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: () => ({ active: true }), stateFile: before });
  assert.equal(existsSync(before), false);
  let checks = 0;
  const mid = join(dir, 'mid.json');
  const two = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }, { agentId: B, inputTokens: 80_000_000 }], base: [], agentRows: ROSTER });
  await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: two.fetcher, nowMs: NOW, estop: () => ({ active: ++checks > 1 }), stateFile: mid });
  const saved = JSON.parse(readFileSync(mid, 'utf8')).trips;
  assert.deepEqual(Object.keys(saved), [A]);
  assert.equal(saved[A].action, 'paused');
  assert.equal(saved[A].alertedAt, undefined, 'alert not sent, so it will be retried after the stop');
});

test('Codex P2 (round 3): a failed update comment is kept and retried on later passes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const stateFile = join(dir, 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const first = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, pauseStatus: 409 });
  await runOnce({ env, fetcher: first.fetcher, nowMs: NOW, estop: noEstop, stateFile });
  const pausesNoComment = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, commentStatus: 503 });
  const r2 = await runOnce({ env, fetcher: pausesNoComment.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(r2.trips[0].alert, 'update pending');
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].pendingComment);
  // Next pass: the agent now shows paused and is cooling, so no trip, but the pending comment is still delivered.
  const later = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [],
    agentRows: [{ id: A, name: 'codex', status: 'paused', createdAt: OLD }] });
  await runOnce({ env, fetcher: later.fetcher, nowMs: NOW + 10 * 60_000, estop: noEstop, stateFile });
  assert.equal(later.calls.filter((c) => c.path === '/api/issues/issue-1/comments').length, 1);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].pendingComment, undefined);
});

test('Codex P2 (round 4): switching report to pause pauses a flagged agent inside the cooldown without a second alert', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const stateFile = join(dir, 's.json');
  const burst = { short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER };
  const report = fakePaperclip(burst);
  const r1 = await runOnce({ env: ENV, fetcher: report.fetcher, nowMs: NOW, estop: noEstop, stateFile });
  assert.equal(r1.trips[0].action, 'flagged');
  const paused = fakePaperclip(burst);
  const r2 = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: paused.fetcher,
    nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(r2.trips[0].action, 'paused');
  assert.equal(paused.calls.filter((c) => c.path.endsWith('/pause')).length, 1);
  assert.equal(paused.calls.filter((c) => c.path.endsWith('/issues')).length, 0, 'no second issue inside the cooldown');
});

test('Codex P1 (round 4): a baseline row missing a count is unreadable, never zero, so it cannot cause a pause', async () => {
  assert.equal(usageByAgent([{ agentId: A, cachedInputTokens: 0, outputTokens: 0, costCents: 0 }]).get(A).unreadable, true);
  assert.equal(usageByAgent([{ agentId: A, inputTokens: null, cachedInputTokens: 0, outputTokens: 0, costCents: 0 }]).get(A).unreadable, true);
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const stripped = fakePaperclip({ short: [{ agentId: A, inputTokens: 30_000_000 }],
    base: [{ raw: true, agentId: A, cachedInputTokens: 0, outputTokens: 0, costCents: 0 }], agentRows: ROSTER });
  const r = await runOnce({ env, fetcher: stripped.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(stripped.calls.some((c) => c.path.endsWith('/pause')), false);
  assert.ok(r.trips.every((t) => t.action !== 'paused'));
  // No row for the agent at all is still read as zero use (a valid, quiet baseline).
  assert.equal(usageByAgent([]).size, 0);
});

test('Codex P2 (round 4): a pending pause comment stays with its own alert after a newer alert replaces it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'runaway-'));
  const stateFile = join(dir, 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const burst = { short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER };
  await runOnce({ env, fetcher: fakePaperclip({ ...burst, pauseStatus: 409 }).fetcher, nowMs: NOW, estop: noEstop, stateFile });
  const r2 = await runOnce({ env, fetcher: fakePaperclip({ ...burst, commentStatus: 503 }).fetcher, nowMs: NOW + 5 * 60_000,
    estop: noEstop, stateFile });
  assert.equal(r2.trips[0].alert, 'update pending');
  // Past the cooldown a fresh alert replaces alertIssueId; simulate that, then let the comment land.
  const s = JSON.parse(readFileSync(stateFile, 'utf8'));
  s.trips[A].alertIssueId = 'issue-NEW';
  writeFileSync(stateFile, JSON.stringify(s));
  const later = fakePaperclip({ short: [], base: [], agentRows: ROSTER });
  await runOnce({ env, fetcher: later.fetcher, nowMs: NOW + 7 * HOUR, estop: noEstop, stateFile });
  const comment = later.calls.find((c) => c.path.endsWith('/comments'));
  assert.equal(comment.path, '/api/issues/issue-1/comments');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].pendingComment, undefined);
});

test('Codex bot P2: a pause withheld for missing agent details is retried once the details recover, without a second alert', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const short = [{ agentId: A, inputTokens: 90_000_000 }];
  const missing = fakePaperclip({ short, base: [], agentRows: [{ id: A, name: 'codex', status: 'idle' }] });
  const r1 = await runOnce({ env, fetcher: missing.fetcher, nowMs: NOW, estop: noEstop, stateFile });
  assert.equal(r1.trips[0].action, 'pause_unknown_agent');
  const recovered = fakePaperclip({ short, base: [], agentRows: ROSTER });
  const r2 = await runOnce({ env, fetcher: recovered.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(r2.trips[0].action, 'paused');
  assert.equal(recovered.calls.filter((c) => c.path.endsWith('/issues')).length, 0, 'no second issue inside the cooldown');
});

test('Codex bot P2: a failed alert after a pause is retried on later passes even when the burst has ended', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const down = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, issueStatus: 503 });
  const r1 = await runOnce({ env, fetcher: down.fetcher, nowMs: NOW, estop: noEstop, stateFile });
  assert.equal(r1.trips[0].action, 'paused');
  assert.match(r1.trips[0].alert, /failed/);
  // The burst has left the window (no usage), and the issues API is back.
  const quiet = fakePaperclip({ short: [], base: [], agentRows: ROSTER.map((a) => ({ ...a, status: a.id === A ? 'paused' : a.status })) });
  await runOnce({ env, fetcher: quiet.fetcher, nowMs: NOW + 2 * HOUR, estop: noEstop, stateFile });
  const filed = quiet.calls.filter((c) => c.path.endsWith('/issues'));
  assert.equal(filed.length, 1);
  assert.match(filed[0].body.description, /running jobs were cancelled/);
  const s = JSON.parse(readFileSync(stateFile, 'utf8')).trips[A];
  assert.equal(s.pendingAlert, undefined);
  assert.equal(s.alertIssueId, 'issue-1');
  // Delivered once only.
  const again = fakePaperclip({ short: [], base: [], agentRows: ROSTER });
  await runOnce({ env, fetcher: again.fetcher, nowMs: NOW + 3 * HOUR, estop: noEstop, stateFile });
  assert.equal(again.calls.filter((c) => c.path.endsWith('/issues')).length, 0);
});

test('Codex bot P2: ESTOP after a pause keeps the alert and files it once ESTOP clears', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  let checks = 0;
  const lateEstop = () => ({ active: ++checks > 1 }); // clear for the pause, set before the alert
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER });
  const r1 = await runOnce({ env, fetcher: fake.fetcher, nowMs: NOW, estop: lateEstop, stateFile });
  assert.equal(r1.trips[0].action, 'paused');
  assert.equal(r1.trips[0].alert, 'estop_hold');
  assert.equal(fake.calls.filter((c) => c.path.endsWith('/issues')).length, 0);
  const cleared = fakePaperclip({ short: [], base: [], agentRows: ROSTER });
  await runOnce({ env, fetcher: cleared.fetcher, nowMs: NOW + HOUR * 2, estop: noEstop, stateFile });
  const filed = cleared.calls.filter((c) => c.path.endsWith('/issues'));
  assert.equal(filed.length, 1);
  assert.match(filed[0].body.description, /running jobs were cancelled/);
});

test('Codex P1 (round 5): a failed alert never leads to a second pause after a manual resume', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const burst = { short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, issueStatus: 503 };
  const first = fakePaperclip(burst);
  assert.equal((await runOnce({ env, fetcher: first.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'paused');
  // Josh resumes the agent (roster shows idle); issues are still down and the same usage is still in the window.
  const after = fakePaperclip(burst);
  await runOnce({ env, fetcher: after.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(after.calls.filter((c) => c.path.endsWith('/pause')).length, 0, 'no second pause');
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].pendingAlert, 'alert still queued');
});

test('Codex P1 (round 5): usage on a row without an agent id withholds every pause', async () => {
  const m = usageByAgent([{ inputTokens: 5, cachedInputTokens: 0, outputTokens: 0, costCents: 0 }]);
  assert.equal(m.unattributed, true);
  assert.equal(usageByAgent([{ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costCents: 0 }]).unattributed, false);
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 30_000_000 }],
    base: [{ inputTokens: 1_670_000_000 }], agentRows: ROSTER });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  assert.equal(fake.calls.some((c) => c.path.endsWith('/pause')), false);
  assert.ok(r.trips.every((t) => t.action !== 'paused'));
});

test('Codex P2 (round 5): a retried alert is rebuilt as paused when the roster shows the pause landed', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const lost = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, pauseStatus: 503, issueStatus: 503 });
  assert.equal((await runOnce({ env, fetcher: lost.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'pause_failed');
  const later = fakePaperclip({ short: [], base: [], agentRows: ROSTER.map((a) => (a.id === A ? { ...a, status: 'paused' } : a)) });
  await runOnce({ env, fetcher: later.fetcher, nowMs: NOW + 2 * HOUR, estop: noEstop, stateFile });
  const filed = later.calls.filter((c) => c.path.endsWith('/issues'));
  assert.equal(filed.length, 1);
  assert.match(filed[0].body.title, /paused/);
  assert.match(filed[0].body.description, /shows this agent as paused/);
  assert.doesNotMatch(filed[0].body.description, /still running|Paperclip paused this agent/);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].action, 'paused');
});

test('Codex P1 (round 6): a pause confirmed from the roster keeps its cooldown even while alerts keep failing', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const burst = [{ agentId: A, inputTokens: 90_000_000 }];
  const lost = fakePaperclip({ short: burst, base: [], agentRows: ROSTER, pauseStatus: 503, issueStatus: 503 });
  assert.equal((await runOnce({ env, fetcher: lost.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'pause_failed');
  // Next pass: roster shows paused, no usage row, issues still down.
  const seen = fakePaperclip({ short: [], base: [], agentRows: ROSTER.map((a) => (a.id === A ? { ...a, status: 'paused' } : a)), issueStatus: 503 });
  await runOnce({ env, fetcher: seen.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  const s = JSON.parse(readFileSync(stateFile, 'utf8')).trips[A];
  assert.equal(s.action, 'paused');
  assert.ok(s.pausedAt);
  // Josh resumes; the same burst is read again inside the window; issues still down: no second pause.
  const again = fakePaperclip({ short: burst, base: [], agentRows: ROSTER, issueStatus: 503 });
  await runOnce({ env, fetcher: again.fetcher, nowMs: NOW + 10 * 60_000, estop: noEstop, stateFile });
  assert.equal(again.calls.filter((c) => c.path.endsWith('/pause')).length, 0);
});

test('Codex P2 (round 6): report mode never claims a pause when someone paused the agent by hand', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const down = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, issueStatus: 503 });
  assert.equal((await runOnce({ env: ENV, fetcher: down.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'flagged');
  const manual = fakePaperclip({ short: [], base: [], agentRows: ROSTER.map((a) => (a.id === A ? { ...a, status: 'paused' } : a)) });
  await runOnce({ env: ENV, fetcher: manual.fetcher, nowMs: NOW + HOUR, estop: noEstop, stateFile });
  const filed = manual.calls.filter((c) => c.path.endsWith('/issues'));
  assert.equal(filed.length, 1);
  assert.match(filed[0].body.description, /Report mode: nothing was paused/);
  assert.doesNotMatch(filed[0].body.description, /cancelled/);
  assert.equal(manual.calls.filter((c) => c.path.endsWith('/pause')).length, 0);
});

test('Codex P1 (round 7): a pause with no clear reply starts the cooldown even if Josh resumes before the next read', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const burst = [{ agentId: A, inputTokens: 90_000_000 }];
  const lost = fakePaperclip({ short: burst, base: [], agentRows: ROSTER, pauseStatus: 0, issueStatus: 503 });
  assert.equal((await runOnce({ env, fetcher: lost.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'pause_failed');
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].pausedAt);
  // Josh resumed before the next pass, so the roster never shows paused; same burst, alerts still down.
  const again = fakePaperclip({ short: burst, base: [], agentRows: ROSTER, issueStatus: 503 });
  await runOnce({ env, fetcher: again.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(again.calls.filter((c) => c.path.endsWith('/pause')).length, 0);
  // The alert is still retried on its own.
  assert.equal(again.calls.filter((c) => c.path.endsWith('/issues')).length, 1);
});

test('Codex P2 (round 7): a refused pause is never reported as paused, even if someone pauses the agent by hand', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const refused = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [], agentRows: ROSTER, pauseStatus: 403, issueStatus: 503 });
  assert.equal((await runOnce({ env, fetcher: refused.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'pause_rejected');
  const manual = fakePaperclip({ short: [], base: [], agentRows: ROSTER.map((a) => (a.id === A ? { ...a, status: 'paused' } : a)) });
  await runOnce({ env, fetcher: manual.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  const filed = manual.calls.filter((c) => c.path.endsWith('/issues'));
  assert.equal(filed.length, 1);
  assert.match(filed[0].body.description, /refused the pause call/);
  assert.doesNotMatch(filed[0].body.description, /cancelled|shows this agent as paused/);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].action, 'pause_rejected');
});

test('an agent already paused when it trips is reported as seen paused, not as paused by this job', async () => {
  const fake = fakePaperclip({ short: [{ agentId: A, inputTokens: 90_000_000 }], base: [],
    agentRows: [{ id: A, name: 'codex', status: 'paused', createdAt: OLD }] });
  await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: fake.fetcher, nowMs: NOW, estop: noEstop,
    stateFile: join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json') });
  const d = fake.calls.find((c) => c.path.endsWith('/issues')).body.description;
  assert.match(d, /shows this agent as paused/);
  assert.doesNotMatch(d, /Paperclip paused this agent/);
});

test('Codex bot P2 (round 7): an ambiguous retried pause is added to the existing alert', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const burst = [{ agentId: A, inputTokens: 90_000_000 }];
  const report = fakePaperclip({ short: burst, base: [], agentRows: ROSTER });
  assert.equal((await runOnce({ env: ENV, fetcher: report.fetcher, nowMs: NOW, estop: noEstop, stateFile })).trips[0].action, 'flagged');
  const unclear = fakePaperclip({ short: burst, base: [], agentRows: ROSTER, pauseStatus: 503 });
  const r = await runOnce({ env: { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' }, fetcher: unclear.fetcher, nowMs: NOW + 5 * 60_000,
    estop: noEstop, stateFile });
  assert.equal(r.trips[0].action, 'pause_failed');
  assert.equal(r.trips[0].alert, 'updated');
  assert.equal(unclear.calls.filter((c) => c.path.endsWith('/issues')).length, 0);
  assert.match(unclear.calls.find((c) => c.path === '/api/issues/issue-1/comments').body.body, /no clear reply/);
  assert.ok(JSON.parse(readFileSync(stateFile, 'utf8')).trips[A].pausedAt);
});

test('Codex P1 (round 8): a pass that dies after the pause call still holds the cooldown and files the alert', async () => {
  const stateFile = join(mkdtempSync(join(tmpdir(), 'runaway-')), 's.json');
  const env = { ...ENV, PAPERCLIP_RUNAWAY_STOP: 'pause' };
  const burst = [{ agentId: A, inputTokens: 90_000_000 }];
  // The pause lands; at the alert POST we take the state file as it is on disk, as if the process died there.
  const first = fakePaperclip({ short: burst, base: [], agentRows: ROSTER });
  let onDisk = null;
  const fetcher = async (url, init) => {
    if (new URL(url).pathname.endsWith('/issues') && onDisk === null) onDisk = readFileSync(stateFile, 'utf8');
    return first.fetcher(url, init);
  };
  await runOnce({ env, fetcher, nowMs: NOW, estop: noEstop, stateFile });
  const saved = JSON.parse(onDisk).trips[A];
  assert.ok(saved.pausedAt);
  assert.ok(saved.pendingAlert);
  writeFileSync(stateFile, onDisk); // restart from the crash-time state
  // Josh resumed; same burst read again 5 min later: no second pause, the alert is filed.
  const again = fakePaperclip({ short: burst, base: [], agentRows: ROSTER });
  await runOnce({ env, fetcher: again.fetcher, nowMs: NOW + 5 * 60_000, estop: noEstop, stateFile });
  assert.equal(again.calls.filter((c) => c.path.endsWith('/pause')).length, 0);
  assert.equal(again.calls.filter((c) => c.path.endsWith('/issues')).length, 1);
});
