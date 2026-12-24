// Synthetic offline check. Run from the worktree: node --test .j543-offline-probe.test.mjs
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import http from 'node:http';
import https from 'node:https';
import test from 'node:test';
import {reportRunResult} from './pc/adapters/paperclip-run-helper.mjs';
import {hasAssigneeProofSinceCheckout} from './vm/services/paperclip-sweeper.mjs';
import {assignmentEvidencePlan} from './vm/services/paperclip-completion-evidence.mjs';

const locked = '2026-01-01T00:01:00Z', posted = '2026-01-01T00:02:00Z';
const run = 'fixture-run', agent = 'fixture-agent';
const title3 = 'Rebuild the index, then archive the report, then verify the backup';
const build = 'Rebuild the index', archive = 'Archive the report', backup = 'Verify the backup';
const acceptance = (...items) => ['## Acceptance criteria', ...items.map(x => `- ${x}`)].join('\n');
const single = '[PROOF] command=check-fixture exit_code=0 scope=assignment';
function bundle(issue, commands) {
  const digest = createHash('sha256').update(JSON.stringify([issue.id, issue.title, issue.description,
    (issue.acceptanceCriteria ?? []).filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()), run])).digest('hex');
  return commands.map((cmd, i) => `[PROOF] command=${cmd} exit_code=0 assignment_sha256=${digest} criterion=${i + 1} scope=assignment`).join('\n');
}
function board(t, issue) {
  let state = {...issue};
  const patches = [];
  const env = {PAPERCLIP_API_URL: 'http://fixture.invalid', PAPERCLIP_API_KEY: 'synthetic-only', PAPERCLIP_RUN_ID: run,
    PAPERCLIP_AGENT_ID: agent, PAPERCLIP_COMPANY_ID: issue.companyId, PAPERCLIP_WAKE_REASON: '', PAPERCLIP_SKIP_APPROVAL_NOTIFY: '1'};
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;});
  const route = `/api/issues/${issue.id}`;
  function request(url, options, callback) {
    assert.equal(url.hostname, 'fixture.invalid');
    const req = new EventEmitter();
    let payload;
    req.write = raw => {payload = JSON.parse(raw);};
    req.end = () => queueMicrotask(() => {
      const method = options.method, path = url.pathname;
      let result;
      if (method === 'GET' && path === route) result = state;
      else if (method === 'GET' && ['/comments', '/children', '/approvals', '/interactions', '/activity'].some(tail => path === route + tail)) result = [];
      else if (method === 'GET' && path === `/api/companies/${issue.companyId}/issues` && url.searchParams.get('parentIds') === issue.id) result = [];
      else if (method === 'PATCH' && path === route) {
        assert.equal(options.headers['X-Paperclip-Run-Id'], run);
        patches.push(payload.status);
        state = {...state, status: payload.status, statusVersion: state.statusVersion + 1,
          ...(payload.status === 'done' && {executionRunId: null, checkoutRunId: null, executionLockedAt: null})};
        result = state;
      } else assert.fail(`Unexpected synthetic request: ${method} ${path}`);
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = () => {};
      callback(response);
      response.emit('data', JSON.stringify(result));
      response.emit('end');
    });
    return req;
  }
  t.mock.method(http, 'request', request);
  t.mock.method(https, 'request', request);
  return {patches, read: () => state};
}
function check(name, issueFields, commands, expected) {
  test(name, async t => {
    const issue = {id: 'fixture-issue', companyId: 'fixture-company', description: '', status: 'in_progress', statusVersion: 3,
      assigneeAgentId: agent, assigneeUserId: null, executionRunId: run, checkoutRunId: run, executionLockedAt: locked,
      startedAt: locked, createdAt: '2026-01-01T00:00:00Z', blockedBy: [], ...issueFields};
    const stub = board(t, issue);
    const proof = commands === null ? single : bundle(issue, commands);
    assert.equal(await reportRunResult(issue, proof, 'done', {inlineProofOnly: true}), true);
    const comment = {id: 'fixture-comment', body: proof, authorAgentId: agent, createdByRunId: run, createdAt: posted};
    const blocked = hasAssigneeProofSinceCheckout({...issue, status: 'blocked'}, [], [comment]);
    const plan = assignmentEvidencePlan(issue);
    t.diagnostic(JSON.stringify({criteria: plan.criteria, ambiguous: Boolean(plan.ambiguous), wrapper: stub.patches, blockedProof: blocked}));
    assert.deepEqual({patches: stub.patches, status: stub.read().status, blocked},
      {patches: [expected], status: expected, blocked: expected === 'done'});
  });
}
check('control: current routine repair closes with one receipt', {title: 'Repair the sample menu'}, null, 'done');
const compound = 'Compile the index and archive the report';
for (const [format, fields] of Object.entries({structured: {acceptanceCriteria: [compound]}, markdown: {description: acceptance(compound)}})) {
  const audit = {title: 'Nightly audit', ...fields};
  check(`${format}: compound singleton cannot close on one receipt`, audit, null, 'in_review');
  check(`${format}: compound singleton accepts two bound receipts`, audit, ['compile-index','archive-report'], 'done');
}
check('control: truly ambiguous either/or title goes to review', {title: 'Rebuild the index or archive the report'}, null, 'in_review');
check('routine regression: one menu with a coordinated modifier', {title: 'Repair the login and logout menu'}, null, 'done');
check('control: all three explicit steps close with three current receipts', {title: title3, description: acceptance(build, archive, backup)},
  ['check-index', 'check-archive', 'check-backup'], 'done');
check('control: two receipts cannot close a complete three-item list', {title: title3, description: acceptance(build, archive, backup)},
  ['check-index', 'check-archive'], 'in_review');
check('incomplete Markdown list must not hide third explicit title step', {title: title3, description: acceptance(build, archive)},
  ['check-index', 'check-archive'], 'in_review');
check('incomplete structured list must not hide third explicit title step', {title: title3, acceptanceCriteria: [build, archive]},
  ['check-index', 'check-archive'], 'in_review');
check('numbered acceptance gap must not be silently renumbered', {title: 'Prepare the release', description: `## Acceptance criteria\n1. ${build}\n3. ${backup}`},
  ['check-index', 'check-backup'], 'in_review');
