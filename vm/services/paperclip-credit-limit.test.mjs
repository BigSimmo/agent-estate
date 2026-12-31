import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { creditConfig, loadState, readBalance, runOnce } from './paperclip-credit-limit.mjs';

const MIDDAY = Date.parse('2026-12-25T04:00:00Z'); // noon in Perth
const NEXT_DAY = Date.parse('2026-12-25T16:05:00Z'); // 00:05 in Perth
const env = { PAPERCLIP_CREDIT_LIMIT: 'on', PAPERCLIP_SWEEPER_WRITER_KEY: 'k', PAPERCLIP_COMPANY_ID: 'c', PAPERCLIP_AGENT_OPS_PROJECT_ID: 'p' };

/** A made-up Paperclip with three agents, and one state file across passes. */
function bench({ runs = [], recent = [], mode = 'on', estop = false, losePauseReply = false, loseResumeReply = false, refusePause = false } = {}) {
  const b = { runs, recent, mode, estop, writes: [], pauses: 0,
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
    if (path.includes('/heartbeat-runs')) return reply(b.recent);
    if (path.endsWith('/issues')) { b.issue = JSON.parse(body); return reply({ id: 'i' }, 201); }
    const agent = b.agents.find((a) => path.includes(`/${a.id}/`));
    if (path.endsWith('/pause') && refusePause) return reply({}, 403);
    if (path.endsWith('/pause')) {
      Object.assign(agent, { status: 'paused', pausedAt: new Date(b.now + (b.pauses += 1)).toISOString() });
      if (losePauseReply) throw new Error('timeout');
    } else {
      Object.assign(agent, { status: 'idle', pausedAt: null });
      if (loseResumeReply) throw new Error('timeout');
    }
    return reply(agent);
  };
  b.pass = (balance, nowMs = MIDDAY) => runOnce({ // b.now is set by the balance read, before any write
    env: { ...env, PAPERCLIP_CREDIT_LIMIT: b.mode }, fetcher, nowMs, stateFile,
    estop: () => ({ active: b.estop }), balance: () => { b.now = nowMs; if (balance === null) throw new Error('made up'); return balance; } });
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
    const list = status === 'scheduled_retry' ? 'recent' : 'runs'; // a waiting retry is not in the live list
    const b = bench({ [list]: [{ agentId: 'id-codex', status }] });
    await b.pass(15000);
    await b.pass(13800);
    assert.deepEqual(b.writes, ['agents/id-openclaw-cloud/pause'], status);
    b[list] = [];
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

test('a resume whose reply was lost does not count as a hand resume', async () => {
  const b = bench({ loseResumeReply: true });
  await b.pass(15000);
  await b.pass(13800);
  await b.pass(13800, NEXT_DAY);
  await b.pass(12600, NEXT_DAY + 600_000);
  await b.pass(12600, NEXT_DAY + 1_200_000);
  assert.equal(b.agent('codex').status, 'paused');
});

test('a balance that stays unreadable raises one task a day and lifts nothing', async () => {
  const b = bench();
  await b.pass(15000);
  await b.pass(13800);
  await b.pass(null);
  assert.equal(b.issue, undefined);
  assert.equal((await b.pass(null, MIDDAY + 3_600_000)).unreadAlert, 'sent');
  assert.match(b.issue.description, /2 Paperclip agents are paused.*release/s);
  assert.equal((await b.pass(null, MIDDAY + 7_200_000)).unreadAlert, undefined);
  assert.equal(b.agent('codex').status, 'paused');
  await b.pass(13800, MIDDAY + 7_800_000);
  assert.equal((await b.pass(null, NEXT_DAY)).unreadAlert, undefined, 'the hour starts again after a good reading');
});

test('only a fresh, whole balance is used', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'credit-')), 'balance.json');
  const at = (ms, more = { credits: 5 }) => { writeFileSync(file, JSON.stringify({ ...more, at: new Date(ms).toISOString() })); return () => readBalance(MIDDAY, file); };
  assert.equal(at(MIDDAY - 60_000)(), 5);
  assert.throws(at(MIDDAY - 600_000), /too old/);
  assert.throws(at(MIDDAY, { error: 'usage.status refused' }), /usage.status refused/);
  assert.throws(at(MIDDAY, { credits: null }), /unreadable/);
});

test('a refused pause is not ours: the task counts no agents, and a pause made by someone else just after it stays', async () => {
  const b = bench({ refusePause: true });
  await b.pass(15000);
  await b.pass(13400);
  assert.match(b.issue.description, /left\. 0 Paperclip agents are paused/);
  Object.assign(b.agent('codex'), { status: 'paused', pausedAt: new Date(MIDDAY + 60_000).toISOString() });
  await b.pass(13400, NEXT_DAY);
  assert.equal(b.agent('codex').status, 'paused');
  assert.equal(b.writes.some((w) => w.endsWith('/resume')), false);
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

test('a zero balance pauses agents and alerts even when daily delta is below pauseAt', async () => {
  const b = bench();
  await b.pass(500);
  const out = await b.pass(0);
  assert.equal(out.alert, 'sent');
  assert.match(b.issue.title, /balance reached 0/);
  assert.deepEqual(b.writes, ['agents/id-codex/pause', 'agents/id-openclaw-cloud/pause', 'companies/c/issues']);
  // Still 0 the next day: keep paused instead of resuming.
  await b.pass(0, NEXT_DAY);
  assert.equal(b.agent('codex').status, 'paused');
  assert.equal(b.writes.some((w) => w.endsWith('/resume')), false);
});

test('200+ historical heartbeat runs never fail closed, while paginated scheduled_retry still blocks pause', async () => {
  const history = Array.from({ length: 200 }, (_, i) => ({ id: `r-${i}`, agentId: 'id-codex', status: 'succeeded' }));
  // Server ignores offset and repeats page 1: must NOT fail closed as runs_unreadable.
  const b1 = bench({ recent: history });
  await b1.pass(15000);
  const out1 = await b1.pass(13800);
  assert.equal(b1.agent('codex').status, 'paused');
  assert.equal(out1.actions.some((a) => a.action === 'runs_unreadable'), false);

  // Server paginates offset=200 and exposes a scheduled_retry on page 2: must wait.
  const stateFile = join(mkdtempSync(join(tmpdir(), 'credit-')), 'state.json');
  const calls = [];
  const fetcher = async (url) => {
    const p = url.split('3101')[1];
    calls.push(p);
    const reply = (json) => ({ ok: true, status: 200, json: async () => json });
    if (p.endsWith('/agents')) return reply([{ id: 'id-codex', name: 'codex', status: 'idle', pausedAt: null }]);
    if (p.includes('/live-runs')) return reply([]);
    if (p.includes('/heartbeat-runs')) {
      return reply(p.includes('offset=200') ? [{ id: 'r-200', agentId: 'id-codex', status: 'scheduled_retry' }] : history);
    }
    throw new Error(`unexpected call ${p}`);
  };
  await runOnce({ env, fetcher, nowMs: MIDDAY, stateFile, estop: () => ({ active: false }), balance: () => 15000 });
  const out2 = await runOnce({ env, fetcher, nowMs: MIDDAY, stateFile, estop: () => ({ active: false }), balance: () => 13800 });
  assert.deepEqual(out2.actions, [{ agent: 'codex', action: 'waiting_for_its_job' }]);
  assert.ok(calls.some((c) => c.includes('offset=200')));

  // Server loops nextCursor even with distinct IDs: must break immediately (2 heartbeat-runs calls) and pause.
  const stateFile3 = join(mkdtempSync(join(tmpdir(), 'credit-')), 'state.json');
  let cursorCalls = 0;
  const fetcher3 = async (url) => {
    const p = url.split('3101')[1];
    const reply = (json) => ({ ok: true, status: 200, json: async () => json });
    if (p.endsWith('/agents')) return reply([{ id: 'id-codex', name: 'codex', status: 'idle', pausedAt: null }]);
    if (p.endsWith('/pause')) return reply({ status: 'paused', pausedAt: new Date(MIDDAY).toISOString() });
    if (p.includes('/live-runs')) return reply([]);
    if (p.includes('/heartbeat-runs')) {
      cursorCalls++;
      return reply({
        runs: Array.from({ length: 200 }, (_, i) => ({ id: `c-${cursorCalls}-${i}`, agentId: 'id-codex', status: 'succeeded' })),
        nextCursor: 'loop-cursor',
      });
    }
    throw new Error(`unexpected call ${p}`);
  };
  await runOnce({ env, fetcher: fetcher3, nowMs: MIDDAY, stateFile: stateFile3, estop: () => ({ active: false }), balance: () => 15000 });
  const out3 = await runOnce({ env, fetcher: fetcher3, nowMs: MIDDAY, stateFile: stateFile3, estop: () => ({ active: false }), balance: () => 13800 });
  assert.equal(cursorCalls, 2);
  assert.deepEqual(out3.actions, [{ agent: 'codex', action: 'paused' }]);
});

test('the balance reader takes one credit balance and refuses anything else', () => {
  const file = fileURLToPath(new URL('../worker/adapters/openclaw-credit-balance.py', import.meta.url));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const read = (payload) => execFileSync(py, ['-c', `import importlib.util as u, json, sys
s = u.spec_from_file_location("r", sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
try: print(m.credits_from(json.loads(sys.argv[2])))
except ValueError: print("refused")`, file, JSON.stringify(payload)], { encoding: 'utf8' }).trim();
  const row = (amount, unit = 'credits') => ({ type: 'balance', unit, amount });
  assert.equal(read({ providers: [{ billing: [row(15374.84)] }] }), '15374.84');
  for (const billing of [[], [row(1), row(2)], [row('5')], [row(5, 'usd')], [row(true)]]) assert.equal(read({ providers: [{ billing }] }), 'refused');

  // Validates sys.argv[1] and writes through a PID-suffixed .tmp path.
  const checkCli = execFileSync(py, ['-c', `import importlib.util as u, json, os, pathlib, sys, tempfile
script = sys.argv[1]
s = u.spec_from_file_location("r", script); m = u.module_from_spec(s); s.loader.exec_module(m)
with tempfile.TemporaryDirectory() as d:
    target = pathlib.Path(d) / "balance.json"
    sys.argv = [script]
    assert m.main() == 2
    sys.argv = [script, "   "]
    assert m.main() == 2
    seen = []
    real_replace = os.replace
    def spy(src, dst):
        seen.append(str(src))
        return real_replace(src, dst)
    m.read = lambda: {"credits": 12.5}
    os.replace = spy
    try:
        sys.argv = [script, str(target)]
        assert m.main() == 0
    finally:
        os.replace = real_replace
    assert len(seen) == 1 and seen[0].endswith(f".{os.getpid()}.tmp")
    assert json.loads(target.read_text(encoding="utf-8"))["credits"] == 12.5
print("CLI_OK")`, file], { encoding: 'utf8' }).trim();
  assert.equal(checkCli, 'CLI_OK');
});

test('same-day refusal cannot pause an idle agent from an earlier reading', async () => {
  const b = bench({estop:true});
  await b.pass(15000);
  await b.pass(13800);
  b.estop = false;
  const out = await b.pass(null, MIDDAY + 600000);
  assert.deepEqual(b.writes, []);
  assert.deepEqual(out.actions, []);
  assert.equal(out.balance, undefined);
  assert.equal(out.used, undefined);
  assert.equal((await b.pass(13800, MIDDAY + 1200000)).used, 1200);
  assert.equal(b.pauses, 2);
});

test('same-day refusal cannot retry an automatic resume', async () => {
  const b = bench();
  await b.pass(15000);
  await b.pass(13800);
  b.estop = true;
  await b.pass(13800, NEXT_DAY);
  b.estop = false;
  b.writes.length = 0;
  await b.pass(null, NEXT_DAY + 600000);
  assert.deepEqual(b.writes, []);
  await b.pass(13800, NEXT_DAY + 1200000);
  assert.equal(b.writes.filter(p => p.endsWith('/resume')).length, 2);
});

test('credit refusal preserves only recognised status codes and never replays the request', () => {
  const file = fileURLToPath(new URL('../worker/adapters/openclaw-credit-balance.py', import.meta.url));
  const py = process.platform === 'win32' ? 'python' : 'python3';
  execFileSync(py, ['-B', '-c', `import runpy, sys, types
reader = runpy.run_path(sys.argv[1])
class Refused(ValueError):
    pass
class Gateway:
    def connect(self, deadline):
        calls.append("connect")
        raise failure
    def close(self):
        calls.append("close")
sys.modules["watchdog_gw"] = types.SimpleNamespace(GW=Gateway, UpstreamRefused=Refused)
for code in ["401", "403", "429", "503", "200", "403 private", None]:
    calls = []
    failure = Refused("private")
    failure.status = code
    result = reader["read"]()
    expected = "UpstreamRefused HTTP " + code if code in ("401","403","429","503") else "UpstreamRefused"
    assert result == {"error":expected}, result
    assert calls == ["connect","close"]
failure = ValueError("private")
assert reader["read"]() == {"error":"ValueError"}
`, file]);
});
