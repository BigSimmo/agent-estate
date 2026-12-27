// Canonical Switchboard principal & 9-agent roster for the PC host.
// AGENT_IDS matches BigSimmo/mcp-servers servers/switchboard/trust.mjs and
// BigSimmo/edge-platform src/switchboardStops.ts (alphabetical, exact IDs).
export const HOST_ID = 'pc'

export const AGENT_IDS = Object.freeze([
  'antigravity',
  'claude-cli',
  'codex',
  'dot',
  'grok-bot',
  'hermes-cloud',
  'hermes-local',
  'openclaw-cloud',
  'openclaw-local',
])

// Reader indices 0..9 preserve existing 0=pc, 1=hermes-local, 2=openclaw-cloud
// so already-provisioned reader-0.bin..reader-2.bin identities stay aligned.
export const READER_ROLES = Object.freeze([
  HOST_ID,
  'hermes-local',
  'openclaw-cloud',
  'antigravity',
  'claude-cli',
  'codex',
  'dot',
  'grok-bot',
  'hermes-cloud',
  'openclaw-local',
])

export const AGENT_DISPLAY_NAMES = Object.freeze({
  [HOST_ID]: 'PC Host',
  'hermes-local': 'Hermes Local',
  'openclaw-cloud': 'OpenClaw Cloud',
  antigravity: 'Antigravity',
  'claude-cli': 'Claude CLI',
  codex: 'Codex',
  dot: 'Dot',
  'grok-bot': 'Grok Bot',
  'hermes-cloud': 'Hermes Cloud',
  'openclaw-local': 'OpenClaw Local',
})

// Only agents with a verified, isolated, tool-free, stateless wake recipe are allowed
// to launch from createRecipes(). All others fail closed with an explicit reason.
// hermes-cloud answers on its own server with its own install and login, reached over the PC's SSH login.
// Each safe agent answers through one of the fixed recipes. codex uses the same stateless
// Codex transport as hermes-local: Codex is that model and login. These are text-only model answers,
// not full agent runs. Another agent's model never answers under a different agent's name.
// openclaw-local has no runtime of its own (openclaw.cmd wraps the cloud gateway), so it is
// answered by OpenClaw Cloud and says so. grok-bot answers with Grok's own model through Hermes, on
// the Grok plan's own login (Josh, 26 Dec 2026: use the agents' own plans). antigravity answers
// through Antigravity itself (agy-answer.mjs), on its own plan and login, with every tool that can act switched off.
// claude-cli answers through Claude Code itself (claude-answer.mjs), on the Claude plan's own login, with no tools. Six parts
// built into the program still load with hooks off, so it needs the owner's yes, which replaces the rule of 24 Dec 2026.
export const SAFE_WAKE_RECIPES = Object.freeze({
  'openclaw-cloud': 'openclaw',
  'openclaw-local': 'openclaw',
  'hermes-local': 'hermes',
  'hermes-cloud': 'hermes-cloud',
  codex: 'hermes',
  antigravity: 'antigravity',
  'grok-bot': 'grok',
  'claude-cli': 'claude',
})

export const SAFE_WAKE_AGENTS = Object.freeze(Object.keys(SAFE_WAKE_RECIPES))

export const UNSAFE_WAKE_REASONS = Object.freeze({
  dot: 'blocked: no local Dot CLI or isolated wake transport on this account',
})

const AGENT_SET = new Set(AGENT_IDS)
const SAFE_WAKE_SET = new Set(SAFE_WAKE_AGENTS)

// Mirrors short-name/alias stop matching in edge-platform src/switchboardStops.ts.
const EXTRA_STOP_ALIASES = Object.freeze({
  antigravity: ['antigravity-local'],
  'claude-cli': ['claude'],
  // codex answers through Hermes's runtime and login, so a Hermes stop also stops it.
  codex: ['hermes', 'hermes-local'],
  // grok-bot answers through Hermes's program with its own login, so a Hermes stop also stops it.
  'grok-bot': ['grok', 'grokbot', 'hermes', 'hermes-local'],
  'hermes-cloud': ['hermes'],
  'hermes-local': ['hermes'],
  'openclaw-cloud': ['openclaw'],
  // openclaw-local is answered by OpenClaw Cloud, so a stop on either stops it.
  'openclaw-local': ['openclaw', 'openclaw-cloud'],
})

export function isAgentId(id) {
  return typeof id === 'string' && AGENT_SET.has(id)
}

// An agent answered by another agent's model says so in every reply, so codex never passes for the full Codex agent.
export const ANSWER_LABELS = Object.freeze({
  // Its own server and login, but always hermes-answer.py's model, whatever its full agent is set to use.
  'hermes-cloud': '[Hermes Cloud, answered by gpt-6.2-sol on its own login, text only] ',
  codex: '[Codex, answered by the Hermes model, text only] ',
  'openclaw-local': '[OpenClaw Local, answered by OpenClaw Cloud, text only] ',
  antigravity: '[Antigravity, answered by Gemini 4 Neon on its own plan, text only] ',
  'grok-bot': '[Grok Bot, answered by Grok 4.6 on its own plan, text only] ',
  'claude-cli': '[Claude, answered by Claude Sonnet 5.6 on its own plan, text only] ',
})

export function answerLabel(id) {
  return Object.hasOwn(ANSWER_LABELS, id) ? ANSWER_LABELS[id] : ''
}

export function wakeRecipe(id) {
  return isSafeWakeAgent(id) ? SAFE_WAKE_RECIPES[id] : null
}

export function isSafeWakeAgent(id) {
  return typeof id === 'string' && SAFE_WAKE_SET.has(id)
}

export function wakeRefusalReason(id) {
  if (!isAgentId(id)) return 'unknown agent'
  if (isSafeWakeAgent(id)) return null
  return UNSAFE_WAKE_REASONS[id] ?? 'wake unavailable (fail closed)'
}

export function agentForReader(reader) {
  const index = typeof reader === 'number' && Number.isInteger(reader)
    ? reader
    : typeof reader === 'string' && /^[1-9]$/.test(reader) ? Number(reader) : 0
  return index >= 1 && index < READER_ROLES.length ? READER_ROLES[index] : null
}

export function isValidDirection(direction) {
  if (typeof direction !== 'string') return false
  const parts = direction.split('->')
  return parts.length === 2 && parts[0] !== parts[1] && isAgentId(parts[0]) && isAgentId(parts[1])
}

export function agentStopAliases(agent) {
  if (!isAgentId(agent)) return []
  const extras = EXTRA_STOP_ALIASES[agent] ?? []
  return [...new Set([agent, agent.split('-')[0], ...extras])]
}
