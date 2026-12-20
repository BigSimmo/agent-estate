// Automation register checker (cloud side, read-only against the register and the JOSA-770 documents).
// Reads the generated automation register plus the JOSA-770 Schedule directory documents (split by source:
// agents, projects, windows-a-l, windows-m-z by default), raises ONE
// "Automation stale: <id>" issue per active job whose last evidence is older than its expected max gap,
// auto-closes it when fresh again, and refreshes the separate JOSA-770 "Automation freshness" document.
// Called by paperclip-sweeper.mjs on its normal schedule. Dry run writes nothing. Node 24 ESM, zero deps.
import fs from 'node:fs';
import { checkStoreSendEgress } from './paperclip-phi.mjs';

export const STALE_TITLE_PREFIX = 'Automation stale: ';
export const DEFAULT_REGISTER_PATH = '/opt/paperclip/automation-register.json';
export const DEFAULT_CHECK_INTERVAL_MS = 30 * 60 * 1000;
export const OVERVIEW_KEY = 'automation-freshness';
const HUB_OVERVIEW_KEY = 'overview';
const FLEET_REGISTER_JOB = 'codex-fleet-automation-register';
const LOCAL_CHATS_JOB = 'codex-refresh-local-chats';
const LOCAL_CHATS_RECEIPT_ISSUE = 'JOSA-722';
// Live JOSA-770 holds the Schedule directory as split documents (19 Dec 2026). Override with
// PAPERCLIP_AUTOMATION_DOC_KEYS (comma separated). Every listed document must be readable.
export const DEFAULT_DOC_KEYS = Object.freeze(['agents', 'projects', 'windows-a-l', 'windows-m-z']);
// Directory times without an offset ("2026-12-18 09:38") are Perth local time; Perth has no DST.
export const NAIVE_TIME_OFFSET = '+08:00';
// Evidence later than this past the check time is ignored (a typo cannot keep a job fresh).
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MAX_CREATES_PER_PASS = 5;
const OPEN = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked'];
const KNOWN = (v) => v !== undefined && v !== null && String(v).toLowerCase() !== 'unknown' && v !== '';
const EDGE_INBOX_JOB = 'edge-hub-inbox-drain';
const AGENT_MERGE_JOB = 'gha-ai-rules-agent-approved-merge';
const AGENT_MERGE_RUNS = 'https://api.github.com/repos/BigSimmo/ai-rules/actions/workflows/agent-approved-merge.yml/runs?event=schedule&status=success&per_page=1';

export async function readEdgeInboxEvidence(nowMs, request = fetch) {
  try {
    const response = await request('https://edge.joshsimpson.me/health', {
      redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (!response.ok) return undefined;
    const body = await response.json();
    const timestamp = typeof body.inboxDrainCompletedAt === 'string' ? Date.parse(body.inboxDrainCompletedAt) : NaN;
    if (body.service === 'josh-edge-hub' && body.ok === true &&
        Number.isFinite(timestamp) && timestamp <= nowMs + 60_000) return timestamp;
  } catch { /* no current evidence */ }
  return undefined;
}

// null means GitHub confirmed there are no successful runs. undefined means the lookup failed.
async function readAgentMergeEvidence(nowMs, request) {
  try {
    const response = await request(AGENT_MERGE_RUNS, {
      redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store',
    });
    if (!response.ok) return undefined;
    const { total_count, workflow_runs } = await response.json();
    if (!Array.isArray(workflow_runs)) return undefined;
    if (total_count === 0 && workflow_runs.length === 0) return null;
    const run = workflow_runs[0];
    if (run?.event !== 'schedule' || run.status !== 'completed' || run.conclusion !== 'success') return undefined;
    const timestamp = Date.parse(run.created_at);
    if (Number.isFinite(timestamp) && timestamp <= nowMs + MAX_FUTURE_SKEW_MS) return timestamp;
  } catch { /* hold the alert when GitHub cannot be read */ }
  return undefined;
}

export function loadRegister(file) {
  const reg = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!reg || !Array.isArray(reg.jobs)) throw new Error('register has no jobs array');
  // An empty register would close every open stale issue, so refuse it.
  if (reg.jobs.length === 0) throw new Error('register has an empty jobs array');
  const seen = new Set();
  for (const job of reg.jobs) {
    if (!job.id || seen.has(job.id)) throw new Error(`register id missing or duplicated: ${job.id}`);
    seen.add(job.id);
  }
  return reg;
}

/** Parse PAPERCLIP_AUTOMATION_DOC_KEYS. Invalid or empty input falls back to the defaults. */
export function parseDocKeys(value) {
  const keys = String(value ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  if (!keys.length || keys.some((k) => !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(k))) return [...DEFAULT_DOC_KEYS];
  return [...new Set(keys)];
}

/** Normalise a row label or register id/alias for matching: markdown unescaped, trimmed, case-insensitive. */
export function normaliseKey(value) {
  return String(value ?? '').replace(/\\(.)/g, '$1').replace(/^`|`$/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/g;
const NAIVE_RE = /(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(?![\d.:]|\s*(?:Z|[+-]\d{2}))/g;
const SEPARATOR_RE = /^\|?\s*:?-{3,}/;

/** Every timestamp in a cell, as ms. ISO times keep their offset; bare "YYYY-MM-DD HH:MM" is Perth time. */
function cellTimes(cell) {
  const text = String(cell ?? '');
  const out = [];
  for (const m of text.matchAll(ISO_RE)) out.push(Date.parse(m[0]));
  for (const m of text.replace(ISO_RE, ' ').matchAll(NAIVE_RE)) {
    out.push(Date.parse(`${m[1]}T${m[2].length === 5 ? `${m[2]}:00` : m[2]}${NAIVE_TIME_OFFSET}`));
  }
  return out.filter(Number.isFinite);
}

const splitRow = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());

/**
 * Parse Schedule directory documents into { normalised label -> last evidence ms }.
 * Live shape (JOSA-770, 19 Dec 2026): "| Source and ID | Job | Schedule | State and evidence | Last | Next |"
 * where the first cell is "<Source> <16-hex id>" and Last is Perth local time. Each row is stored under
 * the whole first cell, its 16-hex id and the Job name. Only "Last…" columns (and "Last trigger <ISO>"
 * text) count as evidence; "Next" times never do. Tables without a Last column fall back to the original
 * format: "| id | ... ISO time ... |" (first cell is the id, the newest time in the other cells counts).
 * A fenced JSON block {"jobs":{"id":{"lastEvidenceAt":"..."}}} is also read.
 */
export function parseDirectory(body) {
  const out = new Map();
  const text = String(body ?? '');
  const put = (label, ms) => {
    const key = normaliseKey(label);
    if (!key || !Number.isFinite(ms)) return;
    if (!out.has(key) || ms > out.get(key)) out.set(key, ms);
  };
  for (const block of text.matchAll(/```json\s*([\s\S]*?)```/g)) {
    try {
      const jobs = JSON.parse(block[1])?.jobs ?? {};
      for (const [id, v] of Object.entries(jobs)) put(id, Date.parse(typeof v === 'string' ? v : v?.lastEvidenceAt));
    } catch { /* malformed block ignored */ }
  }
  const lines = text.split('\n');
  let header = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line.startsWith('|')) { header = null; continue; }
    if (SEPARATOR_RE.test(line.replace(/^\|\s*/, '|'))) continue;
    const cells = splitRow(line);
    if (SEPARATOR_RE.test(String(lines[i + 1] ?? '').trim())) {
      // Header row: remember which columns hold the job name and the last-run evidence.
      const names = cells.map((c) => c.toLowerCase());
      header = {
        job: names.findIndex((n) => /^(job|name|task)$/.test(n)),
        last: names.map((n, idx) => (/^last\b/.test(n) ? idx : -1)).filter((idx) => idx > 0),
        next: names.map((n, idx) => (/^next\b/.test(n) ? idx : -1)).filter((idx) => idx > 0),
      };
      if (cellTimes(line).length === 0) continue;
    }
    const evidenceCells = header?.last.length ? header.last.map((idx) => cells[idx])
      : cells.slice(1).filter((_, idx) => !header?.next.includes(idx + 1));
    const times = evidenceCells.flatMap(cellTimes);
    for (const m of line.matchAll(/last (?:trigger|run)[:\s]+(\S+)/gi)) times.push(...cellTimes(m[1]));
    if (!times.length) continue;
    const newest = Math.max(...times);
    put(cells[0], newest);
    for (const hex of cells[0].match(/\b[0-9a-f]{16}\b/gi) ?? []) put(hex, newest);
    if (header && header.job > 0) put(cells[header.job], newest);
  }
  return out;
}

/** The register id plus any aliases, normalised. */
export function jobLabels(job) {
  return [job.id, ...(Array.isArray(job.aliases) ? job.aliases : [])].map(normaliseKey).filter(Boolean);
}

/** Newest directory evidence for a job (id or alias match), ignoring times too far in the future. */
export function directoryEvidence(job, directory, nowMs) {
  const seen = jobLabels(job).map((k) => directory.get(k))
    .filter((ms) => Number.isFinite(ms) && ms <= nowMs + MAX_FUTURE_SKEW_MS);
  return seen.length ? Math.max(...seen) : undefined;
}

/** `selfEvidence` maps job ids to a timestamp or { lastRunAt, missingSettings }. */
export function evaluateJobs(register, directory, nowMs, selfEvidence = {}, { ignoreDirectory = new Set() } = {}) {
  const results = [];
  for (const job of register.jobs) {
    const base = { id: job.id, owner: job.owner, host: job.host, status: job.status };
    if (job.status !== 'active') { results.push({ ...base, state: job.status }); continue; }
    const gap = Number(job.maxGapMinutes);
    if (!Number.isFinite(gap) || gap <= 0) { results.push({ ...base, state: 'unmonitored' }); continue; }
    const fromDirectory = ignoreDirectory.has(job.id) ? undefined : directoryEvidence(job, directory, nowMs);
    const evidence = selfEvidence[job.id];
    const seen = [fromDirectory, evidence?.lastRunAt ?? evidence].filter(Number.isFinite);
    if (evidence?.missingSettings?.length) base.missingSettings = evidence.missingSettings;
    if (!seen.length) {
      const due = Date.parse(job.firstEvidenceDueAt);
      const state = nowMs < due ? 'awaiting-first-evidence' : 'stale';
      results.push({ ...base, state, maxGapMinutes: gap, lastEvidenceAt: null, ageMinutes: null,
        ...(state === 'awaiting-first-evidence' ? { firstEvidenceDueAt: new Date(due).toISOString() } : {}) });
      continue;
    }
    const last = Math.max(...seen);
    const age = Math.max(0, Math.round((nowMs - last) / 60000));
    results.push({ ...base, state: age > gap ? 'stale' : 'fresh', maxGapMinutes: gap,
      lastEvidenceAt: new Date(last).toISOString(), ageMinutes: age });
  }
  return results;
}

export function staleIssueTitle(id) { return `${STALE_TITLE_PREFIX}${id}`; }

export function staleIssueBody(job, entry, register, nowMs) {
  return [
    `Automation \`${job.id}\` has no fresh evidence.`,
    '',
    `- Owner: ${job.owner || 'unknown'} · Host: ${job.host || 'unknown'}`,
    `- Schedule: ${job.schedule?.cron ?? 'unknown'} (${job.schedule?.tz ?? 'unknown'})`,
    `- Purpose: ${job.purpose ?? 'unknown'}`,
    `- Expected max gap: ${entry.maxGapMinutes} min`,
    `- Last evidence: ${entry.lastEvidenceAt ?? 'none recorded'}`,
    ...(entry.missingSettings?.length
      ? [`- Skipped: missing settings ${entry.missingSettings.join(', ')}`]
      : []),
    `- How to tell it ran: ${job.evidence ?? 'unknown'}`,
    `- Undo / disable: ${job.undo ?? 'unknown'}`,
    '',
    // No check time or age here: the body must stay stable between passes so an open issue
    // is only PATCHed when something real changes (new evidence, new schedule, new owner).
    `Checked against the ${register.hubIssue || 'JOSA-770'} Schedule directory documents. ` +
      'Fix the job or retire it in agent-estate/registry/automations/ (PR) and update JOSA-770. ' +
      'This issue closes itself when fresh evidence appears.',
  ].join('\n');
}

export function formatOverview(results, nowMs, { hub = 'JOSA-770' } = {}) {
  const count = (s) => results.filter((r) => r.state === s).length;
  const lines = [
    `# Automation Overview`,
    '',
    `Generated ${new Date(nowMs).toISOString()} by the Paperclip VM automation checker (source: registry/automations/ in agent-estate, evidence: ${hub} Schedule directory and direct checks).`,
    '',
    `Active ${results.filter((r) => r.status === 'active').length} · fresh ${count('fresh')} · stale ${count('stale')} · awaiting first evidence ${count('awaiting-first-evidence')} · unmonitored (max gap unknown) ${count('unmonitored')} · paused ${count('paused')} · retired ${count('retired')}`,
    '',
  ];
  const stale = results.filter((r) => r.state === 'stale');
  lines.push('## Stale', '');
  if (!stale.length) lines.push('None.');
  for (const r of stale) lines.push(`- \`${r.id}\` (${r.owner}, ${r.host}): last ${r.lastEvidenceAt ?? 'never recorded'}, allowed ${r.maxGapMinutes} min`);
  const awaiting = results.filter((r) => r.state === 'awaiting-first-evidence');
  if (awaiting.length) lines.push('', '## Awaiting first evidence', '',
    ...awaiting.map((r) => `- \`${r.id}\`: first evidence due ${r.firstEvidenceDueAt}`));
  const un = results.filter((r) => r.state === 'unmonitored');
  lines.push('', '## Unmonitored (needs a max gap or evidence source)', '');
  if (!un.length) lines.push('None.');
  for (const r of un) lines.push(`- \`${r.id}\` (${r.owner}, ${r.host})`);
  lines.push('', '## Fresh', '');
  for (const r of results.filter((x) => x.state === 'fresh')) lines.push(`- \`${r.id}\`: ${r.ageMinutes} min ago (limit ${r.maxGapMinutes})`);
  lines.push('');
  return lines.join('\n');
}

/**
 * One check pass. `call(method, route, body)` is the sweeper's Paperclip caller.
 * `issues` includes prior alerts, including closed records. Returns a report; never throws for a single failed write.
 */
export async function runAutomationCheck({ call, companyPath, issues, agentsById, register, hubIssueId, projectId,
  nowMs, dryRun, selfEvidence = {}, writerKey = true, request = fetch, docKeys = DEFAULT_DOC_KEYS }) {
  const report = { checked: 0, stale: [], created: [], updated: [], closed: [], overviewWritten: false, failures: [], skipped: null };
  if (!hubIssueId) { report.skipped = 'hub issue not found'; return report; }
  const directory = new Map();
  let directoryProblem = null;
  for (const key of docKeys) {
    const doc = await call('GET', `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${encodeURIComponent(key)}`)
      .catch(() => ({ statusCode: 0 }));
    if (doc.statusCode !== 200) {
      // A missing split document would make its jobs look stale, so the whole pass is held back.
      directoryProblem ??= `Schedule directory document "${key}" unreadable (HTTP ${doc.statusCode})`;
      continue;
    }
    for (const [label, ms] of parseDirectory(doc.json?.body ?? doc.json?.latestBody ?? doc.json?.content ?? '')) {
      if (!directory.has(label) || ms > directory.get(label)) directory.set(label, ms);
    }
  }
  const edgeJob = register.jobs.find((job) => job.id === EDGE_INBOX_JOB && job.status === 'active');
  // Direct evidence must not be replaced by a Schedule directory timestamp.
  const ignoreDirectory = new Set([EDGE_INBOX_JOB, FLEET_REGISTER_JOB, LOCAL_CHATS_JOB, AGENT_MERGE_JOB]);
  const matched = register.jobs.filter((job) => !ignoreDirectory.has(job.id) &&
    Number.isFinite(directoryEvidence(job, directory, nowMs))).map((job) => job.id);
  report.evidenceMatched = matched;
  if (!directoryProblem && directory.size === 0) directoryProblem = 'Schedule directory has no parseable evidence rows';
  // Rows that match no register id or alias mean the directory format drifted: hold back, don't mark all stale.
  if (!directoryProblem && matched.length === 0) directoryProblem = 'Schedule directory evidence matches no register id or alias';
  const localChatsJob = register.jobs.find((job) => job.id === LOCAL_CHATS_JOB && job.status === 'active');
  const agentMergeJob = register.jobs.find((job) => job.id === AGENT_MERGE_JOB && job.status === 'active');
  const independentJobs = [edgeJob, localChatsJob, agentMergeJob].filter(Boolean);
  if (directoryProblem && !independentJobs.length) { report.skipped = directoryProblem; return report; }
  if (directoryProblem) report.directoryProblem = directoryProblem;
  const observed = { ...register, jobs: directoryProblem ? independentJobs : register.jobs };
  const [edgeEvidence, agentMergeEvidence] = await Promise.all([
    edgeJob && readEdgeInboxEvidence(nowMs, request),
    agentMergeJob && readAgentMergeEvidence(nowMs, request),
  ]);
  if (agentMergeJob && agentMergeEvidence === undefined) {
    report.failures.push({ id: AGENT_MERGE_JOB, reason: 'GitHub scheduled runs unreadable' });
    observed.jobs = observed.jobs.filter((job) => job.id !== AGENT_MERGE_JOB);
  }
  let localChatsEvidence;
  if (localChatsJob) {
    const receiptPath = `/api/issues/${LOCAL_CHATS_RECEIPT_ISSUE}`;
    const issue = await call('GET', receiptPath).catch(() => ({ statusCode: 0 }));
    const { id, identifier, responsibleUserId } = issue.json ?? {};
    const comments = issue.statusCode === 200 && identifier === LOCAL_CHATS_RECEIPT_ISSUE && id && responsibleUserId
      ? await call('GET', `/api/issues/${encodeURIComponent(id)}/comments?order=desc&limit=20`).catch(() => ({ statusCode: 0 }))
      : null;
    if (comments?.statusCode === 200 && Array.isArray(comments.json)) {
      for (const comment of comments.json) {
        if (comment.issueId !== id || comment.deletedAt || comment.origin !== 'comment' || comment.authorType !== 'user' ||
            comment.authorUserId !== responsibleUserId || !/(?:^|\r?\n)💻 Codex scheduled refresh\s*$/u.test(comment.body ?? '')) continue;
        const timestamp = Date.parse(comment.createdAt);
        if (Number.isFinite(timestamp) && timestamp <= nowMs && timestamp > (localChatsEvidence ?? 0)) localChatsEvidence = timestamp;
      }
    } else {
      report.failures.push({ id: LOCAL_CHATS_JOB, reason: 'scheduled receipt source unreadable' });
      observed.jobs = observed.jobs.filter((job) => job.id !== LOCAL_CHATS_JOB);
    }
  }
  let fleetEvidence;
  if (observed.jobs.some((job) => job.id === FLEET_REGISTER_JOB && job.status === 'active')) {
    const doc = await call('GET', `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${HUB_OVERVIEW_KEY}`)
      .catch(() => ({ statusCode: 0 }));
    const body = doc.json?.body ?? doc.json?.latestBody ?? '';
    // The publisher writes this stamped overview last. A launch or a later edit time is not publication proof.
    if (doc.statusCode === 200 && !body.includes('Partial directory refresh')) {
      const edition = /^# Automation Hub\r?\n(?:\r?\n)?\*\*(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) Perth\*\* · [1-9]\d* tracked records · JOSA-770\r?$/m.exec(body);
      const timestamp = cellTimes(edition?.[1])[0];
      if (Number.isFinite(timestamp) && timestamp <= nowMs + MAX_FUTURE_SKEW_MS) fleetEvidence = timestamp;
    }
  }
  const results = evaluateJobs(observed, directory, nowMs, {
    ...selfEvidence, [EDGE_INBOX_JOB]: edgeEvidence, [FLEET_REGISTER_JOB]: fleetEvidence,
    [LOCAL_CHATS_JOB]: localChatsEvidence, [AGENT_MERGE_JOB]: agentMergeEvidence,
  }, { ignoreDirectory });
  report.checked = results.length;
  report.results = results;
  const byId = new Map(register.jobs.map((j) => [j.id, j]));
  const agents = [...agentsById.values()];
  const existing = new Map(), previous = new Map(), duplicates = new Set();
  for (const issue of issues) {
    if (!String(issue.title || '').startsWith(STALE_TITLE_PREFIX)) continue;
    const id = issue.title.slice(STALE_TITLE_PREFIX.length);
    if (OPEN.includes(issue.status)) {
      if (existing.has(id) && existing.get(id).id !== issue.id) duplicates.add(id);
      existing.set(id, issue);
    } else if (['done', 'cancelled'].includes(issue.status) &&
               (!previous.has(id) || issue.issueNumber > previous.get(id).issueNumber)) {
      previous.set(id, issue);
    }
  }
  // Do not pick a winner or close either live duplicate without owner confirmation.
  for (const id of duplicates) {
    existing.delete(id);
    report.failures.push({ id, reason: 'duplicate open alerts require confirmation' });
  }
  const write = async (kind, id, fn) => {
    if (dryRun) { report[kind].push(id); return; }
    if (!writerKey) { report.failures.push({ id, reason: 'writer credential required' }); return; }
    try { await fn(); report[kind].push(id); } catch (e) {
      report.failures.push({ id, reason: /^HTTP \d+$/.test(e.message) ? e.message : 'request failed' });
    }
  };
  const ok = (r) => { if (r.statusCode < 200 || r.statusCode >= 300) throw new Error(`HTTP ${r.statusCode}`); };

  for (const entry of results) {
    const job = byId.get(entry.id);
    if (duplicates.has(entry.id)) continue;
    const open = existing.get(entry.id);
    if (entry.state === 'stale') {
      report.stale.push(entry.id);
      const body = staleIssueBody(job, entry, register, nowMs);
      if (checkStoreSendEgress(body).blocked) { report.failures.push({ id: entry.id, reason: 'phi_filter' }); continue; }
      if (open) {
        // One issue per job: refresh the description only when the age moved, never a second issue.
        if (open.description === body) continue;
        await write('updated', entry.id, async () =>
          ok(await call('PATCH', `/api/issues/${encodeURIComponent(open.id)}`, { description: body })));
      } else {
        const prior = previous.get(entry.id);
        if (prior) {
          if (prior.status !== 'done' || !prior.projectId || !prior.description?.startsWith(`Automation \`${entry.id}\` has no fresh evidence.`)) {
            report.failures.push({ id: entry.id, reason: 'prior alert needs review' });
            continue;
          }
          await write('updated', entry.id, async () => ok(await call('PATCH', `/api/issues/${encodeURIComponent(prior.id)}`,
            { status: 'todo', description: body })));
          continue;
        }
        if (!projectId?.trim()) { report.failures.push({ id: entry.id, reason: 'project required' }); continue; }
        // Cap new issues per pass so a bad evidence feed can't flood the board.
        if (report.created.length >= MAX_CREATES_PER_PASS) { report.failures.push({ id: entry.id, reason: 'create cap reached' }); continue; }
        const owner = agents.find((a) => String(a.name || '').toLowerCase() === String(job.owner || '').toLowerCase());
        await write('created', entry.id, async () => ok(await call('POST', `${companyPath}/issues`, {
          title: staleIssueTitle(entry.id), description: body, status: 'todo', priority: 'medium',
          projectId, ...(owner ? { assigneeAgentId: owner.id } : {}),
        })));
      }
    } else if (open && entry.state !== 'awaiting-first-evidence') {
      // Only fresh evidence is a verified completion; paused, retired or unmonitored jobs are cancelled.
      const fresh = entry.state === 'fresh';
      const checked = new Date(nowMs).toISOString();
      const comment = fresh
        ? `Closed by the automation checker: fresh evidence at ${entry.lastEvidenceAt} (checked ${checked}).\n\n` +
          `[PROOF] command=paperclip-automation-checker job=${entry.id} last_evidence_at=${entry.lastEvidenceAt} verified_at=${checked}`
        : `Cancelled by the automation checker: job is now ${entry.state}, so it is no longer monitored (checked ${checked}).`;
      await write('closed', entry.id, async () => ok(await call('PATCH', `/api/issues/${encodeURIComponent(open.id)}`, {
        status: fresh ? 'done' : 'cancelled', comment })));
    }
  }
  if (directoryProblem) return report;

  // Issues for ids no longer in the register are closed too.
  for (const [id, open] of existing) {
    if (byId.has(id)) continue;
    await write('closed', id, async () => ok(await call('PATCH', `/api/issues/${encodeURIComponent(open.id)}`, {
      // Retired, not proven: cancel rather than claim a verified completion (the guard requires [PROOF] for done).
      status: 'cancelled', comment: 'Cancelled by the automation checker: job is no longer in the register.' })));
  }

  const overview = formatOverview(results, nowMs, { hub: register.hubIssue });
  if (checkStoreSendEgress(overview).blocked) { report.failures.push({ id: OVERVIEW_KEY, reason: 'phi_filter' }); return report; }
  if (dryRun) { report.overview = overview; return report; }
  if (!writerKey) { report.failures.push({ id: OVERVIEW_KEY, reason: 'writer credential required' }); return report; }
  try {
    const path = `/api/issues/${encodeURIComponent(hubIssueId)}/documents/${OVERVIEW_KEY}`;
    const cur = await call('GET', path);
    const base = cur.statusCode === 200 ? (cur.json?.latestRevisionId ?? cur.json?.revisionId ?? null) : null;
    const strip = (t) => String(t ?? '').replace(/^Generated .*$/m, '');
    if (cur.statusCode === 200 && strip(cur.json?.body ?? cur.json?.latestBody) === strip(overview)) return report;
    ok(await call('PUT', path, { title: 'Automation freshness', format: 'markdown', body: overview, baseRevisionId: base }));
    report.overviewWritten = true;
  } catch (e) {
    report.failures.push({ id: OVERVIEW_KEY, reason: /^HTTP \d+$/.test(e.message) ? e.message : 'request failed' });
  }
  return report;
}
