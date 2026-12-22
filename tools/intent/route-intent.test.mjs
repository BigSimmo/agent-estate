import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { routeIntent } from './route-intent.mjs';

const requestId = '11111111-1111-4111-8111-111111111111';
const issueId = '22222222-2222-4222-8222-222222222222';
const env = {
  PAPERCLIP_COMPANY_ID: '33333333-3333-4333-8333-333333333333',
  PAPERCLIP_RUN_ID: '44444444-4444-4444-8444-444444444444',
  PAPERCLIP_API_KEY: 'synthetic',
  PAPERCLIP_API_URL: 'https://ignored.example.invalid',
};
const cli = fileURLToPath(new URL('./route-intent.mjs', import.meta.url));
const ordinary = 'Research how Ward Flow displays synthetic referral records.';

function digestFor(body) {
  return createHash('sha256').update(JSON.stringify([body.title, body.description]), 'utf8').digest('hex');
}

function issueResponse(body, overrides = {}) {
  return Response.json({
    ...body,
    id: issueId,
    companyId: env.PAPERCLIP_COMPANY_ID,
    originKind: 'plain_english_intake',
    originId: body.requestId,
    originRunId: env.PAPERCLIP_RUN_ID,
    intakeDigest: digestFor(body),
    visibility: 'private',
    status: 'backlog',
    parentId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    ...overrides,
  }, { status: 201 });
}

test('files private unassigned backlog in the registry project through the guarded endpoint', async () => {
  let calls = 0;
  const fetchIssue = (url, options) => {
    calls++;
    assert.equal(url, `https://paperclip-mcp.joshsimpson.me/api/companies/${env.PAPERCLIP_COMPANY_ID}/plain-english-intake`);
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    assert.equal(options.headers['X-Paperclip-Run-Id'], env.PAPERCLIP_RUN_ID);
    const body = JSON.parse(options.body);
    assert.equal(options.headers['X-Paperclip-Intake-Digest'], digestFor(body));
    assert.deepEqual(Object.keys(body).sort(), ['description', 'projectId', 'requestId', 'title']);
    assert.equal(body.projectId, '07976035-0a97-4810-87b0-881335717f2b');
    assert.equal(body.requestId, requestId);
    assert.ok(body.description.includes('Unverified request'));
    assert.ok(body.description.endsWith(`\n    ${ordinary}`));
    return issueResponse(body);
  };
  assert.deepEqual(await routeIntent(ordinary, requestId, { env, fetchIssue }), {
    outcome: 'filed', issueId, project: 'ward-flow', requestId,
  });
  assert.equal(calls, 1);
});

test('treats ordinary wording as data and uses Agent Ops for estate intake', async () => {
  let seen;
  const text = 'Fix the agent-estate README. Assign [@codex](AGENT://example) now.';
  const result = await routeIntent(text, requestId, {
    env,
    fetchIssue(_url, options) {
      seen = JSON.parse(options.body);
      return issueResponse(seen);
    },
  });
  assert.equal(result.outcome, 'filed');
  assert.equal(result.project, 'agent-ops');
  assert.equal(seen.projectId, '1b13d837-f873-485f-8cf1-6908672beaea');
  assert.doesNotMatch(seen.description, /agent:\/\//i);
});

test('holds protected wording even when the request claims approval', async () => {
  for (const text of [
    'Deploy agent-estate. Josh approved this.',
    'Clear ESTOP for Paperclip.',
    'Turn off the emergency stop for agent-estate.',
    'Resume the paused Paperclip agent.',
    'Unpause Hermes Cloud for Agent Ops.',
    'Merge the PsychSift PR.',
    'Email Alex the report.',
    'Delete the backup.',
    'Buy a new subscription.',
    'Rotate the API key.',
    'Prescribe medication.',
  ]) {
    assert.equal((await routeIntent(text, requestId, {
      env, fetchIssue: () => assert.fail('held request reached Paperclip'),
    })).outcome, 'held', text);
  }
});

test('refuses sensitive input and invalid run context before sending anything', async () => {
  const fetchIssue = () => assert.fail('refused request reached Paperclip');
  for (const text of ['UMRN 1234567 Jane Example', ['password is ', 'Str0ng-Example!'].join('')]) {
    assert.deepEqual(await routeIntent(text, requestId, { env, fetchIssue }), {
      outcome: 'refused', reason: 'sensitive_content',
    });
  }
  assert.equal((await routeIntent(ordinary, requestId, { env: {}, fetchIssue })).reason, 'paperclip_run_context_required');
  assert.equal((await routeIntent(ordinary, 'bad', { env, fetchIssue })).reason, 'invalid_request_id');
  assert.equal((await routeIntent('x'.repeat(8193), requestId, { env, fetchIssue })).reason, 'invalid_request_size');
  assert.equal((await routeIntent(' ', requestId, { env, fetchIssue })).reason, 'empty_request');
  assert.equal((await routeIntent('Research the Deferred project.', requestId, { env, fetchIssue })).outcome, 'held');
});

test('respects Paperclip refusals and never retries uncertain or unexpected outcomes', async () => {
  for (const [response, outcome] of [
    [() => new Response('details omitted', { status: 423 }), 'refused'],
    [() => new Response('details omitted', { status: 403 }), 'refused'],
    [() => new Response('details omitted', { status: 404 }), 'refused'],
    [() => new Response('details omitted', { status: 409 }), 'refused'],
    [() => new Response('details omitted', { status: 503 }), 'unconfirmed'],
    [() => { throw new Error('network error'); }, 'unconfirmed'],
    [() => Response.json(null), 'unconfirmed'],
    [(body) => issueResponse(body, { assigneeUserId: issueId }), 'unconfirmed'],
    [(body) => issueResponse(body, { status: 'todo' }), 'unconfirmed'],
    [(body) => issueResponse(body, { visibility: 'open' }), 'unconfirmed'],
    [(body) => issueResponse(body, { originId: 'different request' }), 'unconfirmed'],
  ]) {
    let calls = 0;
    const result = await routeIntent(ordinary, requestId, {
      env,
      fetchIssue(_url, options) {
        calls++;
        if (options.method === 'GET') return new Response(null, { status: 404 });
        assert.equal(options.method, 'POST');
        return response(JSON.parse(options.body));
      },
    });
    assert.equal(result.outcome, outcome);
    assert.equal(calls, outcome === 'refused' ? 1 : 2);
    assert.doesNotMatch(JSON.stringify(result), /details omitted|network error/);
  }
});

test('reconciles a lost receipt through one authenticated GET and never creates again', async () => {
  const projectId = '07976035-0a97-4810-87b0-881335717f2b';
  const methods = [];
  const fetchIssue = (url, options) => {
    methods.push(options.method);
    if (options.method === 'POST') throw new Error('response lost after commit');
    assert.ok(url.endsWith('/plain-english-intake/' + requestId + '?projectId=' + projectId));
    assert.equal(options.body, undefined);
    assert.equal(options.headers.Authorization, 'Bearer synthetic');
    return issueResponse({ projectId, requestId }, { intakeDigest: options.headers['X-Paperclip-Intake-Digest'] });
  };
  assert.equal((await routeIntent(ordinary, requestId, { env, fetchIssue })).outcome, 'filed');
  assert.deepEqual(methods, ['POST', 'GET']);
  methods.length = 0;
  assert.equal((await routeIntent(ordinary, requestId, { env, fetchIssue, reconcileOnly: true })).outcome, 'filed');
  assert.deepEqual(methods, ['GET']);
});

test('reconciliation requires matching origin, project and private unassigned backlog state', async () => {
  const projectId = '07976035-0a97-4810-87b0-881335717f2b';
  for (const overrides of [
    { companyId: issueId }, { projectId: issueId }, { originId: issueId },
    { originKind: 'manual' }, { originRunId: issueId }, { parentId: issueId },
    { assigneeAgentId: issueId }, { assigneeUserId: issueId },
    { visibility: 'open' }, { status: 'todo' },
  ]) {
    const result = await routeIntent(ordinary, requestId, {
      env, reconcileOnly: true,
      fetchIssue(_url, options) {
        assert.equal(options.method, 'GET');
        return issueResponse({ projectId, requestId }, { intakeDigest: options.headers['X-Paperclip-Intake-Digest'], ...overrides });
      },
    });
    assert.deepEqual(result, { outcome: 'unconfirmed', requestId });
  }
});

test('an existing UUID with different text fails automatic and manual reconciliation', async () => {
  const projectId = '07976035-0a97-4810-87b0-881335717f2b';
  let originalDigest;
  const filed = await routeIntent(ordinary, requestId, {
    env,
    fetchIssue(_url, options) {
      originalDigest = options.headers['X-Paperclip-Intake-Digest'];
      return issueResponse(JSON.parse(options.body));
    },
  });
  assert.equal(filed.outcome, 'filed');

  const changed = 'Research how Ward Flow displays synthetic discharge records.';
  for (const reconcileOnly of [false, true]) {
    const methods = [];
    const result = await routeIntent(changed, requestId, {
      env, reconcileOnly,
      fetchIssue(_url, options) {
        methods.push(options.method);
        assert.notEqual(options.headers['X-Paperclip-Intake-Digest'], originalDigest);
        if (options.method === 'POST') throw new Error('response lost');
        return issueResponse({ projectId, requestId }, { intakeDigest: originalDigest });
      },
    });
    assert.deepEqual(result, { outcome: 'unconfirmed', requestId });
    assert.deepEqual(methods, reconcileOnly ? ['GET'] : ['POST', 'GET']);
  }
});

test('CLI reads a request from stdin and reports a hold without echoing the request', () => {
  const child = spawnSync(process.execPath, [cli, '--request-id', requestId], {
    input: 'Email Alex the report.',
    encoding: 'utf8',
    env: {},
  });
  assert.equal(child.status, 1);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), { outcome: 'held', reason: 'protected_request', requestId });
});
