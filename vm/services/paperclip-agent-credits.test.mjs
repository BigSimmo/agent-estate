import assert from 'node:assert/strict';
import test from 'node:test';
import { agentsOutOfCredits, creditsNotice, parseReset } from './paperclip-agent-credits.mjs';
import { agentDriftChanges } from './paperclip-sweeper.mjs';

const H = 3_600_000;
const AT = Date.parse('2026-12-20T05:55:26Z');
const RESET = Date.parse('2026-12-24T00:00:00Z');
// Word for word from a failed claude-cli run.
const WEEKLY = "You've hit your weekly limit · resets Dec 24, 8am (Australia/Perth) · out of usage credits";
const run = (id, at, text = WEEKLY, status = 'failed') => ({ id, status, finishedAt: new Date(at).toISOString(), errorCode: 'adapter_failed', error: 'Process exited with code 1', stdoutExcerpt: text });
const claude = { id: 'a1', name: 'claude-cli', status: 'error' };
const reader = (runs, calls = []) => async (path) => {
  calls.push(path);
  if (!runs) return null;
  if (path.includes('/heartbeat-runs?')) return runs.map(({ stdoutExcerpt, ...r }) => r); // the list omits output
  return runs.find((r) => path.endsWith(`/${r.id}`)) ?? null;
};
const check = (over) => agentsOutOfCredits({ agents: [claude], companyId: 'co', nowMs: AT + H, get: reader([run('r1', AT)]), ...over });

test('real credits notices count; other failures do not', () => {
  assert.deepEqual(creditsNotice(run('r', AT), AT), { kind: 'plan_limit', until: RESET });
  // Grok's own words, as they reach the run record on 31 Dec 2026.
  const grok = 'Error: Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}';
  assert.equal(creditsNotice(run('r', AT, grok), AT)?.kind, 'no_credit');
  assert.equal(creditsNotice(run('r', AT, 'The fix handles "API error (status 402 Payment Required)" now.'), AT), null);
  for (const line of ['Credit balance is too low', '[codex] error: insufficient_quota', 'billing_hard_limit_reached', 'error: credit_limit_exceeded', 'insufficient_balance']) assert.equal(creditsNotice(run('r', AT, line), AT)?.kind, 'no_credit', line);
  for (const line of ['HTTP 429 Too Many Requests', 'Error: rate limit exceeded', '[remote-run] queue_unclaimed', 'ESTOP active', '',
    "The note says you've hit your weekly limit.", 'The docs mention billing_hard_limit_reached.', 'You exceeded your current quota, please retry in 38s.']) assert.equal(creditsNotice(run('r', AT, line), AT), null, line);
  assert.equal(parseReset('try again in 1 day and 2 hours', AT), AT + 26 * H);
});

test('an agent out of credits is not announced as down, nor as recovered', async () => {
  const a = await check({});
  assert.deepEqual([...a.out], ['a1']);
  assert.deepEqual(agentDriftChanges([claude], {}, AT + H, a.out), { changes: [], next: {} });
  assert.deepEqual(a.next.log.map((l) => [l.agent, l.event, l.until]), [['claude-cli', 'out', '2026-12-24T00:00:00.000Z']]);
  // Unreadable runs leave what is known in place; the same run isn't read or logged again.
  const calls = [];
  const b = await check({ prior: a.next, get: reader(null) });
  const c = await check({ prior: b.next, get: reader([run('r1', AT)], calls) });
  assert.deepEqual([b.out.size, c.out.size, c.next.log.length, calls.length], [1, 1, 1, 1]);
  const idle = { ...claude, status: 'idle' };
  const d = await check({ agents: [idle], prior: c.next, nowMs: RESET + 2 * H, get: reader([run('r2', RESET + H, '', 'succeeded')]) });
  assert.equal(d.out.size, 0);
  assert.equal(d.next.log.at(-1).event, 'back');
  assert.deepEqual(agentDriftChanges([idle], {}, RESET + 2 * H, d.out).changes, []);
});

test('real faults, unreadable runs and agents that never come back are announced', async () => {
  for (const get of [reader([run('r1', AT, 'TypeError: boom')]), reader(null)]) {
    const { out } = await check({ get });
    assert.equal(agentDriftChanges([claude], {}, AT, out).changes[0].reason, 'agent_error');
  }
  const { next: prior } = await check({});
  const issues = [{ status: 'todo', assigneeAgentId: 'a1', updatedAt: new Date(RESET - H).toISOString() }];
  assert.equal((await check({ prior, issues, nowMs: RESET + H })).out.size, 1);
  assert.equal((await check({ prior, issues, nowMs: RESET + 2 * H })).out.size, 0);
  assert.equal((await check({ prior, nowMs: RESET + 23 * H })).out.size, 1);
  assert.equal((await check({ prior, nowMs: RESET + 24 * H })).out.size, 0);
  // It then failed for another reason: that is a fault again.
  const other = await check({ prior, get: reader([run('r2', AT + H, 'TypeError: boom')]) });
  assert.equal(other.out.size, 0);
  assert.equal(other.next.log.at(-1).event, 'unproven');
});

test('healthy agents cost no extra reads', async () => {
  const calls = [];
  await check({ agents: [{ ...claude, status: 'idle' }], get: reader([], calls) });
  assert.equal(calls.length, 0);
});
