import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { LOGIN, answerAgy, readAnswer } from './agy-answer.mjs'
import { signInAgy } from './agy-signin.mjs'

// A stand-in for the program. The real one is tested on Windows by test-switchboard-service.ps1.
const standIn = body => (program, args, options) => spawn(process.execPath, ['--input-type=module', '-e', body, '--', ...args], options)
const line = value => `${JSON.stringify(value)}\n`
const init = { event: 'init', init: { agent: 'switchboard-text', permission_mode: 'strict', tools: ['run_command'] } }
const step = more => ({ event: 'step_update', step_update: { step_type: 'agent_response', ...more } })
const result = more => ({ event: 'result', result: { status: 'SUCCESS', response: 'Synthetic answer.\n', num_turns: 1, ...more } })
const lines = (...events) => events.map(line).join('')

function folder(t, login = '{"synthetic":"login"}') {
  const root = mkdtempSync(join(tmpdir(), 'agy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  if (login) { mkdirSync(join(root, 'login')); writeFileSync(join(root, 'login', LOGIN), login) }
  return root
}

test('only a whole answer from the text-only agent, with no tool step, is used', () => {
  assert.equal(readAnswer(lines(init, step(), result()), ''), 'Synthetic answer.')
  for (const events of [
    [step(), result()], [init, init, result()], [{ ...init, init: { ...init.init, agent: 'default' } }, result()],
    [{ ...init, init: { ...init.init, permission_mode: 'always-proceed' } }, result()],
    [init, step({ step_type: 'tool' }), result()], [init, step({ tool_name: 'manage_task' }), result()], [init, step({ subagent_info: {} }), result()],
    [init, { event: 'control_request' }, result()], [init, result(), result()], [init, step()], [init, result({ num_turns: 2 })],
    [init, result({ response: ' ' })], [init, result({ response: 'x'.repeat(4097) })],
  ]) assert.throws(() => readAnswer(lines(...events), ''), error => error.exit === 1)
  assert.throws(() => readAnswer('not json', ''), error => error.exit === 1)
})

test('a used-up plan and a lost login are told apart from other failures', () => {
  const failed = (error, said = '') => { try { readAnswer(lines(init, step({ step_type: 'error_message' }), result({ status: 'ERROR', response: '', error })), said) } catch ({ exit }) { return exit } }
  assert.equal(failed('You have exhausted your quota on this model.'), 75)
  assert.equal(failed('authentication failed or timed out', "Error: authentication required. Run 'antigravity' to log in, then retry."), 77)
  assert.equal(failed('Request had invalid authentication credentials.'), 77)
  assert.equal(failed('PERMISSION_DENIED (code 403): Not eligible'), 1)
})

test('each run gets only its own login and settings, and leaves nothing behind', async t => {
  const root = folder(t)
  mkdirSync(join(root, 'runs/run-cut-off'), { recursive: true })
  const seen = join(root, 'seen.json')
  const body = `
    import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
    const own = process.env.HOME + '/.gemini/antigravity-cli/'
    writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(1), env: Object.keys(process.env), runs: readdirSync(process.env.HOME + '/..'),
      login: readFileSync(own + '${LOGIN}', 'utf8'), settings: JSON.parse(readFileSync(own + 'settings.json')), files: readdirSync(own), here: readdirSync('.'),
      agent: readFileSync(process.env.HOME + '/.gemini/config/agents/switchboard-text/agent.md', 'utf8'), input: readFileSync(0, 'utf8') }))
    process.stdout.write(${JSON.stringify(lines(init, step(), result()))})`
  assert.equal(await answerAgy('Synthetic question?', { program: 'agy', folder: root, launch: standIn(body), source: { GEMINI_API_KEY: 'x', HTTPS_PROXY: 'x', AGY_CLI_X: 'x' } }), 'Synthetic answer.')
  const { args, env, runs, login, settings, files, here, agent, input } = JSON.parse(readFileSync(seen, 'utf8'))
  assert.equal(args[args.indexOf('--agent') + 1], 'switchboard-text')
  assert.ok(args.includes('--sandbox') && !args.some(arg => /dangerous|yolo|continue|Synthetic/i.test(arg)))
  assert.deepEqual(env.filter(name => /KEY|PROXY|AGY/.test(name)).sort(), ['AGY_CLI_DISABLE_AUTO_UPDATE', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE'])
  assert.equal(runs.length, 1)
  assert.deepEqual([login, here, input], ['{"synthetic":"login"}', [], line({ event: 'user', message: { content: 'Synthetic question?' } })])
  assert.deepEqual(files.sort(), [LOGIN, `${LOGIN}-session`, 'settings.json'].sort())
  assert.deepEqual([settings.toolPermission, settings.enableTelemetry, settings.permissions.allow], ['strict', false, []])
  for (const set of ['tools: []', 'excludeDefaultComponents: true', 'inheritMcp: false', 'inheritCustomizations: false', 'commandExecutionPolicy: off']) assert.ok(agent.includes(set))
  assert.ok(!existsSync(join(root, 'runs')))
})

test('a tool step or a slow answer ends the program at once', async t => {
  const root = folder(t)
  const stuck = events => standIn(`process.stdout.write(${JSON.stringify(lines(...events))}); setInterval(() => {}, 1000)`)
  await assert.rejects(answerAgy('Q', { folder: root, launch: stuck([init, step({ step_type: 'tool' })]) }), /A tool was used/)
  await assert.rejects(answerAgy('Q', { folder: root, launch: stuck([init]), timeoutMs: 2500 }), /Too slow/)
  assert.ok(!existsSync(join(root, 'runs')))
})

test('no login means signed out, and nothing is started', async t => {
  await assert.rejects(answerAgy('Q', { folder: folder(t, null), launch: () => assert.fail('started') }), error => error.exit === 77)
})

const link = 'https://accounts.google.com/o/oauth2/auth?synthetic=1'
const program = ({ plans = 1, exit = 0, where = link } = {}) => standIn(`
  import { mkdirSync, writeFileSync } from 'node:fs'
  import { createInterface } from 'node:readline'
  process.stdout.write('Open this URL:\\n\\n  ${where}\\n\\nPaste the authorization code (or full callback URL) and press Enter:\\n')
  const typed = []
  createInterface({ input: process.stdin }).on('line', text => {
    typed.push(text)
    if (typed.length === 1) return process.stdout.write('\\nSelect a plan for made.up@example.com:\\n${Array.from({ length: plans }, (_, n) => `  ${n + 1}. Plan ${n + 1}\\n`).join('')}Enter plan number (1-${plans}, or q to cancel): ')
    const own = process.env.HOME + '/.gemini/antigravity-cli'
    mkdirSync(own, { recursive: true })
    writeFileSync(own + '/${LOGIN}', JSON.stringify({ token: 'synthetic-login', typed }))
    process.exit(${exit})
  })`)

test('a sign-in is kept in one file, replaces an earlier one only when finished, and is never shown', async t => {
  const root = folder(t, 'earlier login')
  const file = join(root, 'login', LOGIN)
  const shown = []
  const run = async (options, answers) => {
    const input = new PassThrough()
    const show = text => { shown.push(text); if (/:$/.test(text)) answers.length ? input.write(`${answers.shift()}\n`) : input.end() }
    await signInAgy(file, 'agy', { show, input, folder: root, launch: program(options), limitMs: 5000 })
    return JSON.parse(readFileSync(file, 'utf8')).typed
  }
  await assert.rejects(run({ exit: 1 }, ['4/synthetic-code']), /Refused/)
  await assert.rejects(run({ where: 'https://accounts.google.com.example/x' }, []), /Timed out/)
  await assert.rejects(run({}, []), /Nothing was entered/)
  assert.equal(readFileSync(file, 'utf8'), 'earlier login')
  assert.deepEqual(await run({}, ['4/synthetic-code']), ['4/synthetic-code', '1'])
  assert.deepEqual(await run({ plans: 2 }, ['short', '4/synthetic-code', '3', '2']), ['4/synthetic-code', '2'])
  assert.ok(shown.some(text => text.includes(link)) && !shown.some(text => /synthetic-login|synthetic-code/.test(text)))
  assert.deepEqual([readdirSync(root), readdirSync(join(root, 'login'))], [['login'], [LOGIN]])
})
