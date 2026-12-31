// An agent that has used up its plan isn't broken, so the sweeper must not announce it as "went into error".
// This works it out from the agent's newest finished run, remembers it with the time its credits return, and keeps a
// log in the sweeper's state. Anything unclear counts as "not a credits problem", so the normal alert goes out.
//
// The wording rules are shared with src/agentCredits.ts in edge-platform (the hub). Change both together.

const LOG_MAX = 100;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** With no reset time given, assume at most a weekly limit. */
const CREDITS_UNKNOWN_RESET_MS = 8 * DAY;
/** Work left waiting this long after the reset means the agent isn't back: normal alerts resume. */
const CREDITS_WORK_GRACE_MS = 2 * HOUR;
/** Even with no work seen waiting, stay quiet no longer than this after the reset. */
const CREDITS_IDLE_GRACE_MS = DAY;
/** A limit that lifts this quickly is ordinary rate limiting. */
const MIN_OUTAGE_MS = 10 * MINUTE;
const MAX_RESET_MS = 35 * DAY;

/** Agents quote and discuss limits in their output, so only a whole notice at the start of a line counts. */
const PREFIX = String.raw`^(?:\[[^\]\n]{1,60}\]\s*|\d{4}-\d\d-\d\dT[\d:.]+Z?\s+|(?:fatal |api )?error:\s*|■\s*){0,3}`;
const PLAN_LIMIT = new RegExp(PREFIX + String.raw`(?:you(?:['’]ve| have) (?:hit|reached) your (?:[\w-]+ ){0,3}limit\b|claude cli usage limit reached\b|(?:individual|weekly|usage|baseline model) (?:quota|limit) (?:reached|exceeded|exhausted)\b|usage_limit_reached\b|you(?:['’]ve| have)? exceeded your current quota\b)`, 'i');
// Keep in sync with src/agentCredits.ts in edge-platform (cross-repo follow-up).
const NO_CREDIT = new RegExp(PREFIX + String.raw`(?:(?:your )?credit balance is too low\b|insufficient[_ ](?:credits?|quota|balance)\b|billing[_ ]hard[_ ]limit[_ ]reached\b|credit[_ ]limit[_ ]exceeded\b|(?:you(?:['’]re| are) )?out of (?:usage )?credits\b|(?:your )?credits? (?:exhausted|depleted)\b|no usable credits\b|you(?:['’]ve| have) (?:used all|run out of) (?:your |available |of )*credits\b|(?:http )?402:? payment required\b|(?:["']?message["']?:\s*["'])?api error \(status 402 payment required\))`, 'i');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** The instant at which clocks in `zone` show this wall time, or NaN for an unknown zone. */
function zoned(y, mo, d, h, mi, zone) {
  const wall = Date.UTC(y, mo, d, h, mi);
  try {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    const offset = (at) => {
      const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]));
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at;
    };
    return wall - offset(wall - offset(wall));
  } catch {
    return NaN;
  }
}

/** Reads 'resets …' or 'try again …'. Clock times with no zone are Perth, where the PC agents run. */
export function parseReset(text, failedAt) {
  const ok = (t) => (Number.isFinite(t) && t > failedAt && t - failedAt <= MAX_RESET_MS ? t : null);
  const lead = String.raw`(?:resets?|try again|retry|available again)(?:\s+(?:at|on))?\s*:?\s*`;
  const iso = new RegExp(lead + String.raw`(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))`, 'i').exec(text);
  if (iso) return ok(Date.parse(iso[1]));
  const wait = /(?:resets?|try again|retry) (?:in|after)\s*:?\s*((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\b[\s,]*(?:and\s+)?|\d+(?:\.\d+)?[dhms](?=\d))+)/i.exec(text);
  if (wait) {
    let ms = 0;
    for (const [, n, unit] of wait[1].matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * ({ d: DAY, h: HOUR, m: MINUTE, s: 1000 }[unit.toLowerCase()] ?? 0);
    return ok(failedAt + ms);
  }
  const zone = /\(([A-Za-z]+(?:[/_+-][A-Za-z0-9]+)*)\)/.exec(text)?.[1] ?? 'Australia/Perth';
  const dated = new RegExp(lead + String.raw`(${MONTHS.join('|')})[a-z]* (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?(?:,|,? at)? (\d{1,2})(?::(\d\d))?\s*(am|pm)`, 'i').exec(text);
  const clock = dated ? null : new RegExp(lead + String.raw`(\d{1,2})(?::(\d\d))?\s*(am|pm)\b`, 'i').exec(text);
  const hour = (h, half) => (Number(h) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  if (dated) {
    const [, mon, day, year, h, mi, half] = dated;
    const month = MONTHS.indexOf(mon.toLowerCase());
    const base = new Date(failedAt).getUTCFullYear();
    for (const y of year ? [Number(year)] : [base, base + 1]) {
      const t = ok(zoned(y, month, Number(day), hour(h, half), Number(mi ?? 0), zone));
      if (t !== null) return t;
    }
    return null;
  }
  if (clock) {
    const [, h, mi, half] = clock;
    for (const shift of [-1, 0, 1, 2]) {
      const d = new Date(failedAt + shift * DAY);
      const t = ok(zoned(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour(h, half), Number(mi ?? 0), zone));
      if (t !== null) return t;
    }
  }
  return null;
}

const text = (v) => (typeof v === 'string' ? v : '');

/** The credits notice in a failed run's full record, or null when it failed for any other or unclear reason. */
export function creditsNotice(run, failedAt, { includeShort = false } = {}) {
  if (run.status !== 'failed') return null;
  const result = run.resultJson && typeof run.resultJson === 'object' ? run.resultJson : {};
  const outputs = [run.error, run.errorMessage, result.errorMessage, run.stderrExcerpt ?? result.stderr, run.stdoutExcerpt ?? result.stdout];
  // The notice is what stopped the run, so it is near the end of an output.
  const lines = outputs.flatMap((o) => text(o).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-12)).filter((l) => l.length <= 500);
  const line = lines.find((l) => PLAN_LIMIT.test(l) || NO_CREDIT.test(l));
  const typed = run.errorCode === 'provider_quota';
  if (!line && !typed) return null;
  const until = (line ? parseReset(line, failedAt) : null)
    ?? (typed ? parseReset(`resets at ${text(result.retryNotBefore) || text(run.retryNotBefore)}`, failedAt) : null);
  if (until !== null && until - failedAt < MIN_OUTAGE_MS) return includeShort ? { kind: 'rate_limited', until } : null;
  return { kind: line && !PLAN_LIMIT.test(line) ? 'no_credit' : 'plan_limit', until };
}

/** Newest finished run. Cancelled and unfinished runs say nothing about credits. */
export function newestFinishedRun(runs) {
  let best = null;
  for (const r of runs) {
    const at = Date.parse(text(r.finishedAt));
    const status = text(r.status);
    if (!Number.isFinite(at) || !text(r.id) || !['failed', 'succeeded', 'completed', 'timed_out'].includes(status)) continue;
    if (!best || at > best.at) best = { id: text(r.id), status, at };
  }
  return best;
}

const isOut = (e, workSince, nowMs) => {
  const reset = e.until ?? e.failedAt + CREDITS_UNKNOWN_RESET_MS;
  if (nowMs < reset) return true;
  if (e.until === null || nowMs >= reset + CREDITS_IDLE_GRACE_MS) return false;
  return workSince === null || nowMs < Math.max(reset, workSince) + CREDITS_WORK_GRACE_MS;
};

/** Oldest to-do task that reached this agent after its last run, or null. */
function waitingSince(issues, agentId, lastRunMs) {
  const times = issues.filter((i) => i.status === 'todo' && i.assigneeAgentId === agentId)
    .map((i) => Date.parse(i.updatedAt || '')).filter((t) => t > lastRunMs);
  return times.length ? Math.min(...times) : null;
}

/**
 * Ids of agents that are out of credits rather than broken. Reads runs only for agents in error or already known to be
 * out. `get(path)` returns the parsed body, or null when it couldn't be read; what is already known then stands.
 */
export async function agentsOutOfCredits({ agents, issues = [], prior, get, companyId, nowMs }) {
  const known = { ...(prior?.agents ?? {}) };
  let log = Array.isArray(prior?.log) ? prior.log : [];
  const write = (line) => { log = [...log, line].slice(-LOG_MAX); };
  const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
  const out = new Set();
  for (const a of agents) {
    if (a.status !== 'error' && !known[a.id]) continue;
    const list = await get(`/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?agentId=${encodeURIComponent(a.id)}&limit=10`);
    const newest = Array.isArray(list) ? newestFinishedRun(list) : null;
    if (newest && newest.id !== known[a.id]?.runId) {
      const full = newest.status === 'failed' ? await get(`/api/heartbeat-runs/${encodeURIComponent(newest.id)}`) : {};
      if (full && (newest.status !== 'failed' || full.id === newest.id)) {
        const notice = newest.status === 'failed' ? creditsNotice(full, newest.at) : null;
        const was = known[a.id];
        const line = { agent: String(a.name || a.id), at: iso(newest.at), since: iso(was?.since ?? newest.at) };
        if (notice) {
          known[a.id] = { since: was?.since ?? newest.at, until: notice.until, kind: notice.kind, runId: newest.id, failedAt: newest.at };
          const moved = was && ((was.until === null) !== (notice.until === null) || Math.abs((was.until ?? 0) - (notice.until ?? 0)) > HOUR);
          if (!was || moved) write({ ...line, event: 'out', until: iso(notice.until) });
        } else if (was) {
          delete known[a.id];
          write({ ...line, event: ['failed', 'timed_out'].includes(newest.status) ? 'unproven' : 'back', until: iso(was.until) });
        }
      }
    }
    const e = known[a.id];
    if (e && isOut(e, waitingSince(issues, a.id, e.failedAt), nowMs)) out.add(a.id);
  }
  return { out, next: { agents: known, log } };
}
