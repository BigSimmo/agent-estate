// Read-only comparison of independently collected, metadata-only snapshots.
const MINUTE = 60_000;
const FRESH_FOR = 10 * MINUTE;
const FAILURE_WINDOW = 60 * MINUTE;
const REVIEW_AGE = { in_progress: 10, todo: 1440, in_review: 1440, blocked: 2880, backlog: 10080 };
const ISSUE_STATUSES = new Set(['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done', 'cancelled']);
const RUN_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'timed_out', 'cancelled']);
const ISSUE_LABEL = /^JOSA-\d{1,12}$/;
const token = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const routeList = (value) => Array.isArray(value) && value.every(token);

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const date = value.slice(0, 10);
  const day = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(+day) && day.toISOString().startsWith(date) ? Date.parse(value) : NaN;
}

function readFeed(feed, nowMs) {
  if (feed == null) return { state: 'missing', rows: [] };
  if (!record(feed) || typeof feed.complete !== 'boolean' || !Array.isArray(feed.rows)) return { state: 'invalid', rows: [] };
  const observed = timestamp(feed.observedAt);
  if (!Number.isFinite(observed) || observed > nowMs) return { state: 'invalid', rows: [] };
  if (nowMs - observed > FRESH_FOR) return { state: 'stale', rows: [] };
  return { state: feed.complete ? 'complete' : 'partial', rows: feed.rows, observed };
}

/**
 * Pure JSON-in/JSON-out; `nowMs` is the caller's epoch milliseconds.
 * Feeds `issues`, `runs`, `starts` are {observedAt, complete: boolean, rows: []};
 * timestamps are ISO strings with a zone, and observations must be 0–10 min old.
 * Complete issues cover open work plus terminal records relevant to proof/locks.
 * Complete runs cover live attempts and >=60 min of failure history (`runs.since`),
 * and include referenced proof/start attempts where available. Complete starts cover
 * `starts.since` through `starts.observedAt`: every `snapshot.expectedRoutes`
 * entry must be in `starts.coveredRoutes`.
 * Issues: id, identifier (JOSA-N), status, assigneeAgentId, assigneeUserId,
 * statusSinceAt, checkoutRunId, executionRunId, executionLockedAt; blocked adds
 * monitorNextCheckAt and hasBlockedTrigger; done adds completionProof (null or
 * {verified, agentId, runId}, from evidence already verified by the caller).
 * Runs: id, issueId, agentId, status; queued adds queuedAt, running adds startedAt,
 * lastUsefulActionAt and nextCheckpointAt, failed/timed_out adds errorCode and
 * finishedAt, succeeded proof runs need finishedAt. Use explicit null for a
 * known absence (e.g. no lock, no checkpoint); omitted evidence is unavailable.
 * Starts have exactly issueId, agentId, runId, startedAt, route, eventId (no content).
 * Returns {status, coverage, findings, unknowns}; status is unknown if a feed or
 * required fact is unavailable, otherwise findings or healthy. Finding and unknown
 * rows are sorted/deduplicated {issue: JOSA label or null, code}, not instructions.
 */
export function reconcileShadow(snapshot, nowMs) {
  const feeds = Object.fromEntries(['issues', 'runs', 'starts'].map((name) => [name,
    Number.isFinite(nowMs) ? readFeed(snapshot?.[name], nowMs) : { state: 'invalid', rows: [] },
  ]));
  const since = timestamp(snapshot?.runs?.since);
  if (feeds.runs.state === 'complete' && !(since <= nowMs - FAILURE_WINDOW)) feeds.runs.state = 'partial';
  const routes = snapshot?.expectedRoutes;
  const covered = snapshot?.starts?.coveredRoutes;
  const startsSince = timestamp(snapshot?.starts?.since);
  if (feeds.starts.state === 'complete' && (!(startsSince <= feeds.starts.observed) ||
      !routeList(routes) || !routes.length || !routeList(covered) ||
      !routes.every((route) => covered.includes(route)))) feeds.starts.state = 'partial';

  const findings = new Map();
  const unknowns = new Map();
  const add = (target, code, issue = null) => target.set(`${issue ?? ''}/${code}`, { issue, code });
  const unknown = (code, issue) => add(unknowns, code, issue);
  const flag = (code, issue) => add(findings, code, issue);
  const issues = indexFeed(feeds.issues, 'issues', issueRow, unknown);
  const runs = indexFeed(feeds.runs, 'runs', runRow, unknown);
  const starts = indexFeed(feeds.starts, 'starts', (row, observed) => startRow(row, observed, covered), unknown);
  const complete = (...names) => names.every((name) => feeds[name].state === 'complete');
  const matchedRuns = new Set();
  if (complete('issues', 'runs', 'starts')) {
    for (const start of starts.values()) {
      const issue = issues.get(start.issueId);
      const run = runs.get(start.runId);
      const started = timestamp(start.startedAt);
      if (started > Math.min(feeds.issues.observed, feeds.runs.observed) || (!run && started < since)) {
        unknown('start-link-unavailable', issue?.identifier);
      } else if (!issue || !run || issue.assigneeAgentId !== start.agentId || run.issueId !== start.issueId ||
          run.agentId !== start.agentId || run.status === 'queued') {
        flag('untracked-start', issue?.identifier);
      } else {
        matchedRuns.add(run.id);
      }
    }
  }
  const runsByIssue = new Map();
  if (complete('issues', 'runs')) {
    for (const run of runs.values()) {
      const issue = issues.get(run.issueId);
      if (!issue || terminalIssue(issue)) {
        if (activeRun(run)) flag('unmatched-run', issue?.identifier);
        continue;
      }
      if (!runsByIssue.has(issue.id)) runsByIssue.set(issue.id, []);
      runsByIssue.get(issue.id).push(run);
      if (activeRun(run) && run.agentId !== issue.assigneeAgentId) flag('owner-mismatch', issue.identifier);
      if (run.status === 'running' && complete('starts') && !matchedRuns.has(run.id)) {
        const started = pastTime(run.startedAt, feeds.runs.observed);
        if (started >= startsSince && started <= feeds.starts.observed) flag('run-without-start', issue.identifier);
        else unknown('start-coverage-unavailable', issue.identifier);
      }
    }
  }
  if (complete('issues')) {
    for (const issue of issues.values()) {
      const note = (code) => flag(code, issue.identifier);
      const uncertain = (code) => unknown(code, issue.identifier);
      const checkRuns = complete('runs');
      if (issue.displayStatus && issue.displayStatus !== issue.status) note('display-status-mismatch');
      checkLocks(issue, checkRuns ? runs : null, feeds.issues.observed, note, uncertain);
      if (terminalIssue(issue)) {
        if (issue.status === 'done') {
          checkProof(issue, checkRuns ? runs : null, Math.min(feeds.issues.observed, feeds.runs.observed), note, uncertain);
        }
        continue;
      }
      if (issue.assigneeAgentId === null && issue.assigneeUserId === null) note('ownerless');
      if (issue.status === 'blocked') checkBlocked(issue, nowMs, note, uncertain);
      if (!checkRuns) continue;
      const issueRuns = runsByIssue.get(issue.id) ?? [];
      const active = issueRuns.filter(activeRun);
      if (issue.status === 'blocked' && active.length) note('blocked-with-live-run');
      if (issue.status === 'in_progress' && issue.destinationArchived && !active.length) note('archived-without-run');
      if (active.filter((run) => run.status === 'running').length > 1) note('overlap');
      if (!active.length) {
        const sinceStatus = pastTime(issue.statusSinceAt, feeds.issues.observed);
        if (!Number.isFinite(sinceStatus)) uncertain('issue-age-unknown');
        else if (nowMs - sinceStatus >= REVIEW_AGE[issue.status] * MINUTE) {
          note(issue.status === 'in_progress' ? 'no-run' : 'review-age');
        }
      }
      for (const run of active) checkActiveRun(run, nowMs, feeds.runs.observed, note, uncertain);
      checkFailures(issueRuns, nowMs, feeds.runs.observed, note, uncertain);
    }
  }

  const coverage = Object.fromEntries(Object.entries(feeds).map(([name, feed]) => [name, feed.state]));
  const sorted = (entries) => [...entries.keys()].sort().map((key) => entries.get(key));
  return {
    status: unknowns.size || !complete('issues', 'runs', 'starts') ? 'unknown' : findings.size ? 'findings' : 'healthy',
    coverage, findings: sorted(findings), unknowns: sorted(unknowns),
  };
}

// Project before comparing duplicates so input key order and irrelevant comments don't affect results.
function fields(row, keys) {
  return Object.fromEntries(keys.map((key) => {
    const value = row[key];
    const primitive = value == null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value);
    return [key, primitive ? value : []]; // Normalize malformed types without reading their contents.
  }));
}

function indexFeed(feed, name, project, unknown) {
  const index = new Map();
  const conflicts = new Set();
  let malformed = false;
  for (const input of feed.rows) {
    const row = record(input) && project(input, feed.observed);
    if (!row) { malformed = true; continue; }
    const id = row.id ?? row.eventId;
    if (conflicts.has(id)) continue;
    if (!index.has(id)) index.set(id, row);
    else if (JSON.stringify(index.get(id)) !== JSON.stringify(row)) {
      conflicts.add(id);
      index.delete(id);
    }
  }
  if (malformed || conflicts.size) feed.state = 'partial';
  if (malformed) unknown(`invalid-${name}`);
  if (conflicts.size) unknown(`conflicting-${name}`);
  return index;
}

const terminalIssue = (issue) => issue.status === 'done' || issue.status === 'cancelled';
const nullableId = (id) => id === null || token(id);
const START_KEYS = ['issueId', 'agentId', 'runId', 'startedAt', 'route', 'eventId'];

function issueRow(row) {
  if (('statusVersion' in row && (!Number.isSafeInteger(row.statusVersion) || row.statusVersion < 0)) ||
      ('destinationArchived' in row && typeof row.destinationArchived !== 'boolean') ||
      ('displayStatus' in row && !ISSUE_STATUSES.has(row.displayStatus))) return null;
  if (!token(row.id) || typeof row.identifier !== 'string' || !ISSUE_LABEL.test(row.identifier) ||
      !ISSUE_STATUSES.has(row.status) || !nullableId(row.assigneeAgentId) || !nullableId(row.assigneeUserId)) return null;
  const value = fields(row, ['id', 'identifier', 'status', 'assigneeAgentId', 'assigneeUserId', 'statusSinceAt',
    'displayStatus', 'destinationArchived', 'statusVersion',
    'monitorNextCheckAt', 'hasBlockedTrigger', 'checkoutRunId', 'executionRunId', 'executionLockedAt', 'completionProof']);
  if (record(row.completionProof)) value.completionProof = fields(row.completionProof, ['verified', 'agentId', 'runId']);
  return value;
}

function runRow(row) {
  if (!token(row.id) || !token(row.issueId) || !token(row.agentId) || !RUN_STATUSES.has(row.status)) return null;
  return fields(row, ['id', 'issueId', 'agentId', 'status', 'queuedAt', 'startedAt', 'finishedAt',
    'lastUsefulActionAt', 'nextCheckpointAt', 'errorCode']);
}

function startRow(row, observed, covered) {
  if (Object.keys(row).length !== START_KEYS.length || !START_KEYS.every((key) => Object.hasOwn(row, key)) ||
      !START_KEYS.filter((key) => key !== 'startedAt').every((key) => token(row[key])) ||
      !(timestamp(row.startedAt) <= observed) || !routeList(covered) || !covered.includes(row.route)) return null;
  return fields(row, START_KEYS);
}

const activeRun = (run) => run.status === 'queued' || run.status === 'running';

function pastTime(value, observed) {
  const time = timestamp(value);
  return time <= observed ? time : NaN;
}

function checkActiveRun(run, now, observed, flag, unknown) {
  if (run.status === 'queued') {
    const queued = pastTime(run.queuedAt, observed);
    if (!Number.isFinite(queued)) unknown('queue-age-unknown');
    else if (now - queued >= 5 * MINUTE) flag('queue-overdue');
    return;
  }
  const started = pastTime(run.startedAt, observed);
  const useful = run.lastUsefulActionAt === null ? started : pastTime(run.lastUsefulActionAt, observed);
  const checkpoint = timestamp(run.nextCheckpointAt);
  if (!(useful >= started) || (run.nextCheckpointAt !== null && !(checkpoint >= started))) {
    unknown('progress-unknown');
  } else if (checkpoint <= now && useful <= checkpoint) {
    flag('checkpoint-overdue');
  } else if (now - useful >= 10 * MINUTE && !(checkpoint > now)) {
    flag('quiet');
  }
}

function checkBlocked(issue, now, flag, unknown) {
  const review = timestamp(issue.monitorNextCheckAt);
  if (Number.isFinite(review)) {
    if (review <= now) flag('blocked-review-overdue');
  } else if (issue.monitorNextCheckAt !== null || typeof issue.hasBlockedTrigger !== 'boolean') {
    unknown('blocked-review-unknown');
  } else if (!issue.hasBlockedTrigger) {
    flag('missing-next-step');
  }
}

function checkFailures(runs, now, observed, flag, unknown) {
  const counts = new Map();
  for (const run of runs) {
    if (run.status !== 'failed' && run.status !== 'timed_out') continue;
    const finished = pastTime(run.finishedAt, observed);
    if (!Number.isFinite(finished)) unknown('failure-age-unknown');
    else if (now - finished <= FAILURE_WINDOW) {
      if (!token(run.errorCode)) {
        unknown('failure-code-unknown'); // No shared bucket for uncoded failures.
        continue;
      }
      const count = (counts.get(run.errorCode) ?? 0) + 1;
      counts.set(run.errorCode, count);
      if (count === 3) flag('repeat-failure');
    }
  }
}

function checkProof(issue, runs, observed, flag, unknown) {
  const proof = issue.completionProof;
  if (proof === null || proof?.verified === false) flag('done-without-proof');
  else if (proof?.verified !== true || !token(proof.runId) || !token(proof.agentId)) unknown('proof-evidence-unavailable');
  else {
    const run = runs?.get(proof.runId);
    if (!run) unknown('proof-evidence-unavailable');
    else if (run.issueId !== issue.id || run.agentId !== proof.agentId || run.status !== 'succeeded') {
      flag('done-without-proof');
    } else if (!Number.isFinite(pastTime(run.finishedAt, observed))) {
      unknown('proof-evidence-unavailable');
    }
  }
}

function checkLocks(issue, runs, observed, flag, unknown) {
  const references = [issue.checkoutRunId, issue.executionRunId];
  const locked = pastTime(issue.executionLockedAt, observed);
  if (terminalIssue(issue) && (references.some(token) || Number.isFinite(locked))) flag('uncleared-lock');
  if (!references.every(nullableId) || (issue.executionLockedAt !== null && !Number.isFinite(locked))) {
    unknown('lock-evidence-unavailable');
  }
  if (terminalIssue(issue)) return;
  for (const id of references.filter(token)) {
    const run = runs?.get(id);
    if (!run) unknown('lock-evidence-unavailable');
    else if (run.issueId !== issue.id || !activeRun(run)) flag('uncleared-lock');
  }
  if (Number.isFinite(locked) && references.every((id) => id === null)) unknown('lock-evidence-unavailable');
}
