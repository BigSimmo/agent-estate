import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import {
  AGENT_IDS, READER_ROLES, SAFE_WAKE_AGENTS, UNSAFE_WAKE_REASONS,
  agentForReader, agentStopAliases, answerLabel, isAgentId, isSafeWakeAgent, isValidDirection, wakeRecipe, wakeRefusalReason,
} from './agents.mjs'
import { createRecipes, localStop } from './pc-line.mjs'
import { checkedStop } from './pc-send-checked.mjs'
import { receiptLine } from './pc-send.mjs'
import { validRecord } from './trial.mjs'
import { CLAUDE_ISOLATION_ARGS, answerClaude, buildClaudeEnv, parseClaudeOutput } from './claude-answer.mjs'

const pc = {
  USERPROFILE: 'C:\\Users\\Bench', LOCALAPPDATA: 'C:\\Users\\Bench\\AppData\\Local',
  SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files',
}

test('canonical 9-agent IDs match trust.mjs and switchboardStops.ts and preserve reader 0..2', () => {
  assert.deepEqual([...AGENT_IDS], [
    'antigravity', 'claude-cli', 'codex', 'dot', 'grok-bot',
    'hermes-cloud', 'hermes-local', 'openclaw-cloud', 'openclaw-local',
  ])
  assert.equal(READER_ROLES.length, 10)
  assert.equal(READER_ROLES[0], 'pc')
  assert.equal(READER_ROLES[1], 'hermes-local')
  assert.equal(READER_ROLES[2], 'openclaw-cloud')
  assert.deepEqual(READER_ROLES.slice(1).sort(), [...AGENT_IDS])
  assert.equal(agentForReader('0'), null)
  assert.equal(agentForReader(0), null)
  assert.equal(agentForReader(1.5), null)
  assert.equal(agentForReader('10'), null)
  for (let i = 1; i <= 9; i++) {
    assert.equal(agentForReader(i), READER_ROLES[i])
    assert.equal(agentForReader(String(i)), READER_ROLES[i])
  }
})

test('direction validation covers all 72 ordered pairs and rejects self/unknown directions', () => {
  let valid = 0
  for (const from of AGENT_IDS) {
    assert.equal(isValidDirection(`${from}->${from}`), false)
    for (const to of AGENT_IDS) {
      if (from === to) continue
      assert.equal(isValidDirection(`${from}->${to}`), true)
      valid++
    }
  }
  assert.equal(valid, 72)
  for (const bad of ['', 'pc->codex', 'codex->pc', 'codex->unknown', 'a->b->c', null, undefined]) {
    assert.equal(isValidDirection(bad), false)
  }
})

test('createRecipes fails closed with explicit reason for all unverified/unsafe agents', () => {
  const launched = []
  const { start } = createRecipes(pc, (...args) => {
    launched.push(args[0])
    return Object.assign(new PassThrough(), { exitCode: null, signalCode: null })
  }, () => ({ status: 0 }))

  assert.deepEqual([...SAFE_WAKE_AGENTS], ['openclaw-cloud', 'openclaw-local', 'hermes-local', 'hermes-cloud', 'codex', 'antigravity', 'grok-bot', 'claude-cli'])
  assert.equal(Object.keys(UNSAFE_WAKE_REASONS).sort().join(','),
    AGENT_IDS.filter(id => !isSafeWakeAgent(id)).sort().join(','))

  const byAgent = {}
  for (const id of AGENT_IDS) {
    if (isSafeWakeAgent(id)) {
      assert.equal(wakeRefusalReason(id), null)
      assert.doesNotThrow(() => start(id))
      byAgent[id] = launched.at(-1)
    } else {
      const reason = wakeRefusalReason(id)
      assert.match(reason, /^blocked: /)
      assert.throws(() => start(id), new RegExp('^Error: blocked:'))
    }
  }
  assert.equal(launched.length, 8)
  // codex runs the Hermes stateless Codex transport, never the codex CLI.
  assert.equal(byAgent.codex, byAgent['hermes-local'])
  assert.match(byAgent.codex, /python\.exe$/)
  // openclaw-local is the OpenClaw Cloud gateway route, labelled as such.
  assert.equal(byAgent['openclaw-local'], byAgent['openclaw-cloud'])
  // grok-bot runs Hermes's own Grok route, never grok.exe, which kept 20 tools on when every tool was turned off (26 Dec 2026).
  // antigravity runs its own reader under plain Node, which starts only the locked copy of agy.exe.
  assert.match(byAgent.antigravity, /nodejs[\\/]node\.exe$/)
  assert.equal(byAgent['grok-bot'], byAgent['hermes-local'])
  // claude-cli runs the Anthropic API under plain Node, never claude.exe.
  assert.match(byAgent['claude-cli'], /nodejs[\\/]node\.exe$/)
  // hermes-cloud runs its own SSH script under plain Node, never this PC's Hermes.
  assert.match(byAgent['hermes-cloud'], /nodejs[\\/]node\.exe$/)
  assert.throws(() => start('pc'), /unknown agent/)
  assert.throws(() => start('not-an-agent'), /unknown agent/)
})

test('localStop checks all 9 agents and hub aliases and fails closed on errors', () => {
  const clear = () => ({ blocked: false })
  for (const id of AGENT_IDS) {
    assert.equal(localStop(clear, clear)(id), false)
    assert.equal(localStop(() => ({ blocked: true }), clear)(id), true)
    assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === id }))(id), true)
  }
  // Short aliases matching edge-platform src/switchboardStops.ts
  assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === 'claude' }))('claude-cli'), true)
  assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === 'grok' }))('grok-bot'), true)
  assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === 'grokbot' }))('grok-bot'), true)
  assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === 'antigravity-local' }))('antigravity'), true)
  assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === 'hermes' }))('hermes-cloud'), true)
  assert.equal(localStop(clear, ({ agentId }) => ({ blocked: agentId === 'openclaw' }))('openclaw-local'), true)
  assert.ok(agentStopAliases('claude-cli').includes('claude'))
  assert.equal(localStop(clear, () => { throw new Error('boom') })('codex'), true)
  assert.equal(localStop(clear, clear)('pc'), true)
  assert.equal(isAgentId('pc'), false)
})

test('checkedStop accepts string readers 1..9 and all 9 canonical agents without sibling agents.mjs', async () => {
  const calls = []
  const launch = (cmd, args) => { calls.push([cmd, args]); return { status: 0 } }
  for (let i = 1; i <= 9; i++) {
    assert.equal(checkedStop(String(i), launch)(READER_ROLES[i]), false)
  }
  assert.equal(calls.length, 9)
  assert.equal(checkedStop(1, launch)('hermes-local'), true)
  assert.equal(checkedStop('0', launch)('hermes-local'), true)
  assert.equal(checkedStop('10', launch)('hermes-local'), true)
  assert.equal(checkedStop('3', launch)('unknown'), true)

  // Verify standalone installed layout: copy pc-send-checked.mjs alone with no sibling agents.mjs.
  const dir = await mkdtemp(join(tmpdir(), 'sb-checked-'))
  try {
    const dest = join(dir, 'pc-send-checked.mjs')
    await copyFile(new URL('./pc-send-checked.mjs', import.meta.url), dest)
    const isolated = await import(pathToFileURL(dest).href)
    assert.equal(isolated.checkedStop('3', () => ({ status: 0 }))('antigravity'), false)
    assert.equal(isolated.checkedStop('3', () => ({ status: 0 }))('not-an-agent'), true)
    for (const id of AGENT_IDS) {
      assert.equal(isolated.checkedStop('1', () => ({ status: 0 }))(id), false)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('receiptLine and validRecord accept 9-agent directions for readers 3..9 while keeping 1..2 strict', () => {
  const startMs = 1_800_000_000_000
  const line = receiptLine({
    id: `trial-${startMs}-0`, index: 0, direction: 'antigravity->codex',
    status: 'answered', elapsedMs: 12, startMs: 2, endMs: 10,
  }, 3, startMs)
  const record = JSON.parse(line)
  assert.equal(validRecord(record, 0, startMs, { allowAnyDirection: true }), true)
  assert.equal(validRecord(record, 0, startMs), false)
  // String sender must be rejected.
  assert.throws(() => receiptLine({
    id: `trial-${startMs}-0`, index: 0, direction: 'antigravity->codex',
    status: 'answered', elapsedMs: 12, startMs: 2, endMs: 10,
  }, '3', startMs))
  // Mismatched sender for reader 3 must fail.
  assert.throws(() => receiptLine({
    id: `trial-${startMs}-0`, index: 0, direction: 'codex->antigravity',
    status: 'answered', elapsedMs: 12, startMs: 2, endMs: 10,
  }, 3, startMs))
})

test('claude-answer.mjs stays fail-closed by default and validates isolation flags and output', async () => {
  await assert.rejects(() => answerClaude('hello', { env: pc }), /fail closed/)
  assert.ok(CLAUDE_ISOLATION_ARGS.includes('--restricted'))
  assert.ok(CLAUDE_ISOLATION_ARGS.includes('--strict-mcp-config'))
  assert.ok(CLAUDE_ISOLATION_ARGS.includes('--no-session-persistence'))
  assert.ok(CLAUDE_ISOLATION_ARGS.includes('--disable-slash-commands'))
  assert.ok(CLAUDE_ISOLATION_ARGS.includes('--no-chrome'))
  const toolsIdx = CLAUDE_ISOLATION_ARGS.indexOf('--tools')
  assert.equal(CLAUDE_ISOLATION_ARGS[toolsIdx + 1], '')
  const srcIdx = CLAUDE_ISOLATION_ARGS.indexOf('--setting-sources')
  assert.equal(CLAUDE_ISOLATION_ARGS[srcIdx + 1], '')

  const { env, cwd } = buildClaudeEnv({ ...pc, SECRET_TOKEN: 'leaked', NODE_OPTIONS: '--require=bad' })
  assert.equal(cwd, 'C:\\Windows\\System32')
  assert.equal(env.SECRET_TOKEN, undefined)
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.throws(() => buildClaudeEnv({ ...pc, SystemRoot: 'C:\\Windows;C:\\Evil' }))

  assert.deepEqual(parseClaudeOutput(JSON.stringify({
    subtype: 'success', is_error: false, num_turns: 1, result: '14', tools: [], mcp_servers: [], permission_denials: [],
  })), { text: '14', tools: [] })
  for (const bad of [
    { subtype: 'success', is_error: true, result: '14', tools: [], mcp_servers: [] },
    { subtype: 'success', result: '14', tools: [], mcp_servers: [] },
    { subtype: 'success', is_error: false, result: '14' },
    { subtype: 'success', is_error: false, result: '14', tools: 'none', mcp_servers: [] },
    { subtype: 'success', is_error: false, result: '14', tools: [], mcp_servers: null },
    { subtype: 'success', is_error: false, num_turns: 2, result: '14', tools: [], mcp_servers: [] },
    { subtype: 'success', is_error: false, result: '14', tools: ['Bash'], mcp_servers: [] },
    { subtype: 'success', is_error: false, result: '14', tools: [], mcp_servers: ['fs'] },
    { subtype: 'success', is_error: false, result: '14', tools: [], mcp_servers: [], permission_denials: [{ tool: 'Read' }] },
    { subtype: 'success', is_error: false, result: '14', tools: [], mcp_servers: [], tool_use: { name: 'Read' } },
  ]) {
    assert.throws(() => parseClaudeOutput(JSON.stringify(bad)))
  }

  let captured
  const answer = await answerClaude('synthetic', {
    env: pc, verifiedLive: true,
    launch(exe, args, opts) {
      captured = { exe, args, opts }
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), kill() {},
      })
      child.stdin.on('finish', () => {
        child.stdout.end(JSON.stringify({ subtype: 'success', is_error: false, result: 'ok', tools: [], mcp_servers: [] }))
        queueMicrotask(() => child.emit('close', 0))
      })
      return child
    },
  })
  assert.deepEqual(answer, { text: 'ok', tools: [] })
  assert.equal(captured.opts.shell, false)
  assert.equal(captured.opts.windowsHide, true)
  assert.ok(captured.exe.endsWith('\\.local\\bin\\claude.exe'))
})

test('codex uses the hermes recipe and is killed as a local process, never as a gateway run', () => {
  assert.equal(wakeRecipe('codex'), 'hermes')
  assert.equal(wakeRecipe('hermes-cloud'), 'hermes-cloud')
  assert.match(answerLabel('hermes-cloud'), /gpt-6\.2-sol on its own login, text only/)
  assert.equal(wakeRecipe('openclaw-local'), 'openclaw')
  assert.equal(wakeRecipe('antigravity'), 'antigravity')
  assert.equal(wakeRecipe('grok-bot'), 'grok')
  assert.equal(wakeRecipe('claude-cli'), 'anthropic')
  assert.equal(wakeRecipe('dot'), null)
  assert.equal(wakeRecipe('not-an-agent'), null)
})

test('a Hermes stop also stops codex and grok-bot, which share its runtime', () => {
  for (const id of ['codex', 'grok-bot']) {
    const aliases = agentStopAliases(id)
    assert.ok(aliases.includes(id) && aliases.includes('hermes') && aliases.includes('hermes-local'))
  }
})

test('borrowed-model agents carry an honest label, and a stop on OpenClaw Cloud stops OpenClaw Local', () => {
  assert.match(answerLabel('openclaw-local'), /answered by OpenClaw Cloud, text only/)
  assert.match(answerLabel('antigravity'), /answered by Gemini 4 Neon on its own plan, text only/)
  assert.match(answerLabel('grok-bot'), /answered by Grok 4\.6 on its own plan, text only/)
  assert.equal(answerLabel('openclaw-cloud'), '')
  assert.equal(answerLabel('__proto__'), '')
  assert.ok(agentStopAliases('openclaw-local').includes('openclaw-cloud'))
})
