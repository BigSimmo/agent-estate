// An agent that has used up its plan or credit isn't broken. Hermes Cloud and OpenClaw hand back their provider's refusal
// as an ordinary reply, so without this it looked like a failed or unexplained run. usageComment() writes it in the form
// the server's rules already accept (vm/services/paperclip-availability.mjs): the task then waits, moves once to an agent
// with usage, or comes back by itself when usage returns.

const LIMIT = new RegExp("^(?:" + [
  String.raw`the token plan usage limit has been reached\b`, // MiniMax
  String.raw`chatgpt plan sharing limit reached\b`, // Nous
  String.raw`you(?:['’]ve| have) (?:hit|reached|exceeded) your (?:current |daily |weekly |monthly |chatgpt )?(?:usage )?(?:limit|quota)\b`,
  String.raw`usage limit reached\b`,
].join("|") + ")", "i");
const CREDIT = new RegExp("^(?:" + [
  String.raw`your organization has reached its configured enforced spend limit\b`, // OpenAI API
  String.raw`(?:your )?credit balance is too low\b`,
  String.raw`insufficient[_ ](?:quota|credits?|balance)\b`,
  String.raw`you(?:['’]ve| have) run out of credits\b`,
].join("|") + ")", "i");
// What Hermes and OpenClaw put in front of the provider's own words.
const LEAD = /^(?:⚠️\s*|API call failed after \d+ retries\.\s*|Billing or credits exhausted:\s*|HTTP \d{3}:\s*)+/iu;

/** { kind, line, reset } when the whole reply is a provider saying usage has run out. Anything longer or unclear: null. */
export function usageRefusal(reply) {
  const text = String(reply ?? "").trim();
  if (!text || text.length > 1500 || text.split(/\n/).filter((l) => l.trim()).length > 4) return null;
  // Hermes ends its own explanation with "Provider said: ...". Otherwise only the first line counts.
  const said = /^Provider said: (.+)$/m.exec(text)?.[1] ?? text.split(/\r?\n/, 1)[0];
  const line = said.replace(LEAD, "").replace(/\s+/g, " ").trim().slice(0, 300);
  const kind = LIMIT.test(line) ? "plan_limit" : CREDIT.test(line) ? "no_credit" : null;
  if (!kind) return null;
  const reset = /\b(?:resets|try again) in ~?((?:\d+\s*(?:days?|hours?|minutes?|mins?|[dhm])\b\s*)+)/i.exec(text)?.[1].trim() ?? null;
  return { kind, line, reset };
}

export const usageComment = (agent, { kind, line, reset }) => `[${agent}] Run exited 1:\n` +
  `${kind === "no_credit" ? "Credits exhausted" : "Usage limit reached"}.${reset ? ` Resets in ${reset}.` : ""} The provider said: ${line}`;

/** Must start "NAME has run out of usage.": the server reads that as a task that is waiting, not stuck. */
export const usageAction = (name) =>
  `${name} has run out of usage. This restarts by itself when its usage returns, or moves to another agent.`;
