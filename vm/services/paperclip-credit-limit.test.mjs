import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { creditConfig, loadState, runOnce } from './paperclip-credit-limit.mjs';

const MIDDAY = Date.parse('2026-12-25T04:00:00Z'); // noon in Perth
const NEXT_DAY = Date.parse('2026-12-25T16:05:00Z'); // 00:05 in Perth
const env = { PAPERCLIP_CREDIT_LIMIT: 'on', PAPERCLIP_SWEEPER_WRITER_KEY: 'k', PAPERCLIP_COMPANY_ID: 'c', PAPERCLIP_AGENT_OPS_PROJECT_ID: 'p' };

/** A made-up Paperclip with three agents, and one state file across passes. */
function bench({ runs = [], mode = 'on', estop = false, losePauseReply = false } = {}) {
  const b = { runs, mode, estop, writes: [], pauses: 0,
    agents: ['codex', 'openclaw-cloud', 'antigravity'].map((name) => ({ id: `id-${name}`, name, status: 'idle', pausedAt: null })) };
  const stateFile = join(mkdtempSync(join(tmpdir(), 'credit-')), 'state.json');
  b.stateFile = stateFile;
  b.agent = (name) => b.agents.find((a) => a.name === name);
  const fetcher = async (url, { method, body }) => {
    const path = url.split('3101')[1];
    const reply = (json, status = 200) => ({ ok: status < 300, status, json: async () => json });
    if (method === 'POST') b.writes.push(path.replace('/api/', ''));
    if (path.endsWith('/agents')) return reply(structuredClone(b.agents));
    if (path.includes('/live-runs')) return reply(b.runs);
    if (path.endsWith('/issues')) { b.issue = JSON.parse(body); return reply({ id: 'i' }, 201); }
    const agent = b.agents.find((a) => path.includes(`/${a.id}/`));
    if (path.endsWith('/pause')) {
      Object.assign(agent, { status: 'paused', pausedAt: `t${b.pauses += 1}` });
      if (losePauseReply) throw new Error('timeout');
    } else Object.assign(agent, { status: 'idle', pausedAt: null });
    return reply(agent);
  };
  b.pass = (balance, nowMs = MIDDAY) => runOnce({ env: { ...env, PAPERCLIP_CREDIT_LIMIT: b.mode }, fetcher, nowMs, stateFile,
    estop: () => ({ active: b.estop }), balance: async () => { if (balance === null) throw new Error('made up'); return balance; } });
  return b;
}

test('settings: report by default, and the pause point never sits above the limit', () => {
  assert.equal(creditConfig({}).mode, 'report');
  assert.equal(creditConfig({ PAPERCLIP_CREDIT_LIMIT: 'kill' }).mode, 'report');
  assert.deepEqual([creditConfig({}).limit, creditConfig({}).pauseAt], [1500, 1100]);
  assert.equal(creditConfig({ PAPERCLIP_CREDIT_PAUSE_AT: '9000' }).pauseAt, 1500);
  assert.equal(creditConfig({ PAPERCLIP_CREDIT_PAUSE_AT: 'junk' }).pauseAt, 1100);
});

test('pauses only the ChatGPT agents at the pause point and resumes them the next day', async () => {
  const b = bench();
  await b.pass(15000);
  assert.equal((await b.pass(13901)).used, 1099);
  assert.deepEqual(b.writes, []);
  await b.pass(13900);
  assert.deepEqual(b.writes, ['agents/id-codex/pause', 'agents/id-openclaw-cloud/pause']);
  await b.pass(13900);
  assert.equal(b.writes.length, 2, 'not paused twice');
  assert.equal((await b.pass(13895, NEXT_DAY)).used, 5);
  assert.deepEqual(b.writes.slice(2), ['agents/id-codex/resume', 'agents/id-openclaw-cloud/resume']);
  assert.equal((await b.pass(13890, NEXT_DAY)).paused, 0);
});

test('never pauses an agent that has a job, and pauses it once the job is over', async () => {
  for (const status of ['running', 'queued', 'scheduled_retry']) {
    const b = bench({ runs: [{ agentId: 'id-codex', status }] });
    await b.pass(15000);
    await b.pass(13800);
    assert.deepEqual(b.writes, ['agents/id-openclaw-cloud/pause'], status);
    b.runs = [];
    await b.pass(13800);
    assert.equal(b.agent('codex').status, 'paused');
  }
});

test('an unreadable or full list of runs pauses nobody', async () => {
  for (const runs of [{ error: 'x' }, Array.from({ length: 200 }, () => ({ agentId: 'other', status: 'running' }))]) {
    const b = bench({ runs });
    await b.pass(15000);
    await b.pass(13800);
    assert.deepEqual(b.writes, []);
  }
});

test('a pause made by someone else is never lifted', async () => {
  const b = bench();
  Object.assign(b.agent('codex'), { status: 'paused', pausedAt: 'theirs' });
  await b.pass(15000);
  await b.pass(13800);
  Object.assign(b.agent('openclaw-cloud'), { pausedAt: 'theirs later' });
  await b.pass(13800, NEXT_DAY);
  assert.deepEqual(b.writes, ['agents/id-openclaw-cloud/pause']);
});

test('an agent someone resumed by hand is left running for the day, then limited again the next day', async () => {
  const b = bench();
  await b.pass(15000);
  await b.pass(13800);
  Object.assign(b.agent('codex'), { status: 'idle', pausedAt: null });
  await b.pass(13800);
  await b.pass(13700);
  assert.equal(b.agent('codex').status, 'idle');
  await b.pass(12500, NEXT_DAY);
  assert.equal(b.agent('codex').status, 'paused');
});

test('a pause whose reply was lost is still ours to lift', async () => {
  const b = bench({ losePauseReply: true });
  await b.pass(15000);
  assert.equal((await b.pass(13800)).failed, true);
  await b.pass(13800, NEXT_DAY);
  assert.equal(b.agent('codex').status, 'idle');
});

test('a pause that never reached Paperclip is tried again, not mistaken for a hand resume', async () => {
  const b = bench();
  await b.pass(15000);
  writeFileSync(b.stateFile, JSON.stringify({ ...loadState(b.stateFile), paused: { 'id-codex': { at: 'made up' } } }));
  await b.pass(13800);
  await b.pass(13800);
  assert.equal(b.agent('codex').status, 'paused');
});

test('an unreadable balance changes nothing, even after midnight', async () => {
  const b = bench();
  await b.pass(15000);
  await b.pass(13800);
  const out = await b.pass(null, NEXT_DAY);
  assert.equal(out.problem, 'made up');
  assert.equal(b.writes.length, 2);
  const first = bench();
  assert.equal((await first.pass(null)).problem, 'made up');
  assert.deepEqual(first.writes, []);
});

test('a purchase or refund never hides credits already used', async () => {
  const b = bench();
  await b.pass(15000);
  await b.pass(14000);
  assert.equal((await b.pass(20000)).used, 1000);
  assert.equal((await b.pass(19900)).used, 1100);
});

test('one task a day when the whole account passes the limit', async () => {
  const b = bench();
  await b.pass(15000);
  await b.pass(13501);
  assert.equal(b.issue, undefined);
  assert.equal((await b.pass(13500)).alert, 'sent');
  assert.equal(b.issue.assigneeAgentId, null);
  assert.equal((await b.pass(13000)).alert, undefined);
});

test('report mode and an emergency stop write nothing; release gives every agent back', async () => {
  for (const setup of [{ mode: 'report' }, { estop: true }]) {
    const b = bench(setup);
    await b.pass(15000);
    assert.equal((await b.pass(13800)).actions.length, 2);
    assert.deepEqual(b.writes, []);
  }
  const b = bench();
  await b.pass(15000);
  await b.pass(13800);
  b.mode = 'release';
  assert.equal((await b.pass(null)).paused, 0);
  assert.equal(b.agent('codex').status, 'idle');
});

test('a damaged state file stops the job instead of starting the day again', async () => {
  const b = bench();
  writeFileSync(b.stateFile, '{broken');
  assert.throws(() => loadState(b.stateFile));
  await assert.rejects(b.pass(15000));
});

test('the balance reader takes one credit balance and refuses anything else', () => {
  const file = new URL('../worker/adapters/openclaw-credit-balance.py', import.meta.url).pathname;
  const read = (payload) => execFileSync('python3', ['-c', `import importlib.util as u, json, sys
s = u.spec_from_file_location("r", sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
try: print(m.credits_from(json.loads(sys.argv[2])))
except ValueError: print("refused")`, file, JSON.stringify(payload)], { encoding: 'utf8' }).trim();
  const row = (amount, unit = 'credits') => ({ type: 'balance', unit, amount });
  assert.equal(read({ providers: [{ billing: [row(15374.84)] }] }), '15374.84');
  for (const billing of [[], [row(1), row(2)], [row('5')], [row(5, 'usd')], [row(true)]]) assert.equal(read({ providers: [{ billing }] }), 'refused');
});
