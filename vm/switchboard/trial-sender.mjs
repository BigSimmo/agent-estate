import { makeAsk, runTrial, trialSlot } from './trial.mjs';
import { agentForReader } from './agents.mjs';

const slotMs = 48 * 60 * 60 * 1000 / 50;
const openingMs = 5 * 60_000;

// Returns null only when this reader owns no slot now. Every owned slot gets a result, sent or not.
export async function runSender({
  index, startMs, now = Date.now, readKey, stopped, makeClient = makeAsk, load = () => null,
}) {
  const role = typeof index === 'number' ? agentForReader(index) : null;
  if (role === null) return null;

  const began = now();
  const slot = trialSlot(role, startMs, began);
  if (!slot) return null;
  const sampled = await load();
  const opens = startMs + slot.index * slotMs;
  const windowOpen = () => {
    const time = now();
    return Number.isSafeInteger(time) && time >= opens && time < opens + openingMs;
  };
  // false when the agent may be used, otherwise the reason that it may not.
  const blocked = async agent => {
    if (!windowOpen()) return 'window_closed';
    let state;
    try { state = await stopped(agent); } catch { /* An unreadable stop is a stop. */ }
    if (state !== false) return state === true ? 'stopped' : 'stop_unreadable';
    return windowOpen() ? false : 'window_closed';
  };
  const notSent = reason => ({
    id: slot.request_id, index: slot.index, direction: role + '->' + slot.to,
    status: 'unconfirmed', notSent: reason, elapsedMs: Math.min(110_000, Math.max(0, now() - began)), load: sampled,
  });

  const refusal = await blocked(role) || await blocked(slot.to);
  if (refusal) return notSent(refusal);
  let ask;
  try { ask = makeClient(await readKey()); }
  catch { return notSent('credential_failed'); }
  if (!windowOpen()) return notSent('window_closed');
  const result = await runTrial({
    enabled: true, role, startMs, now, stopped: blocked,
    ask: (args, signal) => {
      if (!windowOpen()) throw Object.assign(new Error('Window closed'), { notSent: 'window_closed' });
      return ask(args, signal);
    },
  });
  return result === null ? notSent('window_closed') : { ...result, load: sampled };
}
