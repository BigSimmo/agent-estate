import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEVER_STARTED } from './paperclip-availability.mjs';

// Only the stalled-body cases should exercise a deliberately short deadline.
async function runShim(handler, onSpawn, requestMs = 1000, extraEnv = {}, shim = fileURLToPath(new URL('./paperclip-remote-run.mjs', import.meta.url))) {
  const server = createServer((req, res) => { req.resume(); handler(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const child = spawn(process.execPath, [shim], {
      timeout: 8000, killSignal: 'SIGKILL', env: {
        PAPERCLIP_REMOTE_RUN_SIDECAR: `http://127.0.0.1:${server.address().port}`,
        PAPERCLIP_REMOTE_RUN_REQUEST_TIMEOUT_MS: String(requestMs), PAPERCLIP_REMOTE_RUN_POLL_MS: '5', PAPERCLIP_RUN_ID: 'synthetic', PAPERCLIP_API_KEY: 'fixture', ...extraEnv,
      },
    });
    onSpawn?.(child);
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, 'shim must exit without the test kill guard');
    return code;
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
}

const queued = (res) => res.writeHead(202).end(JSON.stringify({ ok: true, status: 'queued' }));
const status = (res, fields) => res.end(JSON.stringify({ ok: true, runId: 'synthetic', ...fields }));

test('worker text stays out of process logs; a real failure keeps its code', async () => {
  let output = '';
  const result = await runShim((req, res) => {
    if (req.method === 'POST') queued(res);
    else status(res, { status: 'failed', exitCode: 124, summary: 'synthetic-private-result' });
  }, child => {
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  });
  assert.equal(result, 124);
  assert.doesNotMatch(output, /synthetic-private-result/);
  assert.match(output, /status: failed/);
});

test('only a valid final cooldown marker survives, never a queue expiry', async () => {
  const cooldown = '[claude-cli cooldown] 1:20pm (Australia/Perth)';
  for (const [reason, expected] of [[undefined, cooldown + '\n'], ['queue_unclaimed', '']]) {
    let stdout = '';
    const code = await runShim((req, res) => {
      if (req.method === 'POST') queued(res);
      else status(res, { status: 'failed', exitCode: 75, reason, summary: `synthetic-private-result\n${cooldown}\n` });
    }, child => child.stdout.on('data', chunk => { stdout += chunk; }));
    assert.equal(code, 75);
    assert.equal(stdout, expected);
  }
});

test('a lost run is not automatically submitted a second time', async () => {
  let registrations = 0;
  assert.equal(await runShim((req, res) => {
    if (req.method === 'POST') { registrations++; queued(res); }
    else res.writeHead(404).end('{}');
  }), 4);
  assert.equal(registrations, 1);
});

test('registration conflict recovers only the authenticated matching run', async () => {
  for (const [fields, expected] of [
    [[{ status: 'queued' }, { status: 'leased' }, { status: 'done', exitCode: 0 }], 0],
    [[{ status: 'done', exitCode: 0, runId: 'other' }], 4],
    [null, 4],
  ]) {
    const requests = [];
    let reads = 0;
    const code = await runShim((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'POST') res.writeHead(409).end('{}');
      else if (fields) status(res, fields[Math.min(reads++, fields.length - 1)]);
      else res.writeHead(404).end('{}');
    });
    assert.equal(code, expected);
    assert.equal(requests.filter(request => request.startsWith('POST')).length, 1);
    assert.ok(requests.includes('GET /remote-runs/synthetic'));
  }
});

test('only worker queue expiry is reported to the sweeper as unclaimed', async () => {
  const { classifyStaleIssue } = await import('./paperclip-sweeper.mjs');
  for (const [reason, code, expected] of [
    ['queue_unclaimed', 75, 'queue_unclaimed'], ['queue_wait_exceeded', 75, 'queue_unclaimed'],
    ['availability_hold', 69, undefined], [undefined, 75, undefined],
  ]) {
    let stderrExcerpt = '';
    const exitCode = await runShim((req, res) => {
      if (req.method === 'POST') setTimeout(() => queued(res), 125);
      else status(res, { status: 'failed', exitCode: code, reason, summary: 'queue_unclaimed' });
    }, child => child.stderr.on('data', chunk => { stderrExcerpt += chunk; }));
    assert.equal(exitCode, code);
    if (reason === 'availability_hold') assert.match(stderrExcerpt, /^\[remote-run\] availability_hold$/m);
    const now = Date.now();
    const issue = { id: 'task', status: 'todo', updatedAt: new Date(now).toISOString() };
    const snapshot = { status: 'failed', exitCode, stderrExcerpt };
    const result = classifyStaleIssue(issue, new Map(), now, {}, new Map([[issue.id, snapshot]]));
    assert.equal(result.reason, expected);
    assert.notEqual(result.action, 'rewake');
  }
});

for (const [label, fields, code] of [
  ['unsigned Windows failure', { status: 'failed', exitCode: 3221225477 }, 1],
  ['signed Windows failure', { status: 'failed', exitCode: -1073741819 }, 1],
  ['confirmed success', { status: 'done', exitCode: 0 }, 0],
  ['contradictory success', { status: 'done', exitCode: 7 }, 4],
  ['wrong run', { status: 'done', exitCode: 0, runId: 'other' }, 4],
  ['exit-code wrap', { status: 'failed', exitCode: 256 }, 1],
  ['queue timeout', { status: 'failed', exitCode: 124 }, 124],
]) {
  test(label, async () => {
    assert.equal(await runShim((req, res) => {
      if (req.method === 'POST') queued(res); else status(res, fields);
    }), code);
  });
}

const stalledPhases = ['register', 'poll', 'cancel'];
if (process.platform !== 'win32') stalledPhases.push('signal-cancel');

for (const phase of stalledPhases) {
  test(`shim bounds stalled ${phase} response bodies`, async () => {
    let child;
    let registrations = 0;
    let cancellations = 0;
    const code = await runShim((req, res) => {
      if (req.url.endsWith('/cancel')) cancellations++;
      else if (req.method === 'POST') {
        registrations++;
        if (phase !== 'register') return queued(res);
      } else if (phase === 'cancel') {
        // A definitive poll failure enters cancellation on Windows and POSIX.
        return res.writeHead(403).end('{}');
      } else if (phase === 'signal-cancel') {
        child.kill('SIGTERM');
      }
      res.writeHead(200).write('{');
    // Allow the initial registration to finish even on a busy runner.
    }, (proc) => { child = proc; }, 1000);
    assert.equal(code, phase === 'signal-cancel' ? 143 : 4);
    assert.equal(registrations, 1);
    assert.equal(cancellations, 1);
  });
}

test('a sidecar outage during registration and polling is ridden out', async () => {
  let posts = 0, gets = 0;
  const code = await runShim((req, res) => {
    if (req.method === 'POST') { if (++posts < 3) return res.destroy(); return queued(res); }
    if (++gets < 3) return res.writeHead(503).end('{}');
    status(res, { status: 'done', exitCode: 0 });
  }, undefined, 1000, { PAPERCLIP_REMOTE_RUN_BACKOFF_MS: '5', PAPERCLIP_REMOTE_RUN_OUTAGE_MS: '3000' });
  assert.equal(code, 0);
  assert.equal(posts, 3);
  assert.ok(gets >= 3);
});

test('an outage longer than the window still fails and cancels', async () => {
  let cancels = 0;
  const code = await runShim((req, res) => {
    if (req.url.endsWith('/cancel')) cancels++;
    if (req.method === 'POST' && !req.url.endsWith('/cancel')) return queued(res);
    res.writeHead(503).end('{}');
  }, undefined, 1000, { PAPERCLIP_REMOTE_RUN_BACKOFF_MS: '5', PAPERCLIP_REMOTE_RUN_OUTAGE_MS: '1000' });
  assert.equal(code, 4);
  assert.ok(cancels >= 1);
});

test('registration HTTP 503 is retried and a later 202 proceeds', async () => {
  let posts = 0;
  const code = await runShim((req, res) => {
    if (req.method === 'POST' && !req.url.endsWith('/cancel')) {
      if (++posts < 3) return res.writeHead(503).end(JSON.stringify({ error: 'upstream_timeout' }));
      return queued(res);
    }
    status(res, { status: 'done', exitCode: 0 });
  }, undefined, 1000, { PAPERCLIP_REMOTE_RUN_BACKOFF_MS: '5', PAPERCLIP_REMOTE_RUN_OUTAGE_MS: '3000' });
  assert.equal(code, 0);
  assert.equal(posts, 3);
});

test('persistent registration HTTP 500 still exits 4 and logs the status', async () => {
  let stderr = '';
  const code = await runShim((req, res) => {
    if (req.method === 'POST' && !req.url.endsWith('/cancel')) return res.writeHead(500).end(JSON.stringify({ error: 'sidecar_error' }));
    res.writeHead(200).end('{}');
  }, (child) => child.stderr.on('data', (chunk) => { stderr += chunk; }), 1000, {
    PAPERCLIP_REMOTE_RUN_BACKOFF_MS: '5', PAPERCLIP_REMOTE_RUN_OUTAGE_MS: '1000',
  });
  assert.equal(code, 4);
  assert.match(stderr, /registration not confirmed \(HTTP 500/);
});

test('a lease_lost status stays open until a later proven success or the grace window ends', async () => {
  let polls = 0;
  const recovered = await runShim((req, res) => {
    if (req.method === 'POST') queued(res);
    else {
      polls += 1;
      status(res, polls < 3
        ? { status: 'failed', exitCode: 1, outcomeKind: 'lease_lost', summary: 'lease lost' }
        : { status: 'done', exitCode: 0 });
    }
  }, undefined, 1000, { PAPERCLIP_REMOTE_RUN_LATE_GRACE_MS: '400' });
  assert.equal(recovered, 0);

  const started = Date.now();
  const expired = await runShim((req, res) => {
    if (req.method === 'POST') queued(res);
    else status(res, { status: 'failed', exitCode: 1, outcomeKind: 'lease_lost', summary: 'lease lost' });
  }, undefined, 1000, { PAPERCLIP_REMOTE_RUN_LATE_GRACE_MS: '40' });
  assert.equal(expired, 1);
  assert.ok(Date.now() - started >= 40, 'the launcher waits out the reconciliation window');
});

test('a plain TypeError (no connection code) is not retried', async () => {
  const started = Date.now();
  const code = await runShim(() => {}, undefined, 1000, { PAPERCLIP_REMOTE_RUN_SIDECAR: 'http://[bad', PAPERCLIP_REMOTE_RUN_OUTAGE_MS: '60000' });
  assert.notEqual(code, 0);
  assert.ok(Date.now() - started < 5000, 'must fail fast, not ride out the outage window');
});

test('only confirmed cancellation is collected once, never a racing completion', async () => {
  for(const final of ['cancelled','done','failed','refused']){
    const calls=[];
    let output='';
    const exit=await runShim((req,res)=>{
      calls.push(req.method+' '+req.url);
      if(req.url.endsWith('/cancel'))return res.writeHead(final==='refused'?403:200).end(JSON.stringify({ok:true,status:final}));
      if(req.method==='POST')return queued(res);
      if(calls.length===2)return res.writeHead(403).end('{}');
      return status(res,{status:'cancelled',exitCode:143,summary:'fixture-private'});
    },child=>child.stderr.on('data',b=>{output+=b}));
    assert.equal(exit,4);
    const expected=['POST /remote-runs','GET /remote-runs/synthetic','POST /remote-runs/synthetic/cancel'];
    if(final==='cancelled')expected.push('GET /remote-runs/synthetic');
    assert.deepEqual(calls,expected);
    assert.doesNotMatch(output,/fixture-private/);
  }
});

test('a job refused for lack of usage parks its task instead of being restarted', async (t) => {
  const board = async ({ summary, reason, exitCode = 1, issue = {}, lifts = 0, run, refuse, env = { PAPERCLIP_TASK_ID: 'job' }, shim }) => {
    const task = { id: 'job', status: 'in_progress', assigneeAgentId: 'seat', ...issue };
    const writes = [];
    let output = '';
    const server = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (req.url === '/api/heartbeat-runs/synthetic') return res.end(JSON.stringify(run ?? {}));
      if (refuse && req.method === 'PATCH') return res.writeHead(refuse).end('{}');
      if (req.method === 'PATCH') {
        writes.push(JSON.parse(body));
        if (lifts-- <= 0) Object.assign(task, writes.at(-1));
      }
      res.end(JSON.stringify(task));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const code = await runShim((req, res) => {
      if (req.method === 'POST') queued(res);
      else status(res, { status: 'failed', exitCode, reason, summary });
    }, (child) => child.stderr.on('data', (chunk) => { output += chunk; }), 1000,
    { PAPERCLIP_REMOTE_RUN_BOARD: `http://127.0.0.1:${server.address().port}`, PAPERCLIP_AGENT_ID: 'seat', ...env }, shim);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    return { code, writes, output };
  };
  const refused = await board({ summary: 'error: Your AI credits balance is too low to continue.' });
  assert.equal(refused.code, 1);
  assert.equal(refused.writes.length, 1);
  assert.equal(refused.writes[0].status, 'blocked');
  assert.match(refused.writes[0].unblockDescriptor.action, /^This agent has run out of usage\./);
  // A hold without a current reading that names this agent proves nothing about its usage.
  assert.equal((await board({ summary: 'availability_hold', reason: 'availability_hold', exitCode: 69 })).writes.length, 0);
  assert.equal((await board({ summary: 'Insufficient credits', lifts: 5 })).writes.length, 2);
  for (const untouched of [{ summary: 'Tests failed.' }, { summary: 'Insufficient credits', issue: { assigneeAgentId: 'other' } },
    { summary: 'Insufficient credits', issue: { status: 'done' } }]) assert.equal((await board(untouched)).writes.length, 0);
  // JOSA-2501: Paperclip started the run without naming the task, so the launcher reads it from its own run.
  const unnamed = { summary: 'Insufficient credits', env: {} };
  const own = { id: 'synthetic', agentId: 'seat', contextSnapshot: { issueId: 'job' } };
  assert.equal((await board({ ...unnamed, run: own })).writes.length, 1);
  for (const run of [undefined, { ...own, agentId: 'other' }, { ...own, id: 'another-run' }]) {
    const left = await board({ ...unnamed, run });
    assert.equal(left.writes.length, 0);
    assert.match(left.output, /task not parked: no task named/);
  }
  assert.match((await board({ summary: 'Insufficient credits', refuse: 422 })).output, /task could not be parked: HTTP 422/);

  // JOSA-2512: a job whose agent never started ends cleanly once its task is parked, so another agent can take it.
  const dir = mkdtempSync(join(tmpdir(), 'launcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(fileURLToPath(new URL('.', import.meta.url)), join(dir, 'services'), { recursive: true });
  const availability = join(dir, 'services', 'paperclip-availability.mjs');
  writeFileSync(availability, readFileSync(availability, 'utf8').replace("'/var/lib/paperclip-launch-gate'", JSON.stringify(join(dir, 'gate'))));
  mkdirSync(join(dir, 'gate', 'view'), { recursive: true });
  writeFileSync(join(dir, 'gate', 'view', 'status.json'), JSON.stringify({ checkedAt: Date.now(),
    agents: [{ id: 'seat', key: 'agent:seat', status: 'idle', availability: { blocked: true, nextCheck: Date.now() + 3600000 } }] }));
  const shim = join(dir, 'services', 'paperclip-remote-run.mjs');
  const hold = { summary: 'availability_hold', reason: 'availability_hold', exitCode: 69, shim };
  const clean = await board(hold);
  assert.equal(clean.code, 0, clean.output);
  assert.equal(clean.writes.length, 1);
  assert.equal(clean.output.trimEnd().split('\n').at(-1), NEVER_STARTED);
  for (const unsafe of [{ lifts: 5 }, { refuse: 422 }, { issue: { assigneeAgentId: 'other' } }, { env: {} }]) {
    const failed = await board({ ...hold, ...unsafe });
    assert.equal(failed.code, 69);
    assert.doesNotMatch(failed.output, /never started/);
  }
  // A refusal from the provider itself still ends as a failure: that is how the agent is found to be out of usage.
  assert.equal((await board({ summary: 'Insufficient credits', shim })).code, 1);
});
