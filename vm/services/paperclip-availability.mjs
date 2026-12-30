import fs from 'node:fs';
import { creditsNotice, parseReset } from './paperclip-agent-credits.mjs';

const minute = 60000;
const file = () => process.env.PAPERCLIP_AVAILABILITY_FILE || '/var/lib/paperclip-control/availability.json';
const lower = v => String(v ?? '').trim().toLowerCase();
export const availabilityMode = () => ['report', 'on'].includes(process.env.PAPERCLIP_AVAILABILITY) ? process.env.PAPERCLIP_AVAILABILITY : 'off';
export const limited = agent => agent?.availability?.blocked === true;
export const low = agent => Number(agent?.availability?.reason === 'low');

function read(path, fallback) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
function save(path, data) {
  const tmp = path + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o640 });
  fs.renameSync(tmp, path);
}

// Never interpret a task transcript or a quoted example as an instruction to stop routing.
function refusal(run, at) {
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
    const lines = c.body.split(/\r?\n/, 3);
    if (/^\[HERMES_ROUTE cid=[A-Za-z0-9._:-]{1,128} hops=\d+ visited=[a-z0-9_.,:-]* mode=(?:dispatch|result_return)\]$/.test(lines[0])) lines.shift();
    const [header, diagnostic] = lines;
    const m = /^\[([a-z0-9-]+)\] Run exited ([1-9]\d*):$/.exec(header);
    if (!m || m[1] !== lower(agent.name) || (run.exitCode != null && Number(m[2]) !== run.exitCode)) continue;
    const event = { ...run, errorMessage: diagnostic };
    if (refusal(event, Date.parse(run.finishedAt))) return event;
  }
  return null;
}

// Group only agents explicitly known to share a provider allowance. Agent names are never inferred from task text.
export function snapshot({ agents, runs, prior = {}, nowMs, groups = {}, readings = {}, probes = {} }) {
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
    const current = probes[key];
    const trial = current?.runId === r.id ? current : current?.previous?.find(p => p.runId === r.id);
    const verifiedTrial = trial?.runId && trial.runId === r.id && trial.agentId === r.agentId &&
      trial.issueId && trial.issueId === (r.issueId || r.contextSnapshot?.issueId) &&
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
        (remainingPercent == null && event.started < (old.until ?? old.nextCheck)))) continue;
    const count = blocked ? Math.min(8, (old?.count || 0) + 1) : 0;
    const delay = Math.min(360, (reason === 'rate_limited' ? 1 : 15) * 2 ** (count - 1));
    const reset = blocked ? until ?? (old?.until > at ? old.until : null) : null;
    pools.set(key, { reason, at, blocked, count, remainingPercent, until: reset,
      nextCheck: blocked ? reset ?? at + delay * minute : null });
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

export function refreshAvailability({agents, runs, nowMs, dryRun, balanceFile = '/var/lib/paperclip-credit/balance.json'}) {
  const path = file();
  const prior = read(path, {});
  const groups = read(path + '.groups', {});
  const readings = read(path + '.readings', {});
  if ([groups, readings, prior].some(v => !v || typeof v !== 'object' || Array.isArray(v))) throw new Error('invalid availability snapshot');
  // Only seats explicitly configured as drawing on this credit balance. A positive balance
  // says nothing about a separate plan/rate limit. Never treat account credits as a percentage.
  const creditSeats = agents.filter(a => groups[lower(a.name)] === 'chatgpt-credits');
  const data = snapshot({agents, runs, nowMs, prior, groups, readings, probes: read(path + '.probes', {})});
  if (creditSeats.length) {
    const key = 'shared:chatgpt-credits';
    const old = data.pools[key];
    const balance = read(balanceFile, {});
    const at = Date.parse(balance?.at);
    const credits = balance?.credits;
    if (Number.isFinite(credits) && credits >= 0 && at <= nowMs && nowMs - at <= 5 * minute && at > (old?.at ?? 0)) {
      if (!old?.blocked || old.reason === 'no_credit') {
        const blocked = credits === 0;
        data.pools[key] = { at, blocked, remainingCredits:credits, reason:blocked ? 'no_credit' : 'available',
          nextCheck:null, until:null, count:0 };
        for (const row of data.agents) if (row.key === key) row.availability = data.pools[key];
      }
    }
  }
  if (!dryRun) save(path, data);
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
    const prior = probes[row.key];
    // Keep the receipt binding until at least one sweep can observe the attempt.
    if (prior?.claimedAt >= data.checkedAt || nowMs < (prior?.until ?? prior ?? 0)) return true;
    if (claim) {
      // A slow job can settle after the next trial. Keep flat receipt bindings
      // for the same 35-day evidence window, bounded by the 15-minute cadence.
      const { previous = [], ...last } = prior ?? {};
      const history = [last, ...previous].filter(p => p.runId && p.issueId &&
        p.claimedAt > row.availability.at && nowMs - p.claimedAt <= 35 * 86400000);
      save(path + '.probes', { ...probes, [row.key]: {
        until: nowMs + 15 * minute, claimedAt: nowMs, agentId: row.id, runId, issueId, previous: history
      } });
    }
    return false;
  } catch { return true; }
}
