import { test } from 'node:test';
import assert from 'node:assert/strict';
import { teamChanges, commandsIn, namesPr, replay, decide, labelChanges, checksState, processPr, loadConfig, modeFor, STATES } from './pr-gate.mjs';
import { loadConfig as loadReviewConfig } from '../guard-review/guard-review.mjs';

const config = { ...loadConfig(), since: '2026-12-22T00:00:00Z' };
const reviewConfig = loadReviewConfig();
const T = (h, m = 0) => new Date(Date.UTC(2026, 11, 22, h, m)).toISOString();
const MINE = 'AUTHOR-AGENT: codex\nhttps://claude.ai/code/project/chan_01BaTuiGUafwqMfScjhxbqJx?thread=x';
const OWN = 'owner: AI System';
const HEAD = 'a'.repeat(40);
const say = (at, body, more = {}) => ({ created_at: at, updated_at: at, body, author_association: 'OWNER', user: { login: 'BigSimmo', type: 'User' }, ...more });
const label = (at, name, event = 'labeled', login = 'BigSimmo') => ({ created_at: at, event, label: { name }, actor: { login } });
const run = (over = {}) => replay({ repo: 'BigSimmo/ai-rules', number: 789, body: MINE, comments: [], events: [], config, now: Date.parse(T(13)), ...over });
const ok = [{ id: 1, name: 'tests', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }];
const facts = (over = {}) => ({
  repo: 'BigSimmo/agent-estate', files: ['docs/readme.md'], comments: [], events: [], reviews: [], checkRuns: ok, statuses: [], unresolved: 0,
  config, reviewConfig, now: Date.parse(T(13)), ...over,
  pr: { number: 789, draft: false, mergeable: true, body: MINE, user: { login: 'BigSimmo', type: 'User' }, head: { sha: HEAD }, labels: [], ...over.pr },
});

test('22 Dec case: a hold label taken off by hand still blocks and comes back', () => {
  const events = [label(T(10), 'josh-merge'), label(T(12), 'josh-merge', 'unlabeled')];
  const r = decide(facts({ events }));
  assert.equal(r.status.state, 'failure');
  assert.match(r.status.description, /removed by hand; still held/);
  assert.ok(r.labels.includes('needs-josh'));
  assert.ok(!r.labels.includes(STATES.ready));
});

test('a hold label removed before go-live stays lifted', () => {
  const early = { ...config, since: T(12, 30) };
  assert.equal(run({ events: [label(T(10), 'hold'), label(T(12), 'hold', 'unlabeled')], config: early }).joshHolds.size, 0);
});

const botLabel = (at, name) => label(at, name, 'labeled', 'github-actions[bot]');

test('deleting the hold comment does not lift the hold', () => {
  const mirrored = [botLabel(T(9, 1), 'hold'), botLabel(T(9, 1), 'hold: codex')];
  assert.equal(run({ events: mirrored }).joshHolds.size, 1);
  const hold = say(T(9), 'HOLD: codex | waiting');
  assert.equal(run({ events: mirrored, comments: [hold, say(T(10), 'UNHOLD: codex | done')] }).joshHolds.size, 0);
  assert.equal(run({ events: [botLabel(T(9, 3), 'hold: codex')], comments: [hold, say(T(9, 2), 'UNHOLD: codex | done')] }).joshHolds.size, 0);
});

test('a second hold survives deleting its comment, even when the first agent lifts its own', () => {
  const comments = [say(T(9), 'HOLD: codex | waiting'), say(T(11), 'UNHOLD: codex | done')]; // the hermes comment is gone
  const events = [botLabel(T(9, 1), 'hold'), botLabel(T(9, 1), 'hold: codex'), botLabel(T(11, 1), 'hold: hermes')];
  const r = decide(facts({ comments, events }));
  assert.equal(r.status.state, 'failure');
  assert.ok(r.labels.includes('hold') && r.labels.includes('hold: hermes') && !r.labels.includes('hold: codex'));
});

test('editing a hold comment still lets the same agent lift it', () => {
  const comments = [say(T(9), 'HOLD: codex | waiting, now with a reason', { updated_at: T(10) }), say(T(11), 'UNHOLD: codex | done')];
  const r = decide(facts({ comments, events: [botLabel(T(9, 1), 'hold'), botLabel(T(9, 1), 'hold: codex')] }));
  assert.equal(r.status.state, 'success');
});

test('an agent lifts only its own hold', () => {
  const hold = say(T(9), 'HOLD: codex | waiting for the restart');
  assert.equal(run({ comments: [hold, say(T(10), 'UNHOLD: grokbot | looks fine')] }).agentHolds.size, 1);
  assert.equal(run({ comments: [hold, say(T(10), 'UNHOLD: codex | restarted')] }).agentHolds.size, 0);
});

test('an UNHOLD never lifts a hand-set label or a NEEDS-JOSH', () => {
  const comments = [say(T(9), 'NEEDS-JOSH: codex | ok to go live?'), say(T(10), 'UNHOLD: codex | done')];
  assert.equal(run({ comments, events: [label(T(8), 'hold')] }).joshHolds.size, 2);
});

test("Josh's words lift a hold only for the PR they name", () => {
  const events = [label(T(8), 'hold')];
  const yes = (words) => run({ events, comments: [say(T(9), `JOSH-OK: codex\nJOSH-WORDS: "${words}" (22 Dec 17:05 AWST)`)] }).joshHolds.size;
  assert.equal(yes('yes, merge ai-rules 789'), 0);
  assert.equal(yes('yes, merge 7891'), 1);
  assert.equal(yes('merge everything'), 1);
  assert.equal(run({ events, comments: [say(T(9), 'JOSH-OK: codex')] }).joshHolds.size, 1);
});

test('a yes for the same number in another repository does not count', () => {
  const list = 'I approve clinical-rag-mcp#53, agent-estate#376 and edge-platform#162.';
  assert.ok(namesPr(list, 53, 'BigSimmo/clinical-rag-mcp'));
  assert.ok(!namesPr(list, 53, 'BigSimmo/josh-mcp-gateway'));
  assert.ok(!namesPr('merge ward-flow 162', 162, 'BigSimmo/edge-platform'));
  assert.ok(!namesPr('merge PsychSift 162', 162, 'BigSimmo/edge-platform'));
  assert.ok(namesPr('yes, merge PR 162', 162, 'BigSimmo/edge-platform'));
  assert.ok(namesPr('yes https://github.com/BigSimmo/edge-platform/pull/162', 162, 'BigSimmo/edge-platform'));
  assert.ok(!namesPr('yes https://github.com/BigSimmo/ai-rules/pull/162', 162, 'BigSimmo/edge-platform'));
  assert.ok(!namesPr('merge otherrepo #162', 162, 'BigSimmo/edge-platform'));
  for (const w of ['yes, merge #162', 'merge PR #162', 'merge PR#162', 'merge 161 and #162', 'edge-platform #162']) assert.ok(namesPr(w, 162, 'BigSimmo/edge-platform'), w);
});

test('a new hold after his yes holds again', () => {
  const comments = [say(T(9), 'JOSH-OK: codex\nJOSH-WORDS: "merge 789" (17:00 AWST)'), say(T(10), 'HOLD: hermes | found a fault')];
  assert.equal(run({ comments }).agentHolds.size, 1);
});

test('first claim wins, and the same agent name in the other project cannot release it', () => {
  const comments = [say(T(10), 'CLAIM: claude | project: AI System'), say(T(10, 1), 'CLAIM: codex | project: AI System'), say(T(10, 2), 'RELEASE: claude | project: Ward Flow')];
  assert.equal(run({ comments, now: Date.parse(T(11)) }).claim.agent, 'claude');
});

test('ownership: from the project link, otherwise the first claim decides, and only the owner can claim', () => {
  const claim = say(T(11), 'CLAIM: claude | project: ai system');
  assert.equal(run({ comments: [claim] }).claim.agent, 'claude');
  assert.equal(run({ body: 'AUTHOR-AGENT: codex' }).owner, null);
  assert.deepEqual(decide(facts({ pr: { body: 'AUTHOR-AGENT: codex' } })).labels, ['owner: not set']); // never shown as ready
  assert.equal(run({ body: '', comments: [claim] }).owner, 'AI System');
  assert.equal(run({ body: '', comments: [say(T(10), 'CLAIM: hermes | project: Ward Flow'), claim] }).claim.agent, 'hermes');
  assert.equal(run({ comments: [say(T(10), 'CLAIM: hermes | project: Ward Flow')] }).claim, null);
  const handed = run({ comments: [claim, say(T(12), 'OWNER: claude | project: Ward Flow')] });
  assert.deepEqual([handed.owner, handed.claim], ['Ward Flow', null]);
});

test('claims lapse, renew and are capped', () => {
  const claim = say(T(1), 'CLAIM: codex | project: AI System');
  assert.ok(run({ comments: [claim], now: Date.parse(T(4, 59)) }).claim);
  assert.equal(run({ comments: [claim], now: Date.parse(T(5)) }).claim, null);
  assert.ok(run({ comments: [claim, say(T(4), 'CLAIM: codex | project: AI System')], now: Date.parse(T(7)) }).claim);
  assert.equal(run({ comments: [say(T(0), 'CLAIM: codex | project: AI System | hours: 99')], now: Date.parse(T(12)) }).claim, null);
  assert.equal(run({ comments: [claim, say(T(6), 'CLAIM: hermes | project: AI System')], now: Date.parse(T(7)) }).claim.agent, 'hermes');
});

test('a claimed PR shows who is on it and cannot merge', () => {
  const r = decide(facts({ comments: [say(T(12), 'CLAIM: codex | project: AI System')] }));
  assert.deepEqual(r.labels, [OWN, 'working: codex']);
  assert.equal(r.status.state, 'failure');
  assert.match(r.status.description, /codex \(AI System\).*00:00 AWST/);
});

test('commands from strangers, quotes and code blocks do nothing', () => {
  assert.equal(commandsIn(say(T(9), 'HOLD: x | y', { author_association: 'NONE' }), 1).length, 0);
  assert.equal(commandsIn(say(T(9), '> HOLD: x | y\n```\nHOLD: x | y\n```\nplease HOLD: x | y'), 1).length, 0);
  assert.equal(commandsIn(say(T(9), 'HOLD: x | y', { author_association: 'NONE', user: { login: 'bigsimmo-agents[bot]', type: 'Bot' } }), 1).length, 1);
});

test('each state', () => {
  const only = (over) => decide(facts(over)).labels.filter((l) => l !== OWN);
  assert.deepEqual(only({}), [STATES.ready]);
  assert.deepEqual(only({ pr: { draft: true } }), [STATES.work]);
  assert.deepEqual(only({ pr: { mergeable: false } }), [STATES.work]);
  assert.deepEqual(only({ unresolved: 1 }), [STATES.work]);
  assert.deepEqual(only({ checkRuns: [{ ...ok[0], conclusion: 'failure' }] }), [STATES.work]);
  assert.deepEqual(only({ checkRuns: [{ ...ok[0], status: 'in_progress', conclusion: null }] }), [STATES.checks]);
  assert.deepEqual(only({ checkRuns: [] }), [STATES.checks]);
  assert.deepEqual(only({ unresolved: null }), [STATES.checks]);
  assert.deepEqual(only({ files: ['vm/services/paperclip-phi.mjs'] }), [STATES.review]);
  assert.deepEqual(only({ statuses: [{ context: 'guard-review', state: 'failure' }] }), [STATES.review]);
  assert.deepEqual(only({ comments: [say(T(9), `REVIEW: CHANGES ${HEAD}\nREVIEWER: hermes`)] }), [STATES.work]);
  assert.deepEqual(only({ files: ['vm/services/paperclip-guard-proxy.mjs'], comments: [say(T(9), `REVIEW: APPROVE ${HEAD}\nREVIEWER: hermes`)] }), [STATES.ready]);
  // Item 14: an owner-words path (PHI here) also needs Josh's JOSH-WORDS, so an agent approval alone is not ready.
  assert.deepEqual(only({ files: ['vm/services/paperclip-phi.mjs'], comments: [say(T(9), `REVIEW: APPROVE ${HEAD}\nREVIEWER: hermes`)] }), [STATES.review]);
});

test('a PsychSift database change waits for Josh but he can still press Merge', () => {
  const r = decide(facts({ repo: 'BigSimmo/PsychSift', files: ['supabase/migrations/1.sql'] }));
  assert.deepEqual(r.labels, [OWN, 'needs-josh']);
  assert.equal(r.status.state, 'success');
  const again = decide(facts({ repo: 'BigSimmo/PsychSift', files: ['supabase/migrations/1.sql'], events: [label(T(9), 'needs-josh', 'labeled', 'github-actions[bot]')] }));
  assert.equal(again.status.state, 'success');
});

test('a re-run replaces the older failed check, and its own check is ignored', () => {
  assert.equal(checksState([{ ...ok[0], conclusion: 'failure' }, { ...ok[0], id: 2 }], []), 'passed');
  assert.equal(checksState([...ok, { id: 3, name: 'pr-gate / pr-gate', status: 'in_progress' }], []), 'passed');
});

test('labels it does not own are left alone', () => {
  assert.deepEqual(labelChanges(['bug', 'hold', 'working: codex'], [STATES.ready]), { add: [STATES.ready], remove: ['hold', 'working: codex'] });
  assert.deepEqual(labelChanges(['josh-merge'], ['needs-josh']), { add: ['needs-josh'], remove: [] });
});

function fakeApi(over = {}) {
  const writes = [];
  const pr = facts({ pr: { labels: [{ name: 'bug' }] } }).pr;
  return {
    writes,
    call: async (method, path, _t, body) => {
      if (method !== 'GET') { writes.push([method, path, body]); if (over.fail?.test(path)) throw new Error('boom'); return {}; }
      if (path.includes('/check-runs')) return { total_count: 1, check_runs: ok };
      if (path.includes('/status')) return { statuses: [] };
      return pr;
    },
    paged: async (path) => (path.includes('/files') ? [{ filename: 'docs/a.md' }] : []),
    unresolvedThreads: async () => 0,
  };
}
const go = (api, mode) => processPr({ repo: 'o/r', number: 789, token: 't', api, config, reviewConfig, mode, now: Date.parse(T(13)) });

test('report mode writes nothing', async () => {
  const api = fakeApi();
  assert.deepEqual((await go(api, 'report')).labels, [OWN, STATES.ready]);
  assert.equal(api.writes.length, 0);
});

test('on mode sets the status before the labels, and goes red if labelling fails', async () => {
  const api = fakeApi();
  await go(api, 'on');
  assert.match(api.writes[0][1], /statuses/);
  assert.equal(api.writes[0][2].state, 'success');
  assert.deepEqual(api.writes.at(-1)[2], { labels: [OWN, STATES.ready] });
  const broken = fakeApi({ fail: /issues/ });
  await assert.rejects(go(broken, 'on'));
  assert.equal(broken.writes.at(-1)[2].state, 'failure');
});

test('when comments cannot be read the status turns red, not left green', async () => {
  const sent = [];
  const api = {
    call: async (method, path, token, body) => { if (method === 'POST') sent.push(body); return { number: 789, head: { sha: HEAD }, labels: [], check_runs: [], statuses: [] }; },
    paged: async () => { throw new Error('GitHub is down'); },
    unresolvedThreads: async () => 0,
  };
  await assert.rejects(processPr({ repo: 'BigSimmo/agent-estate', number: 789, token: 't', api, config, reviewConfig, mode: 'on' }));
  assert.deepEqual(sent.map((s) => s.state), ['failure']);
});

test('labels are only written in the repositories listed as live', () => {
  const live = { liveRepos: ['BigSimmo/agent-estate'] };
  assert.equal(modeFor('bigsimmo/agent-estate', live, 'report'), 'on');
  assert.equal(modeFor('BigSimmo/ai-rules', live, 'report'), 'report');
  assert.equal(modeFor('BigSimmo/ai-rules', live, undefined), 'report');
});

test('a brief GitHub fault is retried, and a refusal is not', async () => {
  const attempt = async (status, failures) => {
    let reads = 0;
    const api = {
      call: async (method) => (method === 'GET' ? { number: 789, head: { sha: HEAD }, user: { login: 'BigSimmo' }, labels: [], check_runs: [], statuses: [] } : {}),
      paged: async (path) => { if (path.includes('/comments') && reads++ < failures) throw Object.assign(new Error('x'), { status }); return []; },
      unresolvedThreads: async () => 0,
    };
    await processPr({ repo: 'BigSimmo/agent-estate', number: 789, token: 't', api, config, reviewConfig, mode: 'report', pause: 1 });
    return reads;
  };
  assert.equal(await attempt(503, 2), 3);
  await assert.rejects(attempt(503, 3));
  await assert.rejects(attempt(403, 1));
});

test('a PR GitHub has not judged yet is read again, not shown as checks running', async () => {
  let reads = 0;
  const pr = () => ({ ...facts().pr, mergeable: reads++ ? true : null });
  const api = {
    call: async (method, path) => (path.endsWith('/pulls/789') ? pr() : { total_count: 1, check_runs: ok, statuses: [] }),
    paged: async (path) => (path.endsWith('/files') ? [{ filename: '.github/workflows/x.yml' }] : []),
    unresolvedThreads: async () => 0,
  };
  const r = await processPr({ repo: 'BigSimmo/agent-estate', number: 789, token: 't', api, config, reviewConfig, mode: 'report', pause: 1 });
  assert.ok(r.labels.includes(STATES.review), r.labels.join());
});

test('a must-fix closed after two review rounds shows ready, as the review check does', async () => {
  const [one, two] = ['b'.repeat(40), 'c'.repeat(40)];
  const sentBack = (at, sha) => say(at, `REVIEW: CHANGES ${sha}\nREVIEWER: hermes`);
  const closed = say(T(12), `SELF-REVIEW: PASS ${HEAD}\nREVIEWER: codex\nMUST-FIX-CLOSED: ${HEAD}\nTEST: node --test passes`);
  const show = async (comments) => {
    const api = {
      call: async (method, path) => {
        if (path.endsWith('/pulls/789')) return { ...facts().pr, base: { sha: 'd'.repeat(40) } };
        if (path.includes('/git/trees/')) return { truncated: false, tree: [{ path: '.github/workflows/x.yml', mode: '100644' }] };
        if (path.includes('/compare/')) return { merge_base_commit: { sha: 'd'.repeat(40) }, files: [{ filename: '.github/workflows/x.yml', status: 'modified', sha: path.slice(-40), patch: `+run: ${path.slice(-40)}` }] };
        return { total_count: 1, check_runs: ok, statuses: [] };
      },
      paged: async (path) => {
        if (path.endsWith('/files')) return [{ filename: '.github/workflows/x.yml', status: 'modified', patch: '+run: x' }];
        if (path.endsWith('/commits')) return [one, two, HEAD].map((sha) => ({ sha }));
        return path.endsWith('/comments') ? comments : [];
      },
      unresolvedThreads: async () => 0,
    };
    return (await processPr({ repo: 'BigSimmo/agent-estate', number: 789, token: 't', api, config, reviewConfig, mode: 'report', pause: 1 })).labels;
  };
  const rounds = [sentBack(T(10), one), sentBack(T(11), two)];
  assert.ok((await show(rounds)).includes(STATES.work));
  assert.ok((await show([...rounds, closed])).includes(STATES.ready));
});

test('a comment edit that also changes a protected file\'s mode never shows ready', async () => {
  const show = async (mode, file = 'vm/services/paperclip-guard-proxy.mjs') => {
    const api = {
      call: async (method, path) => {
        if (path.endsWith('/pulls/789')) return { ...facts().pr, base: { sha: 'd'.repeat(40) } };
        if (path.includes('/git/trees/')) return { truncated: false, tree: [{ path: file, mode: path.includes(HEAD) ? mode : '100644' }] };
        if (path.includes('/compare/')) return { merge_base_commit: { sha: 'd'.repeat(40) }, files: [] };
        return { total_count: 1, check_runs: ok, statuses: [] };
      },
      paged: async (path) => (path.endsWith('/files') ? [{ filename: file, status: 'modified', patch: '@@ -1 +1 @@\n-// a\n+// b' }] : []),
      unresolvedThreads: async () => 0,
    };
    return (await processPr({ repo: 'BigSimmo/agent-estate', number: 789, token: 't', api, config, reviewConfig, mode: 'report', pause: 1 })).labels;
  };
  assert.ok((await show('100644')).includes(STATES.ready));
  assert.ok(!(await show('100755')).includes(STATES.ready));
  // Item 14: a comment-only edit to an owner-words file (ESTOP here) still needs JOSH-WORDS, so it never shows ready.
  assert.ok(!(await show('100644', 'pc/adapters/estop-guard.mjs')).includes(STATES.ready));
});

test('parallel sessions finish independently, expire and ignore untrusted or quoted commands', () => {
  const comments = [
    say(T(11), 'TEAM: reviewing codex-a'), say(T(12), 'TEAM: reviewing codex-b'),
    say(T(12), 'TEAM: reviewing codex-a done'), say(T(12), 'TEAM: testing hermes'),
    say(T(12), 'TEAM: testing hermes done', { author_association: 'NONE' }),
    say(T(12), '> TEAM: reviewing codex-b done'),
  ];
  const labels = ['team: reviewing', 'team: testing'];
  assert.deepEqual(teamChanges(comments, [], Date.parse(T(13)), 4).add, labels);
  comments.push(say(T(13), 'TEAM: reviewing codex-b done'));
  assert.deepEqual(teamChanges(comments, [...labels, 'team: other', 'hold'], Date.parse(T(13)), 4).remove, [labels[0]]);
  assert.deepEqual(teamChanges(comments, labels, Date.parse(T(16)), 4).remove, labels);
});

test('a second session cannot release the writer and helpers cannot change the gate', () => {
  const comments = [say(T(11), 'CLAIM: codex-a | project: AI System'),
    say(T(12), 'CLAIM: codex-b | project: AI System'), say(T(12), 'RELEASE: codex-b | project: AI System')];
  const before = decide(facts({ comments }));
  assert.ok(before.labels.includes('working: codex-a'));
  assert.deepEqual(decide(facts({ comments: [...comments, say(T(13), 'TEAM: testing codex-b')] })), before);
});

test('optional label failure leaves the existing status intact, including holds', async () => {
  for (const held of [true, false]) {
    const api = fakeApi();
    const { paged, call } = api;
    api.paged = async path => path.endsWith('/comments') ? [say(T(12), 'TEAM: testing codex-b'),
      ...(held ? [say(T(11), 'HOLD: claude | waiting')] : [])] : paged(path);
    let attempted = false;
    api.call = async (...args) => {
      if (args[3]?.labels?.includes('team: testing')) { attempted = true; throw new Error('offline'); }
      return call(...args);
    };
    await go(api, 'report');
    assert.equal(api.writes.length, 0);
    await go(api, 'on');
    assert.ok(attempted);
    assert.deepEqual(api.writes.filter(w => w[1].includes('/statuses/')).map(w => w[2].state), [held ? 'failure' : 'success']);
  }
});

test('a PR from either AI System project link belongs to AI System', () => {
  for (const id of ['chan_01BaTuiGUafwqMfScjhxbqJx', 'chan_013jGhBw2NdNqoc71PKFCxPP']) {
    assert.equal(run({ body: `https://claude.ai/code/project/${id}?thread=x` }).owner, 'AI System');
  }
});
