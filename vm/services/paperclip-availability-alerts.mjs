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
