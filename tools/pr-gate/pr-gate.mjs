#!/usr/bin/env node
// pr-gate: one place that says who may do what on a pull request, for every agent in every project.
//   Agents write one-line comments. This script turns them into labels and the commit status `pr-gate`.
//     CLAIM: <agent> | project: <name> [| hours: <n>]   only this agent pushes; nobody merges
//     RELEASE: <agent> | project: <name>                finished pushing
//     OWNER: <agent> | project: <name>                  hand the PR to another project
//     HOLD: <agent> | <reason>                          nobody merges; only the same agent, or Josh, can lift it
//     UNHOLD: <agent> | <reason>
//     NEEDS-JOSH: <agent> | <question>                  only Josh can lift it
//     JOSH-OK: <agent>  and, on its own line,  JOSH-WORDS: "<his words, naming this PR number>" (<time> AWST)
//   Labels: "owner: <project>", hold, "hold: <agent>", needs-josh, "working: <agent>", and one of the four STATES below.
//   Status: failure while a PR is held or claimed. Once it is a required check, GitHub refuses the merge.
// Why: on 22 Dec 2026 holds were taken off by hand and the PRs merged seconds later. A label shows neither who acted
// nor why, because every agent shares one GitHub login. So a hold set by hand, or lifted by hand, needs a comment
// that says who and why; until there is one, the hold label goes back on and the status stays red.
// Limit: the shared login means a comment can be faked. This stops accidents and leaves a record; it is not a lock.
// Runs from the default branch only; PR code is never checked out or executed.
import { readFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { evaluate as evaluateReview, loadConfig as loadReviewConfig, cleanMergeHeads, compareHeads, dropChangedModes, citedShas, paged, TRUSTED_ASSOCIATIONS } from '../guard-review/guard-review.mjs';

export const CONTEXT = 'pr-gate';
const REVIEW_CONTEXT = 'guard-review';
const BOT = 'github-actions[bot]';
// Agent comments posted through these apps have no OWNER/MEMBER association.
const UNHYPHENATED_REPOS = new Set(['psychsift', 'communication', 'medications', 'yarn']);
// Words he may put before "#123" that are not the name of a repository.
const PLAIN_WORDS = new Set(['pr', 'prs', 'pull', 'request', 'number', 'no', 'merge', 'merging', 'approve', 'approved', 'yes', 'ok', 'and', 'also', 'on', 'for', 'to', 'the', 'this']);
const TRUSTED_BOTS = new Set(['bigsimmo-agents[bot]']);
const JOSH_LABELS = ['needs-josh', 'josh-merge']; // josh-merge is the older name and still counts
const HELD_BY = 'hold: '; // one label per agent, so deleting one agent's comment cannot hide behind another's hold
const isAgentHold = (name) => name === 'hold' || name.startsWith(HELD_BY);
const isHoldLabel = (name = '') => isAgentHold(name) || JOSH_LABELS.includes(name);
export const STATES = {
  work: 'pr: needs work',
  checks: 'pr: checks running',
  review: 'pr: needs review',
  ready: 'pr: ready to merge',
};
const STYLE = {
  hold: ['b60205', 'Do not merge. Fixing and reviewing are fine.'],
  'needs-josh': ['b60205', 'Do not merge. Waiting for Josh to say yes to this PR.'],
  [STATES.work]: ['d93f0b', 'Not finished: draft, failed check, conflict, open comment or changes asked for.'],
  [STATES.checks]: ['ededed', 'Wait. Automatic checks have not finished.'],
  [STATES.review]: ['1d76db', 'An agent that did not write it can review it now.'],
  [STATES.ready]: ['0e8a16', 'An agent in the project that owns it may merge it.'],
};
const WORKING = 'working: ';
const OWNER = 'owner: ';
const OWNER_STYLE = ['c5def5', 'Only agents in this project push to it or merge it. Anyone else may review it.'];
const HELD_BY_STYLE = ['b60205', 'Do not merge. Only this agent, or Josh, can lift its hold.'];
const WORKING_STYLE = ['5319e7', 'Only this agent may push. Nobody merges until it is released.'];

const NAME = '([A-Za-z0-9][A-Za-z0-9._-]{0,39})';
const LINE = {
  claim: new RegExp(`^CLAIM: ${NAME} \\| project: ([^|]{2,60}?)(?: \\| hours: (\\d{1,2}))?\\s*$`),
  release: new RegExp(`^RELEASE: ${NAME} \\| project: ([^|]{2,60}?)\\s*$`),
  owner: new RegExp(`^OWNER: ${NAME} \\| project: ([^|]{2,40}?)\\s*$`),
  hold: new RegExp(`^HOLD: ${NAME} \\| (\\S.*)$`),
  unhold: new RegExp(`^UNHOLD: ${NAME} \\| (\\S.*)$`),
  needsJosh: new RegExp(`^NEEDS-JOSH: ${NAME} \\| (\\S.*)$`),
  joshOk: new RegExp(`^JOSH-OK: ${NAME}\\s*$`),
};
const JOSH_WORDS_RE = /^JOSH-WORDS: "([^"]{3,})" \(.*AWST\)\s*$/;

export function loadConfig(path = join(dirname(fileURLToPath(import.meta.url)), 'pr-gate.config.json')) {
  const c = JSON.parse(readFileSync(path, 'utf8'));
  if (Number.isNaN(Date.parse(c.since))) throw new Error('pr-gate config "since" must be a date');
  if (!(c.claimHours > 0 && c.maxClaimHours >= c.claimHours)) throw new Error('pr-gate config claim hours are not valid');
  if (!Array.isArray(c.liveRepos)) throw new Error('pr-gate config needs a list of live repositories');
  if (!Array.isArray(c.projects)) throw new Error('pr-gate config needs a list of projects');
  return c;
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const trusted = (c) => TRUSTED_ASSOCIATIONS.has(c.author_association)
  || (c.user?.type === 'Bot' && TRUSTED_BOTS.has((c.user.login || '').toLowerCase()));

// His words must name this PR, so a yes to one PR can never lift the hold on another. The same number exists in several
// repositories, so when he names a repository beside the number it has to be this one.
export function namesPr(words, number, repo) {
  const name = repo.split('/').pop().toLowerCase();
  const re = new RegExp(`(?:([A-Za-z0-9._-]+)(/pull/|\\s*#\\s*|\\s+))?(?<![0-9.])${number}(?![0-9])`, 'g');
  return [...words.matchAll(re)].some(([, before = '', gap = '']) => {
    const word = before.toLowerCase();
    const isRepo = (gap.includes('#') && !PLAIN_WORDS.has(word)) || gap === '/pull/' || word.includes('-') || UNHYPHENATED_REPOS.has(word);
    return !word || !isRepo || word === name;
  });
}

// Commands count only as whole lines at the first column, outside fenced code, so quoting one does nothing.
export function commandsIn(comment, number, repo = '') {
  if (!trusted(comment)) return [];
  const at = Date.parse(comment.updated_at || comment.created_at);
  const first = Date.parse(comment.created_at || comment.updated_at);
  const lines = [];
  let fenced = false;
  for (const l of (comment.body || '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(l)) fenced = !fenced;
    else if (!fenced) lines.push(l);
  }
  const joshNamedIt = lines.some((l) => namesPr(JOSH_WORDS_RE.exec(l)?.[1] || '', number, repo));
  const out = [];
  for (const l of lines) {
    for (const [kind, re] of Object.entries(LINE)) {
      const m = re.exec(l);
      if (!m || (kind === 'joshOk' && !joshNamedIt)) continue;
      const step = { at, kind, agent: m[1].toLowerCase(), rest: (m[2] || '').trim(), hours: Number(m[3]) || 0 };
      // An edited hold counts from when it was posted as well, or the label it caused would look unexplained.
      if (first < at && (kind === 'hold' || kind === 'needsJosh')) out.push({ ...step, at: first });
      out.push(step);
    }
  }
  return out;
}

// Replays comments and label changes in time order. Returns what is in force now.
export function replay({ repo, number, body = '', comments, events, config, now, joshPath = '' }) {
  const since = Date.parse(config.since);
  const steps = comments.flatMap((c) => commandsIn(c, number, repo));
  for (const e of events) {
    if ((e.event !== 'labeled' && e.event !== 'unlabeled') || !isHoldLabel(e.label?.name)) continue;
    const mine = e.actor?.login === BOT;
    if (mine && (e.event === 'unlabeled' || (joshPath && e.label.name === 'needs-josh'))) continue;
    steps.push({ at: Date.parse(e.created_at), kind: mine ? 'mirrored' : e.event, label: e.label.name });
  }
  steps.sort((a, b) => a.at - b.at);
  const agentHolds = new Map(); // agent -> reason
  const joshHolds = new Map(); // label or agent -> reason; only Josh lifts these
  let owner = config.projects.find((p) => body.includes(p.bodyContains))?.name || null; // null: nobody has said yet
  const spelling = (name) => config.projects.find((p) => same(p.name, name))?.name || name;
  let claim = null;
  let liftedByHand = false;
  const liftedAt = new Map(); // agent, or 'josh' -> when it last lifted a hold
  for (const s of steps) {
    if (s.kind === 'unhold') liftedAt.set(s.agent, s.at);
    if (s.kind === 'joshOk') liftedAt.set('josh', s.at);
    if (s.kind === 'labeled') { joshHolds.set(s.label, `${s.label} label set by hand`); liftedByHand = false; }
    else if (s.kind === 'mirrored') {
      // This script added the label because of a comment. If that comment is gone, it was deleted or edited away, so
      // the hold stays. A label written just after a lift is only a slow run finishing.
      // Plain `hold` is skipped: it always comes with an agent's own label or a hand-set one, which are the record.
      if (s.label === 'hold') continue;
      const agent = s.label.startsWith(HELD_BY) ? s.label.slice(HELD_BY.length) : null;
      const explained = agent ? agentHolds.has(agent) : [...joshHolds.keys()].some((k) => !isAgentHold(k));
      const lift = Math.max(liftedAt.get('josh') || 0, (agent && liftedAt.get(agent)) || 0);
      if (!explained && s.at - lift > 5 * 60e3) joshHolds.set(s.label, 'its hold comment was deleted or changed');
    } else if (s.kind === 'unlabeled') {
      if (s.at < since) joshHolds.delete(s.label);
      else if (joshHolds.size || agentHolds.size) liftedByHand = true;
    } else if (s.kind === 'hold') agentHolds.set(s.agent, s.rest);
    else if (s.kind === 'unhold') agentHolds.delete(s.agent);
    else if (s.kind === 'needsJosh') joshHolds.set(`${s.agent}?`, s.rest);
    else if (s.kind === 'joshOk') { agentHolds.clear(); joshHolds.clear(); liftedByHand = false; }
    else if (s.kind === 'owner') {
      // Use the listed spelling, so one project never ends up with two labels.
      owner = spelling(s.rest);
      if (claim && !same(claim.project, owner)) claim = null;
    } else {
      const who = `${s.agent}@${s.rest.toLowerCase()}`; // two projects can each have a "claude"
      const free = !claim || claim.until <= s.at;
      if (s.kind === 'claim' && (!owner || same(s.rest, owner)) && (free || claim.who === who)) {
        const hours = Math.min(s.hours || config.claimHours, config.maxClaimHours);
        owner ||= spelling(s.rest);
        claim = { who, agent: s.agent, project: s.rest, until: s.at + hours * 3600e3 };
      } else if (s.kind === 'release' && claim?.who === who) claim = null;
    }
  }
  if (claim && claim.until <= now) claim = null;
  return { owner, agentHolds, joshHolds, claim, liftedByHand: liftedByHand && (agentHolds.size > 0 || joshHolds.size > 0) };
}

const BAD = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);
export function checksState(checkRuns, statuses) {
  const latest = new Map();
  for (const r of checkRuns) {
    if (r.name.split(' / ').includes(CONTEXT)) continue;
    const key = `${r.app?.slug}/${r.name}`;
    if (!latest.has(key) || latest.get(key).id < r.id) latest.set(key, r);
  }
  const others = statuses.filter((s) => s.context !== CONTEXT && s.context !== REVIEW_CONTEXT);
  if ([...latest.values()].some((r) => BAD.has(r.conclusion)) || others.some((s) => s.state === 'failure' || s.state === 'error')) return 'failed';
  if (!latest.size && !others.length) return 'waiting';
  if ([...latest.values()].some((r) => r.status !== 'completed') || others.some((s) => s.state === 'pending')) return 'waiting';
  return 'passed';
}

const clip = (s) => (s.length > 140 ? `${s.slice(0, 137)}...` : s);
const awst = (ms) => `${new Date(ms + 8 * 3600e3).toISOString().slice(11, 16)} AWST`;

// Pure: the labels a PR should carry and the status it should show.
export function decide({ repo, pr, files, comments, events, reviews, checkRuns, statuses, unresolved, sameDiff = [], cleanUpdate = [], changedSince = [], patches = new Map(), prCommits = [], config, reviewConfig, now }) {
  const joshPath = (config.joshPaths?.[repo] || []).find((p) => files.some((f) => f.startsWith(p)));
  const { owner, agentHolds, joshHolds, claim, liftedByHand } = replay({ repo, number: pr.number, body: pr.body || '', comments, events, config, now, joshPath });
  const labels = new Set([OWNER + (owner || 'not set')]);
  if (agentHolds.size || [...joshHolds.keys()].some(isAgentHold)) labels.add('hold');
  for (const a of agentHolds.keys()) labels.add(HELD_BY + a);
  for (const k of joshHolds.keys()) if (k.startsWith(HELD_BY)) labels.add(k);
  if (joshPath || [...joshHolds.keys()].some((k) => !isAgentHold(k))) labels.add('needs-josh');
  const held = agentHolds.size > 0 || joshHolds.size > 0;

  const checks = checksState(checkRuns, statuses);
  const review = evaluateReview({ pr, files, comments, reviews, config: reviewConfig, sameDiff, cleanUpdate, changedSince, patches, prCommits });
  const own = statuses.find((s) => s.context === REVIEW_CONTEXT); // the repository's own review check wins if it says no
  const reviewed = review.state === 'success' && (!own || own.state === 'success');
  let state;
  if (pr.draft || pr.mergeable === false || checks === 'failed' || unresolved > 0 || /^REVIEW: CHANGES|; REVIEW: CHANGES|^two review rounds used(; fix| and)/.test(review.description)) state = STATES.work;
  else if (checks === 'waiting' || pr.mergeable == null || unresolved == null) state = STATES.checks;
  else state = reviewed ? STATES.ready : STATES.review;

  if (claim) labels.add(WORKING + claim.agent);
  else if (state !== STATES.ready || (owner && !held && !joshPath)) labels.add(state);

  let status = { state: 'success', description: joshPath ? `Josh merges changes to ${joshPath} himself` : 'no hold and nobody working on it' };
  if (held) {
    const why = [...joshHolds.values(), ...[...agentHolds].map(([a, r]) => `${a}: ${r}`)][0];
    const how = joshHolds.size ? 'needs Josh: JOSH-OK + JOSH-WORDS' : `lift: UNHOLD by ${[...agentHolds.keys()].join(', ')}, or JOSH-OK`;
    status = { state: 'failure', description: clip(`${liftedByHand ? 'Label removed by hand; still held' : 'Held'} (${clip(why).slice(0, 60)}). ${how}`) };
  } else if (claim) {
    status = { state: 'failure', description: clip(`${claim.agent} (${claim.project}) is working on it until ${awst(claim.until)} or RELEASE`) };
  }
  return { labels: [...labels], status };
}

const managed = (name) => isHoldLabel(name) || name.startsWith(WORKING) || name.startsWith(OWNER) || Object.values(STATES).includes(name);

export function labelChanges(current, wanted) {
  // The older josh-merge label stays while the PR waits for Josh, because the ai-rules merge bot reads that name.
  const keep = (n) => wanted.includes(n) || (n === 'josh-merge' && wanted.includes('needs-josh'));
  return { add: wanted.filter((n) => !current.includes(n)), remove: current.filter((n) => managed(n) && !keep(n)) };
}

// ---- GitHub I/O ----
async function call(method, path, token, body) {
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': CONTEXT },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw Object.assign(new Error(`${method} ${path} -> ${res.status}`), { status: res.status });
  const text = await res.text();
  return text ? JSON.parse(text) : {};
}

const THREADS = 'query($o:String!,$r:String!,$n:Int!,$c:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$c){nodes{isResolved} pageInfo{hasNextPage endCursor}}}}}';
async function unresolvedThreads(repo, number, token) {
  const [o, r] = repo.split('/');
  let open = 0;
  for (let c = null, page = 0; page < 10; page++) {
    const d = await call('POST', '/graphql', token, { query: THREADS, variables: { o, r, n: number, c } });
    const t = d.data?.repository?.pullRequest?.reviewThreads;
    if (!t) return null;
    open += t.nodes.filter((n) => !n.isResolved).length;
    if (!t.pageInfo.hasNextPage) return open;
    c = t.pageInfo.endCursor;
  }
  return null; // too many to count, so never shown as ready
}

export const github = { call, paged, unresolvedThreads, cleanMerge: cleanMergeHeads };

export async function gather({ repo, number, token, api, pr, reviewConfig }) {
  const head = pr.head.sha;
  const [rawFiles, comments, events, reviews, runs, combined, unresolved] = await Promise.all([
    api.paged(`/repos/${repo}/pulls/${number}/files`, token),
    api.paged(`/repos/${repo}/issues/${number}/comments`, token),
    api.paged(`/repos/${repo}/issues/${number}/events`, token),
    api.paged(`/repos/${repo}/pulls/${number}/reviews`, token),
    api.call('GET', `/repos/${repo}/commits/${head}/check-runs?per_page=100`, token),
    api.call('GET', `/repos/${repo}/commits/${head}/status?per_page=100`, token),
    api.unresolvedThreads(repo, number, token).catch(() => null),
  ]);
  // More than one page of checks: treat as still running rather than miss a failed one.
  const checkRuns = runs.total_count > runs.check_runs.length ? [...runs.check_runs, { id: 0, name: 'more checks', status: 'queued' }] : runs.check_runs;
  const files = rawFiles.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
  // The same inputs guard-review gives itself, so a label never disagrees with the real check.
  const patches = new Map(rawFiles.filter((f) => f.status === 'modified' && !f.previous_filename).map((f) => [f.filename, f.patch]));
  await dropChangedModes({ repo, token, api, pr, patches, config: reviewConfig });
  const { same: sameDiff, changed: changedSince, clean: cleanUpdate } = await compareHeads({ repo, token, api, pr, comments, reviews, config: reviewConfig });
  const prCommits = citedShas(comments, reviews).length
    ? (await api.paged(`/repos/${repo}/pulls/${number}/commits`, token)).map((c) => c.sha || '') : [];
  return { repo, pr, files, comments, events, reviews, checkRuns, statuses: combined.statuses || [], unresolved, sameDiff, cleanUpdate, changedSince, patches, prCommits };
}

// GitHub sometimes answers 5xx for a moment. Reads are safe to repeat, so try three times before showing a failure.
async function steady(read, pause) {
  for (let tries = 1; ; tries++) {
    try { return await read(); } catch (e) {
      if (tries === 3 || !(e.status >= 500)) throw e;
      await new Promise((done) => { setTimeout(done, tries * pause); });
    }
  }
}

const TEAM_STYLE = {
  'team: reviewing': ['007f86', 'Review in progress. See TEAM comments for participants. No approval implied.'],
  'team: testing': ['006b75', 'Testing in progress. See TEAM comments for participants. No result implied.'],
};
const TEAM = new RegExp(`^TEAM: (reviewing|testing) ${NAME}( done)?$`);

export function teamChanges(comments, current, now, hours) {
  const active = new Map();
  for (const c of comments) {
    if (!trusted(c)) continue;
    const match = TEAM.exec((c.body || '').trim());
    if (!match) continue;
    const [, role, agent, done] = match;
    const key = role + '/' + agent.toLowerCase();
    const at = Date.parse(c.updated_at || c.created_at);
    if (at >= (active.get(key)?.at ?? 0)) active.set(key, { at, role, done });
  }
  const wanted = new Set();
  for (const { at, role, done } of active.values()) {
    if (!done && at + hours * 3600e3 > now) wanted.add('team: ' + role);
  }
  return {
    add: [...wanted].filter(n => !current.includes(n)),
    remove: current.filter(n => Object.hasOwn(TEAM_STYLE, n) && !wanted.has(n)),
  };
}

async function applyLabels(api, repo, number, token, change) {
  for (const name of change.add) {
    const [color, description] = TEAM_STYLE[name] || STYLE[name] || (name.startsWith(OWNER) ? OWNER_STYLE : name.startsWith(HELD_BY) ? HELD_BY_STYLE : WORKING_STYLE);
    await api.call('POST', `/repos/${repo}/labels`, token, { name, color, description }).catch((e) => { if (e.status !== 422) throw e; }); // 422: it already exists
  }
  if (change.add.length) await api.call('POST', `/repos/${repo}/issues/${number}/labels`, token, { labels: change.add });
  for (const name of change.remove) {
    await api.call('DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`, token).catch((e) => { if (e.status !== 404) throw e; });
  }
}

export async function processPr({ repo, number, token, api, config, reviewConfig, mode, now = Date.now(), pause = 3000 }) {
  const post = (sha, s) => api.call('POST', `/repos/${repo}/statuses/${sha}`, token, { ...s, context: CONTEXT });
  let head;
  try {
    const read = () => steady(() => api.call('GET', `/repos/${repo}/pulls/${number}`, token), pause);
    let pr = await read();
    head = pr.head.sha; // known before anything else is read, so a failed read still turns the status red
    // GitHub works out "can this merge" only when asked, so the first answer is often null. Ask again before believing it.
    for (let tries = 1; pr.mergeable === null && tries <= 3; tries++) {
      await new Promise((done) => { setTimeout(done, pause); });
      pr = await read();
    }
    head = pr.head.sha;
    const facts = await steady(() => gather({ repo, number, token, api, pr, reviewConfig }), pause);
    const result = decide({ ...facts, config, reviewConfig, now });
    const change = labelChanges(facts.pr.labels.map((l) => l.name), result.labels);
    const line = `#${number} ${result.status.state}: ${result.labels.join(', ') || 'no label'} (${result.status.description})`;
    console.log(line);
    if (mode !== 'on') return { ...result, change, line };
    // Status first: if a label call fails, the merge is still blocked or allowed correctly.
    const current = facts.statuses.find((s) => s.context === CONTEXT);
    if (current?.state !== result.status.state || current?.description !== result.status.description) await post(head, result.status);
    await applyLabels(api, repo, number, token, change);
    // Advisory tags are independent of the required labels and commit status.
    try {
      const team = teamChanges(facts.comments, pr.labels.map(l => l.name), now, config.claimHours);
      await applyLabels(api, repo, number, token, team);
    } catch {
      console.warn('Team tags unavailable for #' + number + ', retry on next scan');
    }
    return { ...result, change, line };
  } catch (e) {
    if (mode === 'on' && head) await post(head, { state: 'failure', description: 'pr-gate could not finish; it retries on the next event or scan' }).catch(() => {});
    throw e;
  }
}

export const modeFor = (repo, config, asked) => (asked === 'on' || config.liveRepos.some((r) => same(r, repo)) ? 'on' : 'report');

export async function main(env = process.env, argv = process.argv.slice(2), api = github) {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo } = env;
  const scan = argv.includes('--scan');
  const one = Number(env.PR_NUMBER);
  if (!token || !repo || !(one || scan)) { console.error('missing GITHUB_TOKEN, GITHUB_REPOSITORY or PR_NUMBER/--scan'); return 1; }
  const config = loadConfig();
  const mode = modeFor(repo, config, env.PR_GATE_MODE);
  const reviewConfig = loadReviewConfig();
  const numbers = scan ? (await api.paged(`/repos/${repo}/pulls?state=open`, token)).map((p) => p.number) : [one];
  const lines = [];
  let failed = 0;
  for (const number of numbers) {
    try { lines.push((await processPr({ repo, number, token, api, config, reviewConfig, mode })).line); }
    catch (e) { failed++; lines.push(`#${number} could not be read: ${e.message}`); console.error(lines.at(-1)); }
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `pr-gate (${mode})\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(e.message); process.exitCode = 1; });
}
