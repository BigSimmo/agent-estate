import { WorkerKeyStore } from './paperclip-ops-common.mjs';
import { NEVER_STARTED } from './paperclip-availability.mjs';
import { keyExpiryWarnings, noProofComment, openclawGuardNotice, openclawVersionNotice } from './paperclip-sweeper.mjs';
import { DEFAULT_CONTINUATION_WINDOW_MS, DEFAULT_MAX_CONTINUATIONS_PER_ISSUE, resolveMaxContinuationsPerIssue, countRecentIssueRuns } from './paperclip-sweeper.mjs';
import { runBoardCadence } from './paperclip-sweeper.mjs';

test('board cadence previews for 24 clean hours, keeps policy fields, and deduplicates status lines', async () => {
  const hour = 3_600_000;
  const start = Date.parse('2026-12-21T00:00:00Z');
  const updatedAt = new Date(start - 30 * hour).toISOString();
  const stage = { type: 'approval', participants: [{ type: 'user', userId: 'owner' }] };
  const high = { id: 'high', status: 'in_progress', assigneeAgentId: 'author', updatedAt,
    kvLabels: { risk: 'high', keep: 'yes', reviewer: 'paused' }, executionPolicy: { commentRequired: false, stages: [stage] } };
  const stale = { id: 'stale', status: 'blocked', assigneeAgentId: 'author', updatedAt,
    kvLabels: { needs: 'josh' }, unblockDescriptor: { owner: 'board', action: 'approve release' } };
  const linked = { ...high, id: 'linked', kvLabels: {}, description: 'https://github.com/example/project/pull/27' };
  const issues = [high, stale, linked];
  const agentsById = new Map(['author', 'paused', 'reviewer'].map((id) => [id,
    { id, name: id, status: id === 'paused' ? 'paused' : 'idle' }]));
  const state = {};
  const writes = [];
  const documents = new Map();
  let nowMs = start;
  let fail = false;
  const call = async (method, route, body) => {
    const [, , , id, suffix] = route.split('/');
    const issue = issues.find((task) => task.id === id);
    if (method === 'GET' && suffix === 'documents') return { statusCode: documents.has(id) ? 200 : 404, json: documents.get(id) };
    if (method === 'GET') return suffix === 'comments'
      ? { statusCode: fail ? 503 : 200, json: [] } : { statusCode: 200, json: issue };
    writes.push({ method, id, body });
    if (method === 'PATCH' && body.executionPolicy) {
      assert.deepEqual(body.expectedExecutionPolicy, issue.executionPolicy);
      assert.equal(body.kvLabels, undefined);
      Object.assign(issue, { executionPolicy: body.executionPolicy, updatedAt: new Date(nowMs).toISOString() });
    }
    if (method === 'PUT') {
      assert.equal(body.baseRevisionId, documents.get(id)?.latestRevisionId ?? null);
      documents.set(id, { body: body.body, updatedAt: new Date(nowMs).toISOString(), latestRevisionId: 'revision' });
    }
    return { statusCode: 200 };
  };
  const sweep = async () => {
    const report = {};
    await runBoardCadence({ report, issues, call, writerKey: 'fixture', nowMs, state, agentsById, companyRuns: [],
      options: { boardCadence: 'auto', reviewRouter: 'on', reviewRota: ['author', 'paused', 'reviewer'], githubRequest: async (url) => {
        assert.equal(url, 'https://api.github.com/repos/example/project/pulls/27');
        return { ok: true, json: async () => ({ state: 'open', body: 'RISK: high\nAUTHOR-AGENT: author' }) };
      } } });
    return report.boardCadence;
  };
  const preview = await sweep();
  assert.equal(preview.mode, 'report');
  assert.deepEqual(preview.reviewStages.map(({ id }) => id), ['high', 'linked']);
  assert.deepEqual(preview.statusLines, ['stale']);
  for (let h = 1; h <= 26; h++) {
    nowMs = start + h * hour;
    fail = h === 1;
    assert.equal((await sweep()).mode, 'report');
  }
  assert.deepEqual(writes, []);
  nowMs += 2 * hour;
  assert.equal((await sweep()).mode, 'report');
  assert.deepEqual(writes, []);
  for (let h = 1; h <= 24; h++) {
    nowMs += hour;
    assert.equal((await sweep()).mode, 'report');
  }
  assert.deepEqual(writes, []);
  nowMs += hour;
  assert.equal((await sweep()).mode, 'on');
  assert.deepEqual(writes.map(({ method, id }) => [method, id]),
    [['PATCH', 'high'], ['PATCH', 'linked'], ['PUT', 'stale']]);
  assert.deepEqual(high.executionPolicy, { mode: 'normal', commentRequired: false,
    stages: [stage, { type: 'review', participants: [{ type: 'agent', agentId: 'reviewer' }] }] });
  assert.deepEqual(high.kvLabels, { risk: 'high', keep: 'yes', reviewer: 'paused' });
  assert.deepEqual(linked.kvLabels, {});
  assert.match(writes[2].body.body, /Done .* Next .* Waiting on .* Josh\./);
  await sweep();
  assert.equal(writes.length, 3);
});

test('board cadence leaves review stages unwritten while the review router is report-only', async () => {
  const nowMs = Date.parse('2026-12-22T00:00:00Z');
  const issue = { id: 'high', status: 'in_progress', assigneeAgentId: 'author',
    updatedAt: new Date(nowMs - 3_600_000).toISOString(), kvLabels: { risk: 'high' } };
  const report = {};
  const writes = [];
  await runBoardCadence({ report, issues: [issue], writerKey: 'fixture', nowMs, companyRuns: [],
    state: { boardCadence: { active: true, lastAt: nowMs - 3_600_000 } },
    agentsById: new Map(['author', 'reviewer'].map((id) => [id, { id, name: id, status: 'idle' }])),
    options: { boardCadence: 'auto', reviewRouter: 'report', reviewRota: ['reviewer'] },
    call: async (method) => { if (method !== 'GET') writes.push(method); return { statusCode: 200, json: issue }; } });
  assert.deepEqual(report.boardCadence.reviewStages.map(({ id }) => id), ['high']);
  assert.deepEqual(writes, []);
});

test('board cadence re-reads ESTOP before a stage or status document write', async () => {
  const nowMs = Date.parse('2026-12-21T00:00:00Z');
  const dir = mkdtempSync(join(tmpdir(), 'board-cadence-estop-'));
  const estopFile = join(dir, 'ESTOP');
  try {
    for (const kind of ['stage', 'document']) {
      const issue = { id: 'issue', status: 'todo', assigneeAgentId: 'author',
        updatedAt: new Date(nowMs - 25 * 3_600_000).toISOString(), kvLabels: kind === 'stage' ? { risk: 'high' } : {} };
      const report = {};
      const seen = [];
      await runBoardCadence({ report, issues: [issue], writerKey: 'fixture', nowMs, estopFile,
        state: { boardCadence: { active: true, lastAt: nowMs - 3_600_000 } }, agentsById: new Map([['author', { id: 'author', name: 'author' }],
          ['reviewer', { id: 'reviewer', name: 'reviewer' }]]), companyRuns: [],
        options: { boardCadence: 'auto', reviewRouter: 'on', reviewRota: ['reviewer'] }, call: async (method, route) => {
          seen.push(method);
          if (seen.length === (kind === 'stage' ? 2 : 4)) writeFileSync(estopFile, JSON.stringify({ active: true }));
          if (route.endsWith('/documents/sweeper-24-hour-state')) return { statusCode: 404 };
          return { statusCode: 200, json: route.endsWith('/comments') ? [] : issue };
        } });
      assert.ok(seen.every((verb) => verb === 'GET'));
      assert.equal(report.boardCadence.failures[0].reason, 'estop_active');
      rmSync(estopFile);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('board cadence caches linked PR risk lookups, sends optional GitHub token, and does not cache 403 failures', async () => {
  const min = 60 * 1000;
  const hour = 60 * min;
  const start = Date.parse('2026-12-23T00:00:00Z');
  const updatedAt = new Date(start - 2 * hour).toISOString();
  const closedIssue = { id: 'closed', status: 'in_review', assigneeAgentId: 'author', updatedAt,
    kvLabels: {}, description: 'https://github.com/example/project/pull/10' };
  const openIssue = { id: 'open', status: 'in_review', assigneeAgentId: 'author', updatedAt,
    kvLabels: {}, description: 'https://github.com/example/project/pull/20' };
  const agentsById = new Map([
    ['author', { id: 'author', name: 'author', status: 'idle' }],
    ['reviewer', { id: 'reviewer', name: 'reviewer', status: 'idle' }],
  ]);
  const call = async (method, route) => ({ statusCode: 200, json: route.endsWith('/comments') ? [] :
    route.endsWith('/closed') ? closedIssue : openIssue });
  const seen = [];
  let failOpen = false;
  const githubRequest = async (url, init) => {
    seen.push({ url, auth: init?.headers?.Authorization });
    if (url.endsWith('/pulls/10')) return { ok: true, json: async () => ({ state: 'closed' }) };
    if (failOpen) return { ok: false, status: 403, json: async () => ({}) };
    return { ok: true, json: async () => ({ state: 'open', body: 'RISK: high\nAUTHOR-AGENT: author' }) };
  };
  const state = {};
  const runAt = async (nowMs, token = '') => {
    const report = {};
    await runBoardCadence({ report, issues: [closedIssue, openIssue], call, writerKey: 'fixture', nowMs, state, agentsById,
      companyRuns: [], options: { boardCadence: 'auto', reviewRouter: 'on', reviewRota: ['reviewer'], githubRequest, githubToken: token } });
    return report.boardCadence;
  };
  // Sweep 1: both fetched; optional token omitted when blank.
  let res = await runAt(start, '');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].auth, undefined);
  assert.equal(res.failures.length, 0);
  assert.deepEqual(res.reviewStages.map(({ id }) => id), ['open']);
  // Sweep 2 (+10 min): both served from cache.
  res = await runAt(start + 10 * min, 'tok-placeholder');
  assert.equal(seen.length, 2);
  assert.deepEqual(res.reviewStages.map(({ id }) => id), ['open']);
  // Sweep 3 (+20 min): open PR refreshes (15 min TTL) with Bearer token; closed PR stays cached (6 h TTL).
  res = await runAt(start + 20 * min, 'tok-placeholder');
  assert.equal(seen.length, 3);
  assert.equal(seen[2].url, 'https://api.github.com/repos/example/project/pulls/20');
  assert.equal(seen[2].auth, 'Bearer tok-placeholder');
  // Sweep 4 (+40 min): 403 error is not cached and breaks cleanSince honestly.
  failOpen = true;
  res = await runAt(start + 40 * min, 'tok-placeholder');
  assert.equal(seen.length, 4);
  assert.equal(res.failures[0].reason, 'github_http_403');
  assert.equal(state.boardCadence.cleanSince, null);
  // Sweep 5 (+41 min): retries failed open PR immediately; closed PR still cached.
  failOpen = false;
  res = await runAt(start + 41 * min, 'tok-placeholder');
  assert.equal(seen.length, 5);
  assert.equal(res.failures.length, 0);
  // Sweep 6 (+7 h): closed PR TTL expired and refreshes too.
  res = await runAt(start + 7 * hour, 'tok-placeholder');
  assert.equal(seen.length, 7);
});
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOSE_REQUEST_DONE_NOTE,
  latestCloseRequest,
  classifyStaleIssue, decideUsageRetry, FALLBACK_LIVE_ROLES, formatMorningBrief, repairLine, repairsIn,
  formatReassignHandoffComment, hasAssigneeProofSinceCheckout, NO_REWAKE_AGENT_NAMES,
  parseSweeperArgs, pingSweeperHealthcheck, selectFallbackAgent, staleDigestLists,
  OPEN_ISSUES_RETRY_WINDOW_MS, OPEN_ISSUES_RETRY_INTERVAL_MS,
  askReviewer, REVIEW_ROTA_DEFAULT, reviewRota, reviewRouterMode,
  loadSweeperState, mapLimit, stuckReassignMode, suggestOwnersForUnownedTasks, sweepOnce, QUEUED_HOLD_MARKER, QUEUED_HOLD_MAX_RELEASES_PER_PASS,
} from './paperclip-sweeper.mjs';
import { textHasValidProof } from './paperclip-ops-common.mjs';

const pingUrl = 'https://hc-ping.com/test-check';

test('outside watch stays quiet when the ping URL is unset', async (t) => {
  const fetch = t.mock.fn();
  const warn = t.mock.fn();
  await pingSweeperHealthcheck({ pingUrl: '', fetch, warn });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 0);
});

test('outside watch sends one bounded GET on success', async (t) => {
  const fetch = t.mock.fn(async () => new Response(null));
  await pingSweeperHealthcheck({ pingUrl, fetch });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(String(url), pingUrl);
  assert.equal(options.method, 'GET');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal instanceof AbortSignal);
});

test('outside watch appends /fail to the URL path when the sweep throws', async (t) => {
  const fetch = t.mock.fn(async () => new Response(null));
  await pingSweeperHealthcheck({ pingUrl: `${pingUrl}/?test=1`, failed: true, fetch });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(String(url), `${pingUrl}/fail?test=1`);
  assert.equal(options.method, 'GET');
});

test('outside watch records a log event, not a success, when automation checks are overdue', async (t) => {
  const fetch = t.mock.fn(async () => new Response(null));
  await pingSweeperHealthcheck({ pingUrl, withheld: true, fetch });
  assert.equal(String(fetch.mock.calls[0].arguments[0]), `${pingUrl}/log`);
  await pingSweeperHealthcheck({ pingUrl, withheld: true, failed: true, fetch });
  assert.equal(String(fetch.mock.calls[1].arguments[0]), `${pingUrl}/fail`);
});

test('outside watch ignores invalid URLs and logs without revealing them', async (t) => {
  const fetch = t.mock.fn();
  const warn = t.mock.fn();
  const invalidUrls = [
    'https://hc-ping.com.example.test/test-check',
    'http://hc-ping.com/test-check',
    'not-a-url/test-check',
  ];
  for (const pingUrl of invalidUrls) await pingSweeperHealthcheck({ pingUrl, fetch, warn });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), invalidUrls.length);
  for (const { arguments: args } of warn.mock.calls) assert.doesNotMatch(args.join(' '), /test-check/);
});

test('outside watch logs fetch failures without throwing or leaking the ping URL', async (t) => {
  const fetch = t.mock.fn(async () => { throw new Error(`request failed for ${pingUrl}`); });
  const warn = t.mock.fn();
  await assert.doesNotReject(pingSweeperHealthcheck({ pingUrl, fetch, warn }));
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /test-check/);
});

const run = { id: 'run-1', status: 'failed', finishedAt: '2026-12-12T05:00:00Z' };
const at = (clock) => Date.parse('2026-12-12T' + clock + 'Z');

function sundayVmCostLine(cost) {
  return formatMorningBrief({ issues: [], completed: [], failures: [], agents: [], cost,
    nowMs: Date.parse('2026-12-13T00:00:00Z') })
    .split('\n').find((line) => line.startsWith('- Paperclip VM — '));
}

test('Sunday cost report labels unverified amounts incomplete instead of displaying a total', () => {
  for (const fields of [{ aud: 0 }, { aud: 0, complete: false }, { aud: 0, complete: 'true' },
    { aud: 44.99, complete: false }, { aud: 20 }, { complete: false }]) {
    assert.equal(sundayVmCostLine({ month: '2026-12', ...fields }),
      '- Paperclip VM — incomplete billing data (AUD 60 cap)', JSON.stringify(fields));
  }
});

test('partial and legacy VM amounts still warn at the threshold', () => {
  for (const fields of [{}, { complete: false }]) {
    for (const aud of [44.99, 45, 61]) {
      const line = sundayVmCostLine({ month: '2026-12', ...fields, aud });
      assert.match(line, /incomplete billing data/);
      assert.equal(line.includes('75% warning'), aud >= 45);
    }
  }
});

test('Sunday cost report preserves confirmed zero and the existing cap warning', () => {
  for (const [aud, expected] of [[0, '0.00 / AUD 60.00'], [44.99, '44.99 / AUD 60.00'],
    [45, '45.00 / AUD 60.00 — 75% warning threshold reached']]) {
    assert.equal(sundayVmCostLine({ month: '2026-12', aud, complete: true, asOf: '2026-12-13T07:00:00+08:00' }),
      `- Paperclip VM — AUD ${expected}`);
  }
});

test('same-month billing without trustworthy recent asOf is partial and keeps the AUD 45 warning', () => {
  for (const asOf of [undefined, null, '2026-12-01T00:00:00Z', '2026-12-11T23:59:59.999Z',
    '2026-12-13T00:00:00.001Z', '2026-12-12', '2026-12-12T23:00:00', '2026-12-12T24:00:00Z', 'garbage', 1797120000000]) {
    for (const aud of [0, 44.99, 45]) {
      const line = sundayVmCostLine({ month: '2026-12', aud, complete: true, asOf });
      assert.match(line, /incomplete billing data/, String(asOf));
      assert.equal(line.includes('75% warning'), aud >= 45);
    }
  }
  assert.match(sundayVmCostLine({ month: '2026-12', aud: 0, complete: true, asOf: '2026-12-12T00:00:00Z' }), /AUD 0\.00 \/ AUD 60\.00/);
  assert.match(formatMorningBrief({ issues: [], completed: [], failures: [], agents: [],
    cost: { month: '2026-11', aud: 45, complete: true, asOf: '2026-10-31T23:59:59+08:00' },
    nowMs: Date.parse('2026-11-01T00:05:00+08:00') }), /incomplete billing data.*75% warning/);
});

test('Sunday cost report never displays missing, stale or invalid data as zero', () => {
  for (const cost of [undefined, null, {}, { month: '2026-11', aud: 0, complete: true },
    ...[null, '0', false, -1, Infinity, NaN].map((aud) => ({ month: '2026-12', aud, complete: true, asOf: '2026-12-13T00:00:00Z' }))]) {
    assert.equal(sundayVmCostLine(cost), '- Paperclip VM — not connected (AUD 60 cap)');
  }
});

test('usage limits respect stated and fallback reset times', () => {
  for (const error of ['Usage limit reached; resets 05:20Z', 'Rate limit; resets at 2026-12-12T05:20:00Z',
    'Quota exceeded; retry after 20 minutes', "You've hit your limit; resets 1:20pm (Australia/Perth)"]) {
    assert.equal(decideUsageRetry({ ...run, error }, undefined, at('05:19:59')), 'waiting');
    assert.equal(decideUsageRetry({ ...run, error }, undefined, at('05:20:00')), 'retry');
  }
  assert.equal(decideUsageRetry({ ...run, errorCode: 'insufficient_quota' }, undefined, at('05:59:59')), 'waiting');
  assert.equal(decideUsageRetry({ ...run, errorCode: 'insufficient_quota' }, undefined, at('06:00:00')), 'retry');
  assert.equal(decideUsageRetry({ ...run, error: 'task timed out' }, undefined, at('06:00:00')), null);
});

test('usage retry skips an attempted run and caps a task at three', () => {
  const limited = { ...run, error: 'rate_limit_exceeded' };
  assert.equal(decideUsageRetry(limited, { count: 2, runId: 'run-1' }, at('06:00:00')), 'already_attempted');
  assert.equal(decideUsageRetry(limited, { count: 2, runId: 'older' }, at('06:00:00')), 'retry');
  assert.equal(decideUsageRetry(limited, { count: 3, runId: 'older' }, at('06:00:00')), 'exhausted');
});


test('stale digest covers only agent-owned active tasks at 48, 72 and 168 hours', () => {
  const now = at('06:00:00');
  const issue = (identifier, hours, status = 'todo', assigneeAgentId = 'agent') => ({
    identifier, status, assigneeAgentId, updatedAt: new Date(now - hours * 3_600_000).toISOString(),
  });
  assert.deepEqual(staleDigestLists([
    issue('fresh', 47.99), issue('stale', 48), issue('digest-only', 72, 'in_progress'),
    issue('josh-list', 168), issue('human', 170, 'todo', null), issue('blocked', 170, 'blocked'),
  ], now), {
    stale48h: ['josh-list', 'digest-only', 'stale'],
    stale72h: ['josh-list', 'digest-only'],
    stale7d: ['josh-list'],
  });
});


test('blocked proof must come from the assignee after the latest recorded checkout', () => {
  const issue = { status: 'blocked', assigneeAgentId: 'owner', createdAt: '2026-12-12T04:00:00Z' };
  const activity = [
    { action: 'issue.checked_out', createdAt: '2026-12-12T04:50:00Z' },
    { action: 'issue.updated', details: { _previous: { checkoutRunId: 'cleared', executionLockedAt: '2026-12-12T05:05:00Z' } } },
  ];
  const oldProof = { authorAgentId: 'owner', createdAt: '2026-12-12T05:00:00Z', body: '[PROOF] passed' };
  const newProof = { ...oldProof, createdAt: '2026-12-12T05:10:00Z' };
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [oldProof, { ...newProof, authorAgentId: 'other' }]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [{ ...newProof, deletedAt: '2026-12-12T05:30:00Z' }]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [newProof]), false);
  const verified = { ...newProof, createdByRunId: 'cleared', body: '[PROOF] command="node --test fixture.mjs" exit_code=0 scope=assignment' };
  assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [verified]), true);
  for (const change of [{authorAgentId:'other'}, {createdByRunId:'prior'}, {createdAt:oldProof.createdAt}, {deletedAt:newProof.createdAt}, {body:'[PROOF] passed'}]) {
    assert.equal(hasAssigneeProofSinceCheckout(issue, activity, [{...verified, ...change}]), false);
  }
  assert.equal(hasAssigneeProofSinceCheckout({ ...issue, status: 'todo' }, activity, [newProof]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, [], [oldProof]), false);
  assert.equal(hasAssigneeProofSinceCheckout(issue, [], [verified]), false);
});


async function mockSweep(t, routes = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined;
    requests.push([req.method, req.url, body]);
    const path = req.url.split('?')[0];
    const entry = routes[path] ?? (path === '/worker-leases/status' ? { activeLeases: [] } : []);
    const data = typeof entry === 'function' ? entry(req, body, res) : entry;
    if (data === undefined) return; // Fixture drives the response directly.
    res.statusCode = data.statusCode || 200;
    res.end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-sweeper-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const port = server.address().port;
  const stateFile = join(dir, 'state.json');
  const options = { paperclipHost: '127.0.0.1', paperclipPort: port, sidecarHost: '127.0.0.1', sidecarPort: port,
    companyId: 'company', stateFile, openIssuesRetryWindowMs: 0,
    nowMs: at('05:20:00'), notify: () => assert.fail('Unexpected notification') };
  return { options, requests, writes: () => requests.filter(([method]) => method !== 'GET') };
}

test('task hygiene re-reads Done comments only when the verdict can change', async (t) => {
  let completedAt = '2026-12-12T05:00:00Z';
  const done = (id) => ({ id, status: 'done', title: 'Synthetic title', projectId: 'project', assigneeAgentId: 'agent',
    updatedAt: completedAt, completedAt });
  let lateProof = [];
  const { options, requests } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done')
      ? [done('with-proof'), done('no-proof'), done('failed-read')] : [],
    '/api/issues/with-proof/comments': [{ body: '[PROOF] synthetic' }],
    '/api/issues/no-proof/comments': () => lateProof,
    '/api/issues/failed-read/comments': { statusCode: 503 },
  });
  const sweep = async (offsetMs) => {
    requests.length = 0;
    const report = await sweepOnce({ ...options, automationCheck: false, nowMs: options.nowMs + offsetMs });
    const read = requests.map(([, route]) => route.match(/^\/api\/issues\/([^/]+)\/comments/)?.[1]).filter(Boolean).sort();
    return { read, missing: report.taskHygiene.recentDoneWithoutProof.ids };
  };
  const MIN = 60_000;
  assert.deepEqual(await sweep(0), { read: ['failed-read', 'no-proof', 'with-proof'], missing: ['no-proof'] });
  // Same answer without re-reading; a failed read is never remembered.
  assert.deepEqual(await sweep(5 * MIN), { read: ['failed-read'], missing: ['no-proof'] });
  // Proof added later is noticed within the hour.
  lateProof = [{ body: '[PROOF] late' }];
  assert.deepEqual(await sweep(60 * MIN), { read: ['failed-read', 'no-proof'], missing: [] });
  // Finishing the task again starts over.
  completedAt = '2026-12-12T06:00:00Z';
  assert.deepEqual(await sweep(65 * MIN), { read: ['failed-read', 'no-proof', 'with-proof'], missing: [] });
});

test('Duet queue still needs a project and near matches still need an owner', async (t) => {
  const queue = { status: 'backlog', projectId: 'p', kvLabels: { for: 'claude-duet' }, updatedAt: '2026-12-12T05:19:59Z' };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [
      { ...queue, id: 'queued' }, { ...queue, id: 'missing-project', projectId: null },
      { ...queue, id: 'near', kvLabels: { for: 'Claude-Duet' } },
    ],
  });
  const report = await sweepOnce({ ...options, automationCheck: false });
  assert.deepEqual(report.taskHygiene.openMissingProjectOrOwner, { count: 2, ids: ['missing-project', 'near'] });
  assert.deepEqual(writes(), []);
});

test('task hygiene reports IDs only and makes no task writes', async (t) => {
  const open = (id, fields) => ({ id, status: 'todo', title: 'Synthetic title', projectId: 'project',
    assigneeAgentId: 'agent', updatedAt: '2026-12-12T05:19:59Z', ...fields });
  const done = (id, completedAt = '2026-12-12T05:00:00Z') =>
    open(id, { status: 'done', completedAt });
  const { options, requests, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [
      done('at-cutoff', '2026-12-05T05:20:00Z'),
      done('older', '2026-12-05T05:19:59Z'),
      done('future', '2026-12-12T05:20:01Z'),
      done('no-completion', null),
      done('with-proof'), done('embedded-marker'), done('failed-read'), done('partial-comments'),
    ] : [
      open('no-project', { projectId: null }),
      open('no-owner', { assigneeAgentId: null }),
      open('neither', { projectId: null, assigneeAgentId: null }),
      open('human-owned', { assigneeAgentId: null, assigneeUserId: 'user' }),
      open('cancelled', { status: 'cancelled', projectId: null }),
    ],
    '/api/issues/with-proof/comments': [{ body: '[PROOF] synthetic' }],
    '/api/issues/embedded-marker/comments': [{ body: 'Text before [PROOF]' }],
    '/api/issues/failed-read/comments': { statusCode: 503 },
    '/api/issues/partial-comments/comments': { comments: [], hasMore: true },
  });
  const input = { ...options, automationCheck: false };
  const report = await sweepOnce(input);
  assert.deepEqual(report.taskHygiene, {
    openMissingProjectOrOwner: { count: 3, ids: ['no-project', 'no-owner', 'neither'] },
    recentDoneWithoutProof: { count: 2, ids: ['at-cutoff', 'embedded-marker'] },
    commentChecksUnavailable: ['failed-read', 'partial-comments'],
    agentsOverWipLimit: [],
    duplicateFamilies: [['human-owned', 'neither', 'no-owner', 'no-project']],
  });
  for (const id of ['older', 'future', 'no-completion']) {
    assert.ok(!requests.some(([, route]) => route === `/api/issues/${id}/comments`));
  }
  assert.deepEqual(writes(), []);

  requests.length = 0;
  const disabled = await sweepOnce({ ...input, taskHygieneCheck: false, queuedHoldRelease: 'off' });
  assert.equal(disabled.taskHygiene, undefined);
  assert.ok(!requests.some(([, route]) => route.endsWith('?status=done')));
  assert.deepEqual(writes(), []);
});

test('task hygiene reports duplicate families and agents over the WIP limit, ids only', async (t) => {
  const task = (id, title, fields) => ({ id, status: 'todo', title, projectId: 'p-main', assigneeAgentId: `solo-${id}`,
    updatedAt: '2026-12-12T05:19:59Z', ...fields });
  const issues = [
    task('dup-a', 'Rotate Secret Widget Alpha [JOSA-1] (copy)'), task('dup-b', 'rotate secret widget alpha'),
    task('single', 'Unique Singleton Title Zed'),
    task('def-a', 'Deferred twin title here', { projectId: 'p-deferred' }), task('def-b', 'Deferred twin title here', { projectId: 'p-deferred' }),
    task('closed-a', 'Closed twin title there', { status: 'done' }), task('closed-b', 'Closed twin title there', { status: 'cancelled' }),
    task('open-c', 'Closed twin title there'),
    task('short-a', 'Fix bug'), task('short-b', 'fix bug (copy)'),
    task('w1', 'Wip one', { assigneeAgentId: 'busy' }), task('w2', 'Wip two', { assigneeAgentId: 'busy', status: 'in_progress' }),
    task('w3', 'Wip three', { assigneeAgentId: 'busy' }),
    task('v1', 'Ok one', { assigneeAgentId: 'fine' }), task('v2', 'Ok two', { assigneeAgentId: 'fine', status: 'in_progress' }),
    task('v3', 'Ok three blocked', { assigneeAgentId: 'fine', status: 'blocked' }),
  ];
  const routes = {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : issues,
    '/api/companies/company/projects': [{ id: 'p-main', name: 'Main' }, { id: 'p-deferred', name: 'Deferred' }],
  };
  const { options, writes } = await mockSweep(t, routes);
  const report = await sweepOnce({ ...options, automationCheck: false });
  assert.deepEqual(report.taskHygiene.duplicateFamilies, [['dup-a', 'dup-b']]);
  assert.deepEqual(report.taskHygiene.agentsOverWipLimit, [{ agentId: 'busy', count: 3, taskIds: ['w1', 'w2', 'w3'] }]);
  const text = JSON.stringify(report.taskHygiene);
  for (const title of ['Rotate', 'Secret', 'Singleton', 'Wip one', 'Wip two', 'twin']) assert.ok(!text.includes(title), `leaked ${title}`);
  assert.deepEqual(writes(), []);

  const off = await mockSweep(t, routes);
  const disabled = await sweepOnce({ ...off.options, automationCheck: false, taskHygieneCheck: false });
  assert.equal(disabled.taskHygiene, undefined);
  assert.deepEqual(off.writes(), []);
});

test('task hygiene skips duplicate families when the project list is unavailable', async (t) => {
  const issues = [1, 2].map(n => ({ id: `d${n}`, status: 'todo', title: 'Same long title', projectId: 'p', assigneeAgentId: `a${n}`, updatedAt: '2026-12-12T05:19:59Z' }));
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : issues,
    '/api/companies/company/projects': { statusCode: 503 },
  });
  const report = await sweepOnce({ ...options, automationCheck: false });
  assert.equal(report.taskHygiene.duplicateFamilies, undefined);
  assert.equal(report.taskHygiene.duplicateFamiliesUnavailable, true);
});

const blockedIssue = { id: 'task-1', identifier: 'JOSA-1', status: 'blocked', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z' };

test('old quota failures and overdue labels cannot reopen unrelated or changed holds', async t => {
  const quota = { ...run, error: 'Usage limit reached; resets 05:20Z' };
  for (const runs of [[], [quota]]) {
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': [{ ...blockedIssue, labels:['deferred-until:2026-12-11'] }],
      '/api/issues/task-1/runs': runs,
      '/api/issues/task-1': { ...blockedIssue, statusVersion: 5 },
    });
    await sweepOnce({ ...options, applyUsageRetry:true });
    assert.deepEqual(writes(), []);
  }
});

const held = { ...blockedIssue, statusVersion:4, executionRunId:null, checkoutRunId:null, executionLockedAt:null,
  assigneeUserId:null, metadata:{ usageHold:{runId:run.id,statusVersion:4} } };

const checkout = { action: 'issue.checked_out', createdAt: '2026-12-12T04:00:00Z', runId: run.id };
const receipt = { authorAgentId: 'agent', createdByRunId: run.id, createdAt: '2026-12-12T04:10:00Z',
  body: '[PROOF] command="node --test fixture.mjs" exit_code=0 scope=assignment' };

function blockedSweep(t, { activity = [], comments = [], issue = held, detail = issue, runs } = {}) {
  return mockSweep(t, {
    '/api/companies/company/issues': [issue],
    '/api/issues/task-1': detail,
    '/api/issues/task-1/activity': activity,
    '/api/issues/task-1/comments': comments,
    '/api/issues/task-1/runs': runs ?? [{ ...run, error: 'Usage limit reached; resets 05:20Z' }],
  });
}
for (const [label, input] of Object.entries({
  rotated: {runs:[{id:'new'},run]}, missing:{runs:[]}, malformed:{runs:[{}]},
  version:{detail:{...held,statusVersion:5}}, unknown:{detail:{...held,statusVersion:null}},
  reassigned:{detail:{...held,assigneeAgentId:'other'}}, locked:{detail:{...held,executionRunId:'other'}},
  edited:{detail:{...held,title:'New assignment'}},
})) test(`blocked stale proof: ${label}`, async t => {
  const { options, writes } = await blockedSweep(t, {activity:[checkout],comments:[receipt],...input});
  const report = await sweepOnce({...options,applyUsageRetry:true});
  assert.deepEqual(report.proofChecksUnavailable,[held.identifier]);
  assert.deepEqual(report.provenButBlocked,[]);
  assert.deepEqual(report.usageRetries,[]);
  assert.deepEqual(writes(),[]);
});

test('blocked sweep holds unknown checkout provenance before issue run lookup', async t => {
  for (const [name, evidence] of Object.entries({
    latest: { activity: [checkout, { ...checkout, createdAt: '2026-12-12T04:05:00Z', runId: null }] },
    tied: { activity: [checkout, { ...checkout, runId: null }] },
    undated: { activity: [checkout, { ...checkout, createdAt: null }] },
    conflicting: { activity: [checkout, { ...checkout, details: { checkoutRunId: 'other-run' } }] },
    'conflicting tied checkouts': { activity: [checkout, { ...checkout, runId: 'other-run' }] },
    'undated board lock': { issue: { ...held, checkoutRunId: run.id }, activity: [checkout] },
    'undated historical lock': { activity: [checkout, { action: 'issue.updated', details: { _previous: { checkoutRunId: 'other-run' } } }] },
  })) {
    await t.test(name, async t => {
      const { options, requests, writes } = await blockedSweep(t, evidence);
      const report = await sweepOnce({ ...options, applyUsageRetry: true });
      assert.deepEqual(report.proofChecksUnavailable, [held.identifier]);
      assert.deepEqual(report.provenButBlocked, []);
      assert.deepEqual(report.usageRetries, []);
      assert.deepEqual(report.usageRetryReconciliation, []);
      assert.ok(!requests.some(([, path]) => path === '/api/issues/task-1/runs'));
      assert.deepEqual(writes(), []);
    });
  }
});

test('blocked sweep rejects incomplete proof lists before issue run lookup', async t => {
  for (const [name, evidence] of Object.entries({
    'missing activity list': { activity: {} },
    'more activity': { activity: { items: [checkout], hasMore: true } },
    'next activity cursor': { activity: { items: [checkout], nextCursor: 'another-page' } },
    'incomplete comments': { comments: { items: [], complete: false } },
    'short comments list': { comments: { items: [], totalCount: 1 } },
    'paged comments': { comments: { items: [], pagination: { page: 2 } } },
    'partially fetched comments': { comments: { comments: [], meta: { partial: true } } },
    'last comments page only': { comments: { items: [], hasPreviousPage: true, hasNextPage: false } },
    'different comment lists': { comments: { items: [], comments: [receipt] } },
  })) {
    await t.test(name, async t => {
      const { options, requests, writes } = await blockedSweep(t, evidence);
      const report = await sweepOnce({ ...options, applyUsageRetry: true });
      assert.deepEqual(report.proofChecksUnavailable, [held.identifier]);
      assert.deepEqual(report.usageRetries, []);
      assert.ok(!requests.some(([, path]) => path === '/api/issues/task-1/runs'));
      assert.deepEqual(writes(), []);
    });
  }
});

test('blocked sweep recognizes proof from complete arrays, items and comments lists', async t => {
  const olderUnknown = { ...checkout, createdAt: '2026-12-12T03:00:00Z', runId: null };
  for (const [name, comments] of Object.entries({ array: [receipt], items: { items: [receipt] }, comments: { comments: [receipt], total: 1 } })) {
    await t.test(name, async t => {
      const { options, requests, writes } = await blockedSweep(t, { activity: { items: [olderUnknown, checkout] }, comments });
      const report = await sweepOnce({ ...options, applyUsageRetry: true });
      assert.deepEqual(report.provenButBlocked, [held.identifier]);
      assert.deepEqual(report.proofChecksUnavailable, []);
      assert.deepEqual(requests.map(([, path]) => path).filter(p => /^\/api\/issues\/task-1(\/runs)?$/.test(p)), ['/api/issues/task-1/runs','/api/issues/task-1']);
      assert.deepEqual(writes(), []);
    });
  }
});

test('blocked sweep preserves valid retry controls when no assignment proof is found', async t => {
  for (const [name, activity] of Object.entries({
    'no recorded checkout': [],
    'older unknown checkout': [{ ...checkout, createdAt: '2026-12-12T03:00:00Z', runId: null }, checkout],
  })) {
    await t.test(name, async t => {
      const { options, requests, writes } = await blockedSweep(t, { activity, comments: { comments: [] } });
      const report = await sweepOnce({ ...options, applyUsageRetry: true });
      assert.deepEqual(report.proofChecksUnavailable, []);
      assert.ok(requests.some(([, path]) => path === '/api/issues/task-1/runs'));
      assert.deepEqual(report.usageRetries, [{ identifier: held.identifier, attempt: 1 }]);
      assert.deepEqual(report.usageRetryReconciliation, [{ identifier: held.identifier, issueId: held.id,
        runId: run.id, statusVersion: held.statusVersion, reason: 'legacy_usage_retry_requires_atomic_hold' }]);
      assert.deepEqual(writes(), []);
    });
  }
});

test('changed version or active ownership supersedes even a matching usage hold', async t => {
  for (const after of [{ ...held, statusVersion:5 }, { ...held, checkoutRunId:'new' }, {}]) {
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': [held], '/api/issues/task-1':after,
      '/api/issues/task-1/runs': [{ ...run, error:'Usage limit reached; resets 05:20Z' }],
    });
    const report = await sweepOnce({ ...options, applyUsageRetry:true });
    assert.deepEqual(report.usageChecksUnavailable, ['JOSA-1']);
    assert.deepEqual(report.usageRetryReconciliation, []);
    assert.deepEqual(writes(), []);
  }
});

test('timeouts never replay, even with quota text or a due defer label', async (t) => {
  const limited = { ...run, status: 'timed_out', error: 'HTTP 429; retry after 1 minute' };
  const issues = [blockedIssue,
    { ...blockedIssue, id: 'active', status: 'in_progress' },
    { ...blockedIssue, id: 'parked', status: 'backlog', labels: ['deferred-until:2026-12-12'] },
    { ...blockedIssue, id: 'failed-timeout' },
  ];
  const runs = issues.map((issue, i) => ({ ...limited, issueId: issue.id, id: `run-${i}`,
    ...(issue.id === 'failed-timeout' ? { status: 'failed', errorCode: 'execution_timeout' } : {}) }));
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': runs,
    ...Object.fromEntries(issues.flatMap((issue, i) => [[`/api/issues/${issue.id}`, issue],
      [`/api/issues/${issue.id}/runs`, [runs[i]]]])),
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true, notify: () => ({ sent: true }) });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(result.rewoken, []);
  assert.deepEqual(result.usageRetries, []);
  assert.equal(decideUsageRetry(limited, undefined, options.nowMs), null);
});

const pending = (issue, action, runId = null, reason = 'atomic_wake_unavailable') => ({
  issueId: issue.id, identifier: issue.identifier || issue.id, action, sourceStatus: issue.status, runId, reason,
  nextStep: 'Verify the issue, lease, and wake/run history before any manual action.',
});

test('interrupted runs with stale 429 text and explicit Josh holds are not retry candidates', async (t) => {
  const cases = [
    ['exit-124', {}, { exitCode: 124 }, 'run_timed_out'],
    ['exit-143', {}, { exitCode: 143 }, 'execution_uncertain_or_held'],
    ['lease-lost', {}, { errorCode: 'lease lost' }, 'execution_uncertain_or_held'],
    ['shutdown', {}, { reason: 'worker_shutdown' }, 'execution_uncertain_or_held'],
    ['needs-josh', { labels: [{ name: 'needs-josh' }] }, {}, 'execution_uncertain_or_held'],
    ['kv-needs-josh', { kvLabels: { needs: 'josh' } }, {}, 'execution_uncertain_or_held'],
  ];
  const issues = cases.map(([id, fields]) => ({ ...blockedIssue, ...fields, id }));
  const runs = cases.map(([id, , fields]) => ({ ...run, id: `run-${id}`, issueId: id,
    stderrExcerpt: 'HTTP 429; retry after 1 minute', ...fields }));
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/heartbeat-runs': runs,
    ...Object.fromEntries(issues.flatMap((issue, i) => [[`/api/issues/${issue.id}`, issue],
      [`/api/issues/${issue.id}/runs`, [runs[i]]]])),
  });
  const messages = [];
  const result = await sweepOnce({ ...options, applyUsageRetry: true,
    notify: (message) => { messages.push(message); return { sent: true }; } });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.usageRetries, []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(result.replayHeld, cases.map(([issueId, , , reason]) => ({ issueId, reason })));
  assert.equal(messages.length, 1);
  assert.match(messages[0], /run_timed_out/);
  assert.deepEqual(result.pendingReconciliation, []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
  for (const interrupted of runs.slice(0, 4)) {
    assert.equal(decideUsageRetry(interrupted, undefined, options.nowMs), null, interrupted.id);
  }
});

test('clean quota eligibility stays pending in preview, default, and opted-in sweeps', async (t) => {
  let current = blockedIssue;
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [blockedIssue],
    '/api/issues/task-1': (_req, body) => (body ? current = { ...current, ...body } : current),
    '/api/issues/task-1/runs': [{ ...run, runId: run.id, error: 'Usage limit reached; resets 05:20Z' }],
  });
  const preview = await sweepOnce({ ...options, dryRun: true, applyUsageRetry: true });
  assert.deepEqual(preview.usageRetries, []);
  assert.deepEqual(preview.pendingReconciliation, [pending(blockedIssue, 'usage_retry', run.id)]);
  assert.deepEqual(writes(), []);
  assert.equal(existsSync(options.stateFile), false);

  const defaultRun = await sweepOnce(options);
  assert.deepEqual(defaultRun.usageRetries, []);
  assert.deepEqual(defaultRun.pendingReconciliation, preview.pendingReconciliation);
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);

  const applied = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(applied.requeued, []);
  assert.deepEqual(applied.usageRetries, []);
  assert.deepEqual(applied.pendingReconciliation, preview.pendingReconciliation);
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
  assert.deepEqual((await sweepOnce({ ...options, applyUsageRetry: true })).pendingReconciliation, preview.pendingReconciliation);
  assert.deepEqual(writes(), []);
});

test('wake paths do not bypass a current lock, recovery hold, newer run, or unavailable execution state', async (t) => {
  const stale = { ...blockedIssue, status: 'in_progress', updatedAt: '2026-12-12T01:00:00Z' };
  const cases = [
    ['locked', { executionRunId: 'lock' }, []],
    ['checkout', { checkoutRunId: 'checkout' }, []],
    ['recovery', { unblockDescriptor: { owner: 'board', reason: 'execution_recovery' } }, []],
    ['uncertain', {}, [{ ...run, errorCode: 'execution_uncertain', error: 'HTTP 429' }]],
    ['newer', {}, [{ ...run, id: 'new', status: 'running', createdAt: '2026-12-12T05:19:00Z' },
      { ...run, createdAt: '2026-12-12T04:00:00Z' }]],
    ['unavailable', {}, { statusCode: 503 }],
    ['malformed', {}, [{}]],
    ['fresh-timeout', {}, [{ ...run, status: 'timed_out' }]],
  ];
  const issues = cases.map(([id]) => ({ ...stale, id }));
  const limited = { ...run, error: 'HTTP 429; retry after 1 minute' };
  const blocked = { ...blockedIssue, id: 'blocked-race' };
  const deferred = { ...stale, id: 'deferred-race', status: 'backlog', labels: ['deferred-until:2026-12-12'] };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [...issues, blocked, deferred],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': [{ ...run, issueId: 'newer' }, { ...limited, issueId: blocked.id }],
    ...Object.fromEntries(cases.flatMap(([id, delta, history]) => [
      [`/api/issues/${id}`, { ...stale, id, ...delta }], [`/api/issues/${id}/runs`, history],
    ])),
    '/api/issues/blocked-race': { ...blocked, executionLockedAt: '2026-12-12T05:19:00Z' },
    '/api/issues/blocked-race/runs': [limited],
    '/api/issues/deferred-race': { ...deferred, recoveryHold: true },
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.rewoken, []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(result.unsnoozed, []);
  const reasons = Object.fromEntries(result.replayHeld.map(({ issueId, reason }) => [issueId, reason]));
  assert.deepEqual(reasons, {
    locked: 'issue_locked', checkout: 'issue_locked', recovery: 'execution_uncertain_or_held',
    uncertain: 'execution_uncertain_or_held', newer: 'run_active_or_unknown', unavailable: 'run_history_unavailable',
    malformed: 'run_history_unavailable', 'fresh-timeout': 'run_timed_out', 'blocked-race': 'issue_locked',
    'deferred-race': 'execution_uncertain_or_held',
  });
});

test('default sweep holds a clean stale wake and still escalates without the old Telegram digest', async (t) => {
  const issue = { id: 'stale', identifier: 'JOSA-2', assigneeAgentId: 'agent', status: 'in_progress', updatedAt: '2026-12-05T00:30:00Z' };
  let current = issue;
  const activeLeases = [{ leaseId: 'expired', issueId: 'leased', expiresAt: 0 }];
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases },
    '/api/issues/stale': (_req, body) => (body ? current = { ...current, ...body } : current),
    '/api/companies/company/issues': [
      issue,
      { ...issue, id: 'exhausted', identifier: 'JOSA-3' },
      { ...issue, id: 'leased', identifier: 'JOSA-4', updatedAt: '2026-12-12T00:00:00Z' },
    ],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
  });
  const messages = [];
  const input = { ...options, nowMs: at('00:30:00'), state: {
    rewakes: { exhausted: { count: 3 } }, escalations: {}, pendingNotify: [],
  }, notify: (message) => { messages.push(message); return { sent: true }; } };
  const report = await sweepOnce(input);
  assert.deepEqual(writes(), []);
  assert.deepEqual(report.expiredLeaseCandidates, [{ leaseId: 'expired', issueId: 'leased' }]);
  assert.deepEqual(report.rewoken, []);
  assert.deepEqual(report.pendingReconciliation, [pending(issue, 'rewake')]);
  assert.deepEqual(input.state.rewakes, { exhausted: { count: 3 } });
  assert.equal(report.escalated[0].reason, 'no_progress_after_3_rewakes');
  assert.deepEqual(report.stale48h, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.stale72h, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.stale7d, ['JOSA-2', 'JOSA-3']);
  assert.deepEqual(report.notified.map(({ kind }) => kind), ['escalations']);
  activeLeases.length = 0;
  await sweepOnce(input);
  assert.equal(messages.length, 1);
});

test('no first wake write can race a new checkout or accept a misleading 200', async (t) => {
  const issues = ['no-change', 'lock-appeared'].map((id) => ({ ...blockedIssue, id, status: 'in_progress', updatedAt: '2026-12-12T01:00:00Z' }));
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases: [] },
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    ...Object.fromEntries(issues.map((issue) => {
      let current = issue;
      return [`/api/issues/${issue.id}`, (req, body) => {
        if (req.method === 'PATCH' && issue.id === 'lock-appeared') {
          // The worker takes ownership after the last clean read, just before mutation.
          current = { ...current, executionRunId: 'new' };
          current = { ...current, status: body.status };
        }
        return req.method === 'PATCH' ? { status: body.status } : current;
      }];
    })),
  });
  const report = await sweepOnce(options);
  assert.deepEqual(writes(), []);
  assert.deepEqual(report.pendingReconciliation, issues.map((issue) => pending(issue, 'rewake')));
  assert.deepEqual(report.rewoken, []);
  assert.deepEqual(JSON.parse(readFileSync(options.stateFile)).rewakes, {});
});

test('a newer terminal run behind an older quota row still prevents replay', async (t) => {
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [blockedIssue],
    '/api/issues/task-1': blockedIssue,
    '/api/issues/task-1/runs': [
      { ...run, createdAt: '2026-12-12T04:00:00Z', error: 'HTTP 429; retry after 1 minute' },
      { ...run, id: 'newer', status: 'succeeded', createdAt: '2026-12-12T05:00:00Z' },
    ],
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.usageRetries, []);
  assert.deepEqual(result.replayHeld, [{ issueId: blockedIssue.id, reason: 'run_history_out_of_order' }]);
});

test('a quota write without a receipt is never sent or counted', async (t) => {
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [blockedIssue],
    '/api/issues/task-1': (req) => req.method === 'PATCH' ? { status: 'todo' } : blockedIssue,
    '/api/issues/task-1/runs': [{ ...run, error: 'HTTP 429; retry after 1 minute' }],
  });
  const result = await sweepOnce({ ...options, applyUsageRetry: true });
  assert.deepEqual(result.usageRetries, []);
  assert.deepEqual(result.requeued, []);
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.unconfirmedWrites, []);
  assert.deepEqual(result.pendingReconciliation, [pending(blockedIssue, 'usage_retry', run.id)]);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).usageRetries, undefined);
});

test('an ambiguous legacy retry marker and later todo without a receipt do not prove a wake', async (t) => {
  let current = blockedIssue;
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': () => [current],
    '/api/issues/task-1': () => current,
    '/api/issues/task-1/runs': [{ ...run, error: 'HTTP 429; retry after 1 minute' }],
  });
  const legacy = { count: 1, runId: run.id };
  const input = { ...options, applyUsageRetry: true, state: {
    rewakes: {}, escalations: {}, usageRetries: { [blockedIssue.id]: legacy },
  } };
  const first = await sweepOnce(input);
  assert.deepEqual(first.usageRetries, []);
  assert.deepEqual(first.pendingReconciliation, [pending(blockedIssue, 'usage_retry', run.id, 'legacy_retry_receipt_unverified')]);

  // An old request (or another actor) may finish later. Status alone cannot attribute it.
  current = { ...current, status: 'todo', updatedAt: '2026-12-12T05:20:00Z' };
  const late = await sweepOnce(input);
  assert.deepEqual(late.pendingReconciliation, [pending(current, 'usage_retry', run.id, 'legacy_retry_receipt_unverified')]);
  assert.deepEqual(late.usageRetries, []);
  assert.deepEqual(late.requeued, []);
  assert.deepEqual(late.rewoken, []);
  assert.deepEqual(writes(), []);
  assert.deepEqual(JSON.parse(readFileSync(options.stateFile)).usageRetries, { [blockedIssue.id]: legacy });
});

test('a clean due defer is pending, but a lease appearing after the snapshot holds it', async (t) => {
  const due = { ...blockedIssue, status: 'backlog', labels: ['deferred-until:2026-12-12'] };
  const claimed = { ...due, id: 'claimed' };
  let current = due;
  let reads = 0;
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': () => ({ activeLeases: ++reads === 1 ? [] : [
      { leaseId: 'replacement', issueId: claimed.id, expiresAt: Date.parse('2026-12-12T06:00:00Z') },
    ] }),
    '/api/companies/company/issues': [due, claimed],
    '/api/issues/task-1': (_req, body) => (body ? current = { ...current, ...body } : current),
    '/api/issues/claimed': claimed,
  });
  const result = await sweepOnce(options);
  assert.deepEqual(writes(), []);
  assert.deepEqual(result.unsnoozed, []);
  assert.deepEqual(result.pendingReconciliation, [pending(due, 'unsnooze')]);
  assert.deepEqual(result.replayHeld, [{ issueId: claimed.id, reason: 'lease_present' }]);
});

test('expired blocked leases are report-only, including when a replacement exists', async (t) => {
  const proofIssue = { ...blockedIssue, id: 'proven' };
  const unavailableIssue = { ...blockedIssue, id: 'unavailable' };
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': { activeLeases: [
      { leaseId: 'expired', issueId: blockedIssue.id, expiresAt: 0 },
      { leaseId: 'active', issueId: blockedIssue.id, expiresAt: at('05:21:00') },
      { leaseId: 'proven', issueId: proofIssue.id, expiresAt: 0 },
      { leaseId: 'unavailable', issueId: unavailableIssue.id, expiresAt: 0 },
    ] },
    '/api/companies/company/issues': [blockedIssue, proofIssue, unavailableIssue],
    '/api/issues/proven/comments': [{ authorAgentId: 'agent', createdAt: '2026-12-12T02:00:00Z', body: '[PROOF] passed' }],
    '/api/issues/unavailable/runs': {},
  });
  const report = await sweepOnce(options);
  assert.deepEqual(report.forceReleased, []);
  assert.deepEqual(report.expiredLeaseCandidates.map(({ leaseId }) => leaseId), ['expired', 'proven', 'unavailable']);
  assert.deepEqual(report.requeued, []);
  assert.deepEqual(writes(), []);
});

// Stored-proof close (#27/#48) combined with JOSA-543's run-bound evidence: the board lock, the latest
// checkout and the issue's latest run all name one run, and the proof comes from that run.
const lockedAt = '2026-12-12T03:00:00Z';
const lockedRun = 'run-locked';
const lockedIssue = (id) => ({ ...blockedIssue, id, identifier: id, statusVersion: 3,
  checkoutRunId: lockedRun, executionRunId: lockedRun, executionLockedAt: lockedAt });
const lockedCheckout = { action: 'issue.checked_out', createdAt: lockedAt, runId: lockedRun };
const stalled = (createdAt) => ({
  authorType: 'system', createdAt,
  metadata: { recovery: {
    kind: 'disposition_repair_escalated', reason: 'unchanged_source_state_exhausted', assigneeAgentId: 'agent',
  } },
});
const fromRun = (authorAgentId, body, createdAt, createdByRunId = lockedRun) => ({ authorAgentId, body, createdAt, createdByRunId });

test('proven closure defaults to preview and reuses stored proof without posting a comment', async (t) => {
  const ack = fromRun('agent', '[agent] ACK', '2026-12-12T03:30:00Z');
  const comment = (authorAgentId, body, runId) => fromRun(authorAgentId, body, '2026-12-12T04:00:00Z', runId);
  const recovery = stalled('2026-12-12T04:00:00Z');
  const valid = '[PROOF] command=check exit_code=0 scope=assignment';
  const fixtures = [
    ['accepted', [recovery, ack, comment('agent', valid)]],
    ['invalid', [recovery, ack, comment('agent', '[PROOF] command=check exit_code=1 scope=assignment')]],
    ['other-author', [recovery, ack, comment('other', valid)]],
    ['no-ack', [recovery, comment('agent', valid)]],
    ['unscoped', [recovery, ack, comment('agent', '[PROOF] command=check exit_code=0')]],
    ['no-stall', [ack, comment('agent', valid)]],
    ['refused', [ack, comment('agent', valid + '\nClose was refused: missing_issue_wide_proof')]],
    // Valid stored proof since the checkout, but posted by another run: never closed automatically.
    ['other-run', [recovery, ack, comment('agent', valid, 'run-other')]],
    // The issue's latest run is no longer the checkout run that posted the proof.
    ['rotated', [recovery, ack, comment('agent', valid)]],
  ];
  const issues = fixtures.map(([id]) => lockedIssue(id));
  const routes = { '/api/companies/company/issues': issues };
  for (const [id, comments] of fixtures) {
    const row = lockedIssue(id);
    routes[`/api/issues/${id}/activity`] = [lockedCheckout];
    routes[`/api/issues/${id}/comments`] = comments;
    routes[`/api/issues/${id}/runs`] = id === 'rotated' ? [{ id: 'run-new' }, { id: lockedRun }] : [{ id: lockedRun }];
    routes[`/api/issues/${id}`] = ({ method }) => method === 'GET' ? row : { status: id === 'accepted' ? 'done' : 'blocked' };
  }
  const { options, writes } = await mockSweep(t, routes);
  const preview = await sweepOnce({ ...options, dryRun: true, applyProvenClose: true });
  assert.deepEqual(preview.provenCloseCandidates, ['accepted', 'refused']);
  assert.deepEqual(preview.provenButBlocked, fixtures.map(([id]) => id).filter((id) => id !== 'rotated'));
  assert.deepEqual(preview.proofChecksUnavailable, ['rotated']);
  // Valid proof without scope=assignment, or not bound to the latest run, is reported with its reason and never closed.
  assert.deepEqual(preview.provenCloseIneligible, [
    { identifier: 'unscoped', reason: 'unscoped_assignee_proof' },
    { identifier: 'other-run', reason: 'proof_not_bound_to_latest_run' },
    { identifier: 'rotated', reason: 'proof_not_bound_to_latest_run' },
  ]);
  assert.deepEqual(writes(), []);

  const result = await sweepOnce({ ...options, applyProvenClose: true, closeOnly: true });
  assert.deepEqual(result.provenClosed, []);
  assert.deepEqual(result.provenButBlocked, preview.provenButBlocked);
  assert.deepEqual(result.pendingReconciliation.map(x => x.reason), ['execution_locked', 'execution_locked']);
  assert.deepEqual(writes(), []);
});

test('proven closure stays report-only: an unconditional close cannot fence a checkout that lands after the row is read', async (t) => {
  const ack = fromRun('agent', '[agent] ACK', '2026-12-12T03:30:00Z');
  const valid = '[PROOF] command=check exit_code=0 scope=assignment';
  const comment = fromRun('agent', valid, '2026-12-12T04:00:00Z', 'run-locked');
  const comments = [stalled('2026-12-12T04:00:00Z'), ack, comment];
  // Unlocked, with valid bound proof: the one case that looked safe to close.
  const issue = { ...blockedIssue, id: 'free', identifier: 'free', statusVersion: 3 };
  const routes = {
    '/api/companies/company/issues': [issue],
    '/api/issues/free/activity': [{ action: 'issue.checked_out', createdAt: '2026-12-12T03:00:00Z', runId: 'run-locked' }],
    '/api/issues/free/comments': comments,
    '/api/issues/free/runs': [{ id: 'run-locked' }],
    '/api/issues/free': ({ method }) => (method === 'GET' ? issue : { ...issue, status: 'done' }),
    '/worker-leases/status': { activeLeases: [] },
  };
  // Even with agent task ops allowed and a writer key, nothing is written: there is no conditional close to fence a
  // checkout or reassignment that lands after the row is read.
  const run = await mockSweep(t, routes);
  const result = await sweepOnce({ ...run.options, allowAgentTaskOps: true, writerKey: 'synthetic' });
  assert.deepEqual(result.provenClosed, []);
  assert.equal(run.writes().some(([m, , b]) => m === 'PATCH' && b?.status === 'done'), false);
});

test('proven closure ignores ACK and proof from before the latest checkout or reassignment', async (t) => {
  const evidence = (createdAt) => [
    fromRun('agent', 'ACK', new Date(Date.parse(createdAt) - 10 * 60_000).toISOString()),
    fromRun('agent', '[PROOF] command=check exit_code=0 scope=assignment', createdAt),
  ];
  const fixtures = [
    ['current', [lockedCheckout], [stalled('2026-12-12T05:00:00Z'), ...evidence('2026-12-12T05:00:00Z')]],
    ['old-checkout', [lockedCheckout, { ...lockedCheckout, createdAt: '2026-12-12T04:30:00Z' }],
      [stalled('2026-12-12T05:00:00Z'), ...evidence('2026-12-12T04:00:00Z')]],
    ['reassigned', [lockedCheckout, { action: 'issue.updated', createdAt: '2026-12-12T04:30:00Z',
      details: { changes: { assigneeAgentId: { from: 'previous', to: 'agent' } } } }],
    [stalled('2026-12-12T05:00:00Z'), ...evidence('2026-12-12T04:00:00Z')]],
    ['reassigned-previous', [lockedCheckout, { action: 'issue.updated', createdAt: '2026-12-12T04:30:00Z',
      details: { _previous: { assigneeAgentId: 'previous' } } }],
    [stalled('2026-12-12T05:00:00Z'), ...evidence('2026-12-12T04:00:00Z')]],
    ['unrelated-update', [lockedCheckout, { action: 'issue.updated', createdAt: '2026-12-12T04:30:00Z',
      details: { _previous: { assigneeAgentId: 'agent', status: 'in_progress' } } }],
    [stalled('2026-12-12T05:00:00Z'), ...evidence('2026-12-12T04:00:00Z')]],
  ];
  const routes = {
    '/api/companies/company/issues': fixtures.map(([id]) => ({ ...lockedIssue(id),
      ...(id === 'old-checkout' ? { executionLockedAt: '2026-12-12T04:30:00Z' } : {}) })),
  };
  for (const [id, activity, comments] of fixtures) {
    routes[`/api/issues/${id}/activity`] = activity;
    routes[`/api/issues/${id}/comments`] = comments;
    routes[`/api/issues/${id}/runs`] = [{ id: lockedRun }];
    routes[`/api/issues/${id}`] = routes['/api/companies/company/issues'].find((issue) => issue.id === id);
  }
  const { options, writes } = await mockSweep(t, routes);
  const preview = await sweepOnce({ ...options, dryRun: true, applyProvenClose: true });
  assert.deepEqual(preview.provenCloseCandidates, ['current', 'unrelated-update']);
  assert.deepEqual(preview.provenCloseIneligible, ['old-checkout', 'reassigned', 'reassigned-previous']
    .map((identifier) => ({ identifier, reason: 'stale_assignee_proof' })));
  assert.deepEqual(preview.provenButBlocked, fixtures.map(([id]) => id));
  assert.deepEqual(writes(), []);
});

test('a one-shot run with no action flag is a flagged preview; explicit flags keep their actions', () => {
  const node = ['node', 'paperclip-sweeper.mjs'];
  assert.deepEqual(parseSweeperArgs(node), {
    dryRun: true, defaultedToPreview: true, forceDigest: false,
    applyUsageRetry: false, applyProvenClose: false, closeOnly: false,
  });
  // The deployed systemd start line passes --apply-usage-retry, which keeps normal sweep actions.
  assert.deepEqual(parseSweeperArgs([...node, '--apply-usage-retry']), {
    dryRun: false, defaultedToPreview: false, forceDigest: false,
    applyUsageRetry: true, applyProvenClose: false, closeOnly: false,
  });
  assert.equal(parseSweeperArgs([...node, '--daemon']).dryRun, false);
  assert.equal(parseSweeperArgs([...node, '--daemon']).defaultedToPreview, false);
  assert.deepEqual(parseSweeperArgs([...node, '--apply']), {
    dryRun: false, defaultedToPreview: false, forceDigest: false,
    applyUsageRetry: false, applyProvenClose: true, closeOnly: true,
  });
  const explicit = parseSweeperArgs([...node, '--dry-run', '--force-digest', '--apply-usage-retry']);
  assert.equal(explicit.dryRun, true);
  assert.equal(explicit.defaultedToPreview, false);
  assert.equal(explicit.forceDigest, true);
});

test('publishes one 07:00 Perth document with ranked asks, due dates, safe proof and Sunday costs', async (t) => {
  const nowMs = Date.parse('2026-12-12T23:00:00Z');
  const route = '/api/issues/daily/documents/morning-brief-2026-12-13';
  const projectId = 'ops';
  const task = (id, fields = {}) => ({ id, identifier: `JOSA-${id}`, title: `Task ${id}`, status: 'backlog', ...fields });
  const issues = [
    task('daily', { title: 'Daily brief', projectId }),
    task('1', { assigneeUserId: 'josh', kvLabels: { recommended: 'Approve this draft' }, description: 'Private raw description' }),
    task('15', { kvLabels: { needs: 'josh' }, description: 'Recommended answer: Leaky free text' }),
    task('16', { kvLabels: { needs: 'josh', recommended: 'x'.repeat(300) } }),
    task('2', { status: 'blocked', labels: [{ name: 'needs-josh' }], kvLabels: { josh_ask: 'Choose a destination.' }, updatedAt: '2026-12-06T00:00:00Z' }),
    ...['3', '4', '5', '6'].map((id) => task(id, { kvLabels: { needs: 'josh' } })),
    task('8', { assigneeUserId: 'other-user', blockedByIssueIds: ['2', '2'] }),
    task('9', { labels: [{ name: 'deferred' }], kvLabels: { revisit: '2026-12-13' }, blockedByIssueIds: ['2'] }),
    task('10', { labels: ['deferred'], kvLabels: { revisit: '2026-12-14' } }),
    task('11', { labels: ['deferred'], kvLabels: { revisit: '2026-11-31' } }),
    task('12', { labels: ['idea'], title: 'Useful idea' }),
    task('13', { title: 'Patient: Jane Citizen A1234567', kvLabels: { needs: 'josh' }, blockedByIssueIds: [] }),
  ];
  const done = task('14', { status: 'done', assigneeAgentId: 'agent', completedAt: '2026-12-12T22:00:00Z' });
  const noProof = task('17', { status: 'done', assigneeAgentId: 'agent', completedAt: '2026-12-12T22:30:00Z' });
  const proofId = '99999999-0000-4000-8000-000000000001';
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [done, noProof] : issues,
    '/api/companies/company/projects': [{ id: projectId, name: 'Agent Ops' }],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': [{ agentId: 'agent', status: 'failed', finishedAt: '2026-12-12T22:00:00Z' }],
    '/api/issues/14/comments': [{ id: proofId, authorAgentId: 'agent', createdAt: '2026-12-12T21:00:00Z',
      body: '[PROOF] command=node exit_code=0\nRaw evidence must stay on the issue' }],
    '/api/issues/17/comments': [{ authorAgentId: 'agent', createdAt: '2026-12-12T21:00:00Z', body: 'finished, no proof line' }],
    [route]: ({ method }) => method === 'GET' ? { statusCode: 404 } : { statusCode: 200 },
  });
  const input = { ...options, allowAgentTaskOps: false, nowMs, writerKey: 'synthetic', agentOpsProjectId: projectId,
    notify: () => ({ sent: true }), joshUserId: 'josh', vmCost: { month: '2026-12', aud: 45, complete: true, asOf: '2026-12-12T22:00:00Z' } };
  await sweepOnce({ ...input, nowMs: nowMs - 1 });
  // JOSA-999 I88: JOSA-17 is done without proof, so the first sweep reopens it (once); the brief itself writes nothing early.
  const reopen = [['PATCH', '/api/issues/17']];
  assert.deepEqual(writes().map(([method, url]) => [method, url]), reopen);
  const preview = await sweepOnce({ ...input, dryRun: true });
  assert.deepEqual(writes().map(([method, url]) => [method, url]), reopen);
  const first = await sweepOnce(input);
  assert.equal(first.morningBrief, preview.morningBrief);
  assert.ok(first.notified.every((entry) => entry.kind === 'escalations'));
  const body = first.morningBrief;
  assert.match(body, /Needs you \(9\)\n1\. JOSA-2.*Choose a destination/);
  assert.match(body, /Recommended answer: Approve this draft/);
  assert.match(body, /## Needs you \(9\)\n(?:\d\. .*\n){9}\n## Left out of Needs you\n- None\n/);
  assert.doesNotMatch(body, /\d+ more/);
  assert.doesNotMatch(body, /Leaky free text/);
  assert.doesNotMatch(body, /x{141}/);
  assert.match(body, /Recommended answer: x{140}\n/);
  assert.match(body, /JOSA-17 .*\(no proof\)/);
  assert.match(body, /Deferred due\n- JOSA-9 .*2026-12-13/);
  assert.match(body, new RegExp(`Done since yesterday\\n- JOSA-17 .*\\(no proof\\)\\n- JOSA-14 .*proof comment ${proofId}`));
  assert.match(body, /codex — 2 \/ 1 \/ 0/);
  assert.match(body, /Blocked more than 3 days\n- JOSA-2/);
  assert.match(body, /Useful idea/);
  assert.match(body, /AUD 45\.00 \/ AUD 60\.00 — 75% warning/);
  assert.match(body, /Held for review\n- None\n/);
  assert.doesNotMatch(body, /JOSA-(?:8|10|11)\b|Jane Citizen|A1234567|Raw evidence|Private raw/);
  await sweepOnce(input);
  assert.deepEqual(writes().map(([method, url]) => [method, url]), [...reopen, ['PUT', route]]);
});

const askForJosh = (id, fields = {}, kv = {}) => ({ id, identifier: `JOSA-${id}`, title: `Task ${id}`, status: 'todo',
  ...fields, kvLabels: { needs: 'josh', ...kv } });
const briefOf = (issues) => formatMorningBrief({ issues, completed: [], failures: [], agents: [],
  nowMs: Date.parse('2026-12-21T23:00:00Z') });

test('Needs you leaves out later, put-off and closed asks, says which, and counts what it lists', () => {
  const body = briefOf([
    askForJosh('1'),
    askForJosh('2', {}, { revisit: '2026-12-23' }),
    askForJosh('3', {}, { revisit: '2026-12-22' }),
    askForJosh('4', { labels: [{ name: 'deferred' }] }),
    askForJosh('5', {}, { deferred: 'until asked' }),
    askForJosh('6', {}, { deferred: 'was parked', revisit: '2026-12-14' }),
    askForJosh('7', { status: 'done' }),
    askForJosh('8', { labels: ['deferred-until:2027-01-05'] }),
    askForJosh('9', {}, { revisit: '2026-02-30' }),
    askForJosh('10', { visibility: 'private' }, { put_off: 'false' }),
  ]);
  const needs = body.split('## Needs you (5)\n')[1].split('\n\n')[0].split('\n');
  assert.deepEqual(needs.map((line) => /JOSA-\d+/.exec(line)[0]).sort(), ['JOSA-1', 'JOSA-10', 'JOSA-3', 'JOSA-6', 'JOSA-9']);
  assert.match(body, /## Left out of Needs you\n- 2 revisit date after today: JOSA-2 \(2026-12-23\), JOSA-8 \(2027-01-05\)\n- 2 put off, no revisit date: JOSA-4, JOSA-5\n- 1 closed: JOSA-7\n/);
});

test('Needs you puts urgent asks first, then dated ones by date, then the rest', () => {
  const body = briefOf([
    askForJosh('1'),
    askForJosh('2', {}, { revisit: '2026-12-20' }),
    askForJosh('3', {}, { revisit: '2026-12-14' }),
    askForJosh('4', { priority: 'high' }),
    askForJosh('5', { priority: 'critical' }),
  ]);
  assert.deepEqual([...body.split('## Left out')[0].matchAll(/^\d+\. (JOSA-\d+)/gm)].map((m) => m[1]),
    ['JOSA-5', 'JOSA-4', 'JOSA-3', 'JOSA-2', 'JOSA-1']);
  assert.match(body, /1\. JOSA-5 — Task 5 \[critical\]\n/);
});

test('a failed task-list read saves an unknown brief, and a later sweep replaces it', async (t) => {
  const route = '/api/issues/daily/documents/morning-brief-2026-12-13';
  let listWorks = false;
  let doc = null;
  const daily = { id: 'daily', identifier: 'JOSA-1', title: 'Daily brief', projectId: 'ops', status: 'backlog' };
  const list = () => (listWorks ? [daily] : { statusCode: 503 });
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': list,
    '/api/issues': list,
    '/api/issues/daily': daily,
    '/api/companies/company/projects': [{ id: 'ops', name: 'Agent Ops' }],
    [route]: ({ method }, body) => {
      if (method === 'PUT') { doc = { ...body, latestRevisionId: 'r1' }; return {}; }
      return doc ?? { statusCode: 404 };
    },
  });
  const input = { ...options, automationCheck: false, writerKey: 'synthetic', agentOpsProjectId: 'ops',
    briefIssueId: 'daily', joshUserId: 'josh', nowMs: Date.parse('2026-12-12T23:00:00Z'), notify: () => ({ sent: true }) };

  await assert.rejects(sweepOnce(input), /Could not read open Paperclip issues/);
  assert.match(doc.body, /## Needs you \(unknown\)\nUnknown/);
  await assert.rejects(sweepOnce(input), /Could not read open Paperclip issues/);
  assert.equal(writes().filter(([, url]) => url === route).length, 1);

  doc = { ...doc, body: `${doc.body}\n## Sunday review\nSynthetic appended line\n` };
  listWorks = true;
  await sweepOnce(input);
  assert.doesNotMatch(doc.body, /unknown/i);
  assert.match(doc.body, /## Needs you \(0\)\n- None\n/);
  assert.match(doc.body, /Synthetic appended line/);
  assert.equal(doc.baseRevisionId, 'r1');
});

test('open-issues read retries a transient startup failure and then succeeds', async (t) => {
  assert.equal(OPEN_ISSUES_RETRY_WINDOW_MS, 60_000);
  assert.equal(OPEN_ISSUES_RETRY_INTERVAL_MS, 20_000);
  let companyReads = 0;
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': () => (++companyReads < 3
      ? { statusCode: 502, error: 'upstream_error' } : []),
    '/api/issues': { statusCode: 502, error: 'upstream_error' },
  });
  const waits = [];
  const report = await sweepOnce({
    ...options,
    automationCheck: false,
    openIssuesRetryWindowMs: OPEN_ISSUES_RETRY_WINDOW_MS,
    openIssuesRetryIntervalMs: OPEN_ISSUES_RETRY_INTERVAL_MS,
    openIssuesRetrySleep: async (ms) => { waits.push(ms); },
  });
  assert.ok(companyReads >= 3);
  assert.deepEqual(waits, [20_000, 20_000]);
  assert.deepEqual(report.stale48h, []);
});

test('open-issues read retries a connection error and a non-JSON reply, then succeeds', async (t) => {
  let reads = 0;
  const flake = (req, _body, res) => {
    reads += 1;
    if (reads === 1) {
      req.socket.destroy();
      return undefined;
    }
    if (reads === 2) {
      res.statusCode = 200;
      res.end('starting');
      return undefined;
    }
    return [];
  };
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': flake,
    '/api/issues': flake,
  });
  const waits = [];
  await sweepOnce({
    ...options,
    automationCheck: false,
    openIssuesRetryWindowMs: 60_000,
    openIssuesRetryIntervalMs: 5_000,
    openIssuesRetrySleep: async (ms) => { waits.push(ms); },
  });
  assert.ok(waits.length >= 1);
  assert.ok(reads >= 3);
});

test('open-issues read stops after three attempts when Paperclip stays unavailable', async (t) => {
  let primaryReads = 0;
  let compatibilityReads = 0;
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': () => { primaryReads++; return { statusCode: 502, error: 'upstream_error' }; },
    '/api/issues': () => { compatibilityReads++; return { statusCode: 502, error: 'upstream_error' }; },
  });
  let now = 0;
  const waits = [];
  await assert.rejects(sweepOnce({
    ...options,
    automationCheck: false,
    openIssuesRetryWindowMs: 60_000,
    openIssuesRetryIntervalMs: 5_000,
    openIssuesRetryClock: () => now,
    openIssuesRetrySleep: async (ms) => { waits.push(ms); now += ms; },
  }), /Could not read open Paperclip issues/);
  assert.equal(primaryReads, 3);
  assert.equal(compatibilityReads, 0);
  assert.deepEqual(waits, [5_000, 5_000]);
});

test('open-issues read counts the legacy endpoint against the same three attempts', async (t) => {
  const reads = [];
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': () => {
      reads.push('company');
      return { statusCode: 404, error: 'not_found' };
    },
    '/api/issues': () => {
      reads.push('legacy');
      return { statusCode: 502, error: 'upstream_error' };
    },
  });
  await assert.rejects(sweepOnce({
    ...options,
    automationCheck: false,
    openIssuesRetryWindowMs: 60_000,
    openIssuesRetrySleep: async () => {},
  }), /Could not read open Paperclip issues/);
  assert.deepEqual(reads, ['company', 'legacy', 'legacy']);
});

test('open-issues read fails immediately on HTTP 401 without retrying', async (t) => {
  let reads = 0;
  const refuse = () => {
    reads += 1;
    return { statusCode: 401, error: 'unauthorized' };
  };
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': refuse,
    '/api/issues': refuse,
  });
  const waits = [];
  await assert.rejects(sweepOnce({
    ...options,
    automationCheck: false,
    openIssuesRetryWindowMs: 60_000,
    openIssuesRetryIntervalMs: 5_000,
    openIssuesRetrySleep: async (ms) => { waits.push(ms); },
  }), /Could not read open Paperclip issues/);
  assert.deepEqual(waits, []);
  assert.equal(reads, 1);
});

test('the 07:00 brief lists assignment evidence and usage retries held for review, by identifier only', () => {
  const body = formatMorningBrief({ issues: [], completed: [], failures: [], agents: [], nowMs: Date.parse('2026-12-12T23:00:00Z'),
    held: { assignmentEvidence: ['JOSA-1', 'JOSA-1', 'Patient: Jane Citizen'], usageRetryReconciliation: ['JOSA-2'] } });
  assert.match(body, /## Held for review\n- Assignment evidence reported while blocked, needs review — JOSA-1\n- Usage retry held for reconciliation — JOSA-2\n/);
  assert.doesNotMatch(body, /Jane Citizen/);
});

test('reconciles an existing daily document after losing local state', async (t) => {
  const nowMs = Date.parse('2026-12-13T23:05:00Z');
  const { options, writes } = await mockSweep(t, {
    '/api/issues/daily/documents/morning-brief-2026-12-14': { body: 'already saved' },
  });
  await sweepOnce({ ...options, nowMs, briefIssueId: 'daily', writerKey: 'synthetic' });
  assert.deepEqual(writes(), []);
  assert.equal(JSON.parse(readFileSync(options.stateFile)).lastMorningBriefDate, '2026-12-14');
});

test('expires only still-open test issues at the 24h boundary with one audit line', async (t) => {
  const nowMs = at('05:20:00');
  const task = (id, fields = {}) => ({ id, title: '[test] sample', status: 'blocked',
    createdAt: '2026-12-11T05:20:00Z', ...fields });
  const byTitle = task('title');
  const byLabel = task('label', { title: 'Sample', labels: [{ name: 'test' }], status: 'in_review' });
  const raced = task('raced');
  const current = { title: byTitle, label: byLabel, raced: { ...raced, status: 'done' } };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [byTitle, byLabel, raced, task('ordinary', { title: 'Regular work', status: 'backlog', assigneeUserId: 'someone' }),
      task('done', { status: 'done' }), task('cancelled', { status: 'cancelled' }),
      task('young', { status: 'backlog', createdAt: '2026-12-11T05:20:00.001Z' })],
    ...Object.fromEntries(Object.keys(current).map((id) => [`/api/issues/${id}`, ({ method }) => {
      if (method === 'PATCH') current[id] = { ...current[id], status: 'cancelled' };
      return current[id];
    }])),
  });
  const input = { ...options, nowMs, writerKey: 'synthetic' };
  assert.equal((await sweepOnce({ ...input, dryRun: true })).expiredTests.length, 3);
  assert.deepEqual(writes(), []);
  assert.deepEqual((await sweepOnce(input)).expiredTests, ['title', 'label']);
  await sweepOnce(input);
  assert.deepEqual(writes().map(([method, url, body]) => {
    assert.equal(body.status, 'cancelled');
    assert.match(body.comment, /^[^\r\n]+24 hours[^\r\n]+$/);
    return [method, url];
  }), [['PATCH', '/api/issues/title'], ['PATCH', '/api/issues/label']]);
});

test('test expiry never PATCHes a leased or execution-locked issue', async (t) => {
  for (const [scenario, lock, reason] of [
    ['snapshot lease', {}, 'lease_present'],
    ['lease acquired after snapshot', {}, 'lease_present'],
    ['lease check unavailable', {}, 'lease_state_unavailable'],
    ...['executionLockedAt', 'executionRunId', 'executionAgentId', 'checkoutRunId', 'checkedOutBy']
      .map((field) => [field, { [field]: 'fixture-lock' }, 'execution_locked']),
  ]) await t.test(scenario, async (t) => {
    const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
    const lease = { issueId: issue.id, leaseId: 'live', expiresAt: at('06:00:00') };
    let scanned = false;
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': () => { scanned = true; return [issue]; },
      '/worker-leases/status': () => {
        if (scanned && scenario === 'lease check unavailable') return { statusCode: 503 };
        return { activeLeases: scenario === 'snapshot lease' || (scanned && scenario === 'lease acquired after snapshot') ? [lease] : [] };
      },
      '/api/issues/old-test': { ...issue, ...lock },
    });
    const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
    assert.deepEqual(writes(), []);
    assert.deepEqual(report.expiredTests, []);
    assert.deepEqual(report.testExpiryFailures, [{ id: issue.id, reason }]);
  });
});

test('test expiry counts only cancellation confirmed by issue readback', async (t) => {
  for (const [scenario, code, persist, responseStatus] of [
    ['empty 204 no-op', 204, false],
    ['unchanged 200', 200, false, 'todo'],
    ['200 echo without persistence', 200, false, 'cancelled'],
    ['empty 204 with persistence', 204, true],
  ]) await t.test(scenario, async (t) => {
    const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
    let row = issue;
    const route = `/api/issues/${issue.id}`;
    const { options, requests } = await mockSweep(t, {
      '/api/companies/company/issues': [issue],
      [route]: ({ method }, body, res) => {
        if (method !== 'PATCH') return row;
        if (persist) row = { ...row, status: body.status };
        if (code === 200) return { ...row, status: responseStatus };
        res.writeHead(code).end();
      },
    });
    const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
    assert.deepEqual(report.expiredTests, persist ? [issue.id] : []);
    assert.deepEqual(report.testExpiryFailures, persist ? [] : [{ id: issue.id, reason: 'cancellation_unconfirmed' }]);
    assert.deepEqual(requests.filter(([, url]) => url === route).map(([method]) => method), ['GET', 'PATCH', 'GET']);
  });
});

test('a test expiry that stopped a live run is reported, not counted as an expiry', async (t) => {
  const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
  let row = issue;
  const route = `/api/issues/${issue.id}`;
  const { options, requests } = await mockSweep(t, {
    '/api/companies/company/issues': [issue],
    [route]: ({ method }, body) => {
      if (method !== 'PATCH') return row;
      row = { ...row, status: body.status };
      return row;
    },
    [`${route}/activity`]: [
      { action: 'issue.checked_out', createdAt: '2026-12-18T05:00:00Z', details: { checkoutRunId: 'run-live' } },
      { action: 'heartbeat.cancelled', createdAt: '2026-12-18T05:20:01Z',
        entityId: 'run-live', details: { source: 'issue_status_cancelled', runId: 'run-live', issueId: issue.id } },
    ],
  });
  const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
  assert.deepEqual(report.expiredTests, []);
  assert.deepEqual(report.testExpiryFailures, [{ id: issue.id, reason: 'run_stop_unverified' }]);
  assert.deepEqual(report.testExpiryStoppedRuns, [{ id: issue.id, runId: 'run-live' }]);
});

test('a test expiry ignores older and manual stops, and is unverified when the feed is unreadable', async (t) => {
  const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
  const route = `/api/issues/${issue.id}`;
  for (const [label, event, readable] of [
    ['an earlier cancellation', { action: 'heartbeat.cancelled', createdAt: '2026-12-11T06:00:00Z',
      details: { source: 'issue_status_cancelled', issueId: issue.id, runId: 'older-run' } }, true],
    ['a cancellation from another source', { action: 'heartbeat.cancelled', createdAt: '2026-12-18T05:20:01Z',
      details: { source: 'manual_stop', issueId: issue.id, runId: 'manual-run' } }, true],
    ['an unreadable activity feed', { action: 'heartbeat.cancelled', createdAt: '2026-12-18T05:20:01Z',
      details: { source: 'issue_status_cancelled', issueId: issue.id, runId: 'unreadable-run' } }, false],
  ]) await t.test(label, async (t) => {
    let row = issue;
    const { options } = await mockSweep(t, {
      '/api/companies/company/issues': [issue],
      [route]: ({ method }, body) => {
        if (method !== 'PATCH') return row;
        row = { ...row, status: body.status };
        return row;
      },
      // Readable for the check before the write, then not for the check after it.
      [`${route}/activity`]: () => (readable ? [event] : row.status === 'cancelled' ? { statusCode: 503 } : []),
    });
    const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
    if (readable) {
      // Neither event can be this write's cancellation: the expiry stays clean.
      assert.deepEqual(report.expiredTests, [issue.id]);
      assert.deepEqual(report.testExpiryFailures, []);
      assert.deepEqual(report.testExpiryStoppedRuns, []);
    } else {
      // The feed could not be read whole, so this write may have stopped a run: fail closed.
      assert.deepEqual(report.expiredTests, []);
      assert.deepEqual(report.testExpiryFailures, [{ id: issue.id, reason: 'run_stop_unverified' }]);
    }
  });
});

test('a clean test expiry is still counted when no run was stopped', async (t) => {
  const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
  let row = issue;
  const route = `/api/issues/${issue.id}`;
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': [issue],
    [route]: ({ method }, body) => {
      if (method !== 'PATCH') return row;
      row = { ...row, status: body.status };
      return row;
    },
    [`${route}/activity`]: [],
  });
  const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
  assert.deepEqual(report.expiredTests, [issue.id]);
  assert.deepEqual(report.testExpiryFailures, []);
  assert.deepEqual(report.testExpiryStoppedRuns, []);
});

test('ambiguous ordering in either run feed holds quota candidates', async (t) => {
  const quota = { ...run, issueId: blockedIssue.id, createdAt: '2026-12-12T04:00:00Z', error: 'HTTP 429; retry after 1 minute' };
  const older = { ...quota, id: 'prior', status: 'succeeded', createdAt: '2026-12-12T03:00:00Z' };
  for (const history of [[{ ...quota, createdAt: undefined }, older], [quota, { ...older, createdAt: 'bad' }],
    [quota, { ...older, createdAt: quota.createdAt }], [quota, { ...older, id: quota.id }]]) {
    for (const feed of ['company', 'issue']) {
      const { options, writes } = await mockSweep(t, {
        '/api/companies/company/issues': [blockedIssue],
        '/api/companies/company/heartbeat-runs': feed === 'company' ? history : [quota],
        '/api/issues/task-1': blockedIssue,
        '/api/issues/task-1/runs': feed === 'issue' ? history : [quota],
      });
      const report = await sweepOnce({ ...options, applyUsageRetry: true });
      assert.deepEqual(report.pendingReconciliation, [], feed);
      assert.deepEqual(report.replayHeld, [{ issueId: blockedIssue.id, reason: 'run_history_order_ambiguous' }], feed);
      assert.deepEqual(writes(), []);
    }
  }
});

test('a dripping response body cannot outlast the request deadline', async (t) => {
  let sent = 0;
  const { options, writes } = await mockSweep(t, {
    '/worker-leases/status': (_req, _body, res) => {
      res.write('{"activeLeases":[');
      const drip = setInterval(() => {
        if (++sent >= 15) { clearInterval(drip); res.end(']}'); }
        else res.write(' ');
      }, 20);
      res.once('close', () => clearInterval(drip));
    },
  });
  const report = await sweepOnce({ ...options, requestTimeoutMs: 100 });
  assert.equal(report.leaseCheckUnavailable, true);
  assert.ok(sent < 15, 'the deadline must abort the response before it finishes');
  assert.deepEqual(writes(), []);
});

test('a slow issue list outlasts the ordinary request limit, but still has its own limit', async (t) => {
  let listDelayMs = 250;
  const { options, requests, writes } = await mockSweep(t, {
    '/api/companies/company/issues': (_req, _body, res) => { setTimeout(() => res.end('[]'), listDelayMs); },
    '/worker-leases/status': (_req, _body, res) => { setTimeout(() => res.end('{"activeLeases":[]}'), 250); },
  });
  const limits = { ...options, automationCheck: false, requestTimeoutMs: 100 };
  const report = await sweepOnce({ ...limits, issueListTimeoutMs: 5000 });
  assert.equal(report.leaseCheckUnavailable, true, 'other reads keep the short limit');
  listDelayMs = 1000;
  requests.length = 0;
  await assert.rejects(sweepOnce({ ...limits, issueListTimeoutMs: 100 }), /aborted/);
  assert.equal(requests.filter(([, route]) => /\/issues\?/.test(route)).length, 1, 'a timed-out list read is not repeated');
  assert.deepEqual(writes(), []);
});

test('stored proof never overrides a lease, execution lock or recovery hold', async (t) => {
  const issues = ['leased', 'locked', 'recovering'].map(id => ({ ...blockedIssue, id, identifier:id, statusVersion:3 }));
  issues[1].executionLockedAt = lockedAt;
  issues[1].executionRunId = lockedRun;
  issues[2].activeRecoveryAction = { status: 'active' };
  const routes = { '/worker-leases/status': { activeLeases: [{ issueId: 'leased', leaseId: 'current', expiresAt: at('06:00:00') }] },
    '/api/companies/company/issues': issues };
  for (const row of issues) {
    const path = `/api/issues/${row.id}`;
    routes[path] = row;
    routes[path+'/activity'] = [lockedCheckout];
    routes[path+'/runs'] = [{id:lockedRun}];
    routes[path+'/comments'] = [stalled('2026-12-12T04:00:00Z'),fromRun('agent','[agent] ACK','2026-12-12T03:30:00Z'),fromRun('agent','[PROOF] command=check exit_code=0 scope=assignment','2026-12-12T04:00:00Z')];
  }
  const {options,writes} = await mockSweep(t,routes);
  const report = await sweepOnce({ ...options, applyProvenClose: true, closeOnly: true });
  assert.deepEqual(writes(), []);
  assert.deepEqual(report.provenClosed, []);
  assert.deepEqual(report.pendingReconciliation.map(x => x.reason), ['lease_present', 'execution_locked', 'recovery_hold']);
});

test('a capped Sunday run feed shows lower bounds even when rows are filtered out', async (t) => {
  const recent = { agentId: 'agent', finishedAt: '2026-12-12T22:00:00Z' };
  const rows = [
    { ...recent, id: 'failed', status: 'failed', exitCode: 75, stderrExcerpt: '[remote-run] queue_unclaimed' },
    { ...recent, id: 'active', status: 'running', finishedAt: null },
    ...Array.from({ length: 198 }, (_, i) => ({ ...recent, id: `old-${i}`, status: 'succeeded', finishedAt: '2026-11-30T00:00:00Z' })),
  ];
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [{ id: 'daily', title: 'Daily brief', projectId: 'ops', status: 'backlog' }],
    '/api/companies/company/projects': [{ id: 'ops', name: 'Agent Ops' }],
    '/api/companies/company/agents': [{ id: 'agent', name: 'codex', status: 'idle' }, { id: 'other', name: 'other', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': ({ url }) => url.includes('agentId=agent') ? rows :
      url.includes('agentId=other') ? rows.map((row) => ({ ...row, agentId: 'other', status: 'succeeded' })) : [],
    '/api/issues/daily/documents/morning-brief-2026-12-13': { statusCode: 404 },
  });
  const report = await sweepOnce({ ...options, dryRun: true, nowMs: Date.parse('2026-12-12T23:00:00Z'), agentOpsProjectId: 'ops' });
  assert.match(report.morningBrief, /codex — 0 \/ ≥1 \/ 0 \(≥1 failures before worker pickup\)/);
  assert.match(report.morningBrief, /other — 0 \/ ≥0 \/ 0 \(≥0 failures before worker pickup\)/);
  assert.deepEqual(writes(), []);
});

test('old canaries are report-only, including canaries also marked as test', async (t) => {
  const canary = { status: 'backlog', createdAt: '2026-12-10T04:00:00Z' };
  const issues = [
    { ...canary, id: 'label', labels: [{ name: 'canary' }] },
    { ...canary, id: 'metadata', metadata: { isCanary: true }, title: '[test] synthetic' },
  ];
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/issues/metadata': ({ method }) => ({ ...issues[1], status: method === 'PATCH' ? 'cancelled' : 'backlog' }),
  });
  for (const dryRun of [true, false]) {
    const report = await sweepOnce({ ...options, writerKey: 'synthetic', dryRun });
    assert.deepEqual(writes(), []);
    assert.deepEqual(report.canaryCancelled, []);
    assert.deepEqual(report.staleCanaryCandidates, ['label', 'metadata']);
    assert.deepEqual(report.expiredTests, []);
  }
});
test('auto-closes "Agent in error" alerts only after the agent is non-error for 30 minutes, with a proof comment', async (t) => {
  const alert = (id, name) => ({ id, title: `Agent in error: ${name}`, status: 'todo', createdAt: '2026-12-19T00:00:00Z' });
  const agents = [{ id: 'a1', name: 'codex', status: 'idle' }, { id: 'a2', name: 'claude-cli', status: 'error' }];
  const current = { ok: alert('ok', 'codex'), bad: alert('bad', 'claude-cli') };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [current.ok, current.bad],
    '/api/companies/company/agents': agents,
    ...Object.fromEntries(Object.keys(current).map((id) => [`/api/issues/${id}`, ({ method }) => {
      if (method === 'PATCH') current[id] = { ...current[id], status: 'done' };
      return current[id];
    }])),
  });
  const nowMs = at('05:20:00');
  const input = { ...options, writerKey: 'synthetic', notify: async () => ({ sent: true }) };
  const recoverWrites = () => writes().filter(([method, url]) => method === 'POST' && /\/clear-error$/.test(url));
  assert.deepEqual((await sweepOnce({ ...input, nowMs })).alertAutoClosed, []);
  assert.deepEqual(recoverWrites().map(([, url]) => url), ['/api/agents/a2/clear-error']);
  assert.deepEqual((await sweepOnce({ ...input, nowMs: nowMs + 29 * 60 * 1000 })).alertAutoClosed, []);
  assert.deepEqual((await sweepOnce({ ...input, nowMs: nowMs + 31 * 60 * 1000 })).alertAutoClosed, ['ok']);
  assert.deepEqual(writes().filter(([method, url]) => method === 'PATCH' && url === '/api/issues/ok')
    .map(([method, url, body]) => [method, url, body.status, /non|not error/.test(body.comment)]),
    [['PATCH', '/api/issues/ok', 'done', true]]);
});

test('no clean-up pass closes a clinical task or one held by a person, whatever its title says', async (t) => {
  const old = '2026-12-11T05:20:00Z';
  const his = { kvLabels: { lane: 'clinical' } };
  for (const [label, title, extra, activity, reason] of [
    ['a marked task renamed as a test', '[test] fixture', his, [], 'owner_closes_only'],
    ['a marked task renamed as an alert', 'Agent in error: codex', his, [], 'owner_closes_only'],
    ['a task a person holds', '[test] fixture', { assigneeUserId: 'josh' }, [], 'owner_closes_only'],
    ['a task in the private project', '[test] fixture', { projectId: 'p', project: { name: 'My private tasks' } }, [], 'owner_closes_only'],
    ['a task whose project cannot be read', '[test] fixture', { projectId: 'p' }, [], 'project_unavailable'],
    ['a task whose activity cannot be read', 'Agent in error: codex', {}, { statusCode: 503 }, 'activity_unavailable'],
    ['a task an agent took off a person', '[test] fixture', { assigneeAgentId: 'a' }, [{ action: 'issue.updated', actorType: 'agent',
      createdAt: old, details: { changes: { assigneeUserId: { from: 'josh', to: null }, assigneeAgentId: { from: null, to: 'a' } } } }], 'owner_closes_only'],
  ]) await t.test(label, async (t) => {
    const issue = { id: 'x', title, status: 'todo', createdAt: old, ...extra };
    const patches = [];
    const { options } = await mockSweep(t, {
      '/api/companies/company/issues': [issue],
      '/api/companies/company/agents': [{ id: 'codex-id', name: 'codex', status: 'idle' }],
      '/api/issues/x': ({ method }, body) => { if (method === 'PATCH') patches.push(body); return issue; },
      '/api/issues/x/activity': activity,
    });
    // Two sweeps, because an alert must stay clear for 30 minutes before it closes.
    const input = { ...options, allowAgentTaskOps: false, writerKey: 'synthetic', notify: async () => ({ sent: true }) };
    await sweepOnce({ ...input, nowMs: at('05:20:00') });
    const report = await sweepOnce({ ...input, nowMs: at('05:51:00') });
    assert.deepEqual(patches.filter((body) => body.status), []);
    assert.deepEqual([...report.testExpiryFailures, ...report.alertAutoCloseFailures], [{ id: 'x', reason }]);
  });
});

test('test expiry never cancels a tracking-only issue', async (t) => {
  const held = { id: 'held', title: '[test] sample', status: 'blocked', createdAt: '2026-12-11T05:20:00Z',
    kvLabels: { 'tracking-only': 'true' } };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [held],
    '/api/issues/held': held,
  });
  const result = await sweepOnce({ ...options, allowAgentTaskOps: false, nowMs: at('05:20:00'), writerKey: 'synthetic' });
  assert.deepEqual(result.expiredTests, []);
  assert.deepEqual(writes(), []);
});


test('resolveMaxContinuationsPerIssue respects default, env override, and 0 disable', () => {
  assert.equal(resolveMaxContinuationsPerIssue({}, {}), DEFAULT_MAX_CONTINUATIONS_PER_ISSUE);
  assert.equal(resolveMaxContinuationsPerIssue({}, { PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE: '8' }), 8);
  assert.equal(resolveMaxContinuationsPerIssue({ maxContinuationsPerIssue: 3 }, { PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE: '8' }), 3);
  assert.equal(resolveMaxContinuationsPerIssue({}, { PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE: '0' }), 0);
  assert.equal(resolveMaxContinuationsPerIssue({}, { PAPERCLIP_MAX_CONTINUATIONS_PER_ISSUE: 'invalid' }), DEFAULT_MAX_CONTINUATIONS_PER_ISSUE);
});

test('countRecentIssueRuns counts only runs for the issue inside the rolling window', () => {
  const now = Date.parse('2026-12-18T02:00:00Z');
  const runs = [
    { id: 'r1', issueId: 'iss-1', createdAt: '2026-12-18T01:55:00Z' },
    { id: 'r2', issueId: 'iss-1', createdAt: '2026-12-18T01:30:00Z' },
    { id: 'r3', issueId: 'iss-2', createdAt: '2026-12-18T01:25:00Z' },
    { id: 'r4', issueId: 'iss-1', createdAt: '2026-12-17T18:00:00Z' }, // 8h old -> outside 6h window
  ];
  assert.equal(countRecentIssueRuns(runs, 'iss-1', 6 * 3600_000, now), 2);
});

const loopNow = at('05:20:00');
const loopIssue = { id: 'loop', identifier: 'JOSA-999', status: 'in_progress', assigneeAgentId: 'agent' };
const loopRuns = Array.from({ length: 5 }, (_, i) => ({ id: `run-${i}`, issueId: loopIssue.id,
  status: 'succeeded', createdAt: new Date(loopNow - i * 600_000).toISOString() }));
const loopRoute = `/api/issues/${loopIssue.id}`;
const capOptions = { nowMs: loopNow, maxContinuationsPerIssue: 5, continuationWindowMs: DEFAULT_CONTINUATION_WINDOW_MS };

test('continuation cap reconciles late ownership and active runs without a mutation', async (t) => {
  for (const [scenario, reason] of [
    ['lease acquired after snapshot', 'lease_present'],
    ['active run behind a completed one', 'run_active_or_unknown'],
    ['checkout acquired after detail read', 'atomic_block_unavailable'],
  ]) await t.test(scenario, async (t) => {
    let issue = { ...loopIssue };
    let activeLeases = [];
    const runs = loopRuns.map((r, i) => i === 1 && scenario.startsWith('active') ? { ...r, status: 'running' } : r);
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': () => {
        if (scenario.startsWith('lease')) activeLeases = [{ leaseId: 'new-lease', issueId: issue.id, expiresAt: loopNow + 60_000 }];
        return [loopIssue];
      },
      '/api/companies/company/heartbeat-runs': runs,
      '/worker-leases/status': () => ({ activeLeases }),
      [loopRoute]: ({ method }, body) => {
        if (method === 'PATCH') return (issue = { ...issue, ...body });
        const read = issue;
        if (scenario.startsWith('checkout')) issue = { ...issue, checkoutRunId: 'new-run' };
        return read;
      },
    });
    const report = await sweepOnce({ ...options, ...capOptions });
    assert.equal(issue.status, 'in_progress');
    assert.deepEqual(writes(), []);
    if (scenario.startsWith('checkout')) assert.equal(issue.checkoutRunId, 'new-run');
    assert.deepEqual(report.pendingReconciliation.map(({ issueId, action, reason }) => ({ issueId, action, reason })),
      [{ issueId: issue.id, action: 'continuation_cap', reason }]);
    assert.deepEqual(report.continuationCapHit, [{ id: issue.id, identifier: issue.identifier, runs: 5, cap: 5 }]);
  });
});

test('the sweep reports a repeated result by default and blocks it only when switched to apply', async (t) => {
  let issue = { ...loopIssue, title: 'Synthetic loop', updatedAt: new Date(loopNow).toISOString() };
  const runs = loopRuns.slice(0, 3).map((r) => ({ ...r, agentId: 'agent', status: 'failed', exitCode: 2 }));
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => (url.includes('status=done') ? [] : [issue]),
    '/api/companies/company/heartbeat-runs': runs,
    [`${loopRoute}/runs`]: runs,
    [loopRoute]: ({ method }, body) => (method === 'PATCH' ? (issue = { ...issue, ...body }) : issue),
  });
  const input = { ...options, nowMs: loopNow, writerKey: 'synthetic', estopFile: `${options.stateFile}.estop` };
  assert.equal((await sweepOnce(input)).repeatBlock.candidates.length, 1);
  assert.equal(issue.status, 'in_progress');
  assert.equal(writes().some(([method]) => method === 'PATCH'), false);
  assert.equal((await sweepOnce({ ...input, repeatBlock: 'apply' })).repeatBlock.blocked.length, 1);
  assert.equal(issue.status, 'blocked');
  // The undo is a run of its own: a preview, then the status is put back.
  await sweepOnce({ ...input, dryRun: true, repeatBlockUndo: true });
  assert.equal(issue.status, 'blocked');
  await sweepOnce({ ...input, dryRun: true, repeatBlockUndo: true, repeatBlockUndoApply: true });
  assert.equal(issue.status, 'in_progress');
});

async function importGuardForStatusTest() {
  const guard = new URL('./paperclip-guard-proxy.mjs', import.meta.url);
  if (existsSync(new URL('./vendor/patient-filter.mjs', guard))) return import(guard.href);
  // The deployment-only vendor file is absent in clean clones. Allow only the synthetic status control.
  const fixture = `export const redactObjectPatientData = (body) => ({
    blocked: Object.keys(body).length !== 1 || body.status !== 'blocked', changed: false });`;
  const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL === guard.href && specifier === './vendor/patient-filter.mjs') {
      return { url: `data:text/javascript,${encodeURIComponent(fixture)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  try { return await import(guard.href); } finally { hooks.deregister(); }
}

test('continuation cap is report-only at the real automation guard', async (t) => {
  let issue = { ...loopIssue };
  const automationKey = 'fixture-automation';
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': () => [issue],
    '/api/companies/company/heartbeat-runs': loopRuns,
    [loopRoute]: ({ method }, body) => {
      if (method === 'PATCH') issue = { ...issue, status: body.status };
      return issue;
    },
  });
  const { createGuardProxyServer } = await importGuardForStatusTest();
  const guard = createGuardProxyServer({ allowAgentTaskOps: false, upstreamPort: options.paperclipPort, automationKey,
    estopFile: `${options.stateFile}.estop` });
  const guardWrites = [];
  guard.on('request', (req, res) => {
    if (req.method !== 'GET') res.on('finish', () => guardWrites.push([req.method, res.statusCode]));
  });
  await new Promise((resolve) => guard.listen(0, '127.0.0.1', resolve));
  t.after(() => { guard.close(); guard.closeAllConnections(); });
  const input = { ...options, ...capOptions, automationKey, paperclipPort: guard.address().port };
  const readOrPatch = (payload) => fetch(`http://127.0.0.1:${input.paperclipPort}${loopRoute}`, {
    headers: { authorization: `Bearer ${automationKey}`, 'content-type': 'application/json' },
    ...(payload ? { method: 'PATCH', body: JSON.stringify(payload) } : {}),
  });

  // The same guard rejects a descriptor but accepts and forwards a permitted status-only control.
  const rejected = await readOrPatch({ status: 'blocked', unblockDescriptor: { owner: 'board', action: 'fixture' } });
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).error, 'forbidden_automation_scope');
  assert.deepEqual(writes(), []);
  guardWrites.length = 0;

  const dry = await sweepOnce({ ...input, dryRun: true });
  assert.equal(dry.continuationCapHit[0].dryRun, true);
  issue.executionRunId = 'live';
  const held = await sweepOnce(input);
  assert.equal(held.pendingReconciliation[0].action, 'continuation_cap');
  issue.executionRunId = null;
  const live = await sweepOnce(input);
  assert.deepEqual(guardWrites, [], 'the sweeper must not attempt a mutation at the guard');
  assert.deepEqual(writes(), []);
  assert.equal((await (await readOrPatch()).json()).status, 'in_progress');
  assert.equal(live.continuationCapHit[0].identifier, loopIssue.identifier);
  assert.deepEqual(live.continuationCapFailures, []);
  assert.match(live.pendingReconciliation[0].nextStep, /Hard continuation-loop cap hit \(5 runs in 6h, cap 5\)/);

  const accepted = await readOrPatch({ status: 'blocked' });
  assert.equal(accepted.status, 200);
  await accepted.json();
  assert.deepEqual(writes(), [['PATCH', loopRoute, { status: 'blocked' }]]);
  assert.equal((await (await readOrPatch()).json()).status, 'blocked');
});

// Stale execution-lock reconciler (JOSA-860 class: close/cancel refused with 409 while the owner is idle).
const staleLockedIssue = { id: 'L1', identifier: 'JOSA-860', title: 'Stuck task', status: 'in_progress', assigneeAgentId: 'a1',
  assigneeUserId: null, checkoutRunId: 'run-old', executionRunId: 'run-old', executionLockedAt: '2026-12-12T04:00:00Z',
  createdAt: '2026-12-12T03:00:00Z', updatedAt: '2026-12-12T04:00:00Z' };

async function lockSweep(t, { issue = staleLockedIssue, runs = { 'run-old': { id: 'run-old', status: 'failed', finishedAt: '2026-12-12T04:30:00Z' } },
  agentStatus = 'idle', leases = { activeLeases: [] }, reread = (i) => i, previous, companyRuns = [], extraIssues = [], release } = {}) {
  const issues = [issue, ...extraIssues];
  const state = Object.fromEntries(issues.map((i) => [i.id, { ...i }]));
  const routes = {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'a1', name: 'claude-cli', status: agentStatus }],
    '/api/companies/company/heartbeat-runs': companyRuns,
    '/worker-leases/status': leases,
  };
  for (const [id, value] of Object.entries(runs)) {
    routes[`/api/heartbeat-runs/${id}`] = value === 404 ? { statusCode: 404, error: 'Heartbeat run not found' } : value;
  }
  for (const i of issues) {
    routes[`/api/issues/${i.id}`] = () => reread(state[i.id]);
    routes[`/api/issues/${i.id}/admin/force-release`] = release ?? (() => {
      const prev = previous ?? { checkoutRunId: state[i.id].checkoutRunId, executionRunId: state[i.id].executionRunId };
      state[i.id] = { ...state[i.id], checkoutRunId: null, executionRunId: null, executionLockedAt: null };
      return { issue: state[i.id], previous: prev };
    });
    routes[`/api/issues/${i.id}/comments`] = (req, body) => ({ id: 'c1', body: body?.body });
  }
  const mock = await mockSweep(t, routes);
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mock.options = { ...mock.options, writerKey: 'synthetic', estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }) };
  mock.lockWrites = () => mock.writes().filter(([, url]) => /force-release|comments/.test(url));
  mock.dir = dir;
  return mock;
}

test('stale lock: releases when the run ended 30+ minutes ago, owner idle and no lease, then comments with the run', async (t) => {
  const { options, lockWrites } = await lockSweep(t);
  const report = await sweepOnce(options);
  assert.deepEqual(report.staleLocks.released.map((c) => c.identifier), ['JOSA-860']);
  const writes = lockWrites();
  assert.deepEqual(writes.map(([m, u]) => [m, u]), [['POST', '/api/issues/L1/admin/force-release'], ['POST', '/api/issues/L1/comments']]);
  assert.match(writes[1][2].body, /run run-old is failed/);
});

test('stale lock: a missing (404) run counts as ended once the lock is 30+ minutes old', async (t) => {
  const { options, lockWrites } = await lockSweep(t, { runs: { 'run-old': 404 } });
  const report = await sweepOnce(options);
  assert.deepEqual(report.staleLocks.released[0].runs, [{ runId: 'run-old', state: 'not_found' }]);
  assert.match(lockWrites()[1][2].body, /run run-old is not found/);
});

test('stale lock: holds when the run is still running, recent, leased, lease state unknown, or agent running on it', async (t) => {
  const cases = [
    [{ runs: { 'run-old': { id: 'run-old', status: 'running', updatedAt: '2026-12-12T04:00:00Z' } } }, 'run_not_terminal'],
    [{ runs: { 'run-old': { id: 'run-old', status: 'failed', finishedAt: '2026-12-12T05:00:00Z' } } }, 'run_recent'],
    [{ runs: { 'run-old': { id: 'run-old', status: 'failed' } } }, 'run_age_unknown'],
    [{ runs: { 'run-old': { statusCode: 500 } } }, 'run_state_unavailable'],
    [{ leases: { activeLeases: [{ leaseId: 'l1', issueId: 'L1', expiresAt: at('06:00:00') }] } }, 'lease_present'],
    [{ leases: { statusCode: 503 } }, 'lease_state_unavailable'],
    [{ agentStatus: 'running', companyRuns: [{ id: 'run-new', issueId: 'L1', status: 'running' }] }, 'agent_running_on_issue'],
    [{ agentStatus: 'running', companyRuns: { statusCode: 500 } }, 'agent_running_run_feed_unavailable'],
    [{ issue: { ...staleLockedIssue, executionBlocker: { cause: 'legacy_execution_requires_reconciliation' } } }, 'execution_recovery_pending'],
  ];
  for (const [input, reason] of cases) {
    const { options, lockWrites } = await lockSweep(t, input);
    const report = await sweepOnce(options);
    assert.deepEqual(report.staleLocks.released, [], reason);
    assert.deepEqual(report.staleLocks.held.map((h) => h.reason), [reason], reason);
    assert.deepEqual(lockWrites(), [], reason);
  }
});

test('stale lock: agent running something else does not block the release', async (t) => {
  const { options } = await lockSweep(t, { agentStatus: 'running', companyRuns: [{ id: 'run-x', issueId: 'other', status: 'running' }] });
  assert.equal((await sweepOnce(options)).staleLocks.released.length, 1);
});

test('stale lock: refuses when the re-read shows different run ids (compare-and-release)', async (t) => {
  const { options, lockWrites } = await lockSweep(t, { reread: (i) => ({ ...i, checkoutRunId: 'run-new', executionRunId: 'run-new' }) });
  const report = await sweepOnce(options);
  assert.deepEqual(report.staleLocks.held.map((h) => h.reason), ['lock_changed']);
  assert.deepEqual(lockWrites(), []);
});

test('stale lock: a lock that changed during the write is reported for reconciliation, not as released', async (t) => {
  const { options, lockWrites } = await lockSweep(t, { previous: { checkoutRunId: 'run-new', executionRunId: 'run-new' } });
  const report = await sweepOnce(options);
  assert.deepEqual(report.staleLocks.released, []);
  assert.ok(report.pendingReconciliation.some((p) => p.issueId === 'L1' && p.reason === 'lock_changed_during_release'));
  assert.deepEqual(lockWrites().map(([, u]) => u), ['/api/issues/L1/admin/force-release']);
});

test('stale lock: dry run lists candidates and writes nothing; the off switch disables it', async (t) => {
  const dry = await lockSweep(t);
  const report = await sweepOnce({ ...dry.options, dryRun: true });
  assert.deepEqual(report.staleLocks.candidates.map((c) => c.identifier), ['JOSA-860']);
  assert.deepEqual(report.staleLocks.released, []);
  assert.deepEqual(dry.writes(), []);
  const off = await lockSweep(t);
  const offReport = await sweepOnce({ ...off.options, staleLockRelease: 'off' });
  assert.equal(offReport.staleLocks.enabled, false);
  assert.deepEqual(offReport.staleLocks.candidates, []);
  assert.deepEqual(off.lockWrites(), []);
  const prior = process.env.PAPERCLIP_STALE_LOCK_RELEASE;
  process.env.PAPERCLIP_STALE_LOCK_RELEASE = 'off';
  t.after(() => { if (prior === undefined) delete process.env.PAPERCLIP_STALE_LOCK_RELEASE; else process.env.PAPERCLIP_STALE_LOCK_RELEASE = prior; });
  const envOff = await lockSweep(t);
  assert.equal((await sweepOnce(envOff.options)).staleLocks.enabled, false);
  assert.deepEqual(envOff.lockWrites(), []);
});

test('stale lock: caps releases per pass, stops on ESTOP, and needs the writer key', async (t) => {
  const many = Array.from({ length: 4 }, (_, n) => ({ ...staleLockedIssue, id: `L${n + 2}`, identifier: `JOSA-${n + 2}` }));
  const capped = await lockSweep(t, { extraIssues: many });
  const report = await sweepOnce({ ...capped.options, staleLockMaxReleases: 2 });
  assert.equal(report.staleLocks.released.length, 2);
  assert.equal(report.staleLocks.held.filter((h) => h.reason === 'release_cap_reached').length, 3);
  assert.equal(capped.lockWrites().filter(([, u]) => u.endsWith('force-release')).length, 2);

  const stopped = await lockSweep(t);
  writeFileSync(join(stopped.dir, 'estop'), JSON.stringify({ reason: 'test' }));
  const estopReport = await sweepOnce(stopped.options);
  assert.deepEqual(estopReport.staleLocks.failures.map((f) => f.reason), ['estop_active']);
  assert.deepEqual(stopped.lockWrites(), []);

  const keyless = await lockSweep(t);
  const keylessReport = await sweepOnce({ ...keyless.options, writerKey: undefined });
  assert.deepEqual(keylessReport.staleLocks.failures.map((f) => f.reason), ['writer credential required']);
  assert.deepEqual(keyless.lockWrites(), []);
});

test('stale lock: a dropped connection or refused key on release is recorded and never throws out of the sweep', async (t) => {
  const dropped = await lockSweep(t, { release: (req, body, res) => { res.destroy(); } });
  const report = await sweepOnce(dropped.options);
  assert.deepEqual(report.staleLocks.failures.map((f) => f.reason), ['request failed']);
  assert.deepEqual(report.staleLocks.released, []);
  const many = Array.from({ length: 3 }, (_, n) => ({ ...staleLockedIssue, id: `R${n}`, identifier: `JOSA-R${n}` }));
  const refused = await lockSweep(t, { extraIssues: many, release: () => ({ statusCode: 403, error: 'Board access required' }) });
  const refusedReport = await sweepOnce(refused.options);
  // One refusal stops the pass instead of repeating the same 403 for every issue.
  assert.deepEqual(refusedReport.staleLocks.failures.map((f) => f.reason), ['HTTP 403']);
  assert.equal(refused.lockWrites().length, 1);
});

test('"Agent in error" alert auto-close is held while the alert is execution-locked, leased, or lease state is unknown', async (t) => {
  const alert = { id: 'alert', title: 'Agent in error: codex', status: 'todo', createdAt: '2026-12-19T00:00:00Z' };
  const cases = [
    [{ ...alert, executionRunId: 'run-live' }, { activeLeases: [] }, 'execution_locked'],
    [alert, { activeLeases: [{ leaseId: 'l1', issueId: 'alert', expiresAt: at('06:00:00') }] }, 'lease_present'],
    [alert, { statusCode: 503 }, 'lease_state_unavailable'],
  ];
  for (const [issue, leases, reason] of cases) {
    const { options, writes } = await mockSweep(t, {
      '/api/companies/company/issues': [issue],
      '/api/companies/company/agents': [{ id: 'a1', name: 'codex', status: 'idle' }],
      '/worker-leases/status': leases,
      '/api/issues/alert': issue,
    });
    const input = { ...options, writerKey: 'synthetic', staleLockRelease: 'off', notify: async () => ({ sent: true }) };
    await sweepOnce(input);
    for (const dryRun of [false, true]) {
      const report = await sweepOnce({ ...input, dryRun, nowMs: at('05:20:00') + 31 * 60 * 1000 });
      assert.deepEqual(report.alertAutoClosed, [], reason);
      assert.ok(report.alertAutoCloseFailures.some((f) => f.id === 'alert' && f.reason === reason), reason);
    }
    assert.deepEqual(writes().filter(([, url]) => url === '/api/issues/alert'), [], reason);
  }
});

test('"Agent in error" alert auto-close re-checks lock and lease just before writing', async (t) => {
  const alert = { id: 'alert', title: 'Agent in error: codex', status: 'todo', createdAt: '2026-12-19T00:00:00Z' };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [alert],
    '/api/companies/company/agents': [{ id: 'a1', name: 'codex', status: 'idle' }],
    '/api/issues/alert': { ...alert, checkoutRunId: 'run-new' },
  });
  const input = { ...options, writerKey: 'synthetic', staleLockRelease: 'off', notify: async () => ({ sent: true }) };
  await sweepOnce(input);
  const report = await sweepOnce({ ...input, nowMs: at('05:20:00') + 31 * 60 * 1000 });
  assert.deepEqual(report.alertAutoClosed, []);
  assert.deepEqual(report.alertAutoCloseFailures, [{ id: 'alert', reason: 'execution_locked' }]);
  assert.deepEqual(writes(), []);
});

test('JOSA-999 I88: a recently done agent task with no [PROOF] comment is reopened once, with one comment', async (t) => {
  const done = { id: 'nop', identifier: 'JOSA-951', title: 'x', status: 'done', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z', completedAt: '2026-12-12T05:10:00Z' };
  const proofId = '11111111-2222-3333-4444-555555555555';
  const withProof = { ...done, id: 'yes', identifier: 'JOSA-952' };
  const old = { ...done, id: 'old', identifier: 'JOSA-1', completedAt: '2026-12-11T00:00:00Z' };
  const comments = {
    '/api/issues/nop/comments': [{ id: '99999999-2222-3333-4444-555555555555', authorAgentId: 'agent', createdAt: '2026-12-12T05:09:00Z', body: 'all done' }],
    '/api/issues/yes/comments': [{ id: proofId, authorAgentId: 'agent', createdAt: '2026-12-12T05:09:00Z', body: '[PROOF] command=node --test x.mjs exit_code=0' }],
  };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [done, withProof, old] : [],
    ...comments,
    '/api/issues/nop': { ...done, status: 'todo' },
  });
  const input = { ...options, allowAgentTaskOps: false, writerKey: 'synthetic' };
  const dry = await sweepOnce({ ...input, dryRun: true });
  assert.deepEqual(dry.doneWithoutProof, ['nop']);
  assert.deepEqual(writes(), []);
  const report = await sweepOnce(input);
  assert.deepEqual(report.doneWithoutProof, ['nop']);
  assert.deepEqual(writes().map(([method, url, body]) => [method, url, body.status, /\[PROOF\]/.test(body.comment)]), [['PATCH', '/api/issues/nop', 'todo', true]]);
  // Same completion is never reopened twice.
  assert.deepEqual((await sweepOnce(input)).doneWithoutProof, []);
  assert.equal(writes().length, 1);
});

test('JOSA-999 I88: unreadable comments or no writer credential never reopen anything', async (t) => {
  const done = { id: 'nop', identifier: 'JOSA-951', status: 'done', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z', completedAt: '2026-12-12T05:10:00Z' };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [done] : [],
    '/api/issues/nop/comments': { statusCode: 500 },
  });
  const failed = await sweepOnce({ ...options, allowAgentTaskOps: false, writerKey: 'synthetic' });
  assert.deepEqual(failed.doneWithoutProof, []);
  assert.equal(failed.doneWithoutProofFailures[0].id, 'nop');
  await sweepOnce({ ...options, allowAgentTaskOps: false });
  assert.deepEqual(writes(), []);
});

test('JOSA-999 guards: kill switch, per-sweep cap, once-ever, and person-closed tasks', async (t) => {
  const mk = (id, extra = {}) => ({ id, identifier: `JOSA-${id}`, title: 'x', status: 'done', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z', completedAt: '2026-12-12T05:10:00Z', ...extra });
  const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
  const human = mk('human');
  const lastHuman = mk('lasthuman');
  const marked = mk('marked');
  const routes = {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [...ids.map((i) => mk(i)), human, lastHuman, marked] : [],
    '/api/issues/human/activity': [{ action: 'issue.updated', actorType: 'user', actorId: 'josh', createdAt: '2026-12-12T05:10:00Z', details: { status: 'done' } }],
    '/api/issues/lasthuman/activity': { statusCode: 500 },
    '/api/issues/marked/comments': [{ id: 'm', authorAgentId: 'x', createdAt: '2026-12-12T04:00:00Z', body: '[sweeper:no-proof-reopen] Reopened earlier' }],
  };
  for (const i of [...ids, 'human']) routes[`/api/issues/${i}/comments`] = routes[`/api/issues/${i}/comments`] || [];
  for (const i of ids) routes[`/api/issues/${i}`] = mk(i, { status: 'todo' });
  const { options, writes } = await mockSweep(t, routes);
  const input = { ...options, allowAgentTaskOps: false, writerKey: 'synthetic' };
  const prev = process.env.PAPERCLIP_PROOF_REOPEN;
  try {
    process.env.PAPERCLIP_PROOF_REOPEN = 'off';
    assert.deepEqual((await sweepOnce(input)).doneWithoutProof, []);
    assert.deepEqual(writes(), []);
    process.env.PAPERCLIP_PROOF_REOPEN = 'report';
    assert.equal((await sweepOnce(input)).doneWithoutProof.length, 5);
    assert.deepEqual(writes(), []);
    delete process.env.PAPERCLIP_PROOF_REOPEN;
    const report = await sweepOnce(input);
    assert.deepEqual(report.doneWithoutProof, ['a1', 'a2', 'a3', 'a4', 'a5']);
    assert.equal(writes().length, 5);
    const reasons = Object.fromEntries(report.doneWithoutProofSkipped.map((x) => [x.id, x.reason]));
    assert.equal(reasons.human, 'completed_by_person');
    assert.equal(reasons.lasthuman, 'activity_unreadable');
    assert.equal(reasons.marked, 'already_reopened_once');
    assert.equal(reasons.a6, 'sweep_cap');
    // Next sweep: the first five are never reopened again, the rest go through.
    const next = await sweepOnce(input);
    assert.deepEqual(next.doneWithoutProof, ['a6', 'a7']);
    assert.equal(writes().length, 7);
  } finally {
    if (prev === undefined) delete process.env.PAPERCLIP_PROOF_REOPEN; else process.env.PAPERCLIP_PROOF_REOPEN = prev;
  }
});

test('JOSA-871 round 4: unowned backlog goes to the weekly list, trackers and future revisit= are skipped', async () => {
  const { classifyStaleIssue } = await import('./paperclip-sweeper.mjs');
  const now = Date.parse('2026-12-19T04:00:00Z');
  const old = new Date(now - 48 * 3600_000).toISOString();
  const base = { id: 'b1', identifier: 'JOSA-B1', status: 'backlog', createdAt: old, updatedAt: old, kvLabels: {} };
  const prev = process.env.PAPERCLIP_FRESHNESS;
  try {
    delete process.env.PAPERCLIP_FRESHNESS;
    assert.equal(classifyStaleIssue(base, new Map(), now).action, 'backlog_digest');
    assert.equal(classifyStaleIssue({ ...base, kvLabels: { kind: 'tracker' } }, new Map(), now).action, null);
    assert.equal(classifyStaleIssue({ ...base, kvLabels: { revisit: '2027-01-15' } }, new Map(), now).action, null);
    process.env.PAPERCLIP_FRESHNESS = 'off';
    assert.equal(classifyStaleIssue(base, new Map(), now).action, 'escalate');
  } finally {
    if (prev === undefined) delete process.env.PAPERCLIP_FRESHNESS; else process.env.PAPERCLIP_FRESHNESS = prev;
  }
});

// ---------------------------------------------------------------------------
// JOSA-1054 (B10): stuck-task reassignment when owner cannot run / stuck-canary
// ---------------------------------------------------------------------------

const LIVE_AGENTS = [
  { id: 'ag-codex', name: 'codex', role: 'engineer', status: 'idle' },
  { id: 'ag-antigravity', name: 'antigravity', role: 'engineer', status: 'running' },
  { id: 'ag-claude', name: 'claude-cli', role: 'engineer', status: 'paused' },
  { id: 'ag-hlocal', name: 'hermes-local', role: 'devops', status: 'idle' },
  { id: 'ag-hcloud', name: 'hermes-cloud', role: 'ceo', status: 'running' },
  { id: 'ag-dot', name: 'Dot', role: 'general', status: 'running' },
  { id: 'ag-desktop', name: 'claude-desktop', role: 'general', status: 'idle' },
  { id: 'ag-grok', name: 'grokbot', role: 'researcher', status: 'paused' },
  { id: 'ag-oclocal', name: 'openclaw-local', role: 'general', status: 'idle' },
  { id: 'ag-occloud', name: 'openclaw-cloud', role: 'general', status: 'idle' },
];
const agentsMap = (list = LIVE_AGENTS) => new Map(list.map((a) => [a.id, a]));

test('the default review rota leaves out grokbot, which is out of credit; a setting can still name it', () => {
  assert.deepEqual(reviewRota({}, {}), ['hermes-cloud', 'codex', 'claude-cli', 'antigravity']);
  assert.deepEqual(reviewRota({}, { SWEEPER_REVIEW_ROTA: 'grokbot,codex' }), ['grokbot', 'codex']);
});

test('stuckReassignMode defaults to dry-run and requires the second setting to enable writes', () => {
  assert.deepEqual(stuckReassignMode({}, {}), { enabled: true, write: false });
  assert.deepEqual(stuckReassignMode({}, { PAPERCLIP_STUCK_REASSIGN: 'dry-run' }), { enabled: true, write: false });
  assert.deepEqual(stuckReassignMode({}, { PAPERCLIP_STUCK_REASSIGN_APPLY: 'on' }), { enabled: true, write: true });
  assert.deepEqual(stuckReassignMode({ stuckReassignApply: true }, {}), { enabled: true, write: true });
  assert.deepEqual(stuckReassignMode({ dryRun: true, stuckReassignApply: true }, {}), { enabled: true, write: false });
  assert.deepEqual(stuckReassignMode({ closeOnly: true, stuckReassignApply: true }, {}), { enabled: true, write: false });
  assert.deepEqual(stuckReassignMode({ stuckReassign: 'off', stuckReassignApply: true }, {}), { enabled: false, write: false });
  assert.deepEqual(stuckReassignMode({}, { PAPERCLIP_STUCK_REASSIGN: 'off', PAPERCLIP_STUCK_REASSIGN_APPLY: 'on' }), { enabled: false, write: false });
});

test('selectFallbackAgent picks by role among the 5 live roles only, idle/running only, never a person or non-runnable agent', () => {
  assert.deepEqual(FALLBACK_LIVE_ROLES, ['codex', 'antigravity', 'claude-cli', 'hermes-local', 'hermes-cloud']);
  const issue = { id: 'i1', assigneeAgentId: 'ag-claude', projectId: 'proj-1' };
  // Same role (engineer) + idle beats running engineer and idle devops.
  assert.equal(selectFallbackAgent(issue, agentsMap())?.id, 'ag-codex');
  // If codex is error and antigravity is running, same-role running engineer beats cross-role idle devops.
  const noIdleEng = LIVE_AGENTS.map((a) => (a.id === 'ag-codex' ? { ...a, status: 'error' } : a));
  assert.equal(selectFallbackAgent(issue, agentsMap(noIdleEng))?.id, 'ag-antigravity');
  // If all other engineers are paused/error, fall back cross-role to idle hermes-local before running hermes-cloud.
  const noEng = LIVE_AGENTS.map((a) => (a.role === 'engineer' ? { ...a, status: 'paused' } : a));
  assert.equal(selectFallbackAgent(issue, agentsMap(noEng))?.id, 'ag-hlocal');
  // Dot (NO_REWAKE_AGENT_NAMES) falls back to live role (hermes-local idle or hermes-cloud idle), never Dot/openclaw/claude-desktop.
  const dotIssue = { id: 'i2', assigneeAgentId: 'ag-dot', projectId: 'proj-1' };
  assert.equal(selectFallbackAgent(dotIssue, agentsMap())?.id, 'ag-hlocal');
  const hcloudIdle = LIVE_AGENTS.map((a) => (a.id === 'ag-hcloud' ? { ...a, status: 'idle' } : a));
  assert.equal(selectFallbackAgent(dotIssue, agentsMap(hcloudIdle))?.id, 'ag-hcloud');
  // Never picks openclaw, claude-desktop, grokbot, paused, error, or a person entry when all 5 live roles are down.
  const allLiveDown = [
    ...LIVE_AGENTS.map((a) => (FALLBACK_LIVE_ROLES.includes(a.name.toLowerCase()) ? { ...a, status: a.id === 'ag-codex' ? 'error' : 'paused' } : a)),
    { id: 'person-1', name: 'codex', role: 'engineer', status: 'idle', type: 'user' },
    { id: 'person-2', name: 'hermes-local', role: 'devops', status: 'idle', isHuman: true },
  ];
  assert.equal(selectFallbackAgent(issue, agentsMap(allLiveDown)), null);
  // Deprioritizes prior owners when a fresh same-role candidate is available.
  const bothIdle = LIVE_AGENTS.map((a) => (a.id === 'ag-antigravity' ? { ...a, status: 'idle' } : a));
  assert.equal(selectFallbackAgent(issue, agentsMap(bothIdle), ['ag-codex'])?.id, 'ag-antigravity');
});

test('classifyStaleIssue triggers reassignment at 2h for non-runnable owner, immediately for stuck-canary, and escalates after its one move', () => {
  const now = at('06:00:00');
  const agents = agentsMap();
  const base = { id: 's1', identifier: 'JOSA-900', status: 'todo', projectId: 'proj-1', assigneeAgentId: 'ag-claude' };
  // Under 2h -> no action.
  assert.deepEqual(classifyStaleIssue({ ...base, updatedAt: new Date(now - 119 * 60_000).toISOString() }, agents, now), { action: null });
  // Exactly 2h -> reassign for paused, error, and NO_REWAKE_AGENT_NAMES.
  const twoH = new Date(now - 2 * 3600_000).toISOString();
  assert.equal(classifyStaleIssue({ ...base, updatedAt: twoH }, agents, now).action, 'reassign');
  const errAgents = agentsMap(LIVE_AGENTS.map((a) => (a.id === 'ag-codex' ? { ...a, status: 'error' } : a)));
  assert.equal(classifyStaleIssue({ ...base, assigneeAgentId: 'ag-codex', status: 'in_progress', updatedAt: twoH }, errAgents, now).action, 'reassign');
  assert.equal(NO_REWAKE_AGENT_NAMES.has('dot'), true);
  assert.equal(classifyStaleIssue({ ...base, assigneeAgentId: 'ag-dot', updatedAt: twoH }, agents, now).action, 'reassign');
  assert.equal(classifyStaleIssue({ ...base, assigneeAgentId: 'ag-desktop', updatedAt: twoH }, agents, now).action, 'reassign');
  // Never reassign private, backlog, blocked, in_review, or human-owned tasks.
  assert.deepEqual(classifyStaleIssue({ ...base, visibility: 'private', updatedAt: twoH }, agents, now), { action: null });
  assert.deepEqual(classifyStaleIssue({ ...base, status: 'backlog', updatedAt: twoH }, agents, now), { action: null });
  assert.deepEqual(classifyStaleIssue({ ...base, status: 'blocked', updatedAt: twoH }, agents, now), { action: null });
  assert.deepEqual(classifyStaleIssue({ ...base, status: 'in_review', updatedAt: twoH }, agents, now), { action: null });
  assert.deepEqual(classifyStaleIssue({ ...base, assigneeAgentId: null, assigneeUserId: 'josh', updatedAt: twoH }, agents, now), { action: null });
  // b10_gate=stuck-canary rescues immediately (< 2h), both for non-runnable owner and once for runnable owner.
  const freshAt = new Date(now - 10 * 60_000).toISOString();
  const canaryIssue = { ...base, status: 'in_progress', updatedAt: freshAt, kvLabels: { b10_gate: 'stuck-canary', b10_stalled_at: freshAt } };
  assert.equal(classifyStaleIssue(canaryIssue, agents, now).action, 'reassign');
  const runnableCanary = { ...canaryIssue, assigneeAgentId: 'ag-codex' };
  assert.equal(classifyStaleIssue(runnableCanary, agents, now).action, 'reassign');
  // Once rescued to a runnable owner (count >= 1), do not reassign again.
  assert.deepEqual(classifyStaleIssue(runnableCanary, agents, now, { rewakes: {}, reassignments: { s1: { count: 1 } } }), { action: null });
  // After its one reassignment, escalate instead of moving it again.
  const capped = classifyStaleIssue({ ...base, updatedAt: twoH }, agents, now, { rewakes: {}, reassignments: { s1: { count: 1 } } });
  assert.equal(capped.action, 'escalate');
  assert.match(capped.reason, /1_reassignments/);
  // When feature disabled, keeps 24h escalation only.
  assert.deepEqual(classifyStaleIssue({ ...base, updatedAt: twoH }, agents, now, { rewakes: {} }, new Map(), { stuckReassignEnabled: false }), { action: null });
  assert.equal(classifyStaleIssue({ ...base, updatedAt: new Date(now - 24 * 3600_000).toISOString() }, agents, now, { rewakes: {} }, new Map(), { stuckReassignEnabled: false }).action, 'escalate');
});

test('formatReassignHandoffComment includes old owner, new owner, and reason without titles, mail, or patient content', () => {
  const comment = formatReassignHandoffComment({
    oldOwnerName: 'claude-cli',
    newOwnerName: 'codex',
    reason: 'owner_cannot_run(claude-cli:paused)',
    attempt: 1,
    maxAttempts: 3,
  });
  assert.match(comment, /claude-cli/);
  assert.match(comment, /codex/);
  assert.match(comment, /owner_cannot_run\(claude-cli:paused\)/);
  assert.match(comment, /1\/3/);
  assert.doesNotMatch(comment, /\r|\n/);
});

async function reassignSweep(t, { issues, agents = LIVE_AGENTS, leases = { activeLeases: [] }, runs = [], reread, patchFn } = {}) {
  // Only read-only jobs move, and only to an agent heard from lately.
  const current = Object.fromEntries(issues.map((i) => [i.id, { ...i, kvLabels: { read_only: 'true', ...i.kvLabels } }]));
  const commentsPosted = [];
  const routes = {
    '/api/companies/company/issues': () => Object.values(current),
    '/api/companies/company/agents': () => agents.map((a) => ({ lastHeartbeatAt: '2099-01-01T00:00:00Z', ...a })),
    '/api/companies/company/heartbeat-runs': () => runs,
    '/worker-leases/status': () => leases,
  };
  for (const issue of issues) {
    routes[`/api/issues/${issue.id}`] = ({ method }, body) => {
      if (method === 'PATCH') {
        if (patchFn) return patchFn(issue.id, body, current);
        current[issue.id] = { ...current[issue.id], ...body };
        return current[issue.id];
      }
      return reread ? reread(current[issue.id]) : current[issue.id];
    };
    routes[`/api/issues/${issue.id}/comments`] = ({ method }, body) => {
      if (method === 'POST') {
        commentsPosted.push({ issueId: issue.id, body: body?.body });
        return { id: `c-${commentsPosted.length}`, body: body?.body };
      }
      return [];
    };
  }
  const mock = await mockSweep(t, routes);
  const estopDir = mkdtempSync(join(tmpdir(), 'paperclip-reassign-estop-'));
  t.after(() => rmSync(estopDir, { recursive: true, force: true }));
  const notifications = [];
  mock.options = {
    ...mock.options,
    writerKey: 'synthetic',
    staleLockRelease: 'off',
    automationCheck: false,
    taskHygieneCheck: false,
    estopFile: join(estopDir, 'estop'),
    notify: async (text) => { notifications.push(text); return { sent: true }; },
  };
  mock.routes = routes;
  mock.current = current;
  mock.commentsPosted = commentsPosted;
  mock.notifications = notifications;
  mock.estopDir = estopDir;
  return mock;
}

test('stuck reassignment defaults to dry-run (reports candidate, writes nothing) and writes only when second setting is on', async (t) => {
  const now = at('06:00:00');
  const sensitiveTitle = 'Jane Citizen A1234567 email jane@example.test follow-up';
  const stuck = {
    id: 'stuck-1', identifier: 'JOSA-10540', title: sensitiveTitle, status: 'in_progress',
    projectId: 'proj-ops', assigneeAgentId: 'ag-claude', assigneeUserId: null,
    createdAt: new Date(now - 5 * 3600_000).toISOString(),
    updatedAt: new Date(now - 3 * 3600_000).toISOString(),
  };
  const mock = await reassignSweep(t, { issues: [stuck] });
  // 1. Default dry-run: reports what it would do, writes nothing, does not increment state.
  const dryReport = await sweepOnce({ ...mock.options, nowMs: now });
  assert.equal(dryReport.stuckReassign.enabled, true);
  assert.equal(dryReport.stuckReassign.write, false);
  assert.deepEqual(dryReport.stuckReassign.candidates, [{
    issueId: 'stuck-1', identifier: 'JOSA-10540', fromAgentId: 'ag-claude', fromAgentName: 'claude-cli',
    toAgentId: 'ag-codex', toAgentName: 'codex', reason: 'owner_cannot_run(claude-cli:paused)', attempt: 1, dryRun: true,
  }]);
  assert.deepEqual(dryReport.stuckReassign.reassigned, []);
  assert.deepEqual(mock.writes(), []);
  assert.deepEqual(JSON.parse(readFileSync(mock.options.stateFile, 'utf8')).reassignments, {});

  // 2. Second setting on: PATCHes assigneeAgentId, confirms readback, posts sanitized hand-off comment, increments state.
  const limited = await sweepOnce({ ...mock.options, nowMs: now, stuckReassign:'allowance-only', stuckReassignApply:true });
  assert.equal(limited.stuckReassign.candidates[0].dryRun,true);
  assert.deepEqual(mock.writes(),[]);
  const writeReport = await sweepOnce({ ...mock.options, nowMs: now, stuckReassignApply: true });
  assert.equal(writeReport.stuckReassign.write, true);
  assert.equal(writeReport.stuckReassign.reassigned.length, 1);
  assert.equal(writeReport.stuckReassign.reassigned[0].toAgentId, 'ag-codex');
  assert.equal(mock.current['stuck-1'].assigneeAgentId, 'ag-codex');
  assert.equal(mock.current['stuck-1'].assigneeUserId, null);
  assert.deepEqual(mock.writes().map(([m, u]) => [m, u]), [
    ['PATCH', '/api/issues/stuck-1'],
    ['POST', '/api/issues/stuck-1/comments'],
  ]);
  assert.equal(mock.commentsPosted.length, 1);
  const note = mock.commentsPosted[0].body;
  assert.match(note, /claude-cli/);
  assert.match(note, /codex/);
  assert.match(note, /owner_cannot_run\(claude-cli:paused\)/);
  assert.doesNotMatch(note, /Jane Citizen|A1234567|jane@example\.test|follow-up/i);
  assert.equal(JSON.parse(readFileSync(mock.options.stateFile, 'utf8')).reassignments['stuck-1'].count, 1);
});

test('a stuck task moves once, then is escalated; the count survives lost sweeper state', async (t) => {
  const t0 = at('04:00:00');
  const agents = LIVE_AGENTS.map((a) => ({ ...a }));
  const issue = {
    id: 'hop-1', identifier: 'JOSA-10541', title: 'Synthetic hop task', status: 'todo',
    projectId: 'proj-ops', assigneeAgentId: 'ag-claude', assigneeUserId: null,
    createdAt: new Date(t0 - 4 * 3600_000).toISOString(),
    updatedAt: new Date(t0 - 3 * 3600_000).toISOString(),
  };
  const mock = await reassignSweep(t, { issues: [issue], agents });
  const r1 = await sweepOnce({ ...mock.options, nowMs: t0, stuckReassignApply: true });
  assert.equal(r1.stuckReassign.reassigned[0].toAgentName, 'codex');
  assert.equal(r1.escalated.length, 0);
  assert.equal(mock.current['hop-1'].kvLabels.handovers, '1');

  // Codex pauses too: no second move, one alert.
  agents[0].status = 'paused';
  mock.current['hop-1'].updatedAt = new Date(t0).toISOString();
  const writesBefore = mock.writes().length;
  const r2 = await sweepOnce({ ...mock.options, nowMs: t0 + 2.5 * 3600_000, stuckReassignApply: true });
  assert.deepEqual(r2.stuckReassign.reassigned, []);
  assert.match(r2.escalated[0].reason, /1_reassignments/);
  assert.ok(mock.notifications.some((text) => text.includes('JOSA-10541')));
  const r3 = await sweepOnce({ ...mock.options, state: loadSweeperState('/nonexistent'), nowMs: t0 + 2.5 * 3600_000, stuckReassignApply: true });
  assert.equal(r3.escalated[0].reason, 'already_moved_once');
  assert.equal(mock.writes().length, writesBefore);
  assert.equal(mock.current['hop-1'].assigneeAgentId, 'ag-codex');
});

test('a read-only job the PC never started goes to a cloud agent once its queued run is cancelled', async (t) => {
  const now = at('06:00:00');
  const ago = (h) => new Date(now - h * 3600_000).toISOString();
  const queued = { id: 'q1', issueId: 'pc-1', agentId: 'ag-codex', status: 'queued', startedAt: null, createdAt: ago(3) };
  const issue = { id: 'pc-1', identifier: 'JOSA-10550', title: 'Summarise the public notes', status: 'todo', projectId: 'proj-ops', assigneeAgentId: 'ag-codex',
    assigneeUserId: null, executionRunId: 'q1', executionLockedAt: ago(3), createdAt: ago(4), updatedAt: ago(3) };
  const down = { ok: false, checkedAt: new Date(now).toISOString() };
  const setup = async (over = {}, runs = [queued]) => {
    const b = { runs: runs.map((r) => ({ ...r })) };
    b.mock = await reassignSweep(t, { issues: [{ ...issue, ...over }], runs: b.runs });
    b.mock.routes['/api/issues/pc-1/runs'] = () => b.runs.map(({ id, ...r }) => ({ runId: id, ...r }));
    b.mock.routes['/api/heartbeat-runs/q1/cancel'] = () => {
      b.runs[0].status = 'cancelled';
      Object.assign(b.mock.current['pc-1'], { executionRunId: null, executionLockedAt: null });
      return {};
    };
    b.sweep = (extra = {}) => sweepOnce({ ...b.mock.options, nowMs: now, pcHealth: down, stuckReassignApply: true, staleLockRelease: 'off', queuedHoldRelease: 'off', ...extra });
    return b;
  };
  const b = await setup();
  const preview = await b.sweep({ stuckReassignApply: undefined });
  assert.deepEqual(preview.stuckReassign.candidates.map((c) => [c.toAgentName, c.reason]), [['hermes-cloud', 'pc_route_down']]);
  assert.deepEqual(b.mock.writes(), []);
  // The hub saying the PC is off is a pause: the same waiting job is neither moved nor raised.
  const { pcHealth: _none, ...noRecord } = { ...b.mock.options, nowMs: now, staleLockRelease: 'off', queuedHoldRelease: 'off' };
  const tokenFile = `${b.mock.options.stateFile}.token`;
  writeFileSync(tokenFile, 'synthetic');
  let asked = 0;
  const paused = await sweepOnce({ ...noRecord, edgeHubTokenFile: tokenFile, hubClock: () => now, hubFetch: async (url) => {
    if (!String(url).endsWith('/api/health')) return new Response('{}', { status: 404 });
    asked++;
    return new Response(JSON.stringify({ pcOff: true, pc: { status: 'down' }, generatedAt: new Date(now).toISOString() }));
  } });
  assert.equal(asked, 1);
  assert.deepEqual(paused.stuckReassign?.candidates ?? [], []);
  assert.deepEqual(paused.escalated.filter((e) => e.reason === 'pc_route_down'), []);
  const moved = await b.sweep();
  assert.equal(moved.stuckReassign.reassigned.length, 1);
  assert.deepEqual(b.mock.writes().slice(0, 2).map(([m, u]) => [m, u]), [['POST', '/api/heartbeat-runs/q1/cancel'], ['PATCH', '/api/issues/pc-1']]);
  assert.equal(b.mock.current['pc-1'].assigneeAgentId, 'ag-hcloud');

  // An unclaimed run is the same case, and is still raised at once while moves are switched off.
  const failed = { ...queued, status: 'failed', exitCode: 75, stderrExcerpt: '[remote-run] queue_unclaimed' };
  const free = { executionRunId: null, executionLockedAt: null };
  const u = await setup({ ...free, updatedAt: ago(0.1) }, [failed]);
  const off = await u.sweep({ stuckReassignApply: undefined, pcHealth: null });
  assert.equal(off.stuckReassign.candidates[0].toAgentName, 'hermes-cloud');
  assert.equal(off.escalated[0].reason, 'queue_unclaimed');
  assert.equal((await u.sweep()).stuckReassign.reassigned.length, 1);
  assert.deepEqual((await u.sweep()).escalated, [], 'the old run says nothing about the new owner');

  // A move never starts spending: a paid agent is not a stand-in.
  const paid = await setup({ ...free, updatedAt: ago(0.1) }, [failed]);
  assert.notEqual((await paid.sweep({ stuckReassignApply: undefined, paidAgents: ['hermes-cloud'] })).stuckReassign.candidates[0]?.toAgentName, 'hermes-cloud');

  // Work that may have started, needs the PC, is not marked, or is not ours to move stays put, and nothing is cancelled.
  for (const [over, runs, reason] of [
    [{}, [{ ...queued, status: 'running', startedAt: ago(1) }], 'execution_locked'],
    [{ kvLabels: { read_only: 'false' } }, [queued], 'not_marked_read_only'],
    [{ kvLabels: { revisit: '2099-01-01' } }, [queued], 'parked_until_later'],
    [{ title: 'Clinical wording check' }, [queued], 'josh_or_clinical'],
    [{ kvLabels: { only: 'codex' } }, [queued], 'limited_to_one_agent'],
  ]) {
    const x = await setup(over, runs);
    assert.equal((await x.sweep()).stuckReassign.held[0]?.reason, reason);
    assert.deepEqual(x.mock.writes(), []);
  }
  const pcOnly = await setup({ description: 'Read D:\\Reports and list the files' });
  assert.equal((await pcOnly.sweep()).stuckReassign.refused[0].reason, 'no_eligible_fallback_agent');
  assert.deepEqual(pcOnly.mock.writes(), []);
});

test('stuck reassignment refuses tasks with no project (both regular and stuck-canary)', async (t) => {
  const now = at('06:00:00');
  const noProj = {
    id: 'noproj-1', identifier: 'JOSA-10542', title: 'No project task', status: 'todo',
    projectId: null, assigneeAgentId: 'ag-claude',
    createdAt: new Date(now - 5 * 3600_000).toISOString(), updatedAt: new Date(now - 3 * 3600_000).toISOString(),
  };
  const noProjCanary = {
    id: 'noproj-2', identifier: 'JOSA-10543', title: 'No project canary', status: 'in_progress',
    projectId: '', assigneeAgentId: 'ag-claude', kvLabels: { b10_gate: 'stuck-canary' },
    createdAt: new Date(now - 30 * 60_000).toISOString(), updatedAt: new Date(now - 10 * 60_000).toISOString(),
  };
  const mock = await reassignSweep(t, { issues: [noProj, noProjCanary] });
  const report = await sweepOnce({ ...mock.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(report.stuckReassign.candidates, []);
  assert.deepEqual(report.stuckReassign.reassigned, []);
  assert.deepEqual(report.stuckReassign.refused, [
    { issueId: 'noproj-1', identifier: 'JOSA-10542', reason: 'missing_project' },
    { issueId: 'noproj-2', identifier: 'JOSA-10543', reason: 'missing_project' },
  ]);
  assert.deepEqual(mock.writes(), []);
});

test('b10_gate=stuck-canary is rescued within the 2h window and does not ping-pong after rescue', async (t) => {
  const now = at('06:00:00');
  const stalledAt = new Date(now - 15 * 60_000).toISOString();
  const canary = {
    id: 'canary-1', identifier: 'JOSA-10544', title: 'B10 stuck canary', status: 'in_progress',
    projectId: 'proj-ops', assigneeAgentId: 'ag-dot', assigneeUserId: null,
    kvLabels: { b10_gate: 'stuck-canary', b10_stalled_at: stalledAt },
    createdAt: stalledAt, updatedAt: stalledAt,
  };
  const mock = await reassignSweep(t, { issues: [canary] });
  const r1 = await sweepOnce({ ...mock.options, nowMs: now, stuckReassignApply: true });
  assert.equal(r1.stuckReassign.reassigned.length, 1);
  assert.equal(r1.stuckReassign.reassigned[0].toAgentName, 'hermes-local');
  assert.equal(mock.current['canary-1'].assigneeAgentId, 'ag-hlocal');
  assert.equal(mock.commentsPosted.length, 1);
  assert.match(mock.commentsPosted[0].body, /Dot/);
  assert.match(mock.commentsPosted[0].body, /hermes-local/);
  assert.match(mock.commentsPosted[0].body, /b10_gate_stuck_canary/);

  // Next sweep 5 minutes later: new owner hermes-local is idle (runnable) -> must NOT reassign again.
  const writesBefore = mock.writes().length;
  const r2 = await sweepOnce({ ...mock.options, nowMs: now + 5 * 60_000, stuckReassignApply: true });
  assert.deepEqual(r2.stuckReassign.candidates, []);
  assert.deepEqual(r2.stuckReassign.reassigned, []);
  assert.equal(mock.writes().length, writesBefore);
});

test('stuck reassignment respects locks, leases, ESTOP, issue changes, missing writer key, unconfirmed PATCH, and preserves 24h escalation when not reassigned', async (t) => {
  const now = at('06:00:00');
  const old = {
    id: 'safe-1', identifier: 'JOSA-10545', title: 'Stuck 25h task', status: 'todo',
    projectId: 'proj-ops', assigneeAgentId: 'ag-claude', assigneeUserId: null,
    createdAt: new Date(now - 26 * 3600_000).toISOString(),
    updatedAt: new Date(now - 25 * 3600_000).toISOString(),
  };

  // Dry-run at 25h still preserves existing 24h escalation.
  const dry25 = await reassignSweep(t, { issues: [old] });
  const rDry25 = await sweepOnce({ ...dry25.options, nowMs: now });
  assert.equal(rDry25.stuckReassign.candidates.length, 1);
  assert.equal(rDry25.escalated.length, 1);
  assert.deepEqual(dry25.writes(), []);

  // Execution-locked issue is held and never reassigned.
  const locked = await reassignSweep(t, { issues: [{ ...old, executionRunId: 'run-1', executionLockedAt: old.updatedAt }] });
  const rLocked = await sweepOnce({ ...locked.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rLocked.stuckReassign.reassigned, []);
  assert.deepEqual(rLocked.stuckReassign.held, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'execution_locked' }]);
  assert.deepEqual(locked.writes(), []);

  // Active lease holds reassignment.
  const leased = await reassignSweep(t, { issues: [old], leases: { activeLeases: [{ leaseId: 'l1', issueId: 'safe-1', expiresAt: now + 60_000 }] } });
  const rLeased = await sweepOnce({ ...leased.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rLeased.stuckReassign.reassigned, []);
  assert.deepEqual(rLeased.stuckReassign.held, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'lease_present' }]);
  assert.deepEqual(leased.writes(), []);

  // ESTOP stops writes.
  const estop = await reassignSweep(t, { issues: [old] });
  writeFileSync(join(estop.estopDir, 'estop'), JSON.stringify({ reason: 'test-estop' }));
  const rEstop = await sweepOnce({ ...estop.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rEstop.stuckReassign.reassigned, []);
  assert.deepEqual(rEstop.stuckReassign.failures, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'estop_active' }]);
  assert.deepEqual(estop.writes(), []);

  // Missing writerKey fails closed without writing.
  const keyless = await reassignSweep(t, { issues: [old] });
  const rKeyless = await sweepOnce({ ...keyless.options, writerKey: undefined, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rKeyless.stuckReassign.reassigned, []);
  assert.deepEqual(rKeyless.stuckReassign.failures, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'writer credential required' }]);
  assert.deepEqual(keyless.writes(), []);

  // Re-read shows owner already changed -> held, no PATCH.
  const raced = await reassignSweep(t, { issues: [old], reread: (i) => ({ ...i, assigneeAgentId: 'ag-hlocal' }) });
  const rRaced = await sweepOnce({ ...raced.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rRaced.stuckReassign.reassigned, []);
  assert.deepEqual(rRaced.stuckReassign.held, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'issue_changed' }]);
  assert.deepEqual(raced.writes(), []);

  // Unconfirmed PATCH readback -> failure, no comment posted, state not incremented.
  const unconfirmed = await reassignSweep(t, { issues: [old], patchFn: () => ({ status: 'todo' }) });
  const rUnconfirmed = await sweepOnce({ ...unconfirmed.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rUnconfirmed.stuckReassign.reassigned, []);
  assert.deepEqual(rUnconfirmed.stuckReassign.failures, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'reassignment_unconfirmed' }]);
  assert.deepEqual(unconfirmed.commentsPosted, []);
  assert.deepEqual(JSON.parse(readFileSync(unconfirmed.options.stateFile, 'utf8')).reassignments, {});

  // No eligible fallback among the 5 live roles -> refused, no write, 24h escalation still fires.
  const noFallbackAgents = LIVE_AGENTS.map((a) => (FALLBACK_LIVE_ROLES.includes(a.name.toLowerCase()) ? { ...a, status: 'paused' } : a));
  const noFallback = await reassignSweep(t, { issues: [old], agents: noFallbackAgents });
  const rNoFallback = await sweepOnce({ ...noFallback.options, nowMs: now, stuckReassignApply: true });
  assert.deepEqual(rNoFallback.stuckReassign.reassigned, []);
  assert.deepEqual(rNoFallback.stuckReassign.refused, [{ issueId: 'safe-1', identifier: 'JOSA-10545', reason: 'no_eligible_fallback_agent' }]);
  assert.equal(rNoFallback.escalated.length, 1);
  assert.deepEqual(noFallback.writes(), []);

  // Env vars drive the two settings end-to-end: off disables even if apply=on; apply=on enables writes.
  const prevGate = process.env.PAPERCLIP_STUCK_REASSIGN;
  const prevApply = process.env.PAPERCLIP_STUCK_REASSIGN_APPLY;
  t.after(() => {
    if (prevGate === undefined) delete process.env.PAPERCLIP_STUCK_REASSIGN; else process.env.PAPERCLIP_STUCK_REASSIGN = prevGate;
    if (prevApply === undefined) delete process.env.PAPERCLIP_STUCK_REASSIGN_APPLY; else process.env.PAPERCLIP_STUCK_REASSIGN_APPLY = prevApply;
  });
  process.env.PAPERCLIP_STUCK_REASSIGN = 'off';
  process.env.PAPERCLIP_STUCK_REASSIGN_APPLY = 'on';
  const envOff = await reassignSweep(t, { issues: [old] });
  const rEnvOff = await sweepOnce({ ...envOff.options, nowMs: now });
  assert.equal(rEnvOff.stuckReassign.enabled, false);
  assert.equal(rEnvOff.stuckReassign.write, false);
  assert.deepEqual(rEnvOff.stuckReassign.candidates, []);
  assert.deepEqual(envOff.writes(), []);

  delete process.env.PAPERCLIP_STUCK_REASSIGN;
  process.env.PAPERCLIP_STUCK_REASSIGN_APPLY = 'on';
  const envOn = await reassignSweep(t, { issues: [old] });
  const rEnvOn = await sweepOnce({ ...envOn.options, nowMs: now });
  assert.equal(rEnvOn.stuckReassign.enabled, true);
  assert.equal(rEnvOn.stuckReassign.write, true);
  assert.equal(rEnvOn.stuckReassign.reassigned.length, 1);
  assert.equal(envOn.current['safe-1'].assigneeAgentId, 'ag-codex');
});

// JOSA-1099: owner suggestions (dry-run)
const agentFixture = (names, status = 'idle') => new Map(names.map((name) => [`id-${name}`, { id: `id-${name}`, name, status }]));
const allAgents = () => agentFixture(['codex', 'hermes-local', 'hermes-cloud', 'openclaw-cloud']);
const unowned = (id, title, extra = {}) => ({ id, status: 'todo', title, description: '', projectId: 'p1', ...extra });
const suggest = (issues, agents = allAgents(), deferred = new Set(['deferred'])) => suggestOwnersForUnownedTasks(issues, agents, deferred);

test('owner suggestions: each rule maps to its agent and rule name', () => {
  const out = suggest([
    unowned('a', 'Fix the code'), unowned('b', 'Review PR 12'), unowned('c', 'Add a test'),
    unowned('d', 'PC is slow'), unowned('e', 'Windows update'), unowned('f', 'Outlook rule'), unowned('g', 'local files'),
    unowned('h', 'Coordination notes'), unowned('i', 'Paperclip tidy'), unowned('j', 'cloud cost'), unowned('k', 'VM disk'),
    unowned('l', 'browser tab'), unowned('m', 'site down'), unowned('n', 'phone call'),
    unowned('o', 'Something else'),
  ]);
  const by = Object.fromEntries(out.map((x) => [x.id, x]));
  for (const id of 'abc') assert.deepEqual(by[id], { id, suggested: 'codex', rule: 'code_pr_test' });
  for (const id of 'defg') assert.deepEqual(by[id], { id, suggested: 'hermes-local', rule: 'pc_windows_outlook_local' });
  for (const id of 'hijk') assert.deepEqual(by[id], { id, suggested: 'hermes-cloud', rule: 'coordination_paperclip_cloud_vm' });
  for (const id of 'lmn') assert.deepEqual(by[id], { id, suggested: 'openclaw-cloud', rule: 'browser_site_phone' });
  assert.deepEqual(by.o, { id: 'o', suggested: 'hermes-cloud', rule: 'default' });
});

test('owner suggestions: first matching rule wins; description is also read; case-insensitive', () => {
  const out = suggest([unowned('a', 'Open browser to check cloud code'), unowned('b', 'Neutral', { description: 'uses OUTLOOK' })]);
  assert.deepEqual(out[0], { id: 'a', suggested: 'codex', rule: 'code_pr_test' });
  assert.deepEqual(out[1], { id: 'b', suggested: 'hermes-local', rule: 'pc_windows_outlook_local' });
});

test('owner suggestions: whole words only ("testing" does not match "test")', () => {
  const out = suggest([unowned('a', 'testing the prices, encoded sitemap, pcb, primary'), unowned('b', 'test-run (PR)')]);
  assert.equal(out[0].rule, 'default');
  assert.equal(out[1].rule, 'code_pr_test');
});

test('owner suggestions: skips owned, person-owned, Deferred project, and closed tasks', () => {
  const out = suggest([
    unowned('agent', 'code', { assigneeAgentId: 'x' }), unowned('person', 'code', { assigneeUserId: 'u' }),
    unowned('deferred', 'code', { projectId: 'deferred' }), unowned('done', 'code', { status: 'done' }),
    unowned('cancelled', 'code', { status: 'cancelled' }), unowned('keep', 'code', { status: 'blocked' }),
  ]);
  assert.deepEqual(out.map((x) => x.id), ['keep']);
});

test('owner suggestions: unavailable agents fall to next matching rule, then hermes-cloud, then null', () => {
  const agents = new Map([...allAgents()]);
  agents.set('id-codex', { id: 'id-codex', name: 'codex', status: 'paused' });
  agents.set('id-hermes-local', { id: 'id-hermes-local', name: 'hermes-local', status: 'running' });
  let out = suggest([unowned('a', 'code on the PC'), unowned('b', 'code only')], agents);
  assert.deepEqual(out[0], { id: 'a', suggested: 'hermes-local', rule: 'pc_windows_outlook_local' });
  assert.deepEqual(out[1], { id: 'b', suggested: 'hermes-cloud', rule: 'default' });
  agents.set('id-hermes-cloud', { id: 'id-hermes-cloud', name: 'hermes-cloud', status: 'error' });
  out = suggest([unowned('b', 'code only')], agents);
  assert.deepEqual(out[0], { id: 'b', suggested: null, reason: 'no_available_agent' });
});

test('owner suggestions: output has no titles or descriptions', () => {
  const out = suggest([unowned('a', 'SECRET-TITLE code', { description: 'SECRET-DESC' })]);
  assert.ok(!JSON.stringify(out).includes('SECRET'));
});

test('owner suggestions in sweepOnce: dry-run, GET only, Deferred project excluded, no titles', async (t) => {
  const { options, requests, writes } = await mockSweep(t, {
    '/api/companies/company/issues': [
      { id: 'u1', status: 'todo', title: 'SECRET-TITLE fix code', projectId: 'p1', assigneeAgentId: null, updatedAt: '2026-12-12T05:19:59Z' },
      { id: 'u2', status: 'todo', title: 'code', projectId: 'pd', assigneeAgentId: null, updatedAt: '2026-12-12T05:19:59Z' },
    ],
    '/api/companies/company/projects': [{ id: 'p1', name: 'Agent Ops' }, { id: 'pd', name: 'Deferred' }],
    '/api/companies/company/agents': [{ id: 'a1', name: 'codex', status: 'idle' }],
  });
  const report = await sweepOnce({ ...options, automationCheck: false });
  assert.deepEqual(report.ownerSuggestions, { dryRun: true, items: [{ id: 'u1', suggested: 'codex', rule: 'code_pr_test' }] });
  assert.ok(!JSON.stringify(report.ownerSuggestions).includes('SECRET'));
  assert.deepEqual(writes(), []);
  assert.ok(requests.every(([method]) => method === 'GET'));
});

// Queued-run holds: never-started queued runs (agent_at_capacity) block reassignment with 409 MCP_ACTIVE_EXECUTION.
const qhIssue = { id: 'Q1', identifier: 'JOSA-Q1', title: 'Synthetic', status: 'todo', assigneeAgentId: 'a1', assigneeUserId: null,
  statusVersion: 3, createdAt: '2026-12-12T03:00:00Z', updatedAt: '2026-12-12T04:00:00Z' };
const qhRun = (extra = {}) => ({ runId: 'run-q1', status: 'queued', agentId: 'a1', startedAt: null, createdAt: '2026-12-12T04:00:00Z',
  invocationSource: 'assignment', execution: { phase: 'queued', cause: 'agent_at_capacity',
    agentQueue: { agentId: 'a1', agentName: 'x', maxConcurrentRuns: 3, runningCount: 3, position: 1, queuedCount: 2 } }, ...extra });
const boardNote = { id: 'c1', authorUserId: 'u1', authorAgentId: null, body: 'Taken in-thread, please free it', createdAt: '2026-12-12T04:10:00Z' };

async function queuedSweep(t, { issue = qhIssue, runs = [qhRun()], comments = [boardNote], extraIssues = [], cancel, flipRuns, patch, extraRoutes = {} } = {}) {
  const issues = [issue, ...extraIssues];
  let reads = 0;
  const routes = {
    '/api/companies/company/issues': ({ url }) => issues.filter((i) => (i.status === 'done') === url.endsWith('?status=done')),
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
  };
  for (const i of issues) {
    routes[`/api/issues/${i.id}`] = (req, body) => body ? { ...i, ...body } : i;
    routes[`/api/issues/${i.id}/runs`] = () => (++reads > 1 && flipRuns ? flipRuns : runs)
      .map((r) => i.id === 'Q1' ? r : { ...r, runId: `${r.runId}-${i.id}` });
    routes[`/api/issues/${i.id}/comments`] = (req, body) => req.method === 'POST' ? { id: 'c9', body: body?.body } : comments;
  }
  routes['/api/heartbeat-runs/run-q1/cancel'] = cancel ?? (() => ({ id: 'run-q1', status: 'cancelled' }));
  if (patch) routes['/api/issues/Q1'] = patch;
  Object.assign(routes, extraRoutes);
  const mock = await mockSweep(t, routes);
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mock.options = { ...mock.options, writerKey: 'synthetic', estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }) };
  mock.qWrites = () => mock.writes().filter(([, url]) => /\/cancel|comments/.test(url) || (url === '/api/issues/Q1' && true));
  mock.dir = dir;
  return mock;
}

test('queued hold: releases a never-started queued run after a later board TAKEN IN-THREAD note', async (t) => {
  const { options, writes } = await queuedSweep(t);
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.released, [{ issueId: 'Q1', runIds: ['run-q1'] }]);
  assert.deepEqual(writes().map(([m, u]) => `${m} ${u}`), [
    'POST /api/heartbeat-runs/run-q1/cancel', 'PATCH /api/issues/Q1', 'POST /api/issues/Q1/comments']);
  assert.deepEqual(writes()[1][2], { assigneeAgentId: null });
  assert.match(writes()[2][2].body, /run-q1/);
});

test('queued hold: holds without a marker or with only an agent marker', async (t) => {
  const cases = [
    ['no_board_takeover_marker', [{ ...boardNote, body: 'just a note' }]],
    ['no_board_takeover_marker', [{ ...boardNote, authorUserId: null, authorAgentId: 'a2' }]],
  ];
  for (const [reason, comments] of cases) {
    const { options, writes } = await queuedSweep(t, { comments });
    const report = await sweepOnce(options);
    assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason }]);
    assert.deepEqual(report.queuedHolds.released, []);
    assert.deepEqual(writes(), []);
  }
});

test('queued hold: releases an in-progress task taken over by the board', async (t) => {
  const { options, qWrites } = await queuedSweep(t, { issue: { ...qhIssue, status: 'in_progress' } });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.released, [{ issueId: 'Q1', runIds: ['run-q1'] }]);
  assert.deepEqual(qWrites()[1], ['PATCH', '/api/issues/Q1', { assigneeAgentId: null }]);
});

test('queued hold: cancels a capacity run on a done issue without changing the issue', async (t) => {
  const { options, writes } = await queuedSweep(t, { issue: { ...qhIssue, status: 'done', completedAt: '2026-12-11T12:00:00Z' }, comments: [] });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.released, [{ issueId: 'Q1', runIds: ['run-q1'] }]);
  assert.deepEqual(writes().map(([m, u]) => [m, u]), [['POST', '/api/heartbeat-runs/run-q1/cancel']]);
});

const olderBoardNote = { ...boardNote, createdAt: '2026-12-12T03:59:00Z' };

test('queued hold: accepts an earlier board takeover and ignores subsequent agent comments', async (t) => {
  const agentNote = { ...boardNote, authorUserId: null, authorAgentId: 'a1', body: 'I will run this now' };
  const { options } = await queuedSweep(t, { comments: [agentNote, olderBoardNote] });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.released, [{ issueId: 'Q1', runIds: ['run-q1'] }]);
});

test('queued hold: a newer board hand-back prevents release even before the run was queued', async (t) => {
  const handBack = { ...boardNote, id: 'c2', createdAt: '2026-12-12T03:59:30Z', body: 'Antigravity, please run this now.' };
  const { options, writes } = await queuedSweep(t, { comments: [handBack, olderBoardNote] });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'board_hand_back' }]);
  assert.deepEqual(writes(), []);
});

test('queued hold: unclear board follow-up is held and reported', async (t) => {
  const unclear = { ...boardNote, id: 'c2', body: 'What about the original plan?' };
  const { options, writes } = await queuedSweep(t, { comments: [olderBoardNote, unclear] });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'board_followup_unclear' }]);
  assert.deepEqual(writes(), []);
});

test('queued hold: a plain board status note after the takeover does not block the release', async (t) => {
  for (const body of ['Progress: two of three files are finished.', 'Status - PR 12 opened, checks are green.',
    "I'm still working on this in-thread.", '[PROOF] command="node --test" exit_code=0',
    'Released a stale execution lock (sweeper): run r-1 is failed, ended 30+ minutes ago, ' +
      'with no live run or worker lease on this issue. Assignee and status are unchanged.']) {
    const { options } = await queuedSweep(t, { comments: [olderBoardNote, { ...boardNote, id: 'c2', body }] });
    const report = await sweepOnce(options);
    assert.deepEqual(report.queuedHolds.released, [{ issueId: 'Q1', runIds: ['run-q1'] }], body);
  }
});

test('queued hold: a board note that could redirect the work still holds the release', async (t) => {
  for (const body of ['Update: finish the remaining work.', 'Update: implement the fix.',
    'Status: checks are green. Publish the change.', 'Looks good.', 'Progress: finished my part, Codex next.', 'Status: done here, please pick this up.',
    'Update: I can\u2019t finish this.', 'Progress: is this still wanted?', 'Status: leave the queued run alone.', 'Progress: passed to Sam.', 'Update: ready for the agent.',
    "I'm still working on this\nAntigravity to do the rest", 'Progress: first half finished, over to @antigravity',
    '[PROOF] command="node --test" exit_code=0\nResume the agent now.', '']) {
    const { options, writes } = await queuedSweep(t, { comments: [olderBoardNote, { ...boardNote, id: 'c2', body }] });
    const report = await sweepOnce(options);
    assert.equal(report.queuedHolds.released.length, 0, body);
    assert.equal(report.queuedHolds.held.length, 1, body);
    assert.deepEqual(writes(), [], body);
  }
});

const runReadsOf = (requests) => requests.filter(([, route]) => /^\/api\/issues\/[^/]+\/runs$/.test(route)).map(([, route]) => route.split('/')[3]);
const doneIssue = (n, minutesAgo = n) => ({ ...qhIssue, id: `D${n}`, status: 'done',
  completedAt: new Date(at('05:20:00') - minutesAgo * 60_000).toISOString() });

test('queued hold: done tasks never crowd out open ones and add at most 10 run reads', async (t) => {
  const done = Array.from({ length: 320 }, (_, n) => doneIssue(n));
  const { options, requests } = await queuedSweep(t, { extraIssues: done, extraRoutes: {
    // An old completed task is still checked when the run feed already shows a queued run on it.
    '/api/companies/company/heartbeat-runs': done.slice(300).map((i) => qhRun({ runId: `feed-${i.id}`, issueId: i.id })),
  } });
  const report = await sweepOnce({ ...options, dryRun: true });
  const reads = runReadsOf(requests);
  assert.ok(reads.includes('Q1'), 'the open task is read');
  assert.equal(reads.filter((id) => id.startsWith('D')).length, 10);
  assert.ok(reads.filter((id) => id.startsWith('D')).every((id) => Number(id.slice(1)) >= 300), 'known queued runs come first');
  assert.equal(report.queuedHolds.held[0].issueId, 'Q1', 'open tasks are handled first');
});

test('queued hold: a task finished over a day ago is not read unless the run feed shows a queued run', async (t) => {
  const { options, requests } = await queuedSweep(t, { extraIssues: [doneIssue(1), doneIssue(2, 25 * 60), { ...doneIssue(3), completedAt: null }] });
  await sweepOnce({ ...options, dryRun: true });
  assert.deepEqual(runReadsOf(requests).filter((id) => id.startsWith('D')), ['D1']);
});

test('queued hold: in-progress tasks add at most 10 run reads and locked tasks add none', async (t) => {
  const busy = Array.from({ length: 30 }, (_, n) => ({ ...qhIssue, id: `P${n}`, status: 'in_progress', updatedAt: '2026-12-12T05:19:00Z' }));
  const locked = Array.from({ length: 5 }, (_, n) => ({ ...qhIssue, id: `L${n}`, checkoutRunId: 'lock' }));
  const { options, requests } = await queuedSweep(t, { extraIssues: [...busy, ...locked] });
  await sweepOnce({ ...options, dryRun: true });
  const reads = runReadsOf(requests);
  assert.equal(reads.filter((id) => id.startsWith('P')).length, 10);
  assert.equal(reads.filter((id) => id.startsWith('L')).length, 0);
});

test('queued hold: issue and board notes are re-read before every cancel, not only the first', async (t) => {
  let cancelled = false;
  const second = qhRun({ runId: 'run-q2' });
  for (const change of ['reopened', 'hand_back']) {
    cancelled = false;
    const done = change === 'reopened';
    const issue = { ...qhIssue, ...(done && { status: 'done', completedAt: '2026-12-11T12:00:00Z' }) };
    const { options, writes } = await queuedSweep(t, { issue,
      cancel: () => { cancelled = true; return { id: 'run-q1', status: 'cancelled' }; },
      extraRoutes: {
        '/api/issues/Q1': () => cancelled && done ? { ...issue, status: 'todo' } : issue,
        '/api/issues/Q1/comments': () => cancelled ? [boardNote, { ...boardNote, id: 'c2', body: 'Please run this now.' }] : [boardNote],
        '/api/issues/Q1/runs': () => cancelled ? [qhRun({ status: 'cancelled' }), second] : [qhRun(), second],
      },
    });
    const report = await sweepOnce(options);
    assert.deepEqual(writes().map(([m, u]) => [m, u]), [['POST', '/api/heartbeat-runs/run-q1/cancel']], change);
    assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: done ? 'issue_changed' : 'board_hand_back' }]);
    assert.ok(report.pendingReconciliation.some((p) => p.reason === 'partial_cancel'));
  }
});

test('queued hold: rechecks board comments before cancelling', async (t) => {
  let reads = 0;
  const handBack = { ...boardNote, id: 'c2', body: 'Please run this now.' };
  const { options, writes } = await queuedSweep(t, { extraRoutes: {
    '/api/issues/Q1/comments': () => ++reads === 1 ? [olderBoardNote] : [olderBoardNote, handBack],
  } });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'board_hand_back' }]);
  assert.deepEqual(writes(), []);
});

test('queued hold: a failed fresh comment read blocks writes and is shared with retry cap', async (t) => {
  let reads = 0;
  const { options, writes } = await queuedSweep(t, { extraRoutes: {
    '/api/issues/Q1/comments': () => ++reads === 1 ? [boardNote] : { statusCode: 503 },
  } });
  const report = await sweepOnce({ ...options, retryCap: 'apply' });
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'comments_unavailable' }]);
  assert.equal(report.retryCap.cacheHits, 1);
  // Two queued-hold reads, then the close-request pass retries the failed response once.
  assert.equal(reads, 3);
  assert.deepEqual(writes(), []);
});

test('queued hold: a fresh comment with unknown authorship prevents cancellation', async (t) => {
  let reads = 0;
  const { options, writes } = await queuedSweep(t, { extraRoutes: {
    '/api/issues/Q1/comments': () => ++reads === 1 ? [boardNote] : [boardNote, { body: 'Please run this now.' }],
  } });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'comments_unavailable' }]);
  assert.deepEqual(writes(), []);
});

test('queued hold: partial or unreadable run history prevents cancellation', async (t) => {
  for (const [initial, fresh, reason] of [
    [{ runs: [qhRun()], hasMore: true }, null, 'runs_unavailable'],
    [[null, qhRun()], null, 'runs_unavailable'],
    [[qhRun({ startedAt: undefined })], null, 'run_started_or_other_hold'],
    [[qhRun()], [qhRun({ startedAt: undefined })], 'run_state_changed'],
    [[qhRun()], { statusCode: 503 }, 'run_state_changed'],
  ]) {
    let reads = 0;
    const { options, writes } = await queuedSweep(t, { extraRoutes: {
      '/api/issues/Q1/runs': () => ++reads === 1 ? initial : (fresh ?? initial),
    } });
    const report = await sweepOnce(options);
    assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason }]);
    assert.deepEqual(writes(), []);
  }
});

test('queued hold: diagnoses a non-capacity cause', async (t) => {
  const { options, writes } = await queuedSweep(t, { runs: [qhRun({ execution: { cause: 'other' } })] });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'queued_cause_not_agent_at_capacity' }]);
  assert.deepEqual(writes(), []);
});

test('queued hold: diagnoses an execution lock', async (t) => {
  const { options, writes } = await queuedSweep(t, { issue: { ...qhIssue, checkoutRunId: 'lock' }, extraRoutes: {
    '/api/companies/company/heartbeat-runs': [qhRun({ issueId: 'Q1' })],
  } });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'execution_locked' }]);
  assert.deepEqual(writes(), []);
});

test('queued hold: a queued row with a start time is never cancelled', async (t) => {
  const { options, writes } = await queuedSweep(t, { runs: [qhRun({ startedAt: '2026-12-12T04:05:00Z' })] });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.released, []);
  assert.deepEqual(writes(), []);
});

test('queued hold: journal records are short and contain only ids and reason codes', async () => {
  const { logQueuedHolds } = await import('./paperclip-sweeper.mjs');
  const lines = [];
  logQueuedHolds({
    held: Array.from({ length: 50 }, () => ({ issueId: 'Q1', reason: 'execution_locked', title: 'private text' })),
    released: [{ issueId: 'Q2', runIds: ['run-q2'] }],
    failures: [{ issueId: 'Q3', reason: 'cancel HTTP 403' }],
    error: 'private error detail',
  }, (line) => lines.push(line));
  assert.equal(lines.length, 53);
  assert.ok(lines.every((line) => line.startsWith('[paperclip-sweeper] queuedHolds ') && line.length < 200));
  assert.match(lines[0], /Q1.*execution_locked/);
  assert.ok(lines.some((line) => /Q2.*run-q2.*released/.test(line)));
  assert.ok(lines.some((line) => /Q3.*cancel HTTP 403/.test(line)));
  assert.ok(lines.every((line) => !line.includes('private')));
});

test('queued hold: a run that started or changed between snapshot and write is held with no writes', async (t) => {
  const started = await queuedSweep(t, { flipRuns: [qhRun({ status: 'running', startedAt: '2026-12-12T04:20:00Z' })] });
  const report = await sweepOnce(started.options);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'run_state_changed' }]);
  assert.deepEqual(started.writes(), []);
  const already = await queuedSweep(t, { runs: [qhRun(), qhRun({ runId: 'run-r', status: 'running', startedAt: '2026-12-12T04:01:00Z' })] });
  const r2 = await sweepOnce(already.options);
  assert.deepEqual(r2.queuedHolds.held, [{ issueId: 'Q1', reason: 'run_started_or_other_hold' }]);
  assert.deepEqual(already.writes(), []);
});

test('queued hold: leaves a second run alone if it starts during the first cancellation', async (t) => {
  let cancelled = false;
  const second = qhRun({ runId: 'run-q2' });
  const { options, writes } = await queuedSweep(t, {
    cancel: () => { cancelled = true; return { id: 'run-q1', status: 'cancelled' }; },
    extraRoutes: {
      '/api/issues/Q1/runs': () => cancelled
        ? [qhRun({ status: 'cancelled' }), { ...second, status: 'running', startedAt: '2026-12-12T04:20:00Z' }]
        : [qhRun(), second],
    },
  });
  const report = await sweepOnce(options);
  assert.deepEqual(writes().map(([m, u]) => [m, u]), [['POST', '/api/heartbeat-runs/run-q1/cancel']]);
  assert.deepEqual(report.queuedHolds.held, [{ issueId: 'Q1', reason: 'run_state_changed' }]);
});

test('queued hold: switch off, ESTOP and a missing key make no writes; the report still lists the agent', async (t) => {
  const off = await queuedSweep(t);
  const offReport = await sweepOnce({ ...off.options, queuedHoldRelease: 'off' });
  assert.equal(offReport.queuedHolds.enabled, false);
  assert.equal(offReport.queuedHolds.report.length, 1);
  assert.deepEqual(off.writes(), []);
  const estop = await queuedSweep(t);
  writeFileSync(join(estop.dir, 'estop'), JSON.stringify({ reason: 'test' }));
  const eReport = await sweepOnce(estop.options);
  assert.deepEqual(eReport.queuedHolds.failures, [{ issueId: 'Q1', reason: 'estop_active' }]);
  assert.deepEqual(estop.writes(), []);
  const keyless = await queuedSweep(t);
  const kReport = await sweepOnce({ ...keyless.options, writerKey: undefined });
  assert.deepEqual(kReport.queuedHolds.failures, [{ issueId: 'Q1', reason: 'writer credential required' }]);
  assert.deepEqual(keyless.writes(), []);
});

test('queued hold: a 403 on cancel stops further releases and is reported; no unassign happens', async (t) => {
  const second = { ...qhIssue, id: 'Q2', identifier: 'JOSA-Q2' };
  const { options, writes } = await queuedSweep(t, { extraIssues: [second], cancel: () => ({ statusCode: 403, error: 'board_access_required' }) });
  const report = await sweepOnce(options);
  assert.deepEqual(report.queuedHolds.failures, [{ issueId: 'Q1', reason: 'cancel HTTP 403' }]);
  assert.deepEqual(report.queuedHolds.released, []);
  assert.deepEqual(writes().map(([, u]) => u), ['/api/heartbeat-runs/run-q1/cancel']);
});

test('queued hold: report flags backlog by count or age and carries ids and numbers only', async (t) => {
  const many = Array.from({ length: 10 }, (_, n) => ({ ...qhIssue, id: `B${n}`, identifier: `JOSA-B${n}` }));
  const { options } = await queuedSweep(t, { issue: many[0], extraIssues: many.slice(1), comments: [] });
  const report = await sweepOnce({ ...options, queuedHoldRelease: 'off' });
  assert.equal(report.queuedHolds.report.length, 1);
  assert.deepEqual(report.queuedHolds.report[0], { agentId: 'a1', queuedCount: 10, runningCount: 3, maxConcurrentRuns: 3,
    oldestAgeMinutes: 80, backlog: true });
  const calm = await queuedSweep(t, { runs: [qhRun({ createdAt: '2026-12-12T05:00:00Z' })], comments: [] });
  const calmReport = await sweepOnce({ ...calm.options, queuedHoldRelease: 'off' });
  assert.equal(calmReport.queuedHolds.report[0].backlog, false);
  assert.equal(calmReport.queuedHolds.report[0].oldestAgeMinutes, 20);
  assert.ok(!JSON.stringify(calmReport.queuedHolds).includes('Synthetic'));
});

test('queued hold: the cap counts cancel attempts, so failing unassigns cannot cancel runs on more than 10 issues', async (t) => {
  const many = Array.from({ length: 12 }, (_, n) => ({ ...qhIssue, id: `C${n}`, identifier: `JOSA-C${n}` }));
  const extraRoutes = {};
  for (const i of many) {
    extraRoutes[`/api/heartbeat-runs/run-q1-${i.id}/cancel`] = () => ({ status: 'cancelled' });
    extraRoutes[`/api/issues/${i.id}`] = (req) => req.method === 'PATCH' ? { statusCode: 409, error: 'MCP_ACTIVE_EXECUTION' } : i;
  }
  const { options, writes } = await queuedSweep(t, { issue: many[0], extraIssues: many.slice(1), extraRoutes });
  const report = await sweepOnce(options);
  const cancels = writes().filter(([, u]) => u.endsWith('/cancel'));
  assert.equal(cancels.length, QUEUED_HOLD_MAX_RELEASES_PER_PASS);
  assert.equal(report.queuedHolds.released.length, 0);
  assert.equal(report.queuedHolds.failures.length, 10);
  assert.equal(report.queuedHolds.held.filter((h) => h.reason === 'release_cap_reached').length, 2);
  assert.equal(report.pendingReconciliation.filter((p) => p.action === 'queued_hold_release').length, 10);
});

test('queued hold: the sweeper comment never contains the takeover marker', async (t) => {
  const { options, writes } = await queuedSweep(t);
  await sweepOnce(options);
  const comment = writes().find(([m, u]) => m === 'POST' && u.endsWith('/comments'));
  assert.ok(comment);
  assert.doesNotMatch(comment[2].body, QUEUED_HOLD_MARKER);
});

test('due daily jobs report missing setting names in their stale alerts', async (t) => {
  const nowMs = Date.parse('2026-12-20T00:30:00Z');
  const jobIds = ['paperclip-spend-meter', 'paperclip-morning-brief'];
  const hub = { id: 'hub', identifier: 'JOSA-770', status: 'backlog', projectId: 'ops' };
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('?q=') ? [] : [hub],
    '/api/issues/hub/documents/schedule': { body: jobIds.map(id => `| ${id} | 2026-12-18T23:00:00Z |`).join('\n') },
  });
  const report = await sweepOnce({
    ...options, nowMs, dryRun: false, writerKey: 'synthetic-writer',
    spendIssueId: '', agentOpsProjectId: '', briefIssueId: '',
    automationHubIssueId: 'hub', automationDocKeys: ['schedule'],
    automationRegister: { hubIssue: 'JOSA-770',
      jobs: jobIds.map(id => ({ id, status: 'active', maxGapMinutes: 1440 })) },
  });
  assert.deepEqual(report.spendSkipped, [
    'PAPERCLIP_SPEND_HUB_ISSUE_ID', 'PAPERCLIP_AGENT_OPS_PROJECT_ID', 'PAPERCLIP_DAILY_BRIEF_ISSUE_ID',
  ]);
  assert.deepEqual(report.morningBriefSkipped, ['PAPERCLIP_DAILY_BRIEF_ISSUE_ID', 'PAPERCLIP_AGENT_OPS_PROJECT_ID']);
  assert.deepEqual(report.automationCheck.stale, jobIds);
  for (const [index, missing] of [report.spendSkipped, report.morningBriefSkipped].entries()) {
    const alert = writes().find(([method, , body]) =>
      method === 'POST' && body?.title?.endsWith(jobIds[index]));
    assert.ok(alert, `Missing stale alert for ${jobIds[index]}`);
    assert.ok(alert[2].description.includes(`Skipped: missing settings ${missing.join(', ')}`));
    assert.ok(!alert[2].description.includes('synthetic-writer'));
  }
});

test('daily skip reports respect Perth due time and same-day completion', async (t) => {
  const { options } = await mockSweep(t);
  const input = { ...options, dryRun: true, automationCheck: false,
    spendIssueId: '', agentOpsProjectId: '', briefIssueId: '', writerKey: '' };
  const atSeven = Date.parse('2026-12-19T23:00:00Z');
  const beforeDue = await sweepOnce({ ...input, nowMs: atSeven - 1 });
  const alreadyRan = await sweepOnce({ ...input, nowMs: atSeven,
    state: { lastSpendDate: '2026-12-20', lastMorningBriefDate: '2026-12-20', escalations: {} } });
  for (const report of [beforeDue, alreadyRan]) {
    assert.equal(report.spendSkipped, undefined);
    assert.equal(report.morningBriefSkipped, undefined);
  }
});

for (const { option, setting, spend, brief } of [
  { option: 'spendIssueId', setting: 'PAPERCLIP_SPEND_HUB_ISSUE_ID', spend: true },
  { option: 'agentOpsProjectId', setting: 'PAPERCLIP_AGENT_OPS_PROJECT_ID', spend: true, brief: true },
  { option: 'briefIssueId', setting: 'PAPERCLIP_DAILY_BRIEF_ISSUE_ID', spend: true, brief: true },
  { option: 'writerKey', setting: 'PAPERCLIP_SWEEPER_WRITER_KEY', spend: true, brief: true },
  { option: 'companyId', setting: 'PAPERCLIP_COMPANY_ID', brief: true },
]) {
  test(`due daily jobs identify missing ${setting}`, async (t) => {
    const { options } = await mockSweep(t, {
      '/api/issues/daily/documents/morning-brief-2026-12-20': { statusCode: 404 },
    });
    const report = await sweepOnce({ ...options, dryRun: false, writerKey: 'synthetic-writer',
      automationCheck: false, nowMs: Date.parse('2026-12-19T23:00:00Z'),
      spendIssueId: 'hub', agentOpsProjectId: 'ops', briefIssueId: 'daily', [option]: '' });
    assert.deepEqual(report.spendSkipped, spend ? [setting] : undefined);
    assert.deepEqual(report.morningBriefSkipped, brief ? [setting] : undefined);
  });
}

test('spend meter still publishes when an agent has marked the standing hub issue done', async (t) => {
  const nowMs = Date.parse('2026-12-20T00:30:00Z');
  const daily = { id: 'daily', identifier: 'JOSA-839', title: 'Daily brief', status: 'backlog', projectId: 'ops' };
  const hub = { id: 'hub', identifier: 'JOSA-770', title: 'Automation Hub', status: 'done', projectId: 'ops' };
  const { options, requests } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [daily],
    '/api/issues/hub': hub,
    '/api/issues/daily/documents/morning-brief-2026-12-20': { body: 'already saved', latestRevisionId: 'r1' },
  });
  const report = await sweepOnce({ ...options, nowMs, dryRun: true, agentOpsProjectId: 'ops', briefIssueId: 'daily',
    spendIssueId: 'hub', spendReaders: {}, spendFetch: async () => ({ ok: false }) });
  assert.equal(report.spendError, undefined);
  assert.equal(report.spendSkipped, undefined);
  assert.equal(report.morningBriefSkipped, undefined);
  assert.equal(typeof report.spendSummary, 'string');
  assert.ok(requests.some(([method, url]) => method === 'GET' && url === '/api/issues/hub'));
});

test('spend meter refuses a fetched issue that is not the verified hub', async (t) => {
  const nowMs = Date.parse('2026-12-20T00:30:00Z');
  const daily = { id: 'daily', identifier: 'JOSA-839', title: 'Daily brief', status: 'backlog', projectId: 'ops' };
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [daily],
    '/api/issues/hub': { id: 'hub', identifier: 'JOSA-999', status: 'done', projectId: 'ops' },
    '/api/issues/daily/documents/morning-brief-2026-12-20': { body: 'already saved' },
  });
  const report = await sweepOnce({ ...options, nowMs, dryRun: true, agentOpsProjectId: 'ops', briefIssueId: 'daily',
    spendIssueId: 'hub', spendReaders: {}, spendFetch: async () => ({ ok: false }) });
  assert.equal(report.spendError, 'Spend meter requires the verified Automation Hub issue');
});

test('spend meter writes the document on a closed hub returned in a wrapped shape', async (t) => {
  const nowMs = Date.parse('2026-12-20T00:30:00Z');
  const daily = { id: 'daily', identifier: 'JOSA-839', title: 'Daily brief', status: 'backlog', projectId: 'ops' };
  const hub = { id: 'hub', identifier: 'JOSA-770', title: 'Automation Hub', status: 'done', projectId: 'ops' };
  const docRoute = '/api/issues/hub/documents/spend-meter-2026-12-20';
  let saved = null;
  const { options, writes } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [daily],
    '/api/issues/hub': { issue: hub },
    [docRoute]: ({ method }, body) => {
      if (method === 'PUT') { saved = body; return { statusCode: 200 }; }
      return saved ? { key: 'spend-meter-2026-12-20', body: saved.body } : { statusCode: 404 };
    },
    '/api/issues/daily/documents/morning-brief-2026-12-20': { statusCode: 404 },
  });
  const report = await sweepOnce({ ...options, nowMs, writerKey: 'synthetic', agentOpsProjectId: 'ops', briefIssueId: 'daily',
    spendIssueId: 'hub', spendReaders: {}, spendFetch: async () => ({ ok: false }), notify: () => ({ sent: true }) });
  assert.equal(report.spendError, undefined);
  assert.ok(writes().some(([method, url]) => method === 'PUT' && url === docRoute));
  assert.match(saved.body, /<!-- spend-cap-aud=60 -->/);
});

test('spend meter fails closed when the hub lookup returns 404', async (t) => {
  const nowMs = Date.parse('2026-12-20T00:30:00Z');
  const daily = { id: 'daily', identifier: 'JOSA-839', title: 'Daily brief', status: 'backlog', projectId: 'ops' };
  const { options, requests } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [] : [daily],
    '/api/issues/hub': { statusCode: 404 },
    '/api/issues/daily/documents/morning-brief-2026-12-20': { body: 'already saved', latestRevisionId: 'r1' },
  });
  const report = await sweepOnce({ ...options, nowMs, dryRun: true, agentOpsProjectId: 'ops', briefIssueId: 'daily',
    spendIssueId: 'hub', spendReaders: {}, spendFetch: async () => ({ ok: false }) });
  assert.equal(report.spendError, 'Spend meter requires the verified Automation Hub issue');
  assert.ok(requests.some(([method, url]) => method === 'GET' && url === '/api/issues/hub'));
});

test('self-polling agent (claude-duet) is never re-woken or reassigned while idle between polls; escalates at 24h', async () => {
  const { classifyStaleIssue, SELF_POLLING_AGENT_NAMES } = await import('./paperclip-sweeper.mjs');
  assert.equal(SELF_POLLING_AGENT_NAMES.has('claude-duet'), true);
  const now = Date.parse('2026-12-20T07:00:00Z');
  const agents = agentsMap([...LIVE_AGENTS, { id: 'ag-duet', name: 'claude-duet', role: 'general', status: 'idle' }]);
  const base = { id: 'd1', identifier: 'JOSA-901', status: 'todo', projectId: 'proj-1', assigneeAgentId: 'ag-duet' };
  const at = (h) => new Date(now - h * 3600_000).toISOString();
  const opts = { stuckReassignEnabled: true };
  // Overnight gap (9h) with reassign writes enabled: no rewake, no reassign.
  assert.deepEqual(classifyStaleIssue({ ...base, updatedAt: at(2) }, agents, now, {}, new Map(), opts), { action: null });
  assert.deepEqual(classifyStaleIssue({ ...base, status: 'in_progress', updatedAt: at(9) }, agents, now, {}, new Map(), opts), { action: null });
  // 24h untouched: escalate to Josh, still no reassign.
  assert.deepEqual(classifyStaleIssue({ ...base, updatedAt: at(24) }, agents, now, {}, new Map(), opts), { action: 'escalate', reason: 'self_polling_owner_idle(claude-duet)' });
  // Paused Duet falls back to the normal owner-cannot-run reassignment.
  const paused = agentsMap([...LIVE_AGENTS, { id: 'ag-duet', name: 'claude-duet', role: 'general', status: 'paused' }]);
  assert.equal(classifyStaleIssue({ ...base, updatedAt: at(2) }, paused, now, {}, new Map(), opts).action, 'reassign');
});

test('mapLimit keeps order and never exceeds its concurrency', async () => {
  let inFlight = 0;
  let peak = 0;
  const out = await mapLimit(Array.from({ length: 23 }, (_, i) => i), 5, async (n) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, (23 - n) % 4));
    inFlight--;
    return n * 2;
  });
  assert.deepEqual(out, Array.from({ length: 23 }, (_, i) => i * 2));
  assert.equal(peak, 5);
  assert.deepEqual(await mapLimit([], 5, async () => assert.fail('no items')), []);
});

test('a sweep reads status=done once and bounds parallel hygiene and queued-hold reads', async (t) => {
  const total = 160;
  const done = Array.from({ length: total }, (_, i) => ({ id: `d${i}`, status: 'done', title: 'Synthetic title',
    projectId: 'project', assigneeAgentId: 'agent', completedAt: new Date(Date.parse('2026-12-12T05:00:00Z') - i * 1000).toISOString() }));
  const todo = Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, status: 'todo', title: `Synthetic todo ${i} unique`,
    projectId: 'project', assigneeAgentId: `solo-${i}`, updatedAt: '2026-12-12T05:19:59Z' }));
  let inFlight = 0;
  let peak = 0;
  const slow = (data) => (req, body, res) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    setTimeout(() => { inFlight--; res.end(JSON.stringify(data)); }, 5);
    return undefined; // Fixture drives the response.
  };
  const routes = {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? done : todo,
  };
  for (const issue of done) routes[`/api/issues/${issue.id}/comments`] = slow([]);
  for (const issue of todo) routes[`/api/issues/${issue.id}/runs`] = slow([]);
  const { options, requests } = await mockSweep(t, routes);
  const report = await sweepOnce({ ...options, automationCheck: false, dryRun: true, forceSpotAudit: true });
  assert.equal(requests.filter(([method, route]) => method === 'GET' && route.includes('status=done')).length, 1);
  assert.ok(peak > 1 && peak <= 5, `peak concurrency ${peak}`);
  const commentReads = requests.filter(([, route]) => /^\/api\/issues\/d\d+\/comments$/.test(route));
  assert.equal(commentReads.length, 150);
  assert.ok(!commentReads.some(([, route]) => route === '/api/issues/d159/comments'));
  assert.equal(report.taskHygiene.commentChecksOverCap, 10);
  assert.equal(report.taskHygiene.recentDoneWithoutProof.count, 150);
});

test('a done issue reopened by the no-proof pass leaves the cached done list for the spot audit', async (t) => {
  const mk = (id) => ({ id, identifier: `JOSA-${id}`, title: 'x', status: 'done', assigneeAgentId: 'agent', createdAt: '2026-12-12T01:00:00Z', completedAt: '2026-12-12T05:10:00Z' });
  const nop = mk('nop');
  const ok = Array.from({ length: 20 }, (_, i) => mk(`ok${i}`));
  const routes = {
    '/api/companies/company/issues': ({ url }) => url.includes('status=done') ? [nop, ...ok] : [],
    '/api/issues/nop/comments': [{ id: '99999999-2222-3333-4444-555555555555', authorAgentId: 'agent', createdAt: '2026-12-12T05:09:00Z', body: 'all done' }],
    '/api/issues/nop': { ...nop, status: 'todo' },
  };
  for (const issue of ok) routes[`/api/issues/${issue.id}/comments`] = [{ id: "11111111-2222-3333-4444-555555555555", authorAgentId: 'agent', createdAt: '2026-12-12T05:09:00Z', body: '[PROOF] command=node --test x.mjs exit_code=0' }];
  const { options, writes } = await mockSweep(t, routes);
  const report = await sweepOnce({ ...options, allowAgentTaskOps: false, writerKey: 'synthetic', automationCheck: false, forceSpotAudit: true });
  assert.deepEqual(report.doneWithoutProof, ['nop']);
  assert.equal(writes().length, 1);
  assert.ok(!report.spotAuditIds.includes('nop'), 'reopened issue must not be spot-audited');
  assert.ok(report.spotAuditIds.length > 0);
});

test('blocked-proof prefetch keeps individual endpoint reads within the concurrency cap', async (t) => {
  const blocked = Array.from({ length: 12 }, (_, i) => ({ ...blockedIssue, id: `b${i}`, identifier: `JOSA-b${i}`, assigneeAgentId: `agent-${i}` }));
  let inFlight = 0;
  let peak = 0;
  const slow = (data) => (req, body, res) => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    setTimeout(() => { inFlight--; res.end(JSON.stringify(data)); }, 10);
    return undefined;
  };
  const routes = { '/api/companies/company/issues': blocked };
  for (const issue of blocked) {
    routes[`/api/issues/${issue.id}/activity`] = slow([]);
    routes[`/api/issues/${issue.id}/comments`] = slow([]);
  }
  const { options, requests } = await mockSweep(t, routes);
  await sweepOnce({ ...options, automationCheck: false, dryRun: true });
  const reads = requests.filter(([, route]) => /^\/api\/issues\/b\d+\/(activity|comments)$/.test(route));
  assert.ok(reads.length >= 24, `expected prefetch reads, got ${reads.length}`);
  assert.ok(peak > 1 && peak <= 5, `peak concurrency ${peak}`);
});

// I87 retry cap: stop the repeated "disposition repair exhausted" notices after 3 in 24 hours.
const rcIssue = { id: 'R1', identifier: 'JOSA-R1', title: 'Synthetic', status: 'in_progress', assigneeAgentId: 'a1', assigneeUserId: null,
  createdAt: '2026-12-11T03:00:00Z', updatedAt: '2026-12-12T04:00:00Z' };
const rcNotice = (n, createdAt, extra = {}) => ({ id: `n${n}`, authorType: 'system', authorAgentId: null, createdAt,
  body: 'Disposition repair exhausted. Press Retry.',
  metadata: { recovery: { kind: 'disposition_repair_escalated', reason: 'unchanged_source_state_exhausted', assigneeAgentId: 'a1', ...extra } } });
const rcRecent = [rcNotice(1, '2026-12-12T03:00:00Z'), rcNotice(2, '2026-12-12T03:30:00Z'), rcNotice(3, '2026-12-12T04:00:00Z')];

async function retryCapSweep(t, { comments = rcRecent, issue = rcIssue, estop = false, mode = 'apply' } = {}) {
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': [issue],
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    [`/api/issues/${issue.id}`]: (req, body) => body ? { ...issue, ...body } : issue,
    [`/api/issues/${issue.id}/runs`]: [],
    [`/api/issues/${issue.id}/comments`]: (req, body) => req.method === 'POST' ? { id: 'c9', body: body?.body } : comments,
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (estop) writeFileSync(join(dir, 'estop'), JSON.stringify({ reason: 'test' }));
  mock.options = { ...mock.options, retryCap: mode, writerKey: 'synthetic', estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }) };
  mock.capWrites = () => mock.writes().filter(([m, u]) => u === `/api/issues/${issue.id}` || u.endsWith('/comments'));
  return mock;
}

test('retry cap: below 3 notices does nothing', async (t) => {
  const m = await retryCapSweep(t, { comments: rcRecent.slice(0, 2) });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(m.capWrites(), []);
});

test('retry cap: 3 notices in 24 h requeues once with one comment that never asks for Retry; the flag off blocks', async (t) => {
  const m = await retryCapSweep(t);
  const report = await sweepOnce(m.options);
  // With agent task ops allowed (the default) the task is put back to todo, never parked as blocked.
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(report.retryCap.capped, []);
  assert.deepEqual(report.retryCap.requeued, [{ issueId: 'R1', count: 3, priorStatus: 'in_progress' }]);
  assert.match(m.capWrites()[0][2].comment, /prior_status=in_progress/);
  const writes = m.capWrites();
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], 'PATCH');
  assert.equal(writes[0][2].status, 'todo');
  assert.equal(writes[0][2].unblockDescriptor, null);
  assert.match(writes[0][2].comment, /\[retry-cap I87\]/);
  assert.match(writes[0][2].comment, /3 /);
  assert.match(writes[0][2].comment, /unchanged\\?_source/);
  assert.match(writes[0][2].comment, /back to todo/);
  assert.doesNotMatch(writes[0][2].comment, /press retry|click retry/i);

  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy park.
  const strict = await retryCapSweep(t);
  const strictReport = await sweepOnce({ ...strict.options, allowAgentTaskOps: false });
  assert.deepEqual(strictReport.retryCapped, ['JOSA-R1']);
  assert.deepEqual(strictReport.retryCap.capped, [{ issueId: 'R1', count: 3, priorStatus: 'in_progress' }]);
  const strictWrites = strict.capWrites();
  assert.equal(strictWrites[0][2].status, 'blocked');
  assert.equal(strictWrites[0][2].unblockDescriptor?.owner, 'board'); // naming the agent would wake it again
});

test('retry cap: an already capped issue is left alone', async (t) => {
  const m = await retryCapSweep(t, { comments: [...rcRecent, { id: 'c1', authorType: 'user', body: '[retry-cap I87] earlier', createdAt: '2026-12-12T04:10:00Z' }] });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(m.capWrites(), []);
});

test('retry cap: notices older than 24 h, other assignees and non-system comments are not counted', async (t) => {
  const old = [rcNotice(1, '2026-12-11T03:00:00Z'), rcNotice(2, '2026-12-11T04:00:00Z'), rcNotice(3, '2026-12-12T04:00:00Z')];
  const m = await retryCapSweep(t, { comments: old });
  assert.deepEqual((await sweepOnce(m.options)).retryCapped, []);
  assert.deepEqual(m.capWrites(), []);
  const other = [rcNotice(1, '2026-12-12T03:00:00Z', { assigneeAgentId: 'a2' }), rcNotice(2, '2026-12-12T03:30:00Z'),
    { ...rcNotice(3, '2026-12-12T04:00:00Z'), authorType: 'agent' }];
  const m2 = await retryCapSweep(t, { comments: other });
  assert.deepEqual((await sweepOnce(m2.options)).retryCapped, []);
  assert.deepEqual(m2.capWrites(), []);
});

test('retry cap: done and cancelled issues are never touched', async (t) => {
  const m = await retryCapSweep(t, { issue: { ...rcIssue, status: 'done' } });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(m.capWrites(), []);
});

test('retry cap: blocked and backlog issues are skipped; todo, in_progress and in_review are capped', async (t) => {
  const issues = [
    { ...rcIssue, id: 'BLK', identifier: 'JOSA-BLK', status: 'blocked' },
    { ...rcIssue, id: 'BKL', identifier: 'JOSA-BKL', status: 'backlog', assigneeAgentId: null },
    { ...rcIssue, id: 'TDO', identifier: 'JOSA-TDO', status: 'todo' },
    { ...rcIssue, id: 'INP', identifier: 'JOSA-INP', status: 'in_progress' },
    { ...rcIssue, id: 'REV', identifier: 'JOSA-REV', status: 'in_review' },
  ];
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    ...Object.fromEntries(issues.flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/runs`, []], [`/api/issues/${i.id}/comments`, rcRecent]])),
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = await sweepOnce({
    ...mock.options,
    retryCap: 'apply',
    retryCapMaxPerRun: 5,
    closeRequest: 'off',
    writerKey: 'synthetic',
    estopFile: join(dir, 'estop'),
    notify: async () => ({ sent: true }),
  });
  assert.equal(report.retryCap.scanned, 3);
  // With agent task ops allowed (the default) these are requeued to todo, never parked as blocked.
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(report.retryCap.requeued.map((r) => r.issueId).sort(), ['INP', 'REV', 'TDO']);
  assert.deepEqual(report.retryCap.candidates.map((c) => c.issueId).sort(), ['INP', 'REV', 'TDO']);
  const patches = mock.writes().filter(([m, , b]) => m === 'PATCH' && String(b?.comment || '').includes('[retry-cap I87]'));
  assert.deepEqual(patches.map(([, u]) => u).sort(), ['/api/issues/INP', '/api/issues/REV', '/api/issues/TDO']);

  // Also verify runRetryCapPass itself never reads comments for blocked/backlog issues.
  const { runRetryCapPass } = await import('./paperclip-sweeper.mjs');
  const seenReads = [];
  const directReport = {};
  await runRetryCapPass({
    report: directReport,
    issues,
    call: async (method, route) => {
      seenReads.push([method, route]);
      return { statusCode: 200, json: rcRecent };
    },
    dryRun: true,
    nowMs: at('05:20:00'),
    options: { retryCap: 'report' },
  });
  assert.equal(directReport.retryCap.scanned, 3);
  assert.equal(directReport.retryCap.commentReads, 3);
  assert.equal(seenReads.filter(([, r]) => r === '/api/issues/BLK/comments' || r === '/api/issues/BKL/comments').length, 0);
});

test('retry cap: issue that transitions to blocked or backlog before PATCH is held as issue_changed', async (t) => {
  for (const status of ['blocked', 'backlog']) {
    const mock = await mockSweep(t, {
      '/api/companies/company/issues': [rcIssue],
      '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
      '/api/companies/company/heartbeat-runs': [],
      '/api/issues/R1': { ...rcIssue, status },
      '/api/issues/R1/runs': [],
      '/api/issues/R1/comments': rcRecent,
    });
    const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const report = await sweepOnce({
      ...mock.options,
      retryCap: 'apply',
      writerKey: 'synthetic',
      estopFile: join(dir, 'estop'),
      notify: async () => ({ sent: true }),
    });
    assert.deepEqual(report.retryCapped, []);
    assert.ok(report.retryCap.held.some((h) => h.issueId === 'R1' && h.reason === 'issue_changed'), status);
    assert.deepEqual(mock.writes().filter(([m]) => m === 'PATCH'), []);
  }
});

test('retry cap: ESTOP active and a missing writer key make no writes', async (t) => {
  const m = await retryCapSweep(t, { estop: true });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.retryCap.failures, [{ issueId: 'R1', reason: 'estop_active' }]);
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(m.capWrites(), []);
  const k = await retryCapSweep(t);
  const kr = await sweepOnce({ ...k.options, writerKey: undefined });
  assert.deepEqual(kr.retryCap.failures, [{ issueId: 'R1', reason: 'writer credential required' }]);
  assert.deepEqual(k.capWrites(), []);
});

test('retry cap: sweeper dry run (even in apply mode) lists the candidate and writes nothing', async (t) => {
  const m = await retryCapSweep(t);
  const report = await sweepOnce({ ...m.options, dryRun: true });
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(report.retryCap.capped, []);
  assert.equal(report.retryCap.count, 1);
  assert.equal(report.retryCap.candidates[0].identifier, 'JOSA-R1');
  assert.deepEqual(m.writes(), []);
});

test('retry cap: default mode is report, writes nothing and lists candidates with a count', async (t) => {
  const { retryCapConfig } = await import('./paperclip-sweeper.mjs');
  assert.equal(retryCapConfig({}, {}).mode, 'report');
  assert.equal(retryCapConfig({}, { PAPERCLIP_RETRY_CAP: 'bogus' }).mode, 'report');
  const m = await retryCapSweep(t, { mode: undefined });
  delete m.options.retryCap;
  const saved = process.env.PAPERCLIP_RETRY_CAP;
  delete process.env.PAPERCLIP_RETRY_CAP;
  t.after(() => { if (saved !== undefined) process.env.PAPERCLIP_RETRY_CAP = saved; });
  const report = await sweepOnce(m.options);
  assert.equal(report.retryCap.mode, 'report');
  assert.equal(report.retryCap.count, 1);
  assert.deepEqual(report.retryCap.candidates, [{ issueId: 'R1', identifier: 'JOSA-R1', status: 'in_progress', count: 3 }]);
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(m.writes(), []);
});

test('retry cap: env PAPERCLIP_RETRY_CAP=report writes nothing even with a writer key', async (t) => {
  const m = await retryCapSweep(t, { mode: 'report' });
  const report = await sweepOnce(m.options);
  assert.equal(report.retryCap.count, 1);
  assert.deepEqual(m.writes(), []);
});

test('retry cap: off mode makes no comment reads and no writes', async (t) => {
  const m = await retryCapSweep(t, { mode: 'off' });
  // The close-request pass reads comments too; switch it off so this test checks the retry cap alone.
  const report = await sweepOnce({ ...m.options, closeRequest: 'off' });
  assert.equal(report.retryCap.mode, 'off');
  assert.deepEqual(report.retryCap.candidates, []);
  assert.deepEqual(m.writes(), []);
  assert.equal(m.requests.filter(([, route]) => route === '/api/issues/R1/comments').length, 0);
});

test('retry cap: apply mode blocks at most PAPERCLIP_RETRY_CAP_MAX_PER_RUN issues per run and records the prior status', async (t) => {
  const issues = ['R1', 'R2', 'R3', 'R4', 'R5'].map((id, n) => ({ ...rcIssue, id, identifier: `JOSA-${id}`, status: n === 1 ? 'todo' : 'in_progress' }));
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    ...Object.fromEntries(issues.flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/runs`, []], [`/api/issues/${i.id}/comments`, rcRecent]])),
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { ...mock.options, retryCap: 'apply', writerKey: 'synthetic', estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }) };
  const report = await sweepOnce({ ...base, retryCapMaxPerRun: 2 });
  // With agent task ops allowed (the default) the per-run cap bounds requeues, and nothing is parked as blocked.
  assert.deepEqual(report.retryCapped, []);
  assert.equal(report.retryCap.requeued.length, 2);
  assert.equal(report.retryCap.count, 5);
  assert.equal(report.retryCap.held.filter((h) => h.reason === 'per_run_cap').length, 3);
  const patches = mock.writes().filter(([m]) => m === 'PATCH');
  assert.equal(patches.length, 2);
  for (const [, , body] of patches) {
    assert.match(body.comment, /\[retry-cap I87\] prior_status=(in_progress|todo) /);
    assert.equal(body.status, 'todo');
  }
  const dflt = await sweepOnce({ ...base });
  assert.equal(dflt.retryCap.requeued.length, 3, 'default per-run cap is 3');
});

test('retry cap: only issues updated in the last 24 h are read', async (t) => {
  const fresh = { ...rcIssue, id: 'F1', identifier: 'JOSA-F1', updatedAt: '2026-12-12T04:00:00Z' };
  const stale = { ...rcIssue, id: 'S1', identifier: 'JOSA-S1', updatedAt: '2026-12-10T04:00:00Z' };
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': [fresh, stale],
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    ...Object.fromEntries([fresh, stale].flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/runs`, []], [`/api/issues/${i.id}/comments`, rcRecent]])),
  });
  const report = await sweepOnce({ ...mock.options, retryCap: 'report', automationCheck: false, boardCadence: 'off' });
  assert.equal(report.retryCap.scanned, 1);
  assert.deepEqual(report.retryCap.candidates.map((c) => c.issueId), ['F1']);
  assert.equal(mock.requests.filter(([, route]) => route === '/api/issues/S1/comments').length, 0);
});

test('retry cap: reads at most 40 comment lists per run, newest first', async (t) => {
  const { RETRY_CAP_MAX_COMMENT_READS } = await import('./paperclip-sweeper.mjs');
  assert.equal(RETRY_CAP_MAX_COMMENT_READS, 40);
  const issues = Array.from({ length: 120 }, (_, n) => ({ ...rcIssue, id: `S${n}`, identifier: `JOSA-S${n}`,
    updatedAt: new Date(Date.parse('2026-12-12T00:00:00Z') + n * 60_000).toISOString() }));
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    ...Object.fromEntries(issues.flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/runs`, []], [`/api/issues/${i.id}/comments`, []]])),
  });
  const report = await sweepOnce({ ...mock.options, retryCap: 'report', dryRun: true, automationCheck: false });
  const commentReads = mock.requests.filter(([, route]) => /^\/api\/issues\/S\d+\/comments$/.test(route));
  assert.ok(report.retryCap.readLimitHit);
  assert.equal(report.retryCap.commentReads, 40);
  assert.ok(commentReads.length >= 40);
  // The retry-cap pass itself reads exactly the 40 newest; other passes may read more, but never the oldest for this pass.
  assert.ok(report.retryCap.commentReads <= 40);
});

test('retry cap: the pass stops when its time budget is spent', async (t) => {
  const issues = Array.from({ length: 20 }, (_, n) => ({ ...rcIssue, id: `T${n}`, identifier: `JOSA-T${n}`, updatedAt: '2026-12-12T04:00:00Z' }));
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    ...Object.fromEntries(issues.flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/runs`, []], [`/api/issues/${i.id}/comments`, []]])),
  });
  const report = await sweepOnce({ ...mock.options, retryCap: 'report', retryCapBudgetMs: 0, dryRun: true, automationCheck: false });
  assert.equal(report.retryCap.timeBudgetHit, true);
  assert.equal(report.retryCap.commentReads, 0);
});

test('retry cap: comments already read earlier in the sweep are reused', async (t) => {
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': [rcIssue],
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    '/api/issues/R1': rcIssue, '/api/issues/R1/runs': [], '/api/issues/R1/comments': rcRecent,
  });
  const cache = new Map([['R1', { statusCode: 200, json: rcRecent }]]);
  const { runRetryCapPass } = await import('./paperclip-sweeper.mjs');
  const report = {};
  const call = async () => assert.fail('no read expected');
  await runRetryCapPass({ report, issues: [rcIssue], call, dryRun: true, nowMs: at('05:20:00'), options: { retryCap: 'report' }, commentCache: cache });
  assert.equal(report.retryCap.cacheHits, 1);
  assert.equal(report.retryCap.commentReads, 0);
  assert.equal(report.retryCap.count, 1);
});

test('retry cap undo: dry run lists, --apply restores the prior status recorded in the marker', async (t) => {
  const { retryCapComment } = await import('./paperclip-sweeper.mjs');
  const marker = (prior) => ({ id: 'm', authorType: 'user', createdAt: '2026-12-12T05:00:00Z', body: retryCapComment(3, 'x', prior) });
  const blk = (id, extra = {}) => ({ ...rcIssue, id, identifier: `JOSA-${id}`, status: 'blocked', ...extra });
  const issues = [blk('U1'), blk('U2'), blk('U3'), blk('U4', { checkoutRunId: 'run-1' }), { ...rcIssue, id: 'U5', identifier: 'JOSA-U5', status: 'blocked' }];
  const comments = { U1: [marker('in_progress')], U2: [marker('todo')], U3: [{ id: 'x', authorType: 'user', body: 'plain', createdAt: '2026-12-12T05:00:00Z' }],
    U4: [marker('in_progress')], U5: [marker('in_progress'), { id: 'u', authorType: 'user', body: '[retry-cap I87 undo] done', createdAt: '2026-12-12T05:10:00Z' }] };
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    ...Object.fromEntries(issues.flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/comments`, comments[i.id]]])),
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const base = { ...mock.options, writerKey: 'synthetic', estopFile: join(dir, 'estop'), retryCapUndo: true };
  const dry = await sweepOnce(base);
  assert.deepEqual(dry.retryCapUndo.candidates.map((c) => [c.issueId, c.restoreTo]).sort(), [['U1', 'in_progress'], ['U2', 'todo'], ['U4', 'in_progress']]);
  assert.deepEqual(mock.writes(), []);
  const applied = await sweepOnce({ ...base, retryCapUndoApply: true });
  assert.deepEqual(applied.retryCapUndo.restored.map((r) => [r.issueId, r.restoredTo]).sort(), [['U1', 'in_progress'], ['U2', 'todo']]);
  assert.ok(applied.retryCapUndo.held.some((h) => h.issueId === 'U4' && h.reason === 'execution_locked'));
  assert.ok(applied.retryCapUndo.held.some((h) => h.issueId === 'U5' && h.reason === 'already_undone'));
  const patches = mock.writes().filter(([m]) => m === 'PATCH');
  assert.deepEqual(patches.map(([, u, b]) => [u, b.status]).sort(), [['/api/issues/U1', 'in_progress'], ['/api/issues/U2', 'todo']]);
  for (const [, , b] of patches) assert.match(b.comment, /^\[retry-cap I87 undo\]/);
});

test('retry cap undo: parseSweeperArgs keeps --apply from enabling normal writes', async () => {
  const { parseSweeperArgs } = await import('./paperclip-sweeper.mjs');
  const dry = parseSweeperArgs(['node', 's', '--retry-cap-undo']);
  assert.equal(dry.retryCapUndo, true);
  assert.equal(dry.retryCapUndoApply, false);
  const live = parseSweeperArgs(['node', 's', '--retry-cap-undo', '--apply']);
  assert.equal(live.retryCapUndoApply, true);
  assert.equal(live.applyProvenClose, false);
  assert.equal(live.closeOnly, false);
  const preview = parseSweeperArgs(['node', 's', '--retry-cap-undo', '--apply', '--dry-run']);
  assert.equal(preview.retryCapUndoApply, false);
});

test('retry cap: deleted notices and a deleted marker are ignored', async (t) => {
  const deleted = [rcNotice(1, '2026-12-12T03:00:00Z'), rcNotice(2, '2026-12-12T03:30:00Z'), { ...rcNotice(3, '2026-12-12T04:00:00Z'), deletedAt: '2026-12-12T04:05:00Z' }];
  const m = await retryCapSweep(t, { comments: deleted });
  assert.deepEqual((await sweepOnce(m.options)).retryCapped, []);
  assert.deepEqual(m.capWrites(), []);
  const m2 = await retryCapSweep(t, { comments: [...rcRecent, { id: 'c1', authorType: 'user', body: '[retry-cap I87] old', deletedAt: '2026-12-12T04:20:00Z', createdAt: '2026-12-12T04:10:00Z' }] });
  const m2Report = await sweepOnce(m2.options);
  assert.deepEqual(m2Report.retryCapped, []);
  assert.deepEqual(m2Report.retryCap.requeued.map((r) => r.issueId), ['R1']);
});

test('retry cap: an issue with an execution lock or checkout run is held, not blocked', async (t) => {
  const m = await retryCapSweep(t, { issue: { ...rcIssue, checkoutRunId: 'run-1' } });
  const report = await sweepOnce({ ...m.options, staleLockRelease: false });
  assert.deepEqual(report.retryCapped, []);
  assert.deepEqual(report.retryCap.held, [{ issueId: 'R1', reason: 'execution_locked' }]);
  assert.deepEqual(m.capWrites(), []);
});

test('retry cap: a missing writer key is reported once per sweep, not per issue', async (t) => {
  const issues = ['R1', 'R2', 'R3'].map((id) => ({ ...rcIssue, id, identifier: `JOSA-${id}` }));
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': issues,
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    ...Object.fromEntries(issues.flatMap((i) => [[`/api/issues/${i.id}`, i], [`/api/issues/${i.id}/runs`, []], [`/api/issues/${i.id}/comments`, rcRecent]])),
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = await sweepOnce({ ...mock.options, retryCap: 'apply', writerKey: undefined, estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }) });
  assert.equal(report.retryCap.failures.filter((f) => f.reason === 'writer credential required').length, 1);
});

test('retry cap: an issue reassigned since the listing is held', async (t) => {
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': [rcIssue],
    '/api/companies/company/agents': [{ id: 'a1', name: 'antigravity', status: 'running' }, { id: 'a2', name: 'other', status: 'idle' }],
    '/api/companies/company/heartbeat-runs': [],
    '/api/issues/R1': { ...rcIssue, assigneeAgentId: 'a2' },
    '/api/issues/R1/runs': [],
    '/api/issues/R1/comments': rcRecent,
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = await sweepOnce({ ...mock.options, retryCap: 'apply', writerKey: 'synthetic', estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }) });
  assert.deepEqual(report.retryCapped, []);
  assert.ok(report.retryCap.held.some((h) => h.reason === 'issue_changed'));
  assert.deepEqual(mock.writes().filter(([m]) => m === 'PATCH'), []);
});

test('lounge: an old weekly task that is clinical is left for Josh, a plain one is cancelled', async (t) => {
  for (const [kvLabels, cancelled] of [[{}, 1], [{ lane: 'clinical' }, 0]]) {
    const old = { id: 'lo-old', identifier: 'JOSA-1', title: 'Agent lounge 2026-W01', description: '<!-- agent-lounge -->\nold', status: 'todo', kvLabels,
      createdByUserId: 'board', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', projectId: 'proj-ops', project: { name: 'Agent operations' } };
    const mock = await mockSweep(t, { '/api/companies/company/issues': () => [old], '/api/issues/lo-old': () => old, '/api/issues/lo-old/activity': [] });
    const report = await sweepOnce({ ...mock.options, allowAgentTaskOps: false, writerKey: 'synthetic', agentLounge: 'on', agentOpsProjectId: 'proj-ops',
      automationCheck: false, taskHygieneCheck: false, staleLockRelease: 'off', notify: async () => ({ sent: true }) });
    assert.equal(mock.writes().filter(([m, , body]) => m === 'PATCH' && body.status === 'cancelled').length, cancelled);
    assert.deepEqual(report.lounge.failures, cancelled ? [] : [{ issueId: 'lo-old', reason: 'owner_closes_only' }]);
  }
});

test('lounge: ESTOP active blocks lounge create and cancel writes; without ESTOP they proceed', async (t) => {
  const old = { id: 'lo-old', identifier: 'JOSA-1', title: 'Agent lounge 2026-W01', description: '<!-- agent-lounge -->\nold', status: 'todo', projectId: 'proj-ops',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z' };
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': () => [old],
    '/api/issues/lo-old': () => ({ ...old, status: 'cancelled' }),
  });
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-lounge-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const estopFile = join(dir, 'estop');
  const options = { ...mock.options, writerKey: 'synthetic', estopFile, agentLounge: 'on', agentOpsProjectId: 'proj-ops',
    automationCheck: false, taskHygieneCheck: false, staleLockRelease: 'off', notify: async () => ({ sent: true }) };
  const loungeWrites = () => mock.writes().filter(([, url]) => /issues/.test(url));
  writeFileSync(estopFile, 'ESTOP');
  await sweepOnce(options);
  assert.deepEqual(loungeWrites(), []);
  rmSync(estopFile);
  await sweepOnce(options);
  assert.ok(loungeWrites().some(([m, u]) => m === 'POST' && u === '/api/companies/company/issues'));
});

test('classifyStaleIssue never escalates the weekly lounge task', () => {
  const now = at('06:00:00');
  const lounge = { id: 'l', title: 'Agent lounge 2026-W51', status: 'todo', projectId: 'p', assigneeAgentId: null, assigneeUserId: null,
    createdAt: new Date(now - 72 * 3600_000).toISOString(), updatedAt: new Date(now - 72 * 3600_000).toISOString() };
  assert.deepEqual(classifyStaleIssue(lounge, new Map(), now), { action: null });
  assert.notDeepEqual(classifyStaleIssue({ ...lounge, title: 'Real work' }, new Map(), now), { action: null });
});

test('lounge: report.lounge absent when switch is off; no create when open-issue listing is paginated', async (t) => {
  const off = await mockSweep(t, { '/api/companies/company/issues': () => [] });
  const offReport = await sweepOnce({ ...off.options, writerKey: 'synthetic', agentOpsProjectId: 'proj-ops', automationCheck: false, taskHygieneCheck: false, staleLockRelease: 'off', notify: async () => ({ sent: true }) });
  assert.equal(Object.hasOwn(offReport, 'lounge'), false);
  const paged = await mockSweep(t, { '/api/companies/company/issues': () => ({ issues: [], nextCursor: 'abc' }) });
  const report = await sweepOnce({ ...paged.options, writerKey: 'synthetic', agentLounge: 'on', agentOpsProjectId: 'proj-ops', automationCheck: false, taskHygieneCheck: false, staleLockRelease: 'off', notify: async () => ({ sent: true }) });
  assert.equal(report.lounge.skipped, 'issue_list_incomplete');
  assert.deepEqual(paged.writes().filter(([m, u]) => m === 'POST' && /issues$/.test(u)), []);
});

test('hand-off note: require refuses an auto-note reassignment; flag proceeds and flags', async (t) => {
  const now = at('06:00:00');
  const stuck = { id: 'stuck-1', identifier: 'JOSA-1', title: 'x', status: 'in_progress', projectId: 'proj-ops',
    assigneeAgentId: 'ag-claude', assigneeUserId: null,
    createdAt: new Date(now - 5 * 3600_000).toISOString(), updatedAt: new Date(now - 3 * 3600_000).toISOString() };
  const req = await reassignSweep(t, { issues: [stuck] });
  const held = await sweepOnce({ ...req.options, nowMs: now, stuckReassignApply: true, handoffNote: 'require' });
  assert.equal(held.stuckReassign.reassigned.length, 0);
  assert.equal(held.stuckReassign.held[0].reason, 'handoff_note_required');
  assert.equal(req.current['stuck-1'].assigneeAgentId, 'ag-claude');
  assert.ok(!req.writes().some(([m]) => m === 'PATCH'));
  const flag = await reassignSweep(t, { issues: [stuck] });
  const done = await sweepOnce({ ...flag.options, nowMs: now, stuckReassignApply: true, handoffNote: 'flag' });
  assert.equal(done.stuckReassign.reassigned.length, 1);
  assert.match(flag.commentsPosted[0].body, /Hand-off note flagged: auto_generated/);
});

// ---- Sweeper autonomy (F91 self-assign, F111 self-check after repair, F106 night shift): all off by default ----
const SA_AGENTS_LIVE = [
  { id: 'ag-codex', name: 'codex', role: 'engineer', status: 'idle' },
  { id: 'ag-claude', name: 'claude-cli', role: 'engineer', status: 'paused' },
  { id: 'ag-hlocal', name: 'hermes-local', role: 'devops', status: 'idle' },
];
const saTask = (n, extra = {}) => ({ id: `sa-${n}`, identifier: `JOSA-9${n}`, title: `Task ${n}`, status: 'todo', projectId: 'proj-ops',
  labels: ['skill:node-tests'], assigneeAgentId: null, assigneeUserId: null, createdAt: '2026-12-12T05:00:00Z', updatedAt: '2026-12-12T05:30:00Z', ...extra });

test('autonomy switches unset: no new report keys, no extra writes or reads', async (t) => {
  const mock = await reassignSweep(t, { issues: [saTask(1)], agents: SA_AGENTS_LIVE });
  const report = await sweepOnce({ ...mock.options, nowMs: at('06:00:00'), pcHealth: null });
  for (const key of ['selfAssign', 'repairSelfcheck', 'nightShift']) assert.equal(Object.hasOwn(report, key), false, key);
  assert.deepEqual(mock.writes(), []);
  assert.equal(mock.current['sa-1'].assigneeAgentId, null);
});

test('F91: PAPERCLIP_SELF_ASSIGN=on assigns a skill-matched task to an idle agent, with the F105 reason line, and skips excluded tasks', async (t) => {
  const tasks = [saTask(1), saTask(2, { labels: ['skill:node-tests', 'hold'] }), saTask(3, { projectId: null }), saTask(4, { labels: ['skill:node-tests', 'clinical'] })];
  const mock = await reassignSweep(t, { issues: tasks, agents: SA_AGENTS_LIVE });
  const report = await sweepOnce({ ...mock.options, nowMs: at('06:00:00'), pcHealth: null, selfAssign: 'on' });
  assert.equal(report.selfAssign.assigned.length, 1);
  assert.equal(mock.current['sa-1'].assigneeAgentId, 'ag-codex');
  for (const id of ['sa-2', 'sa-3', 'sa-4']) assert.equal(mock.current[id].assigneeAgentId, null, id);
  assert.deepEqual(report.selfAssign.skipped.map((s) => s.reason).sort(), ['clinical_lane', 'held', 'no_project']);
  assert.match(mock.commentsPosted[0].body, /^Self-assigned \(sweeper\): self-assign chose codex: has node-tests$/);
  assert.deepEqual(mock.writes().map(([m, u]) => `${m} ${u}`), ['PATCH /api/issues/sa-1', 'POST /api/issues/sa-1/comments']);
});

test('at the spend cap self-assign leaves unowned paid work alone', async (t) => {
  const mock = await reassignSweep(t, { issues: [saTask(1, { kvLabels: { paid: 'true' } }), saTask(2)], agents: SA_AGENTS_LIVE });
  const nowMs = at('06:00:00');
  const state = { escalations: {}, rewakes: {}, paidPause: { checkedAt: nowMs, month: new Date(nowMs).toISOString().slice(0, 7), total: 9999, alerted: null } };
  const report = await sweepOnce({ ...mock.options, nowMs, pcHealth: null, selfAssign: 'on', paidPause: 'on', state });
  assert.equal(report.paidPause.atCap, true);
  assert.equal(mock.current['sa-1'].assigneeAgentId, null);
  assert.equal(mock.current['sa-2'].assigneeAgentId, 'ag-codex');
});

test('F91: dry run plans but writes nothing; busy agent and max-per-sweep are respected', async (t) => {
  const mock = await reassignSweep(t, { issues: [saTask(1), saTask(2)], agents: SA_AGENTS_LIVE,
    runs: [{ id: 'r1', issueId: 'other', agentId: 'ag-codex', status: 'running' }] });
  const dry = await sweepOnce({ ...mock.options, nowMs: at('06:00:00'), pcHealth: null, selfAssign: 'on', dryRun: true });
  assert.equal(dry.selfAssign.planned.length, 0); // codex has an active run, claude-cli is paused: nobody idle
  assert.deepEqual(mock.writes(), []);
  const free = await reassignSweep(t, { issues: [saTask(1), saTask(2)], agents: SA_AGENTS_LIVE });
  const dry2 = await sweepOnce({ ...free.options, nowMs: at('06:00:00'), pcHealth: null, selfAssign: 'on', dryRun: true });
  assert.equal(dry2.selfAssign.planned.length, 1);
  assert.deepEqual(free.writes(), []);
});

test('F106: PAPERCLIP_NIGHT_SHIFT=on keeps heavy tasks queued by day and starts them in the Perth night window', async (t) => {
  const heavy = saTask(1, { labels: ['skill:node-tests', 'heavy'] });
  const mock = await reassignSweep(t, { issues: [heavy], agents: SA_AGENTS_LIVE });
  const day = await sweepOnce({ ...mock.options, nowMs: at('06:00:00'), pcHealth: null, selfAssign: 'on', nightShift: 'on' });
  assert.equal(day.nightShift.enabled, true);
  assert.deepEqual(day.nightShift.selfAssignHeld, ['JOSA-91']);
  assert.equal(mock.current['sa-1'].assigneeAgentId, null);
  assert.equal(mock.current['sa-1'].status, 'todo'); // queued, not failed
  const night = await sweepOnce({ ...mock.options, nowMs: at('15:00:00'), pcHealth: null, selfAssign: 'on', nightShift: 'on' }); // 23:00 Perth
  assert.equal(night.selfAssign.assigned.length, 1);
  assert.equal(mock.current['sa-1'].assigneeAgentId, 'ag-codex');
});

test('F111: a repair with no follow-through is marked unproven and escalated once; a proven repair is not', async (t) => {
  const now = at('06:00:00');
  const stuck = { id: 'stuck-1', identifier: 'JOSA-10540', title: 'x', status: 'in_progress', projectId: 'proj-ops', assigneeAgentId: 'ag-claude',
    assigneeUserId: null, createdAt: new Date(now - 5 * 3600_000).toISOString(), updatedAt: new Date(now - 3 * 3600_000).toISOString() };
  const agents = [...LIVE_AGENTS];
  const mock = await reassignSweep(t, { issues: [stuck], agents });
  const opts = { ...mock.options, pcHealth: null, stuckReassignApply: true, repairSelfcheck: 'on' };
  const first = await sweepOnce({ ...opts, nowMs: now });
  assert.equal(first.stuckReassign.reassigned.length, 1);
  assert.deepEqual(first.repairSelfcheck.recorded, ['JOSA-10540:reassign']);
  assert.deepEqual(first.repairSelfcheck.checked, []);
  const writesAfterRepair = mock.writes().length;
  // Next sweep inside the grace: pending, no writes.
  const early = await sweepOnce({ ...opts, nowMs: now + 5 * 60_000 });
  assert.deepEqual(early.repairSelfcheck.checked, []);
  assert.equal(mock.writes().length, writesAfterRepair);
  // After the grace with no run, no lease and no progress: unproven, comment + needs=josh flag, once.
  const later = await sweepOnce({ ...opts, nowMs: now + 45 * 60_000 });
  assert.deepEqual(later.repairSelfcheck.checked.map((c) => [c.kind, c.outcome]), [['reassign', 'unproven']]);
  assert.deepEqual(later.repairSelfcheck.escalated, ['JOSA-10540']);
  assert.equal(mock.current['stuck-1'].kvLabels?.needs, 'josh');
  assert.match(mock.commentsPosted.at(-1).body, /unproven/);
  const commentsAfter = mock.commentsPosted.length;
  const again = await sweepOnce({ ...opts, nowMs: now + 90 * 60_000 });
  assert.deepEqual(again.repairSelfcheck.checked, []);
  assert.equal(mock.commentsPosted.length, commentsAfter);
});

test('F111: a failed needs=josh flag keeps the escalation and does not repeat the comment; a later sweep completes it', async (t) => {
  const now = at('06:00:00');
  const stuck = { id: 'stuck-1', identifier: 'JOSA-10540', title: 'x', status: 'in_progress', projectId: 'proj-ops', assigneeAgentId: 'ag-claude',
    assigneeUserId: null, createdAt: new Date(now - 5 * 3600_000).toISOString(), updatedAt: new Date(now - 3 * 3600_000).toISOString() };
  let failFlag = false;
  const mock = await reassignSweep(t, { issues: [stuck], agents: [...LIVE_AGENTS],
    patchFn: (id, body, current) => { if (failFlag && body.kvLabels) return { statusCode: 500 }; current[id] = { ...current[id], ...body }; return current[id]; } });
  const opts = { ...mock.options, pcHealth: null, stuckReassignApply: true, repairSelfcheck: 'on' };
  await sweepOnce({ ...opts, nowMs: now });
  failFlag = true;
  const failed = await sweepOnce({ ...opts, nowMs: now + 45 * 60_000 });
  assert.deepEqual(failed.repairSelfcheck.escalated, []);
  assert.ok(failed.repairSelfcheck.failures.some((f) => /flag HTTP 500/.test(f.reason)));
  const unproven = () => mock.commentsPosted.filter((c) => /unproven/.test(c.body)).length;
  assert.equal(unproven(), 1);
  failFlag = false;
  const retry = await sweepOnce({ ...opts, nowMs: now + 60 * 60_000 });
  assert.deepEqual(retry.repairSelfcheck.escalated, ['JOSA-10540']);
  assert.equal(mock.current['stuck-1'].kvLabels?.needs, 'josh');
  assert.equal(unproven(), 1); // the comment was not duplicated
  const done = await sweepOnce({ ...opts, nowMs: now + 90 * 60_000 });
  assert.deepEqual(done.repairSelfcheck.checked, []);
});

test('F111: a repair followed by a started run is proven and not escalated', async (t) => {
  const now = at('06:00:00');
  const stuck = { id: 'stuck-1', identifier: 'JOSA-10540', title: 'x', status: 'in_progress', projectId: 'proj-ops', assigneeAgentId: 'ag-claude',
    assigneeUserId: null, createdAt: new Date(now - 5 * 3600_000).toISOString(), updatedAt: new Date(now - 3 * 3600_000).toISOString() };
  const runs = [];
  const mock = await reassignSweep(t, { issues: [stuck], agents: [...LIVE_AGENTS], runs });
  const opts = { ...mock.options, pcHealth: null, stuckReassignApply: true, repairSelfcheck: 'on' };
  await sweepOnce({ ...opts, nowMs: now });
  runs.push({ id: 'run-new', issueId: 'stuck-1', agentId: 'ag-codex', status: 'running', startedAt: new Date(now + 2 * 60_000).toISOString(), createdAt: new Date(now + 2 * 60_000).toISOString() });
  const later = await sweepOnce({ ...opts, nowMs: now + 45 * 60_000 });
  assert.deepEqual(later.repairSelfcheck.checked.map((c) => [c.outcome, c.evidence]), [['proven', 'run_started']]);
  assert.deepEqual(later.repairSelfcheck.escalated, []);
  assert.equal(mock.current['stuck-1'].kvLabels?.needs, undefined);
});

test('F111: a repair followed by a run that already failed is proven and not escalated', async (t) => {
  const now = at('06:00:00');
  const stuck = { id: 'stuck-1', identifier: 'JOSA-10540', title: 'x', status: 'in_progress', projectId: 'proj-ops', assigneeAgentId: 'ag-claude',
    assigneeUserId: null, createdAt: new Date(now - 5 * 3600_000).toISOString(), updatedAt: new Date(now - 3 * 3600_000).toISOString() };
  const runs = [];
  const mock = await reassignSweep(t, { issues: [stuck], agents: [...LIVE_AGENTS], runs });
  const opts = { ...mock.options, pcHealth: null, stuckReassignApply: true, repairSelfcheck: 'on' };
  await sweepOnce({ ...opts, nowMs: now });
  runs.push({ id: 'run-new', issueId: 'stuck-1', agentId: 'ag-codex', status: 'failed', startedAt: new Date(now + 2 * 60_000).toISOString(), createdAt: new Date(now + 2 * 60_000).toISOString() });
  const later = await sweepOnce({ ...opts, nowMs: now + 45 * 60_000 });
  assert.deepEqual(later.repairSelfcheck.checked.map((c) => [c.outcome, c.evidence]), [['proven', 'run_started']]);
  assert.deepEqual(later.repairSelfcheck.escalated, []);
  assert.equal(mock.current['stuck-1'].kvLabels?.needs, undefined);
});

// Close requests: a board user (or a listed agent) asks the sweeper to close a task the connector cannot.
const crIssue = { id: 'C1', identifier: 'JOSA-C1', title: 'Synthetic', status: 'in_progress', assigneeAgentId: 'a1', assigneeUserId: null,
  createdAt: '2026-12-12T03:00:00Z', updatedAt: '2026-12-12T05:00:00Z' };
const crNote = (body, extra = {}) => ({ id: 'cr1', authorUserId: 'u1', authorAgentId: null, body, createdAt: '2026-12-12T05:10:00Z', ...extra });

const PROOF = '[PROOF] command=synthetic-check exit_code=0';

async function closeSweep(t, { issue = crIssue, comments = [crNote('CLOSE-REQUEST: cancelled\nduplicate of another task')], patch, runs = [], cancel, activity = [] } = {}) {
  let current = { ...issue };
  const routes = {
    '/api/companies/company/issues': [issue],
    '/api/companies/company/agents': [{ id: 'a1', name: 'hermes-cloud', status: 'running' }],
    '/api/companies/company/heartbeat-runs': [],
    '/api/issues/C1': (req, body) => {
      if (req.method === 'PATCH') {
        const r = patch ? patch(body) : null;
        if (r) return r;
        current = { ...current, status: body.status };
        return current;
      }
      return current;
    },
    '/api/issues/C1/comments': (req) => req.method === 'POST' ? { id: 'c9' } : comments,
    '/api/issues/C1/runs': runs,
    '/api/issues/C1/activity': activity,
    '/api/heartbeat-runs/run-c1/cancel': cancel ?? (() => ({ id: 'run-c1', status: 'cancelled' })),
  };
  const mock = await mockSweep(t, routes);
  const dir = mkdtempSync(join(tmpdir(), 'paperclip-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mock.options = { ...mock.options, writerKey: 'synthetic', estopFile: join(dir, 'estop'), notify: async () => ({ sent: true }),
    queuedHoldRelease: 'off', retryCap: 'off', automationCheck: false };
  mock.dir = dir;
  mock.crWrites = () => mock.writes().filter(([, url]) => url.startsWith('/api/issues/C1') || url.includes('run-c1'));
  return mock;
}

test('close request: parses only allowed authors, first line, and a later keep withdraws', () => {
  assert.deepEqual(latestCloseRequest([crNote('CLOSE-REQUEST: done - PR merged')]), { status: 'done', commentId: 'cr1', createdAt: '2026-12-12T05:10:00Z' });
  assert.equal(latestCloseRequest([crNote('see below\nCLOSE-REQUEST: done')]), null);
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: done', { authorUserId: null, authorAgentId: 'a2' })]), null);
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: done', { authorUserId: null, authorAgentId: 'a2' })], new Set(['a2'])).status, 'done');
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: done'), crNote('CLOSE-REQUEST: keep', { id: 'cr2', createdAt: '2026-12-12T05:11:00Z' })]), null);
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: done', { deletedAt: '2026-12-12T05:12:00Z' })]), null);
  assert.equal(latestCloseRequest([crNote('Cancelling this: CLOSE-REQUEST: done')]), null);
});

test('close request: an agent cannot close a clinical task or one that waits on Josh, nor can a request from a shared board login', async (t) => {
  for (const mark of [{ labels: [{ name: 'Clinical' }] }, { kvLabels: { needs: 'josh' } }, { kvLabels: { owner_only: 'true' } },
    { projectId: 'p', project: { name: 'My private tasks' } }, { title: 'Check quetiapine doses' }]) {
    const issue = { ...crIssue, ...mark };
    const byAgent = await closeSweep(t, { issue, comments: [crNote('CLOSE-REQUEST: done', { authorUserId: null, authorAgentId: 'a2' })] });
    const held = await sweepOnce({ ...byAgent.options, allowAgentTaskOps: false, closeRequestAgentIds: 'a2' });
    assert.deepEqual(held.closeRequests.held, [{ issueId: 'C1', reason: 'owner_closes_only' }]);
    assert.deepEqual(byAgent.crWrites(), []);
    for (const word of ['done', 'cancelled']) {
      const byBoard = await closeSweep(t, { issue, comments: [crNote(`CLOSE-REQUEST: ${word}\n${PROOF}`)] });
      assert.deepEqual((await sweepOnce({ ...byBoard.options, allowAgentTaskOps: false })).closeRequests.held, [{ issueId: 'C1', reason: 'owner_closes_only' }]);
      assert.deepEqual(byBoard.crWrites(), []);
    }
  }
  const unread = await closeSweep(t, { issue: { ...crIssue, projectId: 'p', project: null }, comments: [crNote('CLOSE-REQUEST: done', { authorUserId: null, authorAgentId: 'a2' })] });
  assert.deepEqual((await sweepOnce({ ...unread.options, allowAgentTaskOps: false, closeRequestAgentIds: 'a2' })).closeRequests.held, [{ issueId: 'C1', reason: 'project_unavailable' }]);
  const taken = await closeSweep(t, { comments: [crNote('CLOSE-REQUEST: done', { authorUserId: null, authorAgentId: 'a2' })],
    activity: [{ action: 'issue.updated', actorType: 'agent', createdAt: '2026-12-12T04:00:00Z',
      details: { changes: { assigneeUserId: { from: 'josh', to: null }, assigneeAgentId: { from: null, to: 'a1' } } } }] });
  assert.deepEqual((await sweepOnce({ ...taken.options, allowAgentTaskOps: false, closeRequestAgentIds: 'a2' })).closeRequests.held, [{ issueId: 'C1', reason: 'owner_closes_only' }]);
  const plain = await closeSweep(t, { comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })] });
  assert.equal((await sweepOnce({ ...plain.options, closeRequestAgentIds: 'a2' })).closeRequests.closed.length, 1);
});

test('close request: done needs a real proof line on the task, not the one the sweeper writes', async (t) => {
  const held = [{ issueId: 'C1', reason: 'proof_missing' }];
  const old = '2026-12-12T04:00:00Z';
  const closeNote = { ...crNote(`Closed as done by the sweeper on a close request (comment x, y).\n\n${PROOF}`), id: 'c0', createdAt: old };
  for (const comments of [
    [crNote('CLOSE-REQUEST: done')],
    [crNote('CLOSE-REQUEST: done\n[PROOF] looks fine')],
    [closeNote, crNote('CLOSE-REQUEST: done')],
    [{ ...crNote(PROOF), id: 'p0', createdAt: '2026-12-12T03:00:00Z' }, closeNote, crNote('CLOSE-REQUEST: done')],
    [{ ...crNote(PROOF), id: 'p1', deletedAt: old }, crNote('CLOSE-REQUEST: done')],
    [crNote(`CLOSE-REQUEST: done\nI could not give a ${PROOF} line`)],
    // Notes the automation writes itself are not proof, and an automatic close makes older proof stale.
    [{ ...crNote(noProofComment({ id: 'C1', identifier: 'JOSA-1' })), id: 'n1', createdAt: old }, crNote('CLOSE-REQUEST: done')],
    [{ ...crNote(PROOF), id: 'p3', createdAt: '2026-12-12T03:00:00Z' },
      { ...crNote(`Closed by the sweeper: the agent recovered.\n${PROOF}`), id: 'n2', createdAt: old }, crNote('CLOSE-REQUEST: done')],
    [{ ...crNote(`Closed by the automation checker: fresh again.\n${PROOF}`), id: 'n3', createdAt: old }, crNote('CLOSE-REQUEST: done')],
    [{ ...crNote(`Review verdict recorded: APPROVE.\n${PROOF}`), id: 'n4', createdAt: old }, crNote('CLOSE-REQUEST: done')],
  ]) {
    const m = await closeSweep(t, { comments });
    // Legacy mode (allowAgentTaskOps off) still holds a proof-free done request.
    assert.deepEqual((await sweepOnce({ ...m.options, allowAgentTaskOps: false })).closeRequests.held, held);
    assert.deepEqual(m.crWrites(), []);
  }
  for (const comments of [[crNote(`CLOSE-REQUEST: done\n${PROOF}`)], [{ ...crNote(PROOF), id: 'p2', authorUserId: null, authorAgentId: 'a1' }, crNote('CLOSE-REQUEST: done')]]) {
    const m = await closeSweep(t, { comments });
    assert.equal((await sweepOnce(m.options)).closeRequests.closed.length, 1);
  }
});

test('close request: sets the requested status with a note and verifies it saved', async (t) => {
  const m = await closeSweep(t);
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.closeRequests.closed, [{ issueId: 'C1', status: 'cancelled', cancelledRuns: [] }]);
  const w = m.crWrites();
  assert.deepEqual(w.map(([method, url]) => `${method} ${url}`), ['PATCH /api/issues/C1']);
  assert.equal(w[0][2].status, 'cancelled');
  assert.match(w[0][2].comment, /close request/);
  assert.doesNotMatch(w[0][2].comment, /^\s*CLOSE-REQUEST:/i);
  assert.equal(w[0][2].comment.includes('[PROOF]'), false);
});

test('close request: board-authored done appends valid single-line [PROOF] while cancelled and agent-authored stay unchanged', async (t) => {
  const boardDone = await closeSweep(t, { comments: [crNote(`CLOSE-REQUEST: done - PR merged\n${PROOF}`)] });
  const rDone = await sweepOnce(boardDone.options);
  assert.deepEqual(rDone.closeRequests.closed, [{ issueId: 'C1', status: 'done', cancelledRuns: [] }]);
  const donePatch = boardDone.crWrites();
  assert.deepEqual(donePatch.map(([method, url]) => `${method} ${url}`), ['PATCH /api/issues/C1']);
  const doneComment = donePatch[0][2].comment;
  assert.equal(donePatch[0][2].status, 'done');
  assert.match(doneComment, CLOSE_REQUEST_DONE_NOTE);
  assert.doesNotMatch(doneComment, /^\s*CLOSE-REQUEST:/i);
  assert.deepEqual(textHasValidProof(doneComment), { valid: true, forgedWebhookProof: false });
  const proofLines = doneComment.split(/\r?\n/).filter((line) => line.startsWith('[PROOF]'));
  assert.deepEqual(proofLines, [
    `[PROOF] command=paperclip-sweeper-close-request comment=cr1 verified_at=${new Date(boardDone.options.nowMs).toISOString()}`,
  ]);

  const weirdId = await closeSweep(t, { comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { id: 'cr 1\nnext' })] });
  await sweepOnce(weirdId.options);
  const weirdComment = weirdId.crWrites()[0][2].comment;
  assert.deepEqual(textHasValidProof(weirdComment), { valid: true, forgedWebhookProof: false });
  assert.deepEqual(weirdComment.split(/\r?\n/).filter((line) => line.startsWith('[PROOF]')), [
    `[PROOF] command=paperclip-sweeper-close-request comment=cr_1_next verified_at=${new Date(weirdId.options.nowMs).toISOString()}`,
  ]);

  const nullId = await closeSweep(t, { comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { id: null })] });
  await sweepOnce(nullId.options);
  const nullComment = nullId.crWrites()[0][2].comment;
  assert.deepEqual(textHasValidProof(nullComment), { valid: true, forgedWebhookProof: false });
  assert.deepEqual(nullComment.split(/\r?\n/).filter((line) => line.startsWith('[PROOF]')), [
    `[PROOF] command=paperclip-sweeper-close-request comment=unknown verified_at=${new Date(nullId.options.nowMs).toISOString()}`,
  ]);

  const agentDone = await closeSweep(t, { comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })] });
  const rAgent = await sweepOnce({ ...agentDone.options, closeRequestAgentIds: 'a2' });
  assert.deepEqual(rAgent.closeRequests.closed, [{ issueId: 'C1', status: 'done', cancelledRuns: [] }]);
  assert.equal(agentDone.crWrites()[0][2].comment.includes('[PROOF]'), false);
});

test('close request: on 409 cancels live runs once and retries the status once', async (t) => {
  let tries = 0;
  const m = await closeSweep(t, {
    patch: () => (++tries === 1 ? { statusCode: 409, error: 'MCP_ACTIVE_EXECUTION' } : null),
    runs: [{ runId: 'run-c1', status: 'running', startedAt: '2026-12-12T05:00:00Z' }, { runId: 'run-old', status: 'succeeded' }],
  });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.closeRequests.closed, [{ issueId: 'C1', status: 'cancelled', cancelledRuns: ['run-c1'] }]);
  assert.deepEqual(m.crWrites().map(([method, url]) => `${method} ${url}`),
    ['PATCH /api/issues/C1', 'POST /api/heartbeat-runs/run-c1/cancel', 'PATCH /api/issues/C1']);
});

test('close request: off switch, dry run, ESTOP, missing key and tracking-only make no writes', async (t) => {
  const off = await closeSweep(t);
  const r1 = await sweepOnce({ ...off.options, closeRequest: 'off' });
  assert.equal(r1.closeRequests.enabled, false);
  assert.deepEqual(off.crWrites(), []);

  const dry = await closeSweep(t);
  const r2 = await sweepOnce({ ...dry.options, dryRun: true });
  assert.deepEqual(r2.closeRequests.held, [{ issueId: 'C1', reason: 'dry_run' }]);
  assert.deepEqual(dry.crWrites(), []);

  const stop = await closeSweep(t);
  writeFileSync(join(stop.dir, 'estop'), JSON.stringify({ active: true }));
  const r3 = await sweepOnce(stop.options);
  assert.deepEqual(r3.closeRequests.closed, []);
  assert.deepEqual(stop.crWrites().filter(([method]) => method === 'PATCH'), []);

  const nokey = await closeSweep(t);
  const r4 = await sweepOnce({ ...nokey.options, writerKey: undefined });
  assert.deepEqual(r4.closeRequests.failures, [{ issueId: 'C1', reason: 'writer credential required' }]);

  const track = await closeSweep(t, { issue: { ...crIssue, kvLabels: { 'tracking-only': 'true' } } });
  const r5 = await sweepOnce(track.options);
  assert.deepEqual(r5.closeRequests.held, [{ issueId: 'C1', reason: 'tracking_only' }]);
  assert.deepEqual(track.crWrites().filter(([method]) => method === 'PATCH'), []);
});

test('close request: an agent comment does not count unless that agent is listed; old issues are not read', async (t) => {
  const agentNote = [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })];
  const plain = await closeSweep(t, { comments: agentNote });
  const r1 = await sweepOnce(plain.options);
  assert.deepEqual(r1.closeRequests.requested, []);
  const listed = await closeSweep(t, { comments: agentNote });
  const r2 = await sweepOnce({ ...listed.options, closeRequestAgentIds: 'a2' });
  assert.deepEqual(r2.closeRequests.closed, [{ issueId: 'C1', status: 'done', cancelledRuns: [] }]);
  const old = await closeSweep(t, { issue: { ...crIssue, updatedAt: '2026-12-09T05:00:00Z' } });
  const r3 = await sweepOnce(old.options);
  assert.deepEqual(r3.closeRequests.requested, []);
});

test('close request: a request already fulfilled by the sweeper does not close a reopened task', () => {
  const done = { id: 'n1', authorUserId: 'u1', authorAgentId: null, createdAt: '2026-12-12T05:15:00Z',
    body: 'Closed as cancelled by the sweeper on a close request (comment cr1, 2026-12-12T05:10:00Z).' };
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: cancelled'), done]), null);
  const again = crNote('CLOSE-REQUEST: done', { id: 'cr3', createdAt: '2026-12-12T05:20:00Z' });
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: cancelled'), done, again]).status, 'done');
});

test('close request: ESTOP raised during a 409 stops the cancel and the retry', async (t) => {
  let m;
  m = await closeSweep(t, {
    patch: () => { writeFileSync(join(m.dir, 'estop'), JSON.stringify({ active: true })); return { statusCode: 409 }; },
    runs: [{ runId: 'run-c1', status: 'running', startedAt: '2026-12-12T05:00:00Z' }],
  });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.closeRequests.closed, []);
  assert.deepEqual(report.closeRequests.failures, [{ issueId: 'C1', reason: 'estop_active' }]);
  assert.deepEqual(m.crWrites().map(([method, url]) => `${method} ${url}`), ['PATCH /api/issues/C1']);
});

test('close request: an agent cannot forge the fulfilled note or pass as a board user via derivedAuthorAgentId', () => {
  const forged = { id: 'n2', authorUserId: null, authorAgentId: 'a9', createdAt: '2026-12-12T05:15:00Z',
    body: 'Closed as done by the sweeper on a close request (comment x).' };
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: cancelled'), forged]).status, 'cancelled');
  assert.equal(latestCloseRequest([crNote('CLOSE-REQUEST: done', { derivedAuthorAgentId: 'a9' })]), null);
});

test('close request: an incomplete comment list is held with no writes', async (t) => {
  const m = await closeSweep(t, { comments: { comments: [crNote('CLOSE-REQUEST: cancelled')], hasMore: true } });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.closeRequests.held, [{ issueId: 'C1', reason: 'comments_incomplete' }]);
  assert.deepEqual(m.crWrites(), []);
});

test('close request: a live run with no id fails closed before any cancel', async (t) => {
  let tries = 0;
  const m = await closeSweep(t, { patch: () => (++tries === 1 ? { statusCode: 409 } : null), runs: [{ status: 'running' }] });
  const report = await sweepOnce(m.options);
  assert.deepEqual(report.closeRequests.failures, [{ issueId: 'C1', reason: 'run_id_missing' }]);
  assert.deepEqual(m.crWrites().map(([method, url]) => `${method} ${url}`), ['PATCH /api/issues/C1']);
});

// ---- Review router -------------------------------------------------------------------------------------
const RR_MIN = 60_000;
const rrAgent = (name, extra = {}) => ({ id: `id-${name}`, name, status: 'idle', lastHeartbeatAt: '2026-12-12T05:19:00Z', ...extra });
const RR_ROTA_NAMES = [...REVIEW_ROTA_DEFAULT];
const rrAgents = (overrides = {}) => RR_ROTA_NAMES.map((name) => rrAgent(name, overrides[name] || {}));
const rrIssue = (fields = {}) => ({ id: 'rv-1', identifier: 'JOSA-1', title: 'Synthetic review', status: 'in_review', projectId: 'p',
  assigneeAgentId: 'id-codex', kvLabels: {}, description: 'Synthetic. PR: https://github.com/example/repo/pull/1', createdAt: '2026-12-12T04:00:00Z',
  updatedAt: '2026-12-12T05:19:00Z', ...fields });

async function routerSweep(t, { agents = rrAgents(), issue = rrIssue(), runs = [], comments: seedComments = [], routerOptions = {}, onIssueGet = null, onCommentPost = null, onIssuePatch = null } = {}) {
  let current = issue;
  const comments = [...seedComments];
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => (url.includes('status=done') ? [] : [current]),
    '/api/companies/company/agents': () => agents,
    '/api/companies/company/heartbeat-runs': () => runs,
    [`/api/issues/${issue.id}`]: ({ method }, body) => {
      if (method === 'PATCH') {
        const failed = onIssuePatch?.(body);
        if (failed) return failed;
        return (current = { ...current, ...body });
      }
      if (onIssueGet) onIssueGet();
      return current;
    },
    [`/api/issues/${issue.id}/comments`]: ({ method }, body) => {
      if (method === 'POST') {
        const failed = onCommentPost?.(body);
        if (failed) return failed;
        comments.push({ authorUserId: 'board', body: body.body, createdAt: new Date(mock.clock.now).toISOString() });
      }
      return comments;
    },
  });
  mock.clock = { now: mock.options.nowMs };
  const notes = [];
  const estopFile = join(mock.options.stateFile, '..', 'estop');
  const sweep = (offsetMs = 0, extra = {}) => {
    mock.clock.now = mock.options.nowMs + offsetMs;
    return sweepOnce({ ...mock.options, nowMs: mock.clock.now, writerKey: 'synthetic', estopFile, automationCheck: false,
      taskHygieneCheck: false, staleLockRelease: 'off', notify: async (text) => { notes.push(text); return { sent: true }; },
      reviewRouter: 'on', ...routerOptions, ...extra });
  };
  const routerWrites = () => mock.writes().filter(([, url]) => url.startsWith(`/api/issues/${issue.id}`));
  const patches = () => mock.writes().filter(([m, url]) => m === 'PATCH' && url === `/api/issues/${issue.id}`);
  const reviewerName = () => current.kvLabels?.reviewer ?? null;
  return { ...mock, sweep, routerWrites, patches, reviewerName, comments, notes, estopFile, issue: () => current };
}

test('review router: the first available agent in the rota becomes the reviewer', async (t) => {
  const m = await routerSweep(t);
  const report = await m.sweep();
  assert.equal(m.reviewerName(), 'hermes-cloud');
  const stages = m.issue().executionPolicy.stages;
  assert.deepEqual(stages.at(-1), { type: 'review', participants: [{ type: 'agent', agentId: 'id-hermes-cloud' }] });
  assert.equal(report.reviewRouter.asked[0].to, 'hermes-cloud');
  assert.equal(m.patches().length, 1);
  assert.equal(m.comments.length, 1);
});

test('review router: the author is never picked (assignee, handoff_from, AUTHOR-AGENT)', async (t) => {
  for (const issue of [
    rrIssue({ assigneeAgentId: 'id-hermes-cloud' }),
    rrIssue({ assigneeAgentId: null, kvLabels: { handoff_from: 'hermes-cloud' } }),
    rrIssue({ assigneeAgentId: null, description: 'Work done https://github.com/example/repo/pull/1\nAUTHOR-AGENT: hermes-cloud\n' }),
  ]) {
    const m = await routerSweep(t, { issue });
    await m.sweep();
    assert.equal(m.reviewerName(), 'codex', JSON.stringify(issue.kvLabels) + issue.description);
  }
});

test('review router: paused, errored and usage-limited agents are skipped as out of usage', async (t) => {
  const limited = { id: 'run-q', agentId: 'id-claude-cli', status: 'failed', error: 'usage limit reached, resets in 5 hours',
    finishedAt: '2026-12-12T05:00:00Z', issueId: 'other' };
  const m = await routerSweep(t, { agents: rrAgents({ 'hermes-cloud': { status: 'paused' }, codex: { status: 'error' } }), runs: [limited] });
  const report = await m.sweep();
  assert.equal(m.reviewerName(), 'antigravity');
  assert.equal(report.reviewRouter.asked[0].to, 'antigravity');
  // askReviewer reports the reason directly for each skipped agent.
  const state = {};
  const common = { issue: rrIssue(), state, nowMs: at('05:20:00'), dryRun: true, latestRunByAgent: new Map([['id-claude-cli', limited]]) };
  assert.equal(await askReviewer({ reviewer: rrAgent('codex', { status: 'error' }), ...common }), 'out_of_usage');
  assert.equal(await askReviewer({ reviewer: rrAgent('x', { status: 'terminated' }), ...common }), 'out_of_usage');
  assert.equal(await askReviewer({ reviewer: rrAgent('claude-cli'), ...common }), 'out_of_usage');
  assert.equal(await askReviewer({ reviewer: rrAgent('hermes-cloud'), ...common,
    activeRunIssuesByAgent: new Map([['id-hermes-cloud', new Set(['elsewhere'])]]) }), 'busy');
});

test('review router: a busy agent (live run on another issue) is passed over', async (t) => {
  const live = { id: 'run-b', agentId: 'id-hermes-cloud', status: 'running', issueId: 'other-issue' };
  const m = await routerSweep(t, { runs: [live] });
  await m.sweep();
  assert.equal(m.reviewerName(), 'claude-cli', 'codex is the author, so the rota moves past the busy agent to claude-cli');
});

test('review router: no reassignment inside 30 minutes, reassignment to the next agent after', async (t) => {
  const m = await routerSweep(t);
  await m.sweep();
  assert.equal(m.reviewerName(), 'hermes-cloud');
  const writesAfterAsk = m.writes().length;
  const early = await m.sweep(29 * RR_MIN);
  assert.equal(m.writes().length, writesAfterAsk);
  assert.deepEqual(early.reviewRouter.pending, ['JOSA-1']);
  const late = await m.sweep(30 * RR_MIN);
  assert.equal(m.reviewerName(), 'claude-cli', 'codex is the author so the rota moves on to claude-cli');
  assert.equal(late.reviewRouter.reassigned[0].from, 'hermes-cloud');
  assert.equal(late.reviewRouter.reassigned[0].to, 'claude-cli');
  assert.match(m.comments.at(-1).body, /Sweeper hand-off \(reassignment 2\/4\): reassigned from hermes-cloud to claude-cli/);
  // The replaced reviewer's stage participant is swapped, not duplicated.
  assert.deepEqual(m.issue().executionPolicy.stages.map((s) => s.participants.map((p) => p.agentId)), [['id-claude-cli']]);
});

test('review router: accepted once the reviewer comments, and then left alone', async (t) => {
  const m = await routerSweep(t);
  await m.sweep();
  m.comments.push({ authorAgentId: 'id-hermes-cloud', body: 'Looking now.', createdAt: new Date(m.options.nowMs + 5 * RR_MIN).toISOString() });
  const writes = m.writes().length;
  const report = await m.sweep(45 * RR_MIN);
  assert.deepEqual(report.reviewRouter.accepted, ['JOSA-1']);
  assert.equal(m.reviewerName(), 'hermes-cloud');
  assert.equal(m.writes().length, writes);
  // A comment from before the ask, or from someone else, does not count.
  const old = await routerSweep(t, { comments: [{ authorAgentId: 'id-hermes-cloud', body: 'old', createdAt: '2026-12-12T01:00:00Z' }] });
  await old.sweep();
  await old.sweep(31 * RR_MIN);
  assert.equal(old.reviewerName(), 'claude-cli');
});

test('review router: a run of the reviewer on the issue started after the ask also counts as acting', async (t) => {
  const m = await routerSweep(t);
  await m.sweep();
  const run = { id: 'run-r', agentId: 'id-hermes-cloud', issueId: 'rv-1', status: 'running', startedAt: new Date(m.options.nowMs + 3 * RR_MIN).toISOString() };
  const again = await routerSweepWithRuns(t, m, [run]);
  assert.deepEqual(again.reviewRouter.accepted, ['JOSA-1']);
});
async function routerSweepWithRuns(t, m, runs) {
  // Re-run against the same state file with the runs feed replaced.
  const second = await routerSweep(t, { issue: m.issue(), runs });
  const fs = await import('node:fs');
  fs.copyFileSync(m.options.stateFile, second.options.stateFile);
  return second.sweep(40 * RR_MIN);
}

test('review router: rota exhausted falls back to a deterministic non-author agent and does not ping-pong', async (t) => {
  const m = await routerSweep(t, { routerOptions: { reviewRota: 'hermes-cloud,claude-cli' } });
  await m.sweep();
  assert.equal(m.reviewerName(), 'hermes-cloud');
  await m.sweep(31 * RR_MIN);
  assert.equal(m.reviewerName(), 'claude-cli');
  const exhausted = await m.sweep(62 * RR_MIN);
  assert.equal(m.reviewerName(), 'antigravity', 'fallback is the first other active agent A–Z');
  assert.equal(exhausted.reviewRouter.reassigned.length, 1);
  const patches = m.patches().length;
  const locked = await m.sweep(5 * 60 * RR_MIN);
  assert.equal(m.patches().length, patches, 'fallback stays put; no 6-hour ping-pong');
  assert.equal(locked.reviewRouter.noReviewer.some((row) => row.identifier === 'JOSA-1'), true,
    'a silent locked fallback is still reported');
  assert.equal(m.notes.some((text) => /no reviewer available/i.test(text)), true,
    'a silent locked fallback still escalates once');
  await m.sweep(6 * 60 * RR_MIN + 62 * RR_MIN);
  assert.equal(m.reviewerName(), 'antigravity');
  assert.equal(m.patches().length, patches, 'locked fallback is not handed on again');
});

test('review router: a busy first fallback is skipped for the next idle agent', async (t) => {
  const busy = { id: 'run-busy', agentId: 'id-antigravity', status: 'running', issueId: 'other-issue' };
  const m = await routerSweep(t, { routerOptions: { reviewRota: 'hermes-cloud,claude-cli' }, runs: [busy] });
  await m.sweep();
  await m.sweep(31 * RR_MIN);
  const exhausted = await m.sweep(62 * RR_MIN);
  assert.equal(m.reviewerName(), 'hermes-cloud', 'busy antigravity is skipped; next idle fallback A–Z is hermes-cloud');
  assert.equal(exhausted.reviewRouter.reassigned.length, 1);
});

test('review router report mode: the whole sweep never moves a "needs a reviewer" block (freshness stays read-only)', async (t) => {
  const blocked = rrIssue({ status: 'blocked', updatedAt: '2026-12-12T01:00:00Z', executionPolicy: null,
    unblockDescriptor: { owner: { agentId: 'id-codex' }, action: 'Needs a reviewer: assign one or give a review path before resuming.' } });
  const m = await routerSweep(t, { issue: blocked, routerOptions: { reviewRouter: 'report' } });
  const r = await m.sweep(60 * RR_MIN);
  assert.equal(m.patches().length, 0);
  assert.equal(m.issue().status, 'blocked');
  assert.ok((r.freshness?.skipped || []).some((x) => /review_router_report/.test(x)), JSON.stringify(r.freshness));
  const on = await routerSweep(t, { issue: blocked, routerOptions: { reviewRouter: 'on' } });
  await on.sweep(60 * RR_MIN);
  assert.equal(on.issue().status, 'in_review', 'with the router on the block is moved into review');
});

test('review router: with one non-author reviewer in the rota, silence falls back instead of re-asking forever', async (t) => {
  const m = await routerSweep(t, { routerOptions: { reviewRota: 'codex,hermes-cloud' } });
  await m.sweep();
  assert.equal(m.reviewerName(), 'hermes-cloud');
  const first = m.patches().length;
  await m.sweep(31 * RR_MIN);
  assert.equal(m.patches().length, first + 1, 'silence hands the job to a fallback reviewer');
  assert.equal(m.reviewerName(), 'antigravity');
  const locked = m.patches().length;
  await m.sweep(6 * 60 * RR_MIN + RR_MIN);
  assert.equal(m.patches().length, locked, 'the fallback reviewer is not rotated away');
  assert.equal(m.reviewerName(), 'antigravity');
});

test('freshness review writes: report mode holds the legacy no-PR-link path too; ESTOP set mid-read stops the move', async (t) => {
  const blocked = (fields = {}) => rrIssue({ status: 'blocked', updatedAt: '2026-12-12T01:00:00Z', executionPolicy: null,
    unblockDescriptor: { owner: { agentId: 'id-codex' }, action: 'Needs a reviewer: assign one or give a review path before resuming.' }, ...fields });
  const rep = await routerSweep(t, { issue: blocked({ description: 'Synthetic, no PR link.' }), routerOptions: { reviewRouter: 'report' } });
  const r = await rep.sweep(60 * RR_MIN);
  assert.equal(rep.patches().length, 0, 'no review stage is written in report mode');
  assert.ok((r.freshness?.skipped || []).some((x) => /review_router_report/.test(x)), JSON.stringify(r.freshness));
  let estopFile = null;
  const mid = await routerSweep(t, { issue: blocked(), routerOptions: { reviewRouter: 'on' },
    onIssueGet: () => { if (estopFile) writeFileSync(estopFile, 'ESTOP'); } });
  estopFile = mid.estopFile;
  const r2 = await mid.sweep(60 * RR_MIN);
  assert.equal(mid.patches().length, 0, 'ESTOP set during the re-read stops the review write');
  assert.equal(mid.issue().status, 'blocked');
  assert.ok((r2.freshness?.skipped || []).some((x) => /estop_active/.test(x)), JSON.stringify(r2.freshness));
});

test('review router: ESTOP blocks every write', async (t) => {
  const m = await routerSweep(t);
  writeFileSync(m.estopFile, 'ESTOP');
  const report = await m.sweep();
  assert.deepEqual(m.routerWrites().filter(([method]) => method !== 'GET'), []);
  assert.deepEqual(report.reviewRouter.failures.map((f) => f.reason), ['estop_active']);
});

test('review router: dry run and report mode make no writes', async (t) => {
  const dry = await routerSweep(t);
  const dryReport = await dry.sweep(0, { dryRun: true });
  assert.deepEqual(dry.routerWrites().filter(([method]) => method !== 'GET'), []);
  assert.equal(dryReport.reviewRouter.asked[0].to, 'hermes-cloud');
  const report = await routerSweep(t, { routerOptions: { reviewRouter: 'report' } });
  const rep = await report.sweep();
  assert.deepEqual(report.routerWrites().filter(([method]) => method !== 'GET'), []);
  assert.equal(rep.reviewRouter.mode, 'report');
  assert.equal(rep.reviewRouter.asked[0].to, 'hermes-cloud');
});

test('review router: flag off disables the pass; default is report and bad values fail safe to report', async (t) => {
  const off = await routerSweep(t, { routerOptions: { reviewRouter: 'off' } });
  const report = await off.sweep();
  assert.equal(Object.hasOwn(report, 'reviewRouter'), false);
  assert.deepEqual(off.routerWrites().filter(([method]) => method !== 'GET'), []);
  assert.equal(reviewRouterMode({}, {}), 'report');
  assert.equal(reviewRouterMode({}, { SWEEPER_REVIEW_ROUTER: 'on' }), 'on');
  assert.equal(reviewRouterMode({}, { SWEEPER_REVIEW_ROUTER: 'OFF' }), 'off');
  assert.equal(reviewRouterMode({}, { SWEEPER_REVIEW_ROUTER: 'report' }), 'report');
  assert.equal(reviewRouterMode({}, { SWEEPER_REVIEW_ROUTER: 'bogus' }), 'report');
});

test('review router: unset env uses the report default and makes no writes; SWEEPER_REVIEW_ROUTER=on still writes', async (t) => {
  const prev = process.env.SWEEPER_REVIEW_ROUTER;
  delete process.env.SWEEPER_REVIEW_ROUTER;
  t.after(() => { if (prev === undefined) delete process.env.SWEEPER_REVIEW_ROUTER; else process.env.SWEEPER_REVIEW_ROUTER = prev; });
  const unset = await routerSweep(t, { routerOptions: { reviewRouter: undefined } });
  const unsetReport = await unset.sweep();
  assert.equal(unsetReport.reviewRouter.mode, 'report');
  assert.deepEqual(unset.routerWrites().filter(([method]) => method !== 'GET'), []);
  process.env.SWEEPER_REVIEW_ROUTER = 'on';
  const on = await routerSweep(t, { routerOptions: { reviewRouter: undefined } });
  const onReport = await on.sweep();
  assert.equal(onReport.reviewRouter.mode, 'on');
  assert.equal(on.reviewerName(), 'hermes-cloud');
});

test('review router: owner_only and needs=josh issues are never routed to agents', async (t) => {
  for (const kvLabels of [{ owner_only: 'true' }, { needs: 'josh' }]) {
    const m = await routerSweep(t, { issue: rrIssue({ kvLabels }) });
    const report = await m.sweep();
    assert.deepEqual(m.patches(), []);
    assert.equal(report.reviewRouter.asked.length, 0);
  }
});

test('review router: rota is overridable and names with no agent are skipped', async (t) => {
  assert.deepEqual(reviewRota({}, {}), [...REVIEW_ROTA_DEFAULT]);
  assert.deepEqual(reviewRota({}, { SWEEPER_REVIEW_ROTA: ' Codex, ghost ,claude-cli' }), ['codex', 'ghost', 'claude-cli']);
  const m = await routerSweep(t, { issue: rrIssue({ assigneeAgentId: 'id-grokbot' }), routerOptions: { reviewRota: 'ghost,claude-cli,codex' } });
  await m.sweep();
  assert.equal(m.reviewerName(), 'claude-cli');
});

test('review router: a person-reviewed case (reviewer label that is not an agent) is left alone', async (t) => {
  const m = await routerSweep(t, { issue: rrIssue({ kvLabels: { reviewer: 'josh' } }) });
  const report = await m.sweep();
  assert.deepEqual(m.patches(), []);
  assert.deepEqual(report.reviewRouter.skipped, [{ issueId: 'rv-1', reason: 'human_reviewer' }]);
});

test('review router: only real review cases (PR link, reviewer label or staged agent), never beside a person', async (t) => {
  const noLink = await routerSweep(t, { issue: rrIssue({ description: 'Synthetic, no link.' }) });
  await noLink.sweep();
  assert.deepEqual(noLink.routerWrites(), []);
  const human = await routerSweep(t, { issue: rrIssue({ executionPolicy: { stages: [{ type: 'review', participants: [{ type: 'user', userId: 'u1' }] }] } }) });
  await human.sweep();
  assert.deepEqual(human.routerWrites(), []);
});

test('review router: the board return-assignee counts as the author', async (t) => {
  const m = await routerSweep(t, { issue: rrIssue({ assigneeAgentId: null, executionState: { returnAssignee: { type: 'agent', agentId: 'id-hermes-cloud' } } }) });
  await m.sweep();
  assert.equal(m.reviewerName(), 'codex');
});

test('review router: an accepted reviewer who goes paused is replaced', async (t) => {
  const agents = rrAgents();
  const m = await routerSweep(t, { agents });
  await m.sweep();
  m.comments.push({ authorAgentId: 'id-hermes-cloud', body: 'Looking now.', createdAt: new Date(m.options.nowMs + 5 * RR_MIN).toISOString() });
  await m.sweep(10 * RR_MIN);
  assert.equal(m.reviewerName(), 'hermes-cloud');
  agents.find((a) => a.id === 'id-hermes-cloud').status = 'paused';
  await m.sweep(20 * RR_MIN);
  assert.equal(m.reviewerName(), 'claude-cli');
});

test('review router: no author on record, human-only issue policy: left alone', async (t) => {
  const unknown = await routerSweep(t, { issue: rrIssue({ assigneeAgentId: null }) });
  await unknown.sweep();
  // Hygiene may give an unowned in_review task an owner. The review router still posts no request without an author.
  assert.equal(unknown.comments.length, 0);
  assert.equal(unknown.routerWrites().some(([, , body]) => body?.kvLabels?.reviewer), false);
  const human = await routerSweep(t, { issue: rrIssue({ reviewPolicy: 'human_only' }) });
  await human.sweep();
  assert.deepEqual(human.routerWrites(), []);
});

test('review router: report mode never queues an alert', async (t) => {
  const agents = rrAgents(Object.fromEntries(RR_ROTA_NAMES.map((n) => [n, { status: 'paused' }])));
  const m = await routerSweep(t, { agents, routerOptions: { reviewRouter: 'report' } });
  await m.sweep();
  assert.deepEqual(m.notes, []);
  assert.deepEqual(m.routerWrites(), []);
});

test('review router: ESTOP that starts during an ask stops the write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-estop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const estopFile = join(dir, 'estop');
  const issue = rrIssue();
  const calls = [];
  const call = async (method, url) => {
    calls.push(method);
    if (method === 'GET') { writeFileSync(estopFile, 'ESTOP'); return { statusCode: 200, json: issue }; }
    return { statusCode: 200, json: {} };
  };
  const agentsById = new Map(rrAgents().map((a) => [a.id, a]));
  await assert.rejects(askReviewer({ reviewer: agentsById.get('id-hermes-cloud'), issue, call, state: {}, nowMs: Date.parse('2026-12-12T05:20:00Z'),
    writerKey: 'synthetic', estopFile, agentsById }), /estop_active/);
  assert.deepEqual(calls, ['GET']);
});

test('review router: return-assignee who is also the staged reviewer is replaced; a new round needs a new acknowledgement', async (t) => {
  const staged = { stages: [{ type: 'review', participants: [{ type: 'agent', agentId: 'id-hermes-cloud' }] }] };
  const m = await routerSweep(t, { issue: rrIssue({ assigneeAgentId: 'id-hermes-cloud', executionPolicy: staged,
    executionState: { returnAssignee: { type: 'agent', agentId: 'id-hermes-cloud' } } }) });
  await m.sweep();
  assert.notEqual(m.reviewerName(), 'hermes-cloud');
  const r = await routerSweep(t);
  await r.sweep();
  r.comments.push({ authorAgentId: 'id-hermes-cloud', body: 'Looking now.', createdAt: new Date(r.options.nowMs + 5 * RR_MIN).toISOString() });
  await r.sweep(10 * RR_MIN);
  assert.equal(r.reviewerName(), 'hermes-cloud');
  Object.assign(r.issue(), { status: 'in_progress' });
  await r.sweep(20 * RR_MIN);
  Object.assign(r.issue(), { status: 'in_review' });
  const again = await r.sweep(30 * RR_MIN);
  assert.deepEqual(again.reviewRouter.accepted, []);
});

test('review router: a typed claude-cli quota failure counts as out of usage, not as acting', async (t) => {
  const quota = { id: 'run-pq', agentId: 'id-claude-cli', status: 'failed', errorCode: 'provider_quota', error: 'quota',
    finishedAt: '2026-12-12T05:10:00Z', issueId: 'other' };
  const common = { issue: rrIssue(), state: {}, nowMs: at('05:20:00'), dryRun: true, latestRunByAgent: new Map([['id-claude-cli', quota]]) };
  assert.equal(await askReviewer({ reviewer: rrAgent('claude-cli'), ...common }), 'out_of_usage');
  assert.notEqual(await askReviewer({ reviewer: rrAgent('claude-cli'), ...common, nowMs: at('06:20:00') }), 'out_of_usage');
});

test('review router: a new round starts when the only unasked agents are unavailable', async (t) => {
  const agents = rrAgents();
  const m = await routerSweep(t, { agents, routerOptions: { reviewRota: 'hermes-cloud,claude-cli,antigravity' } });
  await m.sweep();
  await m.sweep(31 * RR_MIN);
  assert.equal(m.reviewerName(), 'claude-cli');
  agents.find((a) => a.id === 'id-antigravity').status = 'paused';
  await m.sweep(62 * RR_MIN); // antigravity is unasked but paused
  assert.equal(m.reviewerName(), 'hermes-cloud', 'unavailable remaining rota agent falls back to the next active non-author');
  const patches = m.patches().length;
  await m.sweep(6 * 60 * RR_MIN + RR_MIN);
  await m.sweep(6 * 60 * RR_MIN + 2 * RR_MIN);
  assert.equal(m.patches().length, patches, 'fallback lock stops another hand-off');
  assert.equal(m.reviewerName(), 'hermes-cloud');
});

test('review router never assigns wake-based review work to self-polling claude-duet', async (t) => {
  const agents = [...rrAgents(), rrAgent('claude-duet')];
  const m = await routerSweep(t, { agents, routerOptions: { reviewRota: 'hermes-cloud,claude-cli,claude-duet' } });
  await m.sweep();
  await m.sweep(31 * RR_MIN);
  const exhausted = await m.sweep(62 * RR_MIN);
  assert.notEqual(m.reviewerName(), 'claude-duet');
  assert.equal(exhausted.reviewRouter.reassigned.length >= 1, true);
});

test('review router: the fresh assignee is never asked to review (fresh author check)', async (t) => {
  const issue = rrIssue();
  const fresh = { ...issue, assigneeAgentId: 'id-hermes-cloud' };
  const call = async (method) => (method === 'GET' ? { statusCode: 200, json: fresh } : { statusCode: 200, json: {} });
  const agentsById = new Map(rrAgents().map((a) => [a.id, a]));
  await assert.rejects(askReviewer({ reviewer: agentsById.get('id-hermes-cloud'), issue, call, state: {}, nowMs: at('05:20:00'),
    writerKey: 'synthetic', estopFile: join(tmpdir(), 'no-such-estop-rr'), agentsById }), /issue_changed/);
});

test('review router: a person named as reviewer on the fresh issue is never overwritten', async (t) => {
  const issue = rrIssue();
  const fresh = { ...issue, kvLabels: { ...(issue.kvLabels || {}), reviewer: 'josh' } };
  const calls = [];
  const call = async (method) => { calls.push(method); return method === 'GET' ? { statusCode: 200, json: fresh } : { statusCode: 200, json: {} }; };
  const agentsById = new Map(rrAgents().map((a) => [a.id, a]));
  await assert.rejects(askReviewer({ reviewer: agentsById.get('id-codex') ?? [...agentsById.values()].find((a) => a.id !== issue.assigneeAgentId), issue, call, state: {}, nowMs: at('05:20:00'),
    writerKey: 'synthetic', estopFile: join(tmpdir(), 'no-such-estop-rr'), agentsById }), /issue_changed/);
  assert.ok(!calls.includes('PATCH'));
});

test('review router: an accepted reviewer later named as the author is replaced', async (t) => {
  const m = await routerSweep(t);
  await m.sweep();
  m.comments.push({ authorAgentId: 'id-hermes-cloud', body: 'Looking now.', createdAt: new Date(m.options.nowMs + 5 * RR_MIN).toISOString() });
  await m.sweep(10 * RR_MIN);
  assert.equal(m.reviewerName(), 'hermes-cloud');
  Object.assign(m.issue(), { kvLabels: { ...m.issue().kvLabels, handoff_from: 'hermes-cloud' } });
  await m.sweep(20 * RR_MIN);
  assert.notEqual(m.reviewerName(), 'hermes-cloud');
});

test('review router: a review-request comment that succeeds on the first attempt is not retried or flagged', async (t) => {
  let posts = 0;
  const m = await routerSweep(t, { onCommentPost: () => { posts += 1; return null; } });
  const report = await m.sweep();
  assert.equal(posts, 1);
  assert.equal(m.comments.length, 1);
  assert.match(m.comments[0].body, /Sweeper: review requested from hermes-cloud/);
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.equal(m.patches().length, 1);
  assert.deepEqual(report.reviewRouter.failures, []);
  assert.equal(report.reviewRouter.asked[0].to, 'hermes-cloud');
});

test('review router: a failed review-request comment is retried once and then succeeds', async (t) => {
  let posts = 0;
  const m = await routerSweep(t, { onCommentPost: () => (++posts === 1 ? { statusCode: 503 } : null) });
  const report = await m.sweep();
  assert.equal(posts, 2);
  assert.equal(m.comments.length, 1);
  assert.match(m.comments[0].body, /Sweeper: review requested from hermes-cloud/);
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.equal(m.patches().length, 1);
  assert.deepEqual(report.reviewRouter.failures, []);
  assert.equal(report.reviewRouter.asked[0].to, 'hermes-cloud');
  const state = JSON.parse(readFileSync(m.options.stateFile, 'utf8'));
  assert.equal(state.reviewRouter['rv-1'].commentFailed, undefined);
});

test('review router: a review-request comment that fails twice flags the task needs=josh', async (t) => {
  let posts = 0;
  const m = await routerSweep(t, { onCommentPost: () => { posts += 1; return { statusCode: 503 }; } });
  const report = await m.sweep();
  assert.equal(posts, 2);
  assert.equal(m.comments.length, 0);
  assert.equal(m.reviewerName(), 'hermes-cloud');
  assert.equal(m.issue().kvLabels?.needs, 'josh');
  assert.equal(m.patches().length, 2);
  assert.deepEqual(m.patches().at(-1)[2].kvLabels, { reviewer: 'hermes-cloud', needs: 'josh' });
  assert.deepEqual(report.reviewRouter.failures, [{ issueId: 'rv-1', identifier: 'JOSA-1', reason: 'comment request failed' }]);
  const state = JSON.parse(readFileSync(m.options.stateFile, 'utf8'));
  assert.equal(state.reviewRouter['rv-1'].commentFailed, m.options.nowMs);
});

test('review router: a failed needs=josh flag is retried on the next sweep', async (t) => {
  let flagAttempts = 0;
  const m = await routerSweep(t, {
    onCommentPost: () => ({ statusCode: 503 }),
    onIssuePatch: (body) => (body?.kvLabels?.needs === 'josh' && ++flagAttempts === 1 ? { statusCode: 503 } : null),
  });
  const first = await m.sweep();
  assert.equal(m.reviewerName(), 'hermes-cloud');
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.deepEqual(first.reviewRouter.failures, [{ issueId: 'rv-1', identifier: 'JOSA-1', reason: 'flag HTTP 503' }]);
  const second = await m.sweep(RR_MIN);
  assert.equal(flagAttempts, 2);
  assert.equal(m.issue().kvLabels?.needs, 'josh');
  assert.equal(m.reviewerName(), 'hermes-cloud');
  assert.deepEqual(second.reviewRouter.failures, []);
});

test('review router: a failed escalation flag retry stays on that issue and later reviews still run', async (t) => {
  const issues = {
    'rv-1': rrIssue(),
    'rv-2': rrIssue({ id: 'rv-2', identifier: 'JOSA-2' }),
  };
  const comments = { 'rv-1': [], 'rv-2': [] };
  const mock = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => (url.includes('status=done') ? [] : [issues['rv-1'], issues['rv-2']]),
    '/api/companies/company/agents': () => rrAgents(),
    '/api/companies/company/heartbeat-runs': () => [],
    '/api/issues/rv-1': ({ method }, body) => {
      if (method === 'PATCH') {
        if (body?.kvLabels?.needs === 'josh') return { statusCode: 503 };
        return (issues['rv-1'] = { ...issues['rv-1'], ...body });
      }
      return issues['rv-1'];
    },
    '/api/issues/rv-2': ({ method }, body) => {
      if (method === 'PATCH') return (issues['rv-2'] = { ...issues['rv-2'], ...body });
      return issues['rv-2'];
    },
    '/api/issues/rv-1/comments': ({ method }) => {
      if (method === 'POST') return { statusCode: 503 };
      return comments['rv-1'];
    },
    '/api/issues/rv-2/comments': ({ method }, body) => {
      if (method === 'POST') comments['rv-2'].push({ authorUserId: 'board', body: body.body, createdAt: new Date(mock.options.nowMs).toISOString() });
      return comments['rv-2'];
    },
  });
  const estopFile = join(mock.options.stateFile, '..', 'estop');
  const sweep = (offsetMs = 0) => sweepOnce({ ...mock.options, nowMs: mock.options.nowMs + offsetMs, writerKey: 'synthetic',
    estopFile, automationCheck: false, taskHygieneCheck: false, staleLockRelease: 'off', reviewRouter: 'on',
    notify: async () => ({ sent: true }) });
  await sweep();
  assert.equal(issues['rv-1'].kvLabels?.reviewer, 'hermes-cloud');
  assert.equal(issues['rv-1'].kvLabels?.needs, undefined);
  assert.equal(issues['rv-2'].kvLabels?.reviewer, 'hermes-cloud');
  mock.requests.length = 0;
  const second = await sweep(RR_MIN);
  assert.deepEqual(second.reviewRouter.failures, [{ issueId: 'rv-1', identifier: 'JOSA-1', reason: 'flag HTTP 503' }]);
  const state = JSON.parse(readFileSync(mock.options.stateFile, 'utf8'));
  assert.equal(state.reviewRouter['rv-1'].commentFailed, mock.options.nowMs);
  assert.equal(state.reviewRouter['rv-1'].commentFlagged, undefined);
  assert.equal(issues['rv-1'].kvLabels?.needs, undefined);
  assert.ok(second.reviewRouter.pending.includes('JOSA-2'), JSON.stringify(second.reviewRouter));
  assert.equal(issues['rv-2'].kvLabels?.reviewer, 'hermes-cloud');
  assert.ok(mock.requests.some(([, url]) => url.startsWith('/api/issues/rv-2')), JSON.stringify(mock.requests));
});

for (const statusCode of [401, 403]) {
  test(`review router: a needs=josh flag refused with HTTP ${statusCode} stops the pass`, async (t) => {
    const issues = Object.fromEntries(['rv-1', 'rv-2'].map((id, i) => [id, rrIssue({ id, identifier: `JOSA-${i + 1}` })]));
    const routes = {
      '/api/companies/company/issues': ({ url }) => (url.includes('status=done') ? [] : Object.values(issues)),
      '/api/companies/company/agents': () => rrAgents(),
      '/api/companies/company/heartbeat-runs': () => [],
    };
    for (const id of Object.keys(issues)) {
      routes[`/api/issues/${id}`] = ({ method }, body) => {
        if (method === 'PATCH') {
          if (body?.kvLabels?.needs === 'josh') return { statusCode };
          return (issues[id] = { ...issues[id], ...body });
        }
        return issues[id];
      };
      routes[`/api/issues/${id}/comments`] = ({ method }) => (method === 'POST' ? { statusCode: 503 } : []);
    }
    const mock = await mockSweep(t, routes);
    const estopFile = join(mock.options.stateFile, '..', 'estop');
    const report = await sweepOnce({ ...mock.options, writerKey: 'synthetic', estopFile, automationCheck: false,
      taskHygieneCheck: false, staleLockRelease: 'off', reviewRouter: 'on', notify: async () => ({ sent: true }) });
    assert.deepEqual(report.reviewRouter.failures, [{ issueId: 'rv-1', identifier: 'JOSA-1', reason: `flag HTTP ${statusCode}` }]);
    assert.equal(issues['rv-1'].kvLabels?.reviewer, 'hermes-cloud');
    assert.equal(issues['rv-2'].kvLabels?.reviewer, undefined);
    // The missed flag stays pending, so a later sweep retries it once the credential works.
    const state = JSON.parse(readFileSync(mock.options.stateFile, 'utf8'));
    assert.equal(state.reviewRouter['rv-1'].commentFailed, mock.options.nowMs);
    assert.equal(state.reviewRouter['rv-1'].commentFlagged, undefined);
  });
}

test('review router: a completed assignment still counts toward the ask cap when comment and flag both fail', async (t) => {
  const issues = Object.fromEntries(Array.from({ length: 7 }, (_, i) => {
    const n = i + 1;
    return [`rv-${n}`, rrIssue({ id: `rv-${n}`, identifier: `JOSA-${n}` })];
  }));
  const comments = Object.fromEntries(Object.keys(issues).map((id) => [id, []]));
  const routes = {
    '/api/companies/company/issues': ({ url }) => (url.includes('status=done') ? [] : Object.values(issues)),
    '/api/companies/company/agents': () => rrAgents(),
    '/api/companies/company/heartbeat-runs': () => [],
  };
  for (const id of Object.keys(issues)) {
    routes[`/api/issues/${id}`] = ({ method }, body) => {
      if (method === 'PATCH') {
        if (body?.kvLabels?.needs === 'josh') return { statusCode: 503 };
        return (issues[id] = { ...issues[id], ...body });
      }
      return issues[id];
    };
    routes[`/api/issues/${id}/comments`] = ({ method }) => {
      if (method === 'POST') return { statusCode: 503 };
      return comments[id];
    };
  }
  const mock = await mockSweep(t, routes);
  const estopFile = join(mock.options.stateFile, '..', 'estop');
  const report = await sweepOnce({ ...mock.options, writerKey: 'synthetic', estopFile, automationCheck: false,
    taskHygieneCheck: false, staleLockRelease: 'off', reviewRouter: 'on', notify: async () => ({ sent: true }) });
  const assigned = Object.values(issues).filter((issue) => issue.kvLabels?.reviewer === 'hermes-cloud');
  assert.equal(assigned.length, 5);
  assert.equal(issues['rv-6'].kvLabels?.reviewer, undefined);
  assert.equal(issues['rv-7'].kvLabels?.reviewer, undefined);
  assert.deepEqual(report.reviewRouter.skipped.filter((s) => s.reason === 'ask_cap_reached').map((s) => s.issueId), ['rv-6', 'rv-7']);
});

test('review router: ESTOP after a failed comment POST records the miss so a later sweep can flag', async (t) => {
  let posts = 0;
  let estopFile = null;
  const m = await routerSweep(t, {
    onCommentPost: () => {
      posts += 1;
      if (estopFile) writeFileSync(estopFile, 'ESTOP');
      return { statusCode: 503 };
    },
  });
  estopFile = m.estopFile;
  const first = await m.sweep();
  assert.equal(posts, 1);
  assert.equal(m.reviewerName(), 'hermes-cloud');
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.ok(first.reviewRouter.failures.some((f) => f.reason === 'estop_active'), JSON.stringify(first.reviewRouter.failures));
  const stopped = JSON.parse(readFileSync(m.options.stateFile, 'utf8'));
  assert.equal(stopped.reviewRouter['rv-1'].commentFailed, m.options.nowMs);
  assert.equal(stopped.reviewRouter['rv-1'].commentFlagged, undefined);
  rmSync(m.estopFile);
  const second = await m.sweep(RR_MIN);
  assert.equal(posts, 1);
  assert.equal(m.issue().kvLabels?.needs, 'josh');
  assert.equal(m.reviewerName(), 'hermes-cloud');
  assert.deepEqual(second.reviewRouter.failures, []);
  const recovered = JSON.parse(readFileSync(m.options.stateFile, 'utf8'));
  assert.equal(recovered.reviewRouter['rv-1'].commentFlagged, true);
});

test('review router: ESTOP raised during the flag re-read stops the needs=josh PATCH', async (t) => {
  let posts = 0;
  let estopFile = null;
  const m = await routerSweep(t, {
    onCommentPost: () => { posts += 1; return { statusCode: 503 }; },
    onIssueGet: () => { if (posts >= 2 && estopFile) writeFileSync(estopFile, 'ESTOP'); },
  });
  estopFile = m.estopFile;
  const report = await m.sweep();
  assert.equal(posts, 2);
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.equal(m.patches().filter(([, , body]) => body?.kvLabels?.needs === 'josh').length, 0);
  assert.ok(report.reviewRouter.failures.some((f) => f.reason === 'estop_active'), JSON.stringify(report.reviewRouter.failures));
});

test('review router: a successful needs=josh flag is not reapplied after the flag is cleared', async (t) => {
  const m = await routerSweep(t, { onCommentPost: () => ({ statusCode: 503 }) });
  await m.sweep();
  assert.equal(m.issue().kvLabels?.needs, 'josh');
  Object.assign(m.issue(), { kvLabels: { reviewer: 'hermes-cloud' } });
  const patches = m.patches().length;
  await m.sweep(RR_MIN);
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.equal(m.patches().length, patches);
  const state = JSON.parse(readFileSync(m.options.stateFile, 'utf8'));
  assert.equal(state.reviewRouter['rv-1'].commentFlagged, true);
});

test('review router: a later failed review request resets flag delivery and retries a failed flag', async (t) => {
  let flagAttempts = 0;
  const m = await routerSweep(t, {
    onCommentPost: () => ({ statusCode: 503 }),
    onIssuePatch: (body) => (body?.kvLabels?.needs === 'josh' && ++flagAttempts === 2 ? { statusCode: 503 } : null),
  });
  await m.sweep();
  assert.equal(m.issue().kvLabels?.needs, 'josh');
  Object.assign(m.issue(), { kvLabels: { reviewer: 'hermes-cloud' } });
  const second = await m.sweep(30 * RR_MIN);
  assert.equal(m.reviewerName(), 'claude-cli');
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.ok(second.reviewRouter.failures.some((f) => f.reason === 'flag HTTP 503'), JSON.stringify(second.reviewRouter.failures));
  const third = await m.sweep(31 * RR_MIN);
  assert.equal(flagAttempts, 3);
  assert.equal(m.issue().kvLabels?.needs, 'josh');
  assert.deepEqual(third.reviewRouter.failures, []);
});

test('review router report mode posts no review-request comments and does not flag the task', async (t) => {
  const m = await routerSweep(t, {
    routerOptions: { reviewRouter: 'report' },
    onCommentPost: () => assert.fail('report mode posted a review-request comment'),
  });
  const report = await m.sweep();
  assert.deepEqual(m.routerWrites().filter(([method]) => method !== 'GET'), []);
  assert.equal(m.comments.length, 0);
  assert.equal(m.issue().kvLabels?.needs, undefined);
  assert.equal(report.reviewRouter.mode, 'report');
  assert.equal(report.reviewRouter.asked[0].to, 'hermes-cloud');
  assert.deepEqual(report.reviewRouter.failures, []);
});

test('reviewRouterLog: ids-only summary for the sweep log line (JOSA-1582)', async () => {
  const { reviewRouterLog } = await import('./paperclip-sweeper.mjs');
  assert.equal(reviewRouterLog(undefined), undefined);
  const out = reviewRouterLog({
    mode: 'report', rota: ['codex', 'grokbot'], pending: ['JOSA-1'], accepted: ['JOSA-2'],
    asked: [{ issueId: 'i3', identifier: 'JOSA-3', to: 'codex', title: 'secret title' }],
    reassigned: [], noReviewer: [{ issueId: 'i4', identifier: 'JOSA-4', reason: 'none' }],
    skipped: [{ issueId: 'i5', reason: 'author_unknown' }], failures: [{ reason: 'x' }],
  });
  assert.deepEqual(out, { mode: 'report', rota: ['codex', 'grokbot'], pending: ['JOSA-1'], accepted: ['JOSA-2'],
    asked: ['JOSA-3'], reassigned: [], noReviewer: ['JOSA-4'], skipped: ['i5:author_unknown'], failures: 1 });
  assert.ok(!JSON.stringify(out).includes('secret title'));
});

test('review router: pending_approval agents are skipped (Codex P2 on PR 344)', async (t) => {
  const m = await routerSweep(t, { agents: rrAgents({ 'hermes-cloud': { status: 'pending_approval' } }) });
  const report = await m.sweep();
  // codex is the default author (assignee), so the next eligible rota member is claude-cli.
  assert.equal(m.reviewerName(), 'claude-cli');
  assert.equal(report.reviewRouter.asked[0].to, 'claude-cli');
});

test('review router: a future revisit date parks the review; today or past still routes (Codex P2 on PR 344)', async (t) => {
  const parked = await routerSweep(t, { issue: rrIssue({ kvLabels: { revisit: '2026-12-20' } }) });
  const report = await parked.sweep();
  assert.equal(parked.reviewerName(), null);
  assert.equal(parked.patches().length, 0);
  assert.deepEqual(report.reviewRouter.asked, []);
  const due = await routerSweep(t, { issue: rrIssue({ kvLabels: { revisit: '2026-12-12' } }) });
  await due.sweep();
  assert.equal(due.reviewerName(), 'hermes-cloud');
});

test('the sweeper passes worker status to the PC check and saves signs of life between checks', async (t) => {
  const nowMs = at('05:20:00');
  let polledAt = nowMs - 60_000;
  const hub = { id: 'hub', identifier: 'JOSA-770', status: 'backlog', projectId: 'ops' };
  const { options } = await mockSweep(t, {
    '/api/companies/company/issues': ({ url }) => url.includes('?q=') ? [] : [hub],
    '/api/issues/hub/documents/schedule': { body: `| other | ${new Date(nowMs).toISOString()} |` },
    '/worker-leases/status': () => ({ activeLeases: [], lastPoll: { pc: { at: polledAt, workerId: 'desk' } } }),
  });
  const input = { ...options, dryRun: false, writerKey: 'synthetic-writer', automationHubIssueId: 'hub',
    automationDocKeys: ['schedule'], automationRegister: { hubIssue: 'JOSA-770', jobs: [
      { id: 'other', status: 'active', maxGapMinutes: 60 },
      { id: 'pc-paperclip-pc-worker', status: 'active', maxGapMinutes: 30 }] } };
  const first = await sweepOnce(input);
  assert.equal(first.automationCheck.results[1].state, 'fresh');
  polledAt = nowMs + 60_000;
  const second = await sweepOnce({ ...input, nowMs: nowMs + 120_000 });
  assert.equal(second.automationCheck, undefined);
  assert.equal(JSON.parse(readFileSync(input.stateFile, 'utf8')).automationDirect.pc.lastSeenAt, polledAt);
});

test('a poll from another worker never counts as the PC being back, sweep after sweep', async (t) => {
  let nowMs = at('05:20:00');
  let worker = 'desk';
  const { options } = await mockSweep(t, { '/worker-leases/status': () => ({ activeLeases: [], lastPoll: { pc: { at: nowMs - 60_000, workerId: worker } } }) });
  const life = async () => { await sweepOnce({ ...options, dryRun: false, writerKey: 'synthetic-writer', nowMs }); return JSON.parse(readFileSync(options.stateFile, 'utf8')).pcLife; };
  const known = await life();
  assert.deepEqual([known.workerId, known.lastPollAt], ['desk', nowMs - 60_000]);
  worker = 'stranger';
  for (let i = 0; i < 2; i += 1) {
    nowMs += 60 * 60_000;
    const after = await life();
    assert.equal(after.workerId, 'desk');
    assert.notEqual(after.lastPollAt, nowMs - 60_000);
  }
});

test('a PC job is late while the PC worker polls, and waits only while the PC is really off, with the real register', async (t) => {
  const register = JSON.parse(readFileSync(new URL('../../docs/automation-register.json', import.meta.url), 'utf8'));
  const start = at('05:20:00');
  const hub = { id: 'hub', identifier: register.hubIssue, status: 'backlog', projectId: 'ops' };
  for (const [polling, expected] of [[true, 'stale'], [false, 'held']]) {
    let nowMs = start;
    const { options } = await mockSweep(t, {
      '/api/companies/company/issues': ({ url }) => url.includes('?q=') ? [] : [hub],
      '/api/issues/hub/documents/schedule': { body: `| pc-leak-alarm | ${new Date(start - 25 * 3_600_000).toISOString()} |` },
      '/worker-leases/status': () => ({ activeLeases: [], lastPoll: polling ? { pc: { at: nowMs - 60_000, workerId: 'desk' } } : {} }),
    });
    const input = { ...options, dryRun: false, writerKey: 'synthetic-writer', automationHubIssueId: 'hub', automationDocKeys: ['schedule'],
      automationRegister: { ...register, jobs: register.jobs.filter((j) => j.id === 'pc-leak-alarm') }, automationCheckIntervalMs: 1 };
    let report;
    for (let m = 0; m <= 120; m += 30) { // the full sweep's own timer
      nowMs = start + m * 60_000;
      report = await sweepOnce({ ...input, nowMs, pcHealth: { ok: false, checkedAt: new Date(nowMs).toISOString() } });
    }
    assert.equal(report.automationCheck.results[0].state, expected, `worker polling: ${polling}`);
    nowMs += 5 * 60_000;
    await sweepOnce({ ...input, nowMs, fastPasses: true, pcHealth: { ok: false, checkedAt: new Date(nowMs).toISOString() } });
    const saved = JSON.parse(readFileSync(input.stateFile, 'utf8'));
    assert.equal(saved.pcOn, polling);
    if (!polling) assert.equal(saved.pcOffSpells.at(-1)[1], nowMs, 'the fast sweep extends the spell');
  }
});

test('with no health record, the hub is asked only once the worker goes quiet, and its answer starts the pause', async (t) => {
  for (const [polling, pcOff, asked, off] of [[true, true, 0, false], [false, true, 1, true], [false, false, 1, false]]) {
    const nowMs = at('05:20:00');
    let asks = 0;
    const { options } = await mockSweep(t, { '/worker-leases/status': () => ({ activeLeases: [], lastPoll: polling ? { pc: { at: nowMs - 60_000, workerId: 'desk' } } : {} }) });
    delete options.pcHealth;
    const tokenFile = `${options.stateFile}.token`;
    writeFileSync(tokenFile, 'synthetic');
    await sweepOnce({ ...options, dryRun: false, nowMs, fastPasses: true, edgeHubTokenFile: tokenFile, hubClock: () => nowMs,
      hubFetch: async (url) => {
        if (!String(url).endsWith('/api/health')) return new Response('{}', { status: 404 });
        asks++;
        return new Response(JSON.stringify({ pcOff, pc: { status: pcOff ? 'down' : 'ok' }, generatedAt: new Date(nowMs).toISOString() }));
      } });
    assert.equal(asks, asked);
    assert.equal(JSON.parse(readFileSync(options.stateFile, 'utf8')).pcOn, !off);
  }
});

test('test expiry never claims or clears a stop that happened close to its own write', async (t) => {
  for (const [label, offsetMs] of [['another writer, just before this write', 5], ['a board clock 30 s behind', -30_000]])
    await t.test(label, async (t) => {
      const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
      let row = issue;
      const route = `/api/issues/${issue.id}`;
      const { options } = await mockSweep(t, {
        '/api/companies/company/issues': [issue],
        [route]: ({ method }, body) => {
          if (method === 'PATCH') row = { ...row, status: body.status };
          return row;
        },
        [`${route}/activity`]: [{ action: 'heartbeat.cancelled', createdAt: new Date(at('05:20:00') + offsetMs).toISOString(),
          details: { source: 'issue_status_cancelled', issueId: issue.id, runId: 'near-run' } }],
      });
      const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
      assert.deepEqual(report.expiredTests, []);
      assert.deepEqual(report.testExpiryFailures, [{ id: issue.id, reason: 'run_stop_unverified' }]);
      assert.deepEqual(report.testExpiryStoppedRuns, [{ id: issue.id, runId: 'near-run' }]);
    });
});

test('test expiry never counts a stopped run with a blank runId as a clean expiry', async (t) => {
  for (const [label, fields, expected] of [
    ['empty runId', { entityId: 'run-live', runId: '' }, 'run-live'],
    ['space runId', { entityId: 'run-live', runId: '  ' }, 'run-live'],
    ['both blank', { entityId: '', runId: '' }, 'unknown'],
  ]) await t.test(label, async (t) => {
    const issue = { id: 'old-test', title: '[test] fixture', status: 'todo', createdAt: '2026-12-11T05:20:00Z' };
    let row = issue;
    const route = `/api/issues/${issue.id}`;
    const { options } = await mockSweep(t, {
      '/api/companies/company/issues': [issue],
      [route]: ({ method }, body) => {
        if (method === 'PATCH') row = { ...row, status: body.status };
        return row;
      },
      [`${route}/activity`]: [{ action: 'heartbeat.cancelled', createdAt: '2026-12-18T05:20:01Z', entityId: fields.entityId,
        details: { source: 'issue_status_cancelled', issueId: issue.id, runId: fields.runId } }],
    });
    const report = await sweepOnce({ ...options, writerKey: 'synthetic' });
    assert.deepEqual(report.expiredTests, []);
    assert.deepEqual(report.testExpiryStoppedRuns, [{ id: issue.id, runId: expected }]);
  });
});

test('review handover: the sweeper moves an opted-in job, and the older router leaves it alone', async (t) => {
  const head = 'c'.repeat(40);
  const issue = rrIssue({ status: 'todo', project: { name: 'Tools' }, assigneeAgentId: 'id-hermes-cloud', description: `Check ${head}. AUTHOR-AGENT: codex\nhttps://github.com/example/repo/pull/1`,
    kvLabels: { kind: 'review', handover: 'auto', author: 'codex', head, size: 'small', reviewer: 'hermes-cloud', risk: 'high' } });
  const m = await routerSweep(t, { issue, agents: [...rrAgents(), rrAgent('openclaw-cloud')], routerOptions: { reviewHandover: 'on' } });
  const first = await m.sweep();
  assert.deepEqual(first.reviewHandover.failures, []);
  assert.deepEqual(first.reviewHandover.onTime, ['JOSA-1']);
  assert.deepEqual([first.reviewRouter.pending, first.reviewRouter.asked], [[], []]);
  const later = await m.sweep(31 * RR_MIN);
  assert.deepEqual(later.reviewHandover.held.concat(later.reviewHandover.failures), []);
  assert.equal(later.reviewHandover.moved[0].to, 'openclaw-cloud');
  assert.equal(m.issue().assigneeAgentId, 'id-openclaw-cloud');
  assert.equal(m.reviewerName(), 'openclaw-cloud');
});

test('worker keys: warned at 14, 7, 3 and 1 days and once when run out, without showing key details', async (t) => {
  const { options } = await mockSweep(t, { '/api/companies/company/issues': [] });
  const DAY = 86_400_000;
  const start = options.nowMs;
  const file = join(mkdtempSync(join(tmpdir(), 'keys-')), 'worker-keys.json');
  const sha = 'a'.repeat(64);
  const save = async (keys) => writeFileSync(file, JSON.stringify({ keys }));
  const key = (days, over = {}) => ({ id: 'synthetic-id', sha256: sha, agent: '*', expiresAt: new Date(start + days * DAY).toISOString(), ...over });
  const sent = [];
  let works = true;
  const sweep = async (days, extra = {}) => {
    sent.length = 0;
    const report = await sweepOnce({ ...options, automationCheck: false, taskHygieneCheck: false, keyWarning: 'on',
      workerKeys: new WorkerKeyStore(file), nowMs: start + days * DAY,
      notify: (text) => { if (text.startsWith('🔑')) sent.push(text); return { sent: works }; }, ...extra });
    return report.keyWarnings;
  };
  await save([key(20), key(1, { revoked: true, agent: 'gone' })]);
  assert.deepEqual(await sweep(0), { read: true, lines: [] });
  works = false; // not sent: tried again on the next sweep
  await sweep(7);
  works = true;
  await sweep(7);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /PC worker key runs out at 2027-01-01 13:20 Perth, in 13 day/);
  assert.doesNotMatch(sent[0], /synthetic-id|aaaa/);
  await sweep(8);
  assert.equal(sent.length, 0);
  for (const day of [13, 17, 19, 20]) {
    await sweep(day);
    assert.equal(sent.length, 1, `day ${day}`);
    await sweep(day);
    assert.equal(sent.length, 0, `day ${day} again`);
  }
  // Quiet hours hold the message; a dry run and the off switch send nothing.
  await save([key(30, { agent: 'cloud-seat', profile: 'cloud' })]);
  await sweep(20 + 9 / 24);
  assert.equal(sent.length, 0);
  assert.equal((await sweep(21, { dryRun: true })).lines.length, 1);
  assert.equal(await sweep(21, { keyWarning: 'off' }), undefined);
  assert.equal(sent.length, 0);
  await sweep(21);
  assert.match(sent[0], /cloud worker \(cloud-seat\) key/);
  // An unreadable list is said once, and again only after it has been readable.
  writeFileSync(file, '{broken');
  await sweep(22);
  assert.match(sent[0], /can no longer be read/);
  await sweep(22);
  assert.equal(sent.length, 0);
  await save([key(90)]);
  await sweep(22);
  writeFileSync(file, '{broken');
  await sweep(22);
  assert.equal(sent.length, 1);
});

test('worker keys: the printed report says whether the key list was read', () => {
  const source = readFileSync(new URL('./paperclip-sweeper.mjs', import.meta.url), 'utf8');
  assert.match(source, /console\.log\(`\[paperclip-sweeper\] \$\{JSON\.stringify\(\{ dryRun[^\n]*keyWarnings: r\.keyWarnings/);
});

test('worker keys: a replaced key is quiet once it has run out, and a key with no date is said once', () => {
  const now = Date.parse('2027-01-10T06:00:00Z');
  const store = (keys) => ({ keys, loadError: null, hasKeys: () => keys.length > 0 });
  const old = { agent: '*', expiresAt: '2027-01-10T05:00:00Z' };
  const renewed = { agent: '*', expiresAt: '2027-04-10T05:00:00Z' };
  assert.equal(keyExpiryWarnings(store([old]), {}, now).lines.length, 1);
  assert.deepEqual(keyExpiryWarnings(store([old, renewed]), {}, now).lines, []);
  assert.equal(keyExpiryWarnings(store([old, { ...renewed, profile: 'cloud' }]), {}, now).lines.length, 1);
  assert.equal(keyExpiryWarnings(store([old, renewed]), {}, now - 2 * 86_400_000).lines.length, 1);
  const undated = keyExpiryWarnings(store([{ agent: '*' }]), {}, now);
  assert.equal(undated.lines.length, 1);
  assert.deepEqual(keyExpiryWarnings(store([{ agent: '*' }]), undated.next, now).lines, []);
  assert.deepEqual(keyExpiryWarnings(store([]), {}, now), { lines: [], next: { seen: false, sent: {}, unreadable: false } });
});

test('OpenClaw guards: one message per outage, one when it clears, and the next outage is told again', async (t) => {
  const { options } = await mockSweep(t, { '/api/companies/company/issues': [] });
  const MIN = 60_000;
  const noon = Date.parse('2026-12-24T04:00:00Z'); // 12:00 Perth
  const iso = (min) => new Date(noon + min * MIN).toISOString();
  const file = join(mkdtempSync(join(tmpdir(), 'guards-')), 'openclaw-guards.json');
  const missing = (...names) => `OpenClaw is running without its safety guard(s): ${names.join(', ')}.`;
  const unsure = "Could not confirm that OpenClaw's safety guards are loaded.";
  const save = (alert, since, at) => writeFileSync(file, JSON.stringify({ alert, since: iso(since), at: iso(at) }));
  const sent = [];
  let works = true;
  const sweep = async (min, extra = {}) => {
    sent.length = 0;
    const report = await sweepOnce({ ...options, automationCheck: false, taskHygieneCheck: false, keyWarning: 'off', openclawGuardsFile: file,
      nowMs: noon + min * MIN, notify: (text) => { if (text.startsWith('🛡️')) sent.push(text); return { sent: works }; }, ...extra });
    return report.openclawGuards;
  };
  assert.deepEqual(await sweep(0), { read: false, reason: 'ENOENT' });
  save(null, 0, 0);
  assert.deepEqual(await sweep(1), { read: true, state: 'ok', checkedAt: iso(0) });
  assert.equal(sent.length, 0);

  save(missing('vital-path-guard'), 5, 5);
  assert.equal((await sweep(10, { dryRun: true })).state, 'vital-path-guard');
  assert.equal(await sweep(10, { openclawGuardAlert: 'off' }), undefined);
  assert.equal(sent.length, 0);
  works = false; // not sent: tried again on the next sweep
  await sweep(10);
  works = true;
  await sweep(10);
  assert.deepEqual(sent, ['🛡️ OpenClaw is running without a safety guard (vital-path-guard) since 12:05 pm Perth. Jobs are still running. Last checked 12:05 pm Perth.']);
  // More jobs, a slow moment and a damaged file in the same outage stay quiet.
  for (const [alert, since, at] of [[missing('vital-path-guard'), 5, 30], [unsure, 40, 60], [missing('vital-path-guard'), 65, 70]]) {
    save(alert, since, at);
    await sweep(at + 1);
    assert.equal(sent.length, 0);
  }
  writeFileSync(file, '{broken');
  assert.deepEqual(await sweep(75), { read: false, reason: 'damaged' });
  assert.equal(sent.length, 0);
  save(missing('vital-path-guard', 'shared-guard'), 80, 80); // a second guard drops out
  await sweep(81);
  assert.match(sent[0], /without safety guards \(vital-path-guard, shared-guard\) since 1:20 pm/);
  save(null, 90, 90);
  await sweep(91);
  assert.deepEqual(sent, ["🛡️ OpenClaw's safety guards were all loaded at the last check, 1:30 pm Perth."]);
  await sweep(95);
  assert.equal(sent.length, 0);

  save(missing('vital-path-guard'), 100, 100);
  await sweep(101);
  assert.match(sent[0], /since 1:40 pm Perth/);
  save(null, 110, 110);
  await sweep(10 * 60); // 22:00: quiet hours hold it
  assert.equal(sent.length, 0);
  await sweep(20 * 60); // 08:00 the next day
  assert.match(sent[0], /all loaded at the last check, 1:50 pm on 2026-12-24 Perth/);
});

test('OpenClaw version: the first is only remembered, each change is told once, and quiet hours or a failed send hold it', async (t) => {
  const { options } = await mockSweep(t, { '/api/companies/company/issues': [] });
  const noon = Date.parse('2026-12-24T04:00:00Z'); // 12:00 Perth
  const file = join(mkdtempSync(join(tmpdir(), 'guards-')), 'openclaw-guards.json');
  const save = (version) => writeFileSync(file, JSON.stringify({ alert: null, since: new Date(noon).toISOString(), at: new Date(noon).toISOString(), version }));
  let works = true;
  const sweep = async (min, extra = {}) => {
    const sent = [];
    await sweepOnce({ ...options, automationCheck: false, taskHygieneCheck: false, keyWarning: 'off', openclawGuardsFile: file,
      nowMs: noon + min * 60_000, notify: (text) => { if (text.startsWith('ℹ️')) sent.push(text); return { sent: works }; }, ...extra });
    return sent;
  };
  const changed = (from, to) => [`ℹ️ OpenClaw's version changed from ${from} to ${to}. If nobody planned an update, ask Claude in the main chat to check it.`];
  assert.deepEqual(await sweep(0), []); // no file yet
  save(undefined); // saved by an older wrapper
  assert.deepEqual(await sweep(5), []);
  save('2026.12.12');
  assert.deepEqual(await sweep(10), []);
  save('2026.12.20');
  assert.deepEqual(await sweep(15, { openclawVersionNotice: 'off' }), []);
  assert.deepEqual(await sweep(15, { dryRun: true }), []);
  assert.deepEqual(await sweep(11 * 60), []); // 23:00: held
  works = false;
  assert.equal((await sweep(20 * 60)).length, 1);
  works = true;
  assert.deepEqual(await sweep(20 * 60 + 5), changed('2026.12.12', '2026.12.20'));
  assert.deepEqual(await sweep(20 * 60 + 10), []);
  writeFileSync(file, '{broken');
  assert.deepEqual(await sweep(20 * 60 + 15), []);
  save('not a version');
  assert.deepEqual(await sweep(20 * 60 + 20), []);
  save('2026.12.12'); // an undo is a change too
  assert.deepEqual(await sweep(20 * 60 + 25), changed('2026.12.20', '2026.12.12'));
  assert.deepEqual(openclawVersionNotice(join(file, 'none'), '1.0'), { text: null, next: '1.0' });
});

test('OpenClaw guards: a single slow check is quiet, a lasting one is told, and an old result is not called current', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'guards-')), 'openclaw-guards.json');
  const noon = Date.parse('2026-12-24T04:00:00Z');
  const at = (min) => new Date(noon + min * 60_000).toISOString();
  const unsure = "Could not confirm that OpenClaw's safety guards are loaded.";
  const look = (saved, prev, min) => {
    writeFileSync(file, JSON.stringify(saved));
    return openclawGuardNotice(file, prev, noon + min * 60_000);
  };
  // One slow check, however often it is read, and two jobs in the same slow moment.
  let seen = look({ alert: unsure, since: at(0), at: at(0) }, {}, 1);
  assert.equal(seen.text, null);
  seen = look({ alert: unsure, since: at(0), at: at(0) }, seen.next, 60);
  assert.equal(seen.text, null);
  assert.equal(look({ alert: unsure, since: at(0), at: at(0.1) }, {}, 1).text, null);
  // A later check agrees, or checks 15 minutes apart agree.
  const told = look({ alert: unsure, since: at(0), at: at(5) }, seen.next, 61);
  assert.match(told.text, /^Could not confirm .* since 12:00 pm Perth\. OpenClaw may be slow or unreachable\. Jobs are still running/);
  assert.match(look({ alert: unsure, since: at(0), at: at(15) }, {}, 16).text, /^Could not confirm/);
  assert.equal(look({ alert: unsure, since: at(0), at: at(20) }, told.next, 62).text, null);
  // A guard then named as missing is new. A good check in between starts the wait again.
  const missing = 'OpenClaw is running without its safety guard(s): shared-guard, Not Safe!.';
  assert.match(look({ alert: missing, since: at(30), at: at(30) }, told.next, 62).text, /a safety guard \(shared-guard\)/);
  assert.equal(look({ alert: unsure, since: at(40), at: at(40) }, seen.next, 41).text, null);
  const stale = look({ alert: missing, since: at(30), at: at(30) }, {}, 26 * 60).text;
  assert.match(stale, /^OpenClaw was running without .* from 12:30 pm on 2026-12-24 Perth\. No job has checked since/);
  assert.doesNotMatch(stale, /still running/);
  for (const bad of [null, [], { alert: 5, since: at(0), at: at(0) }, { alert: missing, since: 'x', at: at(0) }]) {
    assert.deepEqual(look(bad, told.next, 1), { report: { read: false, reason: 'damaged' }, text: null, next: told.next });
  }
});

test('OpenClaw guards: the printed report says whether the saved check was read', () => {
  const source = readFileSync(new URL('./paperclip-sweeper.mjs', import.meta.url), 'utf8');
  assert.match(source, /console\.log\(`\[paperclip-sweeper\] \$\{JSON\.stringify\(\{ dryRun[^\n]*openclawGuards: r\.openclawGuards/);
});

test('agent drift: an agent out of credits is logged instead of announced, a broken one is still announced', async (t) => {
  for (const [stdoutExcerpt, credits] of [["You've hit your weekly limit · resets Dec 24, 8am (Australia/Perth) · out of usage credits", true], ['TypeError: boom', false]]) {
    const now = Date.now();
    const done = { id: 'run-new', agentId: 'a1', status: 'failed', createdAt: new Date(now - 60_000).toISOString(), finishedAt: new Date(now).toISOString() };
    const { options } = await lockSweep(t, { agentStatus: 'error', companyRuns: [done],
      runs: { 'run-old': { id: 'run-old', status: 'failed', finishedAt: '2026-12-12T04:30:00Z' }, 'run-new': { ...done, stdoutExcerpt } } });
    const report = await sweepOnce(options);
    assert.deepEqual(report.outOfCredits, credits ? ['claude-cli'] : []);
    assert.equal(report.agentDrift.length, credits ? 0 : 1);
  }
});

test('default allowAgentTaskOps: closes ordinary and owner-marked admin close requests, and holds a clinical one in both modes', async (t) => {
  const clinIssue = { ...crIssue, labels: [{ name: 'Clinical' }], kvLabels: { needs: 'josh' } };
  const byClin = await closeSweep(t, { issue: clinIssue, comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })] });
  const clinRes = await sweepOnce({ ...byClin.options, closeRequestAgentIds: 'a2' });
  assert.deepEqual(clinRes.closeRequests.held, [{ issueId: 'C1', reason: 'owner_closes_only' }]);
  assert.equal(clinRes.closeRequests.closed.length, 0);

  const byAdmin = await closeSweep(t, { issue: { ...crIssue, kvLabels: { needs: 'josh', owner_only: 'true' } }, comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })] });
  const adminRes = await sweepOnce({ ...byAdmin.options, closeRequestAgentIds: 'a2' });
  assert.deepEqual(adminRes.closeRequests.held, []);
  assert.equal(adminRes.closeRequests.closed.length, 1);

  // PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS=0 restores the legacy hold.
  const strictClin = await closeSweep(t, { issue: clinIssue, comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })] });
  const strictRes = await sweepOnce({ ...strictClin.options, closeRequestAgentIds: 'a2', allowAgentTaskOps: false });
  assert.deepEqual(strictRes.closeRequests.held, [{ issueId: 'C1', reason: 'owner_closes_only' }]);
  assert.equal(strictRes.closeRequests.closed.length, 0);

  const nonClin = { ...crIssue, labels: [], kvLabels: {}, assigneeUserId: 'josh', assigneeAgentId: null };
  const byAgent = await closeSweep(t, { issue: nonClin, comments: [crNote(`CLOSE-REQUEST: done\n${PROOF}`, { authorUserId: null, authorAgentId: 'a2' })] });
  const res = await sweepOnce({ ...byAgent.options, closeRequestAgentIds: 'a2' });
  assert.deepEqual(res.closeRequests.held, []);
  assert.equal(res.closeRequests.closed.length, 1);

  const m = await retryCapSweep(t, {
    comments: [...rcRecent, { id: 'p1', authorType: 'agent', authorAgentId: 'a1', createdAt: '2026-12-12T04:05:00Z', body: '[PROOF] command=npm-test exit_code=0 scope=assignment' }],
  });
  const r2 = await sweepOnce(m.options);
  assert.deepEqual(r2.retryCapped, []);
  assert.equal(r2.retryCap.closed?.length, 1);
  assert.ok(m.capWrites().some(([method, , body]) => method === 'PATCH' && body?.status === 'done'));
  assert.ok(!m.capWrites().some(([method, , body]) => method === 'PATCH' && body?.status === 'blocked'));
});

// --- Codex P1/P2 on PR #566: completion evidence and proof-free closures under allowAgentTaskOps ---
const nb28 = await import('./paperclip-sweeper.mjs');
function nb28RetryCall(issue, comments, activity = []) {
  const patches = [];
  const call = async (method, route, body) => {
    if (method === 'PATCH') { patches.push(body); return { statusCode: 200, json: { ...issue, status: body.status } }; }
    if (route.endsWith('/comments')) return { statusCode: 200, json: comments };
    if (route.endsWith('/activity')) return { statusCode: 200, json: activity };
    return { statusCode: 200, json: issue };
  };
  return { call, patches };
}
const nb28Proof = (line) => ({ id: 'p1', authorType: 'agent', authorAgentId: 'a1', createdAt: '2026-12-12T05:15:00Z', body: line });
test('retry cap (P1): a scope=preflight [PROOF] never auto-closes unfinished work; the flag off leaves it blocked', async () => {
  const comments = [...rcRecent, nb28Proof('[PROOF] command=preflight exit_code=0 scope=preflight')];
  const { call, patches } = nb28RetryCall(rcIssue, comments);
  const report = {};
  await nb28.runRetryCapPass({ report, issues: [rcIssue], call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.ok(!patches.some((b) => b.status === 'done'), 'a preflight proof must never close a task');
  // With agent task ops allowed (the default) the task is put back to todo, never parked as blocked.
  assert.deepEqual(patches.map((b) => b.status), ['todo']);
  assert.equal(report.retryCap.closed, undefined);

  const strict = nb28RetryCall(rcIssue, comments);
  const strictReport = {};
  await nb28.runRetryCapPass({ report: strictReport, issues: [rcIssue], call: strict.call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: false } });
  assert.ok(!strict.patches.some((b) => b.status === 'done'));
  assert.deepEqual(strict.patches.map((b) => b.status), ['blocked']);
});
test('retry cap (P1): assignment-scoped completion proof closes the task as done', async () => {
  const comments = [...rcRecent, nb28Proof('[PROOF] command=npm-test exit_code=0 scope=assignment')];
  const { call, patches } = nb28RetryCall(rcIssue, comments);
  const report = {};
  await nb28.runRetryCapPass({ report, issues: [rcIssue], call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.deepEqual(patches.map((b) => b.status), ['done']);
  assert.equal(report.retryCap.closed.length, 1);
});
test('retry cap (P1): a clinical task with valid proof is held in both modes, and without proof is parked, not requeued', async () => {
  const clinIssue = { ...rcIssue, labels: [{ name: 'Clinical' }], kvLabels: { needs: 'josh' } };
  const comments = [...rcRecent, nb28Proof('[PROOF] command=npm-test exit_code=0 scope=assignment')];
  const { call, patches } = nb28RetryCall(clinIssue, comments);
  const report = {};
  await nb28.runRetryCapPass({ report, issues: [clinIssue], call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.deepEqual(patches, []);
  assert.deepEqual(report.retryCap.held, [{ issueId: clinIssue.id, reason: 'owner_closes_only' }]);
  const unproven = nb28RetryCall(clinIssue, rcRecent);
  await nb28.runRetryCapPass({ report: {}, issues: [clinIssue], call: unproven.call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.deepEqual(unproven.patches.map((b) => b.status), ['blocked']);

  const strict = nb28RetryCall(clinIssue, comments);
  const strictReport = {};
  await nb28.runRetryCapPass({ report: strictReport, issues: [clinIssue], call: strict.call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: false } });
  assert.ok(!strict.patches.some((b) => b.status === 'done'), 'the flag off never closes a clinical task on proof');
  assert.equal(strictReport.retryCap.closed, undefined);
});
test('retry cap: an actively running task is held, never written', async () => {
  const locked = { ...rcIssue, executionRunId: 'run-live' };
  const comments = [...rcRecent, nb28Proof('[PROOF] command=npm-test exit_code=0 scope=assignment')];
  const { call, patches } = nb28RetryCall(locked, comments);
  const report = {};
  await nb28.runRetryCapPass({ report, issues: [locked], call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28', nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: true } });
  assert.deepEqual(patches, []);
  assert.deepEqual(report.retryCap.held, [{ issueId: locked.id, reason: 'execution_locked' }]);
});
test('proof reopen (P2): agent proof-free done closures persist when agent task ops are allowed, legacy reopen when =0', () => {
  const nowMs = Date.parse('2026-12-12T05:20:00Z');
  const done = { id: 'D1', status: 'done', assigneeAgentId: 'a1', completedAt: '2026-12-12T05:00:00Z' };
  const other = { id: 'D2', status: 'todo', assigneeAgentId: 'a1' };
  assert.equal(nb28.proofReopenMode({}), 'off');
  assert.equal(nb28.proofReopenMode({ PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: '1' }), 'off');
  assert.equal(nb28.proofReopenMode({ PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: '0' }), 'on');
  assert.equal(nb28.proofReopenMode({ PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: 'false', PAPERCLIP_PROOF_REOPEN: 'report' }), 'report');
  assert.equal(nb28.proofReopenMode({}, { allowAgentTaskOps: false }), 'on');
  assert.deepEqual(nb28.doneWithoutProofCandidates([done, other], {}, nowMs, {}, {}), []);
  assert.deepEqual(nb28.doneWithoutProofCandidates([done, other], {}, nowMs, {}, { PAPERCLIP_GUARD_ALLOW_AGENT_TASK_OPS: '0' }), [done]);
  assert.deepEqual(nb28.doneWithoutProofCandidates([done, other], {}, nowMs, { allowAgentTaskOps: false }, {}), [done]);
  assert.equal(other.status, 'todo');
});
test('close request: default allowAgentTaskOps closes CLOSE-REQUEST: done without proof_missing or synthetic [PROOF]', async (t) => {
  const m = await closeSweep(t, { comments: [crNote('CLOSE-REQUEST: done')] });
  const res = await sweepOnce(m.options);
  assert.deepEqual(res.closeRequests.held, []);
  assert.equal(res.closeRequests.closed.length, 1);
  const patch = m.crWrites().find(([method, , body]) => method === 'PATCH' && body?.status === 'done');
  assert.ok(patch);
  assert.equal(patch[2].comment.includes('[PROOF]'), false);
});

// --- antigravity review on PR #566: fence/checkout scoping, per-run cap, report-mode candidates ---
const nb28Done = '[PROOF] command=npm-test exit_code=0 scope=assignment';
async function nb28Retry(issues, commentsById, { activity = [], options = {}, rereadOverride = null } = {}) {
  const patches = [];
  const activityReads = [];
  const list = Array.isArray(issues) ? issues : [issues];
  let listServed = false;
  const call = async (method, route, body) => {
    const id = decodeURIComponent(route.split('/')[3] ?? '');
    const issue = list.find((i) => i.id === id);
    if (method === 'PATCH') { patches.push({ id, ...body }); return { statusCode: 200, json: { ...issue, status: body.status } }; }
    if (route.endsWith('/comments')) { listServed = true; return { statusCode: 200, json: commentsById[id] ?? commentsById }; }
    if (route.endsWith('/activity')) { activityReads.push(id); return { statusCode: 200, json: activity }; }
    if (listServed && rereadOverride) return { statusCode: 200, json: rereadOverride(issue) };
    return { statusCode: 200, json: issue };
  };
  const report = {};
  await nb28.runRetryCapPass({ report, issues: list, call, dryRun: false, writerKey: 'synthetic', estopFile: '/nonexistent-nb28',
    nowMs: at('05:20:00'), options: { retryCap: 'apply', allowAgentTaskOps: true, ...options } });
  return { report, patches, activityReads };
}
test('retry cap (antigravity): completion proof inside a fenced code block or before the latest checkout never auto-closes', async () => {
  // With agent task ops allowed (the default) an unproven task goes back to todo, never parked as blocked.
  // The safety property under test is unchanged: no fenced, stale or overtaken proof ever closes a task.
  const fenced = [...rcRecent, nb28Proof('Example of the expected line:\n' + '```' + '\n' + nb28Done + '\n' + '```')];
  const a = await nb28Retry(rcIssue, fenced);
  assert.deepEqual(a.patches.map((b) => b.status), ['todo']);
  assert.deepEqual(a.activityReads, [], 'no /activity fetch when no unfenced completion proof exists');

  const tilde = [...rcRecent, nb28Proof('~~~\n' + nb28Done + '\n~~~')];
  assert.deepEqual((await nb28Retry(rcIssue, tilde)).patches.map((b) => b.status), ['todo']);

  // Indented tilde fence.
  const indentedTilde = [...rcRecent, nb28Proof('  ~~~\n  ' + nb28Done + '\n  ~~~')];
  assert.deepEqual((await nb28Retry(rcIssue, indentedTilde)).patches.map((b) => b.status), ['todo']);

  // Four-backtick fence containing an inner three-backtick fence.
  const fourTick = [...rcRecent, nb28Proof('````markdown\n```\n' + nb28Done + '\n````')];
  assert.deepEqual((await nb28Retry(rcIssue, fourTick)).patches.map((b) => b.status), ['todo']);

  // Closing fence with trailing text must not close the fence and expose quoted proof.
  const trailingClose = [...rcRecent, nb28Proof('```\nexample\n```end\n' + nb28Done + '\n```')];
  assert.deepEqual((await nb28Retry(rcIssue, trailingClose)).patches.map((b) => b.status), ['todo']);

  // Inline backtick span at line start (CommonMark forbids backticks in backtick info strings) must not swallow real proof below.
  const inlineSpan = [...rcRecent, nb28Proof('```note```\n' + nb28Done)];
  assert.deepEqual((await nb28Retry(rcIssue, inlineSpan)).patches.map((b) => b.status), ['done']);

  // Proof posted before a later checkout belongs to the earlier assignment.
  const stale = [...rcRecent, { ...nb28Proof(nb28Done), createdAt: '2026-12-12T04:30:00Z' }];
  const b = await nb28Retry(rcIssue, stale, { activity: [{ action: 'issue.checked_out', createdAt: '2026-12-12T05:00:00Z' }] });
  assert.deepEqual(b.patches.map((p) => p.status), ['todo']);

  // Proof posted before an assigneeAgentId change event belongs to the prior assignee.
  const reassigned = [{ action: 'issue.updated', createdAt: '2026-12-12T05:00:00Z',
    details: { changes: { assigneeAgentId: { from: 'a0', to: 'a1' } } } }];
  const rBefore = await nb28Retry(rcIssue, stale, { activity: reassigned });
  assert.deepEqual(rBefore.patches.map((p) => p.status), ['todo']);

  // The same proof after that checkout or reassignment is current and closes the task.
  const fresh = [...rcRecent, { ...nb28Proof(nb28Done), createdAt: '2026-12-12T05:15:00Z' }];
  const c = await nb28Retry(rcIssue, fresh, { activity: [{ action: 'issue.checked_out', createdAt: '2026-12-12T05:00:00Z' }] });
  assert.deepEqual(c.patches.map((p) => p.status), ['done']);
  const rAfter = await nb28Retry(rcIssue, fresh, { activity: reassigned });
  assert.deepEqual(rAfter.patches.map((p) => p.status), ['done']);

  // An automation close note after (or at the same ms as) a proof line invalidates it.
  const closeAfterProof = [
    ...fresh,
    { id: 'auto-1', authorType: 'system', createdAt: '2026-12-12T05:16:00Z',
      body: 'Closed as done by the sweeper.' },
  ];
  const closedAfter = await nb28Retry(rcIssue, closeAfterProof, { activity: [{ action: 'issue.checked_out', createdAt: '2026-12-12T05:00:00Z' }] });
  assert.deepEqual(closedAfter.patches.map((p) => p.status), ['todo']);

  // Without a readable activity feed, stale proof cannot be ruled out: the task is held, never written.
  const d = await nb28Retry(rcIssue, fresh, { activity: null });
  assert.deepEqual(d.patches, []);
  assert.deepEqual(d.report.retryCap.held, [{ issueId: rcIssue.id, reason: 'activity_unavailable' }]);

  // Re-read drift in executionLockedAt or updatedAt holds issue_changed without patching.
  const driftLock = await nb28Retry(rcIssue, fresh, { rereadOverride: (i) => ({ ...i, executionLockedAt: '2026-12-12T05:19:00Z' }) });
  assert.deepEqual(driftLock.patches, []);
  assert.deepEqual(driftLock.report.retryCap.held, [{ issueId: rcIssue.id, reason: 'issue_changed' }]);
  const driftUpdated = await nb28Retry(rcIssue, fresh, { rereadOverride: (i) => ({ ...i, updatedAt: '2026-12-12T05:19:30Z' }) });
  assert.deepEqual(driftUpdated.patches, []);
  assert.deepEqual(driftUpdated.report.retryCap.held, [{ issueId: rcIssue.id, reason: 'issue_changed' }]);
});
test('close request (legacy): proof inside a fenced code block is held as proof_missing', async (t) => {
  const m = await closeSweep(t, { comments: [crNote('CLOSE-REQUEST: done\n```\n' + PROOF + '\n```')] });
  const res = await sweepOnce({ ...m.options, allowAgentTaskOps: false });
  assert.deepEqual(res.closeRequests.held, [{ issueId: 'C1', reason: 'proof_missing' }]);
  assert.deepEqual(m.crWrites(), []);
});
test('retry cap (antigravity): completedWork auto-closes respect cfg.maxPerRun and are listed in rc.candidates in report mode', async () => {
  const issues = ['R1', 'R2', 'R3'].map((id) => ({ ...rcIssue, id, identifier: 'JOSA-' + id }));
  const comments = Object.fromEntries(issues.map((i) => [i.id, [...rcRecent, nb28Proof(nb28Done)]]));
  const capped = await nb28Retry(issues, comments, { options: { retryCapMaxPerRun: 1 } });
  assert.equal(capped.patches.filter((p) => p.status === 'done').length, 1);
  assert.equal(capped.report.retryCap.closed.length, 1);
  assert.equal(capped.report.retryCap.held.filter((h) => h.reason === 'per_run_cap').length, 2);

  const report = await nb28Retry(issues, comments, { options: { retryCap: 'report' } });
  assert.deepEqual(report.patches, []);
  assert.equal(report.report.retryCap.candidates.length, 3);
  assert.ok(report.report.retryCap.candidates.every((c) => c.action === 'close_done'));
});

test('fast-passes (F17): parseSweeperArgs and sweepOnce run recovery passes and skip slow digests/audits', async (t) => {
  const parsed = parseSweeperArgs(['node', 'paperclip-sweeper.mjs', '--apply-usage-retry', '--fast-passes']);
  assert.equal(parsed.fastPasses, true);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.applyUsageRetry, true);
  assert.equal(parsed.closeOnly, false);

  const { createServer } = await import('node:http');
  const hits = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    hits.push(`${req.method} ${url.pathname}`);
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/worker-leases/status') {
      return res.end(JSON.stringify({ ok: true, activeLeases: [{ leaseId: 'L-exp', issueId: 'I-exp', expiresAt: 1 }] }));
    }
    if (url.pathname.endsWith('/agents')) return res.end(JSON.stringify([{ id: 'a1', name: 'codex', status: 'idle' }]));
    if (url.pathname.includes('/heartbeat-runs')) return res.end(JSON.stringify([]));
    if (url.pathname.includes('/issues')) {
      const st = url.searchParams.get('status') || '';
      if (st.includes('blocked')) {
        return res.end(JSON.stringify([
          { id: 'I-blocked', identifier: 'JOSA-B1', status: 'blocked', assigneeAgentId: 'a1', updatedAt: '2026-12-01T00:00:00Z' },
        ]));
      }
      return res.end(JSON.stringify([]));
    }
    return res.end(JSON.stringify({}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const state = {};
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tempDir = mkdtempSync(join(tmpdir(), 'sweeper-fast-'));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const res = await sweepOnce({
    paperclipPort: port,
    sidecarPort: port,
    companyId: 'c1',
    writerKey: 'writer-key-fixture',
    briefIssueId: 'daily-1',
    agentOpsProjectId: 'ops-1',
    spendIssueId: 'hub-1',
    stateFile: join(tempDir, 'state.json'),
    nowMs: Date.parse('2026-12-29T00:00:00Z'), // 08:00 AWST: brief & spend would be due in full sweep
    fastPasses: true,
    forceDigest: true,
    forceSpotAudit: true,
    state,
    notify: async () => { throw new Error('fast pass must not send slow digests'); },
  });

  assert.equal(res.fastPasses, true);
  assert.deepEqual(res.expiredLeaseCandidates, [{ leaseId: 'L-exp', issueId: 'I-exp' }]);
  assert.ok(res.staleLocks);
  assert.ok(res.queuedHolds);
  assert.ok(res.closeRequests);
  assert.ok(res.hubClearedAlerts);
  assert.ok(res.retryCap);
  assert.ok(res.repeatBlock);
  // Slow digests/audits skipped:
  assert.equal(res.morningBrief, null);
  assert.equal(res.spendSummary, undefined);
  assert.deepEqual(res.spotAuditIds, []);
  assert.equal(res.automationCheck, undefined);
  assert.equal(res.taskHygiene, undefined);
  assert.equal(res.ownerSuggestions, undefined);
  assert.equal(res.reviewRouter, undefined);
  assert.equal(state.lastSweepAt, undefined);
  assert.ok(state.lastFastSweepAt);
  assert.equal(hits.some((h) => h.includes('/I-blocked/activity')), false);
});

test('cancelled retry cannot mask an earlier routed adapter credit refusal on first sweep', async t => {
  const now = at('06:00:00');
  const runs = [
    {id:'retry',agentId:'ag-codex',status:'cancelled',finishedAt:new Date(now-1000).toISOString()},
    ...[1,2,3,4,5,6].map(n => ({id:'restart'+n,issueId:'old-job',agentId:'ag-codex',status:'failed',errorCode:'adapter_failed',
      finishedAt:new Date(now-1000-n*1000).toISOString()})),
    {id:'refused',issueId:'old-job',agentId:'ag-codex',status:'failed',errorCode:'adapter_failed',
      finishedAt:new Date(now-7200000).toISOString()},
  ];
  const mock = await reassignSweep(t,{issues:[],runs});
  mock.routes['/api/issues/old-job/comments'] = [{authorType:'agent',authorAgentId:'ag-codex',
    createdByRunId:'refused',issueId:'old-job',
    body:'[HERMES_ROUTE cid=c1 hops=1 visited=codex mode=dispatch]\n[codex] Run exited 1:\nerror: Your AI credits balance is too low to continue.'}];
  for (const [k,v] of Object.entries({PAPERCLIP_AVAILABILITY:'report',PAPERCLIP_AVAILABILITY_FILE:join(mock.estopDir,'snapshot')})) {
    const before = process.env[k];
    t.after(() => { if (before == null) delete process.env[k]; else process.env[k] = before; });
    process.env[k] = v;
  }
  const report = await sweepOnce({...mock.options,nowMs:now});
  assert.equal(report.availability.find(a => a.name === 'codex').reason,'no_credit');
  assert.equal(mock.writes().length,0);
});

test('allowance hold moves only unstarted, unpinned work and persists across a missing feed', async t => {
  const now = at('06:00:00');
  const issue = { id:'quota-task', identifier:'JOSA-11111', title:'Read public notes', status:'todo',
    projectId:'ops', assigneeAgentId:'ag-codex', updatedAt:new Date(now - 60000).toISOString() };
  const runs = [{ id:'refused', agentId:'ag-codex', status:'failed', errorCode:'provider_quota',
    finishedAt:new Date(now - 10000).toISOString() }];
  const mock = await reassignSweep(t, { issues:[issue], runs });
  const env = { PAPERCLIP_WORKING_AGENTS:'on', PAPERCLIP_STUCK_REASSIGN:'allowance-only', PAPERCLIP_AVAILABILITY:'report',
    PAPERCLIP_AVAILABILITY_FILE:join(mock.estopDir, 'availability.json') };
  for (const [k,v] of Object.entries(env)) {
    const before = process.env[k];
    t.after(() => { if (before == null) delete process.env[k]; else process.env[k] = before; });
    process.env[k] = v;
  }
  const sweep = () => sweepOnce({...mock.options, nowMs:now, stuckReassignApply:true,
    pcHealth:{ok:true,checkedAt:new Date(now).toISOString()}});
  mock.routes['/api/issues/quota-task/runs'] = [];
  mock.routes['/api/issues/quota-task/activity'] = [];
  const preview = await sweep();
  assert.equal(preview.availability.find(a => a.name === 'codex').blocked,true);
  assert.equal(mock.writes().length,0);
  process.env.PAPERCLIP_AVAILABILITY = 'on';
  runs.length = 0;
  const current = mock.current[issue.id];
  current.kvLabels.pinned = 'true';
  await sweep();
  delete current.kvLabels.pinned;
  current.description = 'For codex only: nobody else can do this.';
  await sweep();
  delete current.description;
  current.startedAt = issue.updatedAt;
  await sweep();
  delete current.startedAt;
  current.metadata = {skills:['unavailable-skill']};
  await sweep();
  delete current.metadata;
  assert.equal(mock.writes().length,0);
  // josh, 31 Dec 2026: work a person gave to an agent moves too, once that agent is out of usage.
  current.createdByUserId = 'person';
  current.kvLabels.for = 'codex';
  const result = await sweep();
  assert.equal(result.stuckReassign.reassigned.length,1,JSON.stringify(result.stuckReassign));
  assert.notEqual(mock.current[issue.id].kvLabels.for,'codex');
  assert.notEqual(mock.current[issue.id].assigneeAgentId,issue.assigneeAgentId);
});

test('a task parked for lack of usage moves once, unless work was done, and goes back when usage returns', async t => {
  const now = at('06:00:00');
  const iso = (ms) => new Date(now + ms).toISOString();
  const refusal = { authorAgentId:'ag-codex', createdAt:iso(-290000),
    body:'[codex] Run exited 1:\nerror: Your AI credits balance is too low to continue.' };
  const parked = { owner:{agentId:'ag-codex'}, action:'This agent has run out of usage. The task moves to another agent.' };
  const saved = {};
  t.after(() => { for (const [k,v] of Object.entries(saved)) if (v == null) delete process.env[k]; else process.env[k] = v; });
  const setup = async ({ comments=[refusal], reason='no_credit', nextCheck=now+3600000, ran=60000, status='failed', errorCode, extra, record, laterLeases, beat, polled, local, pcHealth={ok:true,checkedAt:iso(0)} }={}) => {
    const issue = { id:'parked-task', identifier:'JOSA-22222', title:'Read public notes', status:'blocked', projectId:'ops',
      assigneeAgentId:'ag-codex', startedAt:iso(-400000), updatedAt:iso(-280000), unblockDescriptor:parked, ...extra };
    const mock = await reassignSweep(t, { issues:[issue], runs:[],
      ...(beat && { agents:LIVE_AGENTS.map(a => ({ ...a, lastHeartbeatAt:iso(beat), ...(a.name==='hermes-cloud' && { status:'paused' }), ...(a.name==='hermes-local' && local) })) }),
      ...(polled && { leases:{ activeLeases:[], lastPoll:{ pc:{ at:now+polled, workerId:'desk' } } } }) });
    const file = join(mock.estopDir,'availability.json');
    const blocked = reason !== 'available';
    writeFileSync(file, JSON.stringify({ checkedAt:now, agents:[], pools:{'agent:ag-codex':{reason,at:now-300000,blocked,count:1,until:null,nextCheck:blocked?nextCheck:null}} }));
    for (const [k,v] of Object.entries({ PAPERCLIP_WORKING_AGENTS:'on', PAPERCLIP_STUCK_REASSIGN:'allowance-only',
      PAPERCLIP_AVAILABILITY:'on', PAPERCLIP_AVAILABILITY_FILE:file })) {
      if (!(k in saved)) saved[k] = process.env[k];
      process.env[k] = v;
    }
    mock.routes['/api/issues/parked-task/runs'] = [{id:'r1',agentId:'ag-codex',status,errorCode,startedAt:iso(-300000-ran),finishedAt:iso(-300000)}];
    mock.routes['/api/issues/parked-task/activity'] = [];
    mock.routes['/api/issues/parked-task/comments'] = comments;
    if (record) mock.routes['/api/heartbeat-runs/r1'] = record;
    let leaseReads = 0;
    if (laterLeases) mock.routes['/worker-leases/status'] = () => ({ activeLeases: ++leaseReads === 1 ? [] : laterLeases });
    const report = await sweepOnce({...mock.options, nowMs:now, stuckReassignApply:true, pcHealth});
    return { report, saved:mock.current['parked-task'] };
  };
  const moved = await setup();
  assert.equal(moved.report.stuckReassign.reassigned.length,1,JSON.stringify(moved.report.stuckReassign));
  assert.notEqual(moved.saved.assigneeAgentId,'ag-codex');
  assert.equal(moved.saved.status,'todo');
  for (const worked of [{comments:[refusal,{...refusal,body:'Pushed the first half.'}]},{ran:1200000},{status:'timed_out',extra:{kvLabels:{read_only:'false'}}}]) {
    const kept = await setup(worked);
    assert.deepEqual(kept.report.stuckReassign.held.map(h => h.reason),['has_started_before']);
    assert.equal(kept.saved.status,'blocked');
  }
  // JOSA-2512: with no health record, the PC worker's own poll shows the PC is on, whatever Hermes Local's last job did.
  const quietPc = { pcHealth:null, beat:-3*3600000 };
  // A job that the launcher held ends cleanly, and its full record must prove that nothing was started.
  const record = { id:'r1', agentId:'ag-codex', status:'succeeded', resultJson:{ stderr:`[remote-run] availability_hold\n${NEVER_STARTED}\n` } };
  const clean = { status:'succeeded', ran:4000, comments:[] };
  assert.equal((await setup({ ...clean, record })).report.stuckReassign.reassigned.length,1);
  for (const weak of [undefined,{...record,id:'r2'},{...record,agentId:'ag-other'},{...record,resultJson:{stderr:`${NEVER_STARTED}\nmore`}},{...record,resultJson:null}])
    assert.deepEqual((await setup({ ...clean, record:weak })).report.stuckReassign.held.map(h => h.reason),['has_started_before']);
  assert.equal((await setup({ ...quietPc, polled:-60000 })).report.stuckReassign.reassigned.length,1);
  assert.equal((await setup({ pcHealth:null, beat:-60000, local:{ status:'error' }, polled:-60000 })).report.stuckReassign.reassigned.length,1);
  assert.deepEqual((await setup({ ...quietPc, polled:-3600000 })).report.stuckReassign.refused.map(r => r.reason),['no_eligible_fallback_agent']);
  // JOSA-2501: a read-only job whose test run only timed out can safely start again elsewhere, but not once its agent answered.
  const readOnly = { status:'timed_out', ran:606000, extra:{ kvLabels:{ read_only:'true' } } };
  assert.equal((await setup(readOnly)).report.stuckReassign.reassigned.length,1);
  assert.equal((await setup({ ...readOnly, comments:[{...refusal,body:'Here is the answer.'}] })).saved.status,'blocked');
  const kept = await setup({ reason:'available', extra:{ recoveryHold:true } });
  assert.equal(kept.saved.status,'blocked');
  assert.equal(kept.report.usageReleased[0].held,'held_for_another_reason');
  // Leases are read again just before the write: a new or unreadable lease keeps the task parked.
  for (const [laterLeases, held] of [[[{ leaseId:'l1', issueId:'parked-task', expiresAt:now+60000 }],'lease_present'],['unreadable','lease_state_unavailable']]) {
    const leased = await setup({ reason:'available', laterLeases });
    assert.equal(leased.saved.status,'blocked');
    assert.equal(leased.report.usageReleased[0].held,held);
  }
  for (const back of [{reason:'available'},{reason:'available',errorCode:'usage_limit_reached'},{nextCheck:now-1000}]) {
    const released = await setup(back);
    assert.deepEqual(released.report.usageReleased,[{identifier:'JOSA-22222',agent:'codex'}]);
    assert.equal(released.saved.status,'todo');
    assert.equal(released.saved.assigneeAgentId,'ag-codex');
  }
});

test('shared allowance exhaustion alone cannot replace an accepted reviewer', async t => {
  const agents = rrAgents();
  const m = await routerSweep(t,{agents});
  await m.sweep();
  m.comments.push({authorAgentId:'id-hermes-cloud',body:'Looking now.',createdAt:new Date(m.options.nowMs+5*RR_MIN).toISOString()});
  await m.sweep(10*RR_MIN);
  const before = m.writes().length;
  agents.find(a=>a.name==='hermes-cloud').availability = {blocked:true,reason:'plan_limit'};
  const r = await m.sweep(45*RR_MIN);
  assert.deepEqual(r.reviewRouter.accepted,['JOSA-1']);
  assert.equal(m.writes().length,before);
});

test('the morning brief says in one line what was put right automatically', () => {
  const now = at('06:00:00');
  const repairs = repairsIn({
    agentErrorRecover: { mode: 'on', recover: [{ agentId: 'a', action: 'clear_retry' }, { agentId: 'b', action: 'cleared' }], requeued: [{ issueId: 'i' }] },
    usageReleased: [{ identifier: 'JOSA-1' }, { identifier: 'JOSA-2', held: 'lease_present' }],
    stuckReassign: { reassigned: [{ identifier: 'JOSA-3' }] },
  }, now);
  const line = '1 agent restarted after a fault, 2 jobs started again, 1 job handed to another agent';
  assert.equal(repairLine([...repairs, ...repairs], now), line);
  assert.equal(repairLine(repairs, now + 25 * 3600_000), '');
  assert.deepEqual(repairsIn({ agentErrorRecover: { mode: 'report', recover: [{ agentId: 'a', action: 'clear_retry' }] } }, now), []);
  const brief = (r) => formatMorningBrief({ repairs: r, issues: [], completed: [], failures: [], agents: [], nowMs: now });
  assert.ok(brief(repairs).includes(`## Put right automatically\n- ${line}`));
  assert.ok(!brief([]).includes('Put right'));
});

test('waiting tasks become one calm line a day; agent changes and safety-named tasks are still sent by name', async (t) => {
  const { options } = await mockSweep(t, { '/api/companies/company/issues': [], '/api/companies/company/agents': [] });
  const stale = (n, extra = {}) => ({ identifier: `JOSA-${n}`, title: `Made-up task ${n}`, reason: 'blocked_over_24h', repeat: false, firstAt: 1, ...extra });
  const messages = [];
  let works = true;
  const state = { rewakes: {}, escalations: {}, pendingNotify: [] };
  const sweep = async (iso, ...items) => {
    state.pendingNotify.push(...items);
    messages.length = 0;
    await sweepOnce({ ...options, nowMs: Date.parse(iso), state, notify: (m) => { messages.push(m); return { sent: works }; } });
    return messages.slice();
  };
  assert.deepEqual(await sweep('2026-12-12T20:00:00Z', stale(1), stale(1, { repeat: true }), stale(2, { reason: 'unowned_backlog_over_24h' })), [], 'quiet hours');
  works = false;
  const line = '📋 Paperclip tasks waiting: 1 blocked and 1 without an owner. For information only. The list is in Paperclip.';
  assert.deepEqual(await sweep('2026-12-12T23:05:00Z'), [line]);
  works = true;
  assert.deepEqual(await sweep('2026-12-12T23:35:00Z'), [line], 'a failed send is tried again');
  assert.deepEqual(await sweep('2026-12-13T02:00:00Z', stale(3, { reason: 'unassigned_todo_over_4h' })), [], 'held for tomorrow');
  const news = await sweep('2026-12-13T03:00:00Z',
    { identifier: 'agent codex', title: 'went into error', reason: 'agent_error' }, stale(4, { title: 'Made-up backup check' }), stale(5, { reason: 'in_review_over_24h' }));
  assert.equal(news.length, 1);
  for (const want of ['agent codex', 'JOSA-4', 'JOSA-5']) assert.ok(news[0].includes(want), want);
  assert.ok(!news[0].includes('JOSA-3') && !news[0].includes('waiting:'));
  assert.deepEqual(state.pendingNotify.map((i) => i.identifier), ['JOSA-3']);
  assert.deepEqual(await sweep('2026-12-13T23:05:00Z'), ['📋 Paperclip tasks waiting: 1 without an owner. For information only. The list is in Paperclip.']);
  assert.deepEqual(state.pendingNotify, []);
});
