import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createStartDeliveryClient } from './paperclip-start-client.mjs';
import { recordStart } from './paperclip-start-bridge.mjs';

const origin = 'https://private-paperclip.invalid';
const companyId = randomUUID();
const root = fileURLToPath(new URL('./', import.meta.url));

function fixture(t, request, { linked = false } = {}) {
  const dir = mkdtempSync(join(root, 'fixture-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const queueFile = join(dir, 'starts.db');
  const event = { eventId: randomUUID(), runId: randomUUID(), issueId: linked ? randomUUID() : null,
    agentId: randomUUID(), projectId: randomUUID(), startedAt: '2026-01-01T00:00:00.000Z', route: 'cli' };
  recordStart(queueFile, event);
  const issueId = event.issueId ?? randomUUID();
  const calls = [];
  let issue = linked ? { id: issueId, companyId, projectId: event.projectId, assigneeAgentId: event.agentId,
    executionRunId: event.runId, checkoutRunId: null } : null;
  const settings = { origin, companyId, queueFile, request: async req => {
    // The injected transport is the sole authentication and I/O boundary.
    const authenticated = req.clone();
    authenticated.headers.set('Authorization', 'Bearer synthetic-only');
    const url = new URL(req.url);
    const body = req.body === null ? undefined : await req.json();
    const call = { req, authenticated, url, method: req.method, body };
    calls.push(call);
    const override = request?.(call, event);
    if (override !== undefined) return await override;
    if (url.pathname === '/api/agents/me') return Response.json({ id: event.agentId, companyId });
    if (url.pathname === `/api/companies/${companyId}/issues` && req.method === 'POST') {
      issue = { ...body, id: issueId, companyId, assigneeUserId: null, executionRunId: null,
        checkoutRunId: null, executionLockedAt: null };
      return Response.json({ id: issueId }, { status: 201 });
    }
    if (url.pathname === `/api/issues/${issueId}` && req.method === 'GET') return Response.json(issue);
    throw Error('unplanned fixture request');
  } };
  const deliver = createStartDeliveryClient(settings);
  return { event, issueId, calls, settings, deliver: options => deliver({ eventId: event.eventId, ...options }) };
}

test('one recorded event sends a fixed-origin, authenticated tracking-only delivery', async t => {
  const { event, issueId, calls, settings, deliver } = fixture(t);
  recordStart(settings.queueFile, { ...event, eventId: randomUUID(), runId: randomUUID() });
  // Objects supplied by the caller cannot reconfigure an existing client.
  settings.origin = 'https://elsewhere.invalid';
  settings.companyId = randomUUID();
  settings.request = () => assert.fail('must retain injected request');
  assert.equal(await deliver(), 'verified');
  assert.equal(await deliver(), 'verified');
  assert.deepEqual(calls.map(c => [c.method, c.url.href]), [
    ['GET', `${origin}/api/agents/me`],
    ['POST', `${origin}/api/companies/${companyId}/issues`],
    ['GET', `${origin}/api/issues/${issueId}`],
  ]);
  for (const { req, authenticated } of calls) {
    assert.equal(req.redirect, 'error');
    assert.equal(req.credentials, 'omit');
    assert.equal(req.headers.get('Authorization'), null);
    assert.equal(authenticated.headers.get('Authorization'), 'Bearer synthetic-only');
  }
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[2].body, undefined);
  assert.deepEqual(calls[1].body, { projectId: event.projectId, assigneeAgentId: event.agentId,
    status: 'backlog', title: `Activity receipt: ${event.route} ${event.eventId}`,
    kvLabels: { 'tracking-only': 'true', 'start-event': event.eventId } });
});

test('binds an origin only, rejecting embedded credentials, URL suffixes and non-loopback plaintext', () => {
  const settings = { companyId, queueFile: join(root, 'unused.db'), request: () => assert.fail('must not send') };
  for (const value of ['//private-paperclip.invalid', 'https://user:***@private-paperclip.invalid',
    `${origin}/api`, `${origin}?`, `${origin}#`, ` ${origin}`, `${origin}/../`, 'http://private-paperclip.invalid',
    'http://2130706433:3101', 'https://private-paperclip.invalid\\']) {
    assert.throws(() => createStartDeliveryClient({ ...settings, origin: value }), /^Error: invalid start delivery origin$/);
  }
  assert.equal(typeof createStartDeliveryClient({ ...settings, origin: 'http://127.0.0.1:3101' }), 'function');
  assert.throws(() => createStartDeliveryClient({ ...settings, origin, request: undefined }), /invalid start delivery client/);
  assert.throws(() => createStartDeliveryClient({ ...settings, origin, companyId: `${companyId}\n` }), /invalid start delivery client/);
});

test('wrong company is stopped by the actor check before any issue request', async t => {
  const wrongCompany = randomUUID();
  const { calls, deliver } = fixture(t, (_, e) => Response.json({ id: e.agentId, companyId: wrongCompany }));
  assert.equal(await deliver({ companyId: wrongCompany, origin: 'https://elsewhere.invalid' }), 'pending');
  assert.deepEqual(calls.map(c => c.url.href), [`${origin}/api/agents/me`]);
});

test('a linked event uses only reads and independently verifies its run', async t => {
  const { calls, issueId, deliver } = fixture(t, undefined, { linked: true });
  assert.equal(await deliver(), 'verified');
  assert.deepEqual(calls.map(c => [c.method, c.url.pathname]), [['GET', '/api/agents/me'], ['GET', `/api/issues/${issueId}`]]);
});

for (const status of [302, 307, 308]) {
  test(`POST ${status} never follows its Location, reads back or retries the write`, async t => {
    const { calls, deliver } = fixture(t, ({ method }) => method === 'POST'
      ? Response.redirect('https://redirect.invalid/api/issues', status) : undefined);
    assert.equal(await deliver(), 'uncertain');
    assert.deepEqual(calls.map(c => [c.method, c.req.redirect]), [['GET', 'error'], ['POST', 'error']]);
    assert.equal(await deliver(), 'uncertain');
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET']);
  });
}

test('an actor redirect leaves the event pending without any issue request', async t => {
  const { calls, deliver } = fixture(t, () => Response.redirect(`${origin}/api/other`, 307));
  assert.equal(await deliver(), 'pending');
  assert.deepEqual(calls.map(c => [c.method, c.req.redirect]), [['GET', 'error']]);
});

test('non-JSON and non-success POST responses are not retried or taken as receipts', async t => {
  for (const reply of [() => new Response('synthetic', { status: 200 }),
    () => Response.json({ id: randomUUID() }, { status: 503 }), () => { throw Error('synthetic transport loss'); }]) {
    const { calls, deliver } = fixture(t, ({ method }) => method === 'POST' ? reply() : undefined);
    assert.equal(await deliver(), 'uncertain');
    assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']);
  }
});

test('the bridge deadline aborts the injected request without a retry', { timeout: 2_000 }, async t => {
  let aborted = false;
  const { calls, deliver } = fixture(t, ({ method, authenticated }) => method === 'POST'
    ? new Promise((_, reject) => authenticated.signal.addEventListener('abort', () => {
      aborted = true;
      reject(authenticated.signal.reason);
    }, { once: true })) : undefined);
  assert.equal(await deliver({ timeoutMs: 200 }), 'uncertain');
  assert.equal(aborted, true);
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST']);
});

test('candidate recovery after lost response reads back only and cannot create another issue', async t => {
  let lost;
  const { calls, issueId, deliver } = fixture(t, ({ method, body, url }) => {
    if (method === 'POST') {
      lost = body;
      throw Error('synthetic response loss');
    }
    if (url.pathname === `/api/issues/${issueId}`) return Response.json({ ...lost, id: issueId, companyId,
      assigneeUserId: null, executionRunId: null, checkoutRunId: null, executionLockedAt: null });
  });
  assert.equal(await deliver({ candidateIssueId: issueId }), 'pending');
  assert.deepEqual(calls, []);
  assert.equal(await deliver(), 'uncertain');
  assert.equal(await deliver({ candidateIssueId: issueId }), 'verified');
  assert.deepEqual(calls.map(c => c.method), ['GET', 'POST', 'GET', 'GET']);
});

test('tampered queue title cannot transmit free-form text', async t => {
  const { settings, event, calls, deliver } = fixture(t);
  const db = new DatabaseSync(settings.queueFile);
  try {
    db.prepare('UPDATE starts SET payload = ? WHERE id = ?')
      .run(JSON.stringify({ ...event, route: 'synthetic prompt sentinel' }), event.eventId);
  } finally { db.close(); }
  assert.equal(await deliver(), 'uncertain');
  assert.deepEqual(calls.map(c => c.method), ['GET']);
});