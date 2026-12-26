import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { BUILT_IN, LOGIN, answerClaude as answer, hasPolicy, readAnswer } from './claude-answer.mjs'
import { signInClaude } from './claude-signin.mjs'

const answerClaude = (question, options) => answer(question, { policy: () => false, ...options })
// A stand-in for the program. The real one is tested on Windows by test-switchboard-service.ps1.
const standIn = body => (program, args, options) => spawn(process.execPath, ['--input-type=module', '-e', body, '--', ...args], options)
const made = `sk-ant-oat01-${'synthetic-'.repeat(10)}`
const start = more => ({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], skills: [], slash_commands: [], plugins: BUILT_IN.map(source => ({ source })), ...more })
const said = (...content) => ({ type: 'assistant', message: { content: content.length ? content : [{ type: 'text', text: 'Synthetic answer.' }] } })
const result = more => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, permission_denials: [], result: 'Synthetic answer.\n', ...more })
const lines = (...events) => events.map(event => `${JSON.stringify(event)}\n`).join('')

function folder(t, login = made) {
  const root = mkdtempSync(join(tmpdir(), 'claude-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  if (login) writeFileSync(join(root, LOGIN), login)
  return root
}

test('only a whole answer from the program with nothing extra loaded is used', () => {
  assert.equal(readAnswer(lines(start(), said(), { type: 'rate_limit_event' }, result())), 'Synthetic answer.')
  for (const events of [
    [said(), result()], [start(), start(), result()], [said(), start(), result()], [start(), said()], [start(), result(), result()], [start(), result(), said()],
    [start({ tools: ['Bash'] }), result()], [start({ tools: undefined }), result()], [start({ mcp_servers: [{ name: 'x' }] }), result()],
    [start({ skills: ['x'] }), result()], [start({ slash_commands: ['x'] }), result()], [start({ plugins: [] }), result()], [start({ plugins: undefined }), result()],
    [start({ plugins: [...BUILT_IN, 'other@builtin'].map(source => ({ source })) }), result()],
    [start(), said({ type: 'tool_use', name: 'Bash' }), result()], [start(), said({ type: 'server_tool_use' }), result()], [start(), { type: 'user' }, result()],
    [start(), result({ num_turns: 2 })], [start(), result({ permission_denials: [{}] })], [start(), result({ is_error: undefined })], [start(), result({ subtype: 'error_max_turns' })],
    [start(), result({ result: ' ' })], [start(), result({ result: 'x'.repeat(4097) })],
  ]) assert.throws(() => readAnswer(lines(...events)), error => error.exit === 1)
  assert.throws(() => readAnswer('not json'), error => error.exit === 1)
  for (const code of [1, null]) assert.throws(() => readAnswer(lines(start(), said(), result()), code), /No answer/)
})

test('a used-up plan and a lost login are told apart from other failures', () => {
  const failed = more => { try { readAnswer(lines(start(), result({ is_error: true, ...more })), 1) } catch ({ exit }) { return exit } }
  assert.equal(failed({ api_error_status: 429, result: 'x' }), 75)
  assert.equal(failed({ result: 'You have hit your limit' }), 75)
  assert.equal(failed({ api_error_status: 401, result: 'x' }), 77)
  assert.equal(failed({ result: 'Not logged in' }), 77)
  assert.equal(failed({ api_error_status: 500, result: 'x' }), 1)
})

test('each run gets only its own login, and leaves nothing behind', async t => {
  const root = folder(t)
  mkdirSync(join(root, 'runs/1-cut-off'), { recursive: true })
  const seen = join(root, 'seen.json')
  const body = `
    import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
    writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(1), env: process.env, runs: readdirSync(process.env.HOME + '/..'),
      home: readdirSync(process.env.HOME), here: readdirSync('.'), input: readFileSync(0, 'utf8') }))
    process.stdout.write(${JSON.stringify(lines(start(), said(), result()))})`
  const source = { ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', HTTPS_PROXY: 'x', NODE_OPTIONS: 'x' }
  assert.equal(await answerClaude('Synthetic question?', { program: join(root, 'claude'), folder: root, launch: standIn(body), source }), 'Synthetic answer.')
  const { args, env, runs, home, here, input } = JSON.parse(readFileSync(seen, 'utf8'))
  for (const [name, value] of [['--tools', ''], ['--setting-sources', ''], ['--permission-prompts', 'none'], ['--settings', '{"disableAllHooks":true}']]) assert.equal(args[args.indexOf(name) + 1], value)
  for (const name of ['--print', '--restricted', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--no-chrome']) assert.ok(args.includes(name))
  assert.ok(!args.some(arg => /dangerous|continue|resume|Synthetic|sk-ant/i.test(arg)))
  assert.deepEqual(Object.keys(env).filter(name => /ANTHROPIC|PROXY|NODE_OPT|TOKEN/.test(name)), ['CLAUDE_CODE_OAUTH_TOKEN'])
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, made)
  assert.deepEqual([runs.length, home, here, input], [1, ['empty'], [], 'Synthetic question?'])
  assert.deepEqual(readdirSync(join(root, 'runs')), [])
})

test('an unexpected part, a tool step or a slow answer ends the program at once', async t => {
  const root = folder(t)
  const stuck = (...events) => standIn(`process.stdout.write(${JSON.stringify(lines(...events))}); setInterval(() => {}, 1000)`)
  const ask = (launch, timeoutMs) => answerClaude('Q', { program: join(root, 'claude'), folder: root, launch, timeoutMs })
  await assert.rejects(ask(stuck(start({ plugins: [] }))), /Unexpected parts/)
  await assert.rejects(ask(stuck(start(), said({ type: 'tool_use' }))), /A tool was used/)
  await assert.rejects(ask(stuck(start()), 1500), /Too slow/)
  assert.deepEqual(readdirSync(join(root, 'runs')), [])
})

test('no login, or an API key in its place, means signed out and nothing is started', async t => {
  for (const login of [null, 'sk-ant-api03-synthetic', made.slice(0, 60)]) {
    const root = folder(t, login)
    await assert.rejects(answerClaude('Q', { program: join(root, 'claude'), folder: root, launch: () => assert.fail('started') }), error => error.exit === 77)
  }
})

test('a policy on this computer, or one that can\'t be ruled out, means nothing is started', async t => {
  const missing = { exists: () => false, run: () => ({ status: 1 }) }
  assert.equal(hasPolicy(missing), false)
  for (const name of ['managed-settings.json', 'managed-settings.d', 'managed-mcp.json']) {
    assert.equal(hasPolicy({ ...missing, exists: path => path === `C:\\Program Files\\ClaudeCode\\${name}` }), true)
  }
  for (const root of ['HKLM', 'HKCU']) for (const status of [0, null]) {
    assert.equal(hasPolicy({ ...missing, run: (program, [, key]) => ({ status: key === `${root}\\SOFTWARE\\Policies\\ClaudeCode` ? status : 1 }) }), true)
  }
  const root = folder(t)
  await assert.rejects(answerClaude('Q', { program: join(root, 'claude'), folder: root, policy: () => true, launch: () => assert.fail('started') }), /policy/)
})

test('a sign-in keeps only a finished login, never shows it, and leaves nothing else', async t => {
  const root = folder(t, null)
  const file = join(root, LOGIN)
  const shown = []
  const run = async (answers, body = '') => {
    const input = Object.assign(new PassThrough(), { isTTY: true })
    const screen = { isTTY: true, write: text => shown.push(text) }
    const show = text => { shown.push(text); setImmediate(() => answers.length ? input.write(`${answers.shift()}\n`) : input.end()) }
    try { await signInClaude(file, 'claude', { show, input, screen, launch: standIn(body), limitMs: 5000 }) } finally { assert.match(shown.at(-1), /\x1b\[2J/) }
  }
  for (const [input, screen] of [[{}, { isTTY: true }], [{ isTTY: true }, {}]]) {
    await assert.rejects(signInClaude(file, 'claude', { input, screen, launch: () => assert.fail('started') }), /real window/)
  }
  await assert.rejects(run([made], 'process.exitCode = 1'), /not finished/)
  await assert.rejects(run([]), /Nothing was entered/)
  await assert.rejects(run(['sk-ant-api03-synthetic']), /Nothing was entered/)
  assert.deepEqual(readdirSync(root), [])
  await run(['wrong', `${made.slice(0, 60)}\n${made.slice(60)}`])
  assert.equal(readFileSync(file, 'utf8'), made)
  assert.ok(!shown.some(text => text.includes('synthetic')))
  assert.deepEqual(readdirSync(root), [LOGIN])
})
