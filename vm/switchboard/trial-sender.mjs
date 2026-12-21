import { makeAsk, runTrial, trialSlot } from './trial.mjs';

const slotMs = 48 * 60 * 60 * 1000 / 50;
const openingMs = 5 * 60_000;

export async function runSender({ index, startMs, now = Date.now, readKey, stopped, makeClient = makeAsk }) {
  const role = index === 1 ? 'hermes-local' : index === 2 ? 'openclaw-cloud' : null;
  if (role === null) return null;

  try {
    const slot = trialSlot(role, startMs, now());
    if (!slot) return null;
    const opens = startMs + slot.index * slotMs;
    const windowOpen = () => {
      const time = now();
      return Number.isSafeInteger(time) && time >= opens && time < opens + openingMs;
    };
    const canSend = async agent => windowOpen() && await stopped(agent) === false && windowOpen();
    if (!await canSend(role) || !await canSend(slot.to)) return null;

    const key = await readKey();
    if (!windowOpen()) return null;
    const ask = makeClient(key);
    if (!windowOpen()) return null;
    return await runTrial({
      enabled: true, role, startMs, now,
      stopped: async agent => !await canSend(agent),
      ask: (args, signal) => windowOpen() ? ask(args, signal) : null,
    });
  } catch {
    return null;
  }
}
