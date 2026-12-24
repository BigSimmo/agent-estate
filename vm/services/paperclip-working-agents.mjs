// Which agents can take a job right now, and in what order: cloud seats first, then PC seats. Pure: no reads, no writes.
//
// PAPERCLIP_WORKING_AGENTS: off (default; every caller behaves as before), report (callers say what would differ), on.
import { agentRunnable, FRESHNESS_LIMITS, pcRouteState } from './paperclip-freshness.mjs';

const lower = (value) => String(value ?? '').trim().toLowerCase();
// Same lists as the lease service (a test compares them); claude-desktop also lives on the PC.
export const PC_SEATS = new Set(['codex', 'claude-cli', 'antigravity', 'grokbot', 'hermes-local', 'openclaw-local', 'claude-desktop']);
export const CLOUD_SEATS = new Set(['hermes-cloud', 'openclaw-cloud']);
const PC_WORK = /\brequires=pc\b|\bPC[- ]only\b|\bJosh['’]?s PC\b|\bon (?:the|his) PC\b|\bPC worker\b|\b[A-Z]:[\\/]|\bpowershell\b|\.ps1\b|\bWindows\b/i;

export const pcOnlyJob = (issue) => lower(issue?.kvLabels?.requires) === 'pc' || lower(issue?.kvLabels?.pc) === 'only' ||
  PC_WORK.test(`${issue?.title ?? ''}\n${issue?.description ?? ''}`);

/** off | report | on. Anything unset or unrecognised is off. */
export function switchMode(option, envValue) {
  const raw = lower(option ?? envValue);
  return raw === 'on' || raw === 'report' ? raw : 'off';
}
export const workingAgentsMode = (options = {}, env = process.env) => switchMode(options.workingAgents, env?.PAPERCLIP_WORKING_AGENTS);

/** With no health file ('unknown') the PC counts as up only while hermes-local is heartbeating, the freshness pass's own test. */
export function pcIsUp({ pcState = 'unknown', agents = [], nowMs }) {
  if (pcState !== 'unknown') return pcState === 'healthy';
  return pcRouteState(agents, { ok: true, checkedAt: new Date(nowMs).toISOString() }, nowMs) === 'healthy';
}

/** The agents in `pool` that can take work now, cloud seats before PC seats. `allAgents` is where hermes-local is looked up. */
export function workingAgents(pool, { nowMs, pcState = 'unknown', allAgents = pool, limits = FRESHNESS_LIMITS } = {}) {
  const pcUp = pcIsUp({ pcState, agents: [...allAgents], nowMs });
  const rank = (a) => (CLOUD_SEATS.has(lower(a.name)) ? 0 : PC_SEATS.has(lower(a.name)) ? 2 : 1);
  return [...pool].filter((a) => a?.id && agentRunnable(a, nowMs, limits) && (rank(a) < 2 || pcUp)).sort((a, b) => rank(a) - rank(b));
}
