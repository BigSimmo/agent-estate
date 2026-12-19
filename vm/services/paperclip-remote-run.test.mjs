import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';

// Only the stalled-body cases should exercise a deliberately short deadline.
async function runShim(handler, onSpawn, requestMs = 1000) {
  const server = createServer((req, res) => { req.resume(); handler(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./paperclip-remote-run.mjs', import.meta.url))], {
      timeout: 4000, killSignal: 'SIGKILL', env: {
        PAPERCLIP_REMOTE_RUN_SIDECAR: `http://127.0.0.1:${server.address().port}`,
        PAPERCLIP_REMOTE_RUN_REQUEST_TIMEOUT_MS: String(requestMs), PAPERCLIP_REMOTE_RUN_POLL_MS: '5', PAPERCLIP_RUN_ID: 'synthetic', PAPERCLIP_API_KEY: 'fixture',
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

test('unclaimed queue reaches the sweeper without treating worker exit 75 as proof', async () => {
  const { classifyStaleIssue } = await import('./paperclip-sweeper.mjs');
  for (const reason of ['queue_unclaimed', 'queue_wait_exceeded', undefined]) {
    let stderrExcerpt = '';
    const exitCode = await runShim((req, res) => {
      if (req.method === 'POST') setTimeout(() => queued(res), 125);
      else status(res, { status: 'failed', exitCode: 75, reason, summary: 'queue_unclaimed' });
    }, child => child.stderr.on('data', chunk => { stderrExcerpt += chunk; }));
    assert.equal(exitCode, 75);
    const now = Date.now();
    const issue = { id: 'task', status: 'todo', updatedAt: new Date(now).toISOString() };
    const snapshot = { status: 'failed', exitCode, stderrExcerpt };
    const result = classifyStaleIssue(issue, new Map(), now, {}, new Map([[issue.id, snapshot]]));
    assert.equal(result.reason, reason ? 'queue_unclaimed' : undefined);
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

for (const phase of ['register', 'poll', 'cancel']) {
  test(`shim bounds stalled ${phase} response bodies`, async () => {
    let child;
    let registrations = 0;
    let cancellations = 0;
    const code = await runShim((req, res) => {
      if (req.url.endsWith('/cancel')) cancellations++;
      else if (req.method === 'POST') {
        registrations++;
        if (phase !== 'register') return queued(res);
      } else if (phase === 'cancel') child.kill('SIGTERM');
      res.writeHead(200).write('{');
    }, (proc) => { child = proc; }, 300);
    assert.equal(code, phase === 'cancel' ? 143 : 4);
    assert.equal(registrations, 1);
    assert.equal(cancellations, 1);
  });
}
