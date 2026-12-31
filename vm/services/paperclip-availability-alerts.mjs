import { redactForStoreSend } from './paperclip-phi.mjs';

const OUTAGE_TITLES = new Map([
  ['plan_limit', 'Plan limit reached'],
  ['no_credit', 'Out of credits'],
  ['rate_limited', 'Provider rate limit reached'],
]);
const perthTime = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Perth', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Queue one notice per outage and one when recovery is confirmed. The sweeper manages delivery. */
export function availabilityAlerts({ state, agents, nowMs, newEscalations }) {
  const active = new Set(Array.isArray(state.availabilityOutages) ? state.availabilityOutages : []);
  for (const agent of agents) {
    if (!agent?.id || !agent.availability) continue;
    const { reason, until, blocked } = agent.availability;
    let title = OUTAGE_TITLES.get(reason);
    let noticeReason;

    if (blocked === true && title && !active.has(agent.id)) {
      active.add(agent.id);
      noticeReason = reason;
      if (Number.isFinite(until) && until > nowMs && Number.isFinite(new Date(until).getTime())) {
        title += '. Expected reset ' + perthTime.format(until) + ' AWST';
      }
    } else if (blocked === false && ['available', 'low'].includes(reason) && active.delete(agent.id)) {
      title = 'Available again';
      noticeReason = 'availability_recovered';
    } else {
      continue;
    }

    const name = redactForStoreSend(String(agent.name || agent.id)).replace(/\s+/g, ' ').trim().slice(0, 60);
    newEscalations.push({ identifier: 'agent ' + name, title, reason: noticeReason, firstAt: nowMs });
  }
  state.availabilityOutages = [...active];
}

// The general digest shows only 15 entries. Preserve each transition in order
// across quiet hours and restarts, including an outage that resolved overnight.
export async function deliverAllowanceNotices(state, notify, format, checkpoint, canSend) {
  const queue = state.pendingAllowanceNotices;
  if (!queue?.length) return;
  checkpoint();
  while (queue.length && canSend()) {
    const result = await notify(format([queue[0]]));
    if (!result?.sent) break;
    queue.shift();
    checkpoint();
  }
}

export const cardTitle = 'Paperclip agent allowance status';
export const cardHeader = 'Managed by the Paperclip sweeper. Last change shown below.';

// Only update a dedicated, unassigned backlog card. Human notes and assignment
// changes retire the card from management. Verify the saved result before success.
export async function publishAllowanceStatus(call, id, rows, getComments, stopped) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) || !rows?.length) return 'unavailable';
  const path = '/api/issues/' + id;
  const get = async () => {
    const res = await call('GET', path);
    return res?.statusCode === 200 ? res.json?.issue ?? res.json : null;
  };
  const card = await get();
  if (card?.id !== id || card.title !== cardTitle || card.status !== 'backlog' || card.assigneeAgentId ||
      card.assigneeUserId || card.archivedAt || card.description !== cardHeader) return 'held';
  const lines = rows.map(row => {
    const reason = row.blocked ? OUTAGE_TITLES.get(row.reason) ?? 'Unavailable' :
      row.reason === 'low' ? 'Low allowance' : row.reason === 'available' ? 'Available' : 'No verified reading';
    const reset = row.blocked && Number.isFinite(row.until) ? ' - expected reset ' + perthTime.format(row.until) + ' AWST' : '';
    return '- ' + row.name + ' - ' + reason + reset;
  }).sort();
  // Append only. Even a note added between the read and the write is preserved.
  const heading = '## Agent allowance update\n\n';
  const body = heading + lines.join('\n');
  const route = path + '/comments';
  const comments = await getComments(route);
  if (!comments) return 'unconfirmed';
  const last = comments.filter(c => !c.deletedAt && c.body?.startsWith(heading))
    .sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (last?.body === body) return 'current';
  if (stopped()) return 'held';
  const saved = await call('POST', route, { body });
  const commentId = saved?.json?.comment?.id ?? saved?.json?.id;
  if (!(saved?.statusCode >= 200 && saved.statusCode < 300) || !commentId) return 'unconfirmed';
  return (await getComments(route))?.some(c => c.id === commentId && c.body === body) ? 'updated' : 'unconfirmed';
}

const USAGE_TITLE = /^OUT OF USAGE[^·]* · /;

/** The agent's title with the out-of-usage mark added or taken off, or null when it should stay as it is. */
export function usageTitle(title, { reason, blocked, until } = {}) {
  if (title !== null && typeof title !== 'string') return null; // not read, so never overwritten
  const plain = (title ?? '').replace(USAGE_TITLE, '');
  let next;
  if (blocked === true && ['no_credit', 'plan_limit'].includes(reason)) {
    next = 'OUT OF USAGE' + (Number.isFinite(until) ? ' until ' + perthTime.format(until) : '') + ' · ' + plain;
  } else if (blocked === false && ['available', 'low'].includes(reason)) next = plain;
  else return null;
  return next === (title ?? '') ? null : next;
}

// Paperclip shows an agent without usage as "error", as if it were broken. Say the real reason in its title, which every
// agent list shows, and take it off again once usage is confirmed back. Nothing else about the agent changes.
export async function markUsageTitles(call, agents, stopped) {
  const done = [];
  for (const { id, name, title, availability } of agents) {
    if (!id || usageTitle(title, availability) === null) continue;
    if (stopped()) return done;
    const path = '/api/agents/' + encodeURIComponent(id);
    const read = await call('GET', path).catch(() => null);
    const fresh = read?.json?.agent ?? read?.json;
    const next = read?.statusCode === 200 && fresh?.id === id ? usageTitle(fresh.title, availability) : null;
    if (next === null) continue;
    if (stopped()) return done;
    const saved = await call('PATCH', path, { title: next || null }).catch(() => null);
    done.push({ agent: name, result: saved?.statusCode >= 200 && saved.statusCode < 300 ? 'saved' : `HTTP ${saved?.statusCode ?? 'none'}` });
  }
  return done;
}
