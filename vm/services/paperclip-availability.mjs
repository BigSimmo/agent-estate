import fs from 'node:fs';
import { creditsNotice, parseReset } from './paperclip-agent-credits.mjs';

const minute = 60000;
// Persistent opt-in for VM launchers, which start afresh for every remote job.
// The two service users have separate write directories. Neither needs access
// to the other's control directory or credentials.
const launchRoot = '/var/lib/paperclip-launch-gate';
function enabled(root, marker = 'enabled') {
  try { fs.statSync(root + '/' + marker); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
function readReservations(path) {
  const entries = read(path, {});
  const record = p => p && typeof p.runId === 'string' && typeof p.agentId === 'string' &&
    typeof p.issueId === 'string' && Number.isFinite(p.claimedAt) && Number.isFinite(p.until);
  if (!entries || typeof entries !== 'object' || Array.isArray(entries) ||
      Object.values(entries).some(p => !record(p) || !Array.isArray(p.previous) || !p.previous.every(record)))
    throw new Error('invalid launcher reservations');
  return entries;
}
const file = () => process.env.PAPERCLIP_AVAILABILITY_FILE || '/var/lib/paperclip-control/availability.json';
const lower = v => String(v ?? '').trim().toLowerCase();
export const availabilityMode = () => ['report', 'on'].includes(process.env.PAPERCLIP_AVAILABILITY) ? process.env.PAPERCLIP_AVAILABILITY : 'off';
export const limited = agent => agent?.availability?.blocked === true;
export const low = agent => Number(agent?.availability?.reason === 'low');

function read(path, fallback) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
function save(path, data, mode = 0o640) {
  const tmp = path + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode });
  fs.renameSync(tmp, path);
}

// Never interpret a task transcript or a quoted example as an instruction to stop routing.
export function refusal(run, at) {
  const message = [run.resultJson?.errorMessage, run.errorMessage, run.error]
    .find(v => typeof v === 'string' && v.trim())?.trim().split(/\r?\n/)[0] || '';
  const until = parseReset(message, at) ?? parseReset('resets at ' + (run.retryNotBefore || run.resultJson?.retryNotBefore || ''), at);
  const notice = creditsNotice({ status: 'failed', errorCode: run.errorCode, error: message }, at, { includeShort: true });
  if (/^(?:error:\s*)?your ai credits balance is too low to continue[.]?$/i.test(message)) return { reason:'no_credit', until };
  if (notice) return { reason: notice.kind, until: until ?? notice.until };
  if (['rate_limit_exceeded', 'rate_limited', '429'].includes(String(run.errorCode)) ||
      /^(?:HTTP 429\b|too many requests\b|rate limit exceeded\b)/i.test(message))
    return { reason: 'rate_limited', until };
  if (['insufficient_quota', 'insufficient_credits', 'billing_hard_limit_reached'].includes(run.errorCode))
    return { reason: 'no_credit', until };
  if (run.errorCode === 'usage_limit_reached') return { reason: 'plan_limit', until };
  return null;
}

// The Grok CLI spreads its refusal over several lines: "Error: Internal error: {", then JSON.
// Accept only that exact shape with nothing after it, a numeric 402, and a message that says the same.
function structuredRefusal(lines) {
  if (lines[0] !== 'Error: Internal error: {') return null;
  try {
    const { http_status: status, message } = JSON.parse('{' + lines.slice(1).join('\n'));
    return status === 402 && typeof message === 'string' && /^API error \(status 402 Payment Required\)/.test(message)
      ? '402 Payment Required' : null;
  } catch { return null; }
}

/** A task its agent handed back because it ran out of usage. Written by the PC adapters and by the launcher below. */
export const USAGE_PARKED = /^[\w .-]{1,60} has run out of usage\./;
export const usageParked = issue => issue?.status === 'blocked' && Boolean(issue.assigneeAgentId) &&
  issue.unblockDescriptor?.owner?.agentId === issue.assigneeAgentId && USAGE_PARKED.test(issue.unblockDescriptor.action || '');

/** The launcher's own last line when it held a job before its agent started and parked the task. */
export const NEVER_STARTED = '[remote-run] never started: out of usage, task parked';
/** True when this run's full record proves that. The launcher never logs a job's own output as its last line. */
export const provedNeverStarted = (run, detail) => run?.status === 'succeeded' && detail?.status === 'succeeded' &&
  detail.id === (run.runId || run.id) && detail.agentId === run.agentId &&
  typeof detail.resultJson?.stderr === 'string' && detail.resultJson.stderr.trimEnd().split(/\r?\n/).at(-1) === NEVER_STARTED;

/** True when a failed run's whole output is the provider's own refusal, so no work was done. */
export function refusedOutput(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/);
  if (structuredRefusal(lines)) return true;
  return lines.length <= 3 && Boolean(refusal({ errorMessage: lines[0] }, 0));
}

/** The same, for the comment an adapter leaves: "[agent] Run exited 1:" and then the output. */
export function refusalComment(body) {
  const lines = String(body ?? '').split(/\r?\n/);
  if (/^\[HERMES_ROUTE [^\]\n]{1,300}\]$/.test(lines[0])) lines.shift();
  return /^\[[a-z0-9-]+\] Run exited [1-9]\d*:$/.test(lines[0] || '') && refusedOutput(lines.slice(1).join('\n'));
}

// Some PC adapters record only adapter_failed on the run. Accept only the adapter's
// first diagnostic line, attributed to that exact failed run and agent on its issue.
export function adapterRefusal(run, agent, comments) {
  const issueId = run.issueId || run.contextSnapshot?.issueId;
  if (!issueId || !run.id || !agent?.id || run.agentId !== agent.id || run.status !== 'failed' ||
      run.errorCode !== 'adapter_failed' || !Array.isArray(comments)) return null;
  for (const c of comments) {
    if (!c || c.deletedAt || c.issueId !== issueId || c.authorType !== 'agent' ||
        c.authorAgentId !== agent.id || c.createdByRunId !== run.id || typeof c.body !== 'string') continue;
    // PC adapters may prepend exactly one formatRouteEnvelope line.
    const lines = c.body.split(/\r?\n/);
    if (/^\[HERMES_ROUTE cid=[A-Za-z0-9._:-]{1,128} hops=\d+ visited=[a-z0-9_.,:-]* mode=(?:dispatch|result_return)\]$/.test(lines[0])) lines.shift();
    const [header, diagnostic] = lines;
    const m = /^\[([a-z0-9-]+)\] Run exited ([1-9]\d*):$/.exec(header);
    if (!m || m[1] !== lower(agent.name) || (run.exitCode != null && Number(m[2]) !== run.exitCode)) continue;
    const event = { ...run, errorMessage: structuredRefusal(lines.slice(1)) ?? diagnostic };
    if (refusal(event, Date.parse(run.finishedAt))) return event;
  }
  return null;
}

// Minutes to wait before testing again when no reset time is known. An empty balance rarely refills within minutes.
const backoff = (reason, count) => Math.min(360, (reason === 'rate_limited' ? 1 : reason === 'no_credit' ? 60 : 15) * 2 ** (count - 1));

// Group only agents explicitly known to share a provider allowance. Agent names are never inferred from task text.
export function snapshot({ agents, runs, prior = {}, nowMs, groups = {}, readings = {}, probes = {}, launchProbes = {} }) {
  const pools = new Map(Object.entries(prior.pools || {}));
  const keys = new Map(agents.map(a => [a.id, typeof groups[lower(a.name)] === 'string' && groups[lower(a.name)]
    ? 'shared:' + groups[lower(a.name)] : 'agent:' + a.id]));
  const events = [];
  for (const r of runs || []) {
    const at = Date.parse(r?.finishedAt);
    const key = keys.get(r?.agentId);
    if (!key || !Number.isFinite(at) || at > nowMs || nowMs - at > 35 * 86400000) continue;
    // Some adapters settle through a receipt with zero token counters. Only the exact
    // assigned job admitted by the lease trial can establish recovery that way.
    const matching = current => current?.runId === r.id ? current : current?.previous?.find(p => p.runId === r.id);
    const trial = matching(probes[key]) ?? matching(launchProbes[key]);
    const context = r.contextSnapshot || r.context_snapshot || {};
    const issue = r.issueId || context.issueId || context.taskId;
    const verifiedTrial = trial?.runId && trial.runId === r.id && trial.agentId === r.agentId &&
      issue && ![context.issueId, context.taskId].some(v => v && v !== issue) &&
      trial.issueId === issue &&
      trial.claimedAt <= at && ['assignment','automation'].includes(r.invocationSource) &&
      r.usageJson?.accountingReceiptReady === true && Boolean(r.usageJson?.accountingReceiptId);
    if (r.status === 'failed') {
      const failure = refusal(r, at);
      if (failure) events.push({ key, at, ...failure });
    } else if (['succeeded','completed'].includes(r.status) && Date.parse(r.startedAt) <= at &&
        (verifiedTrial || [r.usageJson?.inputTokens, r.usageJson?.outputTokens, r.inputTokens, r.outputTokens]
          .some(v => Number.isSafeInteger(v) && v > 0))) {
      events.push({ key, at, started: verifiedTrial ? trial.claimedAt : Date.parse(r.startedAt), reason: 'available' });
    }
  }
  for (const a of agents) {
    const sample = readings[lower(a.name)];
    const at = Date.parse(sample?.at);
    const pct = sample?.remainingPercent;
    if (!(at <= nowMs && nowMs - at <= 5 * minute && Number.isFinite(pct) && pct >= 0 && pct <= 100)) continue;
    events.push({ key: keys.get(a.id), at, remainingPercent: pct, started: at,
      reason: pct === 0 ? 'no_credit' : pct <= 10 ? 'low' : 'available',
      until: parseReset('resets at ' + (sample.resetAt || ''), at) });
  }
  for (const event of events.sort((a,b) => a.at - b.at || Number(a.started != null) - Number(b.started != null))) {
    const { key, at, reason, until = null, remainingPercent } = event;
    const old = pools.get(key);
    if (old && at <= old.at) continue;
    const blocked = !['available','low'].includes(reason);
    if (!blocked && old?.blocked && (event.started <= old.at ||
        (remainingPercent == null && event.started < (old.until ?? old.dueAt ?? old.nextCheck)))) continue;
    const count = blocked ? Math.min(8, (old?.count || 0) + 1) : 0;
    const delay = backoff(reason, count);
    const reset = blocked ? until ?? (old?.until > at ? old.until : null) : null;
    pools.set(key, { reason, at, blocked, count, remainingPercent, until: reset,
      nextCheck: blocked ? reset ?? at + delay * minute : null });
  }
  // A test run that ended without a readable answer still used its turn. Otherwise the test stays due and is repeated
  // every 15 minutes (Grok, 31 Dec 2026: 47 failed runs). dueAt keeps the first due time, so a late success still counts.
  for (const [key, old] of pools) {
    const last = Math.max(...[probes[key], launchProbes[key]].map(p => Number(p?.claimedAt) || 0));
    if (!old.blocked || last <= Math.max(old.at, old.probedAt ?? 0) || nowMs - last < 15 * minute) continue;
    const count = Math.min(8, (old.count || 0) + 1);
    pools.set(key, { ...old, count, probedAt: last, dueAt: old.dueAt ?? old.until ?? old.nextCheck, until: null,
      nextCheck: last + backoff(old.reason, count) * minute });
  }
  const rows = agents.map(({ id, name, status }) => {
    const key = keys.get(id);
    const value = pools.get(key);
    const availability = { ...value, reason: value?.reason || 'unknown', blocked: !!value?.blocked };
    if (nowMs - value?.at > 5 * minute) {
      delete availability.remainingPercent;
      delete availability.remainingCredits;
      if (availability.reason === 'low') availability.reason = 'available';
    }
    return { id, name, status, key, availability };
  });
  return { checkedAt: nowMs, agents: rows, pools: Object.fromEntries(pools) };
}

export function refreshAvailability({agents, runs, nowMs, dryRun, root = launchRoot, balanceFile = '/var/lib/paperclip-credit/balance.json'}) {
  const path = file();
  const prior = read(path, {});
  const groups = read(path + '.groups', {});
  const readings = read(path + '.readings', {});
  if ([groups, readings, prior].some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw new Error('invalid availability snapshot');
  // Only seats explicitly configured as drawing on this credit balance. A positive balance
  // says nothing about a separate plan/rate limit. Never treat account credits as a percentage.
  const creditSeats = agents.filter(a => groups[lower(a.name)] === 'chatgpt-credits');
  let publish = false;
  try { publish = availabilityMode() === 'on' && (enabled(root, 'prepare') || enabled(root)); }
  catch { console.error('[availability] launcher markers inaccessible'); }
  let launchProbes = {};
  if (publish) {
    try { launchProbes = readReservations(root + '/trials/reservations.json'); }
    catch { /* Unreadable reservations are never evidence of recovery. */ }
  }
  const data = snapshot({agents, runs, nowMs, prior, groups, readings, launchProbes, probes: read(path + '.probes', {})});
  if (creditSeats.length) { // the balance is read every 10 minutes, so allow one gap
    const key = 'shared:chatgpt-credits';
    const old = data.pools[key];
    const balance = read(balanceFile, {});
    const at = Date.parse(balance?.at);
    const credits = balance?.credits;
    if (Number.isFinite(credits) && credits >= 0 && at <= nowMs && nowMs - at <= 15 * minute && at > (old?.at ?? 0)) {
      if (!old?.blocked || old.reason === 'no_credit') {
        const blocked = credits === 0;
        data.pools[key] = { at, blocked, remainingCredits:credits, reason:blocked ? 'no_credit' : 'available',
          nextCheck:null, until:null, count:0 };
        for (const row of data.agents) if (row.key === key) row.availability = data.pools[key];
      }
    }
  }
  if (!dryRun) {
    save(path, data, 0o644); // The Switchboard runs as another user and reads who is out of usage.
    if (publish) {
      try {
        save(root + '/view/status.json', { checkedAt: data.checkedAt,
          agents: data.agents.map(({id,key,status,availability:{blocked,nextCheck,at}}) =>
            ({id,key,status,availability:{blocked,nextCheck,at}})) });
      } catch {
        // The main snapshot remains authoritative even if the launch view
        // cannot be published. The last view expires independently.
        console.error('[availability] launcher view update failed');
      }
    }
  }
  return data.agents;
}

// A pool whose last job moved away can take one fresh read-only job after its reset.
// Do not displace an existing job waiting to test that allowance.
export function trialAgents(agents, issues, nowMs, runs = []) {
  const busy = new Set();
  const keys = new Map(agents.map(a => [a.id, a.availability?.pool]));
  for (const issue of issues) if (issue.status === 'in_progress') busy.add(keys.get(issue.assigneeAgentId));
  for (const run of runs) if (['running', 'queued', 'claimed', 'scheduled_retry'].includes(run?.status)) busy.add(keys.get(run.agentId));
  return agents.filter(a => {
    const pool = keys.get(a.id);
    if (!pool || busy.has(pool) || !limited(a) || !['idle','error'].includes(a.status) || availabilityBlocked(a, nowMs)) return false;
    busy.add(pool);
    return true;
  }).map(a => ({ ...a, status:'idle', availability: { ...a.availability, blocked:false, trial:true } }));
}

// The single lease sidecar serialises claims. Only an already eligible run may test recovery.
// Persist the reservation before returning so restarts and concurrent polls cannot multiply probes.
export function availabilityBlocked(agent, nowMs, { claim = false, runId, issueId } = {}) {
  if (availabilityMode() !== 'on') return false;
  try {
    const path = file();
    const data = read(path, null);
    if (!Number.isFinite(data?.checkedAt) || Math.abs(nowMs - data.checkedAt) > 45 * minute) return true;
    const rows = data.agents;
    if (!Array.isArray(rows)) return true;
    const row = rows.find(a => a.id === agent.id && agent.id) ?? rows.find(a => agent.name && lower(a.name) === lower(agent.name));
    if (typeof row?.availability?.blocked !== 'boolean') return true;
    if (!limited(row)) return false;
    const next = row.availability.nextCheck;
    if (!Number.isFinite(next) || nowMs < next || !row.key) return true;
    const probes = read(path + '.probes', {});
    return reserve(row, data, probes, path + '.probes', nowMs, claim, runId, issueId);
  } catch { return true; }
}

function reserve(row, data, probes, reservations, nowMs, claim, runId, issueId) {
  const prior = probes[row.key];
  // Keep the receipt binding until at least one sweep can observe the attempt.
  if (prior?.claimedAt >= data.checkedAt || nowMs < (prior?.until ?? prior ?? 0)) return true;
  if (claim) {
    // A slow job can settle after the next trial. Keep flat receipt bindings
    // for the same 35-day evidence window, bounded by the 15-minute cadence.
    const { previous = [], ...last } = prior ?? {};
    const history = [last, ...previous].filter(p => p.runId && p.issueId &&
      p.claimedAt > row.availability.at && nowMs - p.claimedAt <= 35 * 86400000);
    save(reservations, { ...probes, [row.key]: {
      until: nowMs + 15 * minute, claimedAt: nowMs, agentId: row.id, runId, issueId, previous: history
    } });
  }
  return false;
}

/** True only when the launcher view names this agent as out of usage. A stale or unreadable view holds work but says nothing. */
export function launchOutOfUsage(env, nowMs = Date.now(), root = launchRoot) {
  try {
    const data = read(root + '/view/status.json', null);
    return Math.abs(nowMs - data.checkedAt) <= 45 * minute && limited(data.agents.find(a => a.id === env.PAPERCLIP_AGENT_ID));
  } catch { return false; }
}

// Check before any registration. Never contact the provider or try another
// identity on a hold. Only a due, assigned job can test a depleted pool.
export async function launchBlocked(env, lookup, nowMs = Date.now(), root = launchRoot) {
  try {
    if (!enabled(root)) return false;
    const path = root + '/view/status.json';
    const data = read(path, null);
    const id = env.PAPERCLIP_AGENT_ID;
    const row = data?.agents?.find(a => id && a.id === id);
    if (!Number.isFinite(data?.checkedAt) || Math.abs(nowMs - data.checkedAt) > 45 * minute ||
        typeof row?.availability?.blocked !== 'boolean') return true;
    if (!limited(row)) return false;
    const next = row.availability.nextCheck;
    if (!row.key || !env.PAPERCLIP_RUN_ID || !Number.isFinite(next) || nowMs < next ||
        ['paused','terminated'].includes(row.status)) return true;
    const run = await lookup();
    if (run?.id !== env.PAPERCLIP_RUN_ID || run.agentId !== id || run.status !== 'running' ||
        !['assignment','automation'].includes(run.invocationSource)) return true;
    const context = run.contextSnapshot || run.context_snapshot || {};
    const issueId = run.issueId || context.issueId || context.taskId;
    if (!issueId || [context.issueId,context.taskId,env.PAPERCLIP_TASK_ID,env.PAPERCLIP_ISSUE_ID]
        .some(v => v && v !== issueId)) return true;
    const file = root + '/trials/reservations.json';
    // Across short-lived launcher processes the directory creation is atomic.
    // A crash leaves trials held for inspection, never a second admission.
    fs.mkdirSync(file + '.lock');
    try {
      if (read(path, null)?.checkedAt !== data.checkedAt) return true;
      return reserve(row, data, readReservations(file), file, nowMs, true, env.PAPERCLIP_RUN_ID, issueId);
    } finally { fs.rmdirSync(file + '.lock'); }
  } catch { return true; }
}
