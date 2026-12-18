// Run offline from the release-check worktree: node vm/verification/tracker-ownership.mjs [native-repo]
// Applies the proposal to pinned blobs in a disposable directory, then executes
// the patched middleware, assignment check, and lock/cap excerpts with fake DB I/O.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const proposal = join(root, 'vm/proposals/tracker-ownership.patch');
const native = resolve(process.argv[2] ?? '/opt/data/cache/scratch/j543-native');
const ref = '89c6e38ad182962d6deb99f58580b822131316f2';
const routePath = 'server/src/routes/issues.ts';
const servicePath = 'server/src/services/issues.ts';
const capPath = 'server/src/services/cross-issue-influence-limit.ts';
const work = mkdtempSync(join(root, '.tracker-ownership-'));
const read = p => readFileSync(join(work, p), 'utf8');
const git = (...args) => execFileSync('git', args, {
  cwd: work,
  env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(work) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
function excerpt(text, start, end) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `Missing excerpt: ${start}`);
  return text.slice(from, to);
}
function compile(params, body) {
  return Function(`return ${stripTypeScriptTypes(`(function(${params.join(',')}) {\n${body}\n})`)};`)();
}
try {
  for (const path of [routePath, servicePath, capPath, 'server/src/services/index.ts', 'server/src/errors.ts']) {
    const target = join(work, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, git('-C', native, 'show', `${ref}:${path}`));
  }
  const beforeRoute = read(routePath);
  git('apply', '--check', '--whitespace=error', proposal);
  git('apply', '--whitespace=error', proposal);
  git('apply', '--reverse', '--check', proposal);
  console.log(`PASS git apply and reverse check against ${ref}`);

  const route = read(routePath);
  const service = read(servicePath);
  const cap = read(capPath);
  const errors = read('server/src/errors.ts');
  const { conflict, unprocessable } = await import(`data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(errors))}`);
  const preflightStart = '    (req, _res, next) => {\n      if (req.body?.expectedAssignment';
  const rawMiddleware = excerpt(route, preflightStart, ',\n    validateIssueMutationBody(updateIssueRouteSchema)');
  const preflight = compile(['unprocessable'], `return (${rawMiddleware});`)(unprocessable);
  const oldMiddleware = excerpt(beforeRoute, '    (req, _res, next) => {\n      if (req.body?.expectedStatusVersion', ',\n    validateIssueMutationBody(updateIssueRouteSchema)');
  const oldPreflight = compile(['unprocessable'], `return (${oldMiddleware});`)(unprocessable);
  const result = (handler, body) => {
    let passed = false;
    try { handler({ body }, {}, () => { passed = true; }); }
    catch (e) { return e.status; }
    assert.equal(passed, true);
    return 'next';
  };
  const ids = ['companyId', 'issueId', 'agentId', 'runId'].map((_, i) => `00000000-0000-4000-8000-00000000000${i + 1}`);
  const [companyId, issueId, agentId, runId] = ids;
  const statusVersion = 7;
  const expected = { companyId, issueId, agentId, runId, statusVersion };
  const actor = { companyId, agentId, runId };
  const row = { id: issueId, companyId, assigneeAgentId: agentId, assigneeUserId: null,
    status: 'in_progress', statusVersion, executionRunId: runId, checkoutRunId: runId };
  for (const body of [{ status: 'done' }, { status: 'done', comment: 'Synthetic' }, { title: 'Synthetic' },
    { status: 'todo', expectedStatusVersion: 7 }, { status: 'done', expectedStatusVersion: 7 }]) {
    assert.equal(result(preflight, body), result(oldPreflight, body));
  }
  assert.equal(result(preflight, { status: 'done', expectedAssignment: expected, comment: 'Synthetic' }), 'next');
  for (const body of [{ status: 'todo' }, { status: 'done', interrupt: true }, { status: 'done', assigneeAgentId: null },
    { status: 'done', expectedStatusVersion: 7 }, { status: 'done', unknown: true }]) {
    assert.equal(result(preflight, { ...body, expectedAssignment: expected }), 422);
  }
  assert.match(route, /expectedAssignment: expectedIssueAssignmentSchema\.optional\(\)/);
  assert.match(route, /expectedAssignment: _expectedAssignment,\n\s+onBehalfOfUserId/);
  assert.match(route, /expectedAssignment, actorCompanyId: assignmentActor\?\.companyId/);
  assert.match(route, /!expectedAssignment && req\.actor\.source !== "mcp_oauth" && !assigneeWillChange/);
  assert.match(route, /expectedAssignment && closedExecutionWorkspace/);
  console.log('PASS guarded request shape and unguarded middleware parity');

  const checkSource = excerpt(service, 'export function assertExpectedIssueAssignment(', '\nexport function issueService(').replace('export ', '');
  const bindSource = excerpt(service, '      const assertAssignment = (row:', '      if (!existing) return null;\n      let parentAdjustment:');
  const lockSource = excerpt(service, '        const receiptExisting = await tx\n', '        if (Object.keys(issueData).length || nextLabelIds');
  const lockedUpdate = compile(['conflict', 'data', 'existing', 'transaction', 'issues', 'idPredicate', 'write'],
    `${checkSource}\n${bindSource}\nreturn transaction(async (tx) => {\n${lockSource}\nreturn write(receiptExisting);\n});`);
  const mismatch = e => e.status === 409 && e.details?.code === 'issue_assignment_changed';
  const routeFence = excerpt(route, '            if (expectedAssignment) {\n              assertExpectedIssueAssignment(', '            if (agentCommentUpdate) await assertAgentInteraction');
  const runRouteFence = compile(['conflict', 'expectedAssignment', 'assignmentActor', 'id', 'tx', 'svc', 'update'],
    `${checkSource}\nreturn (async () => {\n${routeFence}\nreturn update();\n})();`);
  const tx = {};
  let routeWrites = 0;
  for (const [locked, reject] of [[row, false], [{ ...row, statusVersion: 8 }, true], [null, true]]) {
    const request = runRouteFence(conflict, expected, actor, issueId, tx, {
      getByIdForUpdate: async (id, currentTx) => {
        assert.equal(id, issueId);
        assert.equal(currentTx, tx);
        return locked;
      },
    }, () => ++routeWrites);
    if (reject) await assert.rejects(request, mismatch);
    else await request;
  }
  assert.equal(routeWrites, 1);
  console.log('PASS route transaction fence rejects a changed or deleted row before mutation');
  let cases = 0;
  async function useLock({ initial = row, locked = row, acting = actor, token = expected, reject = false, fast = false } = {}) {
    const events = [];
    const data = { expectedAssignment: token, actorCompanyId: acting.companyId, actorAgentId: acting.agentId, actorRunId: acting.runId };
    const transaction = invoke => invoke({ select: () => ({ from: () => ({ where: () => ({ for: mode => {
      assert.equal(mode, 'update'); events.push('row lock'); return Promise.resolve(locked ? [locked] : []);
    } }) }) }) });
    const write = value => { events.push('write'); return value; };
    const run = async () => lockedUpdate(conflict, data, initial, transaction, {}, {}, write);
    if (reject) await assert.rejects(run, mismatch);
    else assert.equal(await run(), locked);
    assert.deepEqual(events, fast ? [] : reject ? ['row lock'] : ['row lock', 'write']);
    cases++;
  }
  await useLock();
  await useLock({ locked: { ...row, checkoutRunId: null } });
  await useLock({ locked: { ...row, executionRunId: null } });
  for (const delta of [{ id: 'other' }, { companyId: 'other' }, { assigneeAgentId: 'other' }, { assigneeUserId: 'human' },
    { status: 'done' }, { status: 'blocked' }, { statusVersion: 8 }, { executionRunId: 'other' }, { checkoutRunId: 'other' },
    { executionRunId: null, checkoutRunId: null }]) await useLock({ locked: { ...row, ...delta }, reject: true });
  await useLock({ locked: null, reject: true });
  for (const key of Object.keys(actor)) await useLock({ acting: { ...actor, [key]: undefined }, reject: true, fast: true });
  for (const key of Object.keys(expected)) await useLock({ token: { ...expected, [key]: 'other' }, reject: true, fast: true });
  console.log(`PASS ${cases} lock cases: matching ownership writes; actor/snapshot mismatches and concurrent changes do not`);

  const source = excerpt(cap, 'function readRunSourceIssueId(', '\nexport function evaluateCrossIssueInfluenceLimit');
  const capPrefix = excerpt(cap, '  if (!isUuidLike(input.runId))', '    const priorCount = await tx');
  const capCheck = compile(['isUuidLike', 'input', 'db', 'heartbeatRuns', 'and', 'eq', 'crossIssueInfluenceRunContextError', 'recordBudget'],
    `${source}\n${capPrefix}\nreturn recordBudget();\n});`);
  let budgetWrites = 0;
  const capInput = { companyId, agentId, runId, targetIssueId: issueId };
  async function runCap(contextSnapshot, requireSameIssue) {
    const persistedRun = { companyId, agentId, contextSnapshot };
    const db = { transaction: fn => fn({ select: () => ({ from: () => ({ where: () => ({ for: mode => {
      assert.equal(mode, 'update'); return Promise.resolve([persistedRun]);
    } }) }) }) }) };
    return capCheck(() => true, { ...capInput, requireSameIssue }, db, {}, () => true, () => true,
      () => Object.assign(new Error('Run context rejected'), { status: 403 }), () => ++budgetWrites);
  }
  assert.equal(await runCap({ issueId }, true), null);
  assert.equal(await runCap({ taskId: issueId }, true), null);
  await assert.rejects(runCap({}, true), { status: 403 });
  await assert.rejects(runCap({ issueId: 'other' }, true), { status: 403 });
  assert.equal(budgetWrites, 0);
  assert.equal(await runCap({ issueId: 'other' }, false), 1);
  console.log('PASS guarded cap rejects cross-issue runs without an activity write; legacy branch still reaches accounting');
} finally {
  rmSync(work, { recursive: true, force: true });
}
