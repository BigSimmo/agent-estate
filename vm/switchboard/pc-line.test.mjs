import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { createHost } from './host.mjs'
import { createDial, createPressure, createRecipes, localStop, takeConnection } from './pc-line.mjs'

const pc = {
  USERPROFILE: 'C:\\Users\\Bench', LOCALAPPDATA: 'C:\\Users\\Bench\\AppData\\Local',
  SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files',
  PATH: 'untrusted', NODE_OPTIONS: 'untrusted', PYTHONPATH: 'untrusted',
  SWITCHBOARD_URL: 'https://switchboard-test.joshsimpson.workers.dev', SWITCHBOARD_HOST_TOKEN: 'synthetic',
}

test('PC startup strips connection, service credentials and runtime flags before loading application code', () => {
  const env = {
    ...pc, OP_SERVICE_ACCOUNT_TOKEN: 'synthetic', OP_CONNECT_TOKEN: 'synthetic',
    NODE_DEBUG: 'synthetic', node_extra_ca_certs: 'synthetic', HTTPS_PROXY: 'synthetic',
    unrelated: 'synthetic', HARDSTOPS_STRICT: '1', ESTOP_EDGE_REQUIRED: '1',
    HERMES_ESTOP_PATH: 'synthetic', HERMES_AGENT_PAUSE_DIR: 'synthetic',
  }
  const connection = takeConnection(env)
  assert.equal(connection.SWITCHBOARD_URL, pc.SWITCHBOARD_URL)
  assert.equal(connection.SWITCHBOARD_HOST_TOKEN, pc.SWITCHBOARD_HOST_TOKEN)
  assert.deepEqual(Object.keys(env).sort(), [
    'USERPROFILE', 'LOCALAPPDATA', 'SystemRoot', 'ProgramFiles', 'HARDSTOPS_STRICT',
    'ESTOP_EDGE_REQUIRED', 'HERMES_ESTOP_PATH', 'HERMES_AGENT_PAUSE_DIR',
  ].sort())
  assert.deepEqual(Object.keys(connection).sort(), ['SWITCHBOARD_HOST_TOKEN', 'SWITCHBOARD_URL'])
  const insecure = { ...pc, NODE_TLS_REJECT_UNAUTHORIZED: '0' }
  assert.throws(() => takeConnection(insecure))
  assert.equal(insecure.SWITCHBOARD_HOST_TOKEN, undefined)
})

test('PC dial pins one origin and header before opening a socket', async () => {
  const env = { ...pc }
  class Socket extends EventTarget {
    constructor(url, options) {
      super()
      assert.equal(url, 'wss://switchboard-test.joshsimpson.workers.dev/line?version=1')
      assert.deepEqual(options, { headers: { Authorization: 'Bearer synthetic' } })
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
  }
  const dial = createDial(env, Socket)
  env.SWITCHBOARD_URL = 'https://other.invalid'
  env.SWITCHBOARD_HOST_TOKEN = 'changed'
  const { signal } = new AbortController()
  assert.ok(await dial({ version: 1, signal }) instanceof Socket)
  assert.ok(await dial({ version: 1, signal }) instanceof Socket)
  await assert.rejects(dial({ version: 2, signal }))
  for (const value of ['http://bench.invalid', 'https://other.invalid', pc.SWITCHBOARD_URL + '.invalid',
    pc.SWITCHBOARD_URL + '/?v=1', pc.SWITCHBOARD_URL + '/path', pc.SWITCHBOARD_URL + '#fragment', 'not a URL']) {
    assert.throws(() => createDial({ ...pc, SWITCHBOARD_URL: value }))
  }
  for (const value of ['', undefined, 'bad\nheader']) {
    assert.throws(() => createDial({ ...pc, SWITCHBOARD_HOST_TOKEN: value }))
  }
  assert.throws(() => createDial({ ...pc, NODE_TLS_REJECT_UNAUTHORIZED: '0' }))
})

test('PC dial abort closes an incomplete socket and rejects without passing through errors', async () => {
  let closed = false
  class Socket extends EventTarget {
    close() { closed = true }
  }
  const controller = new AbortController()
  const promise = createDial(pc, Socket)({ version: 1, signal: controller.signal })
  controller.abort()
  await assert.rejects(promise, /line unavailable/)
  assert.ok(closed)
})

test('PC recipes and tree terminator never inherit host credentials, extra paths or startup options', () => {
  const calls = []
  function record(...args) { calls.push(args); return Object.assign(new PassThrough(), { status: 0 }) }
  const { start, terminate } = createRecipes(pc, record, record)
  for (const agent of ['unknown', 'constructor', '__proto__', '../hermes-local']) assert.throws(() => start(agent))
  start('openclaw-cloud')
  start('hermes-local')
  terminate({ pid: 123 })
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0][2].stdio, ['pipe', 'pipe', 'ignore', 'ipc'])
  assert.deepEqual(calls[1][2].stdio, ['pipe', 'pipe', 'ignore'])
  assert.ok(calls[0][0].endsWith('\\Tools\\OpenClaw\\BrowserNode\\runtime\\node.exe'))
  assert.equal(calls[0][1].length, 1)
  assert.ok(calls[0][1][0].endsWith('openclaw-answer.mjs'))
  assert.ok(calls[1][0].endsWith('\\hermes\\hermes-agent\\venv\\Scripts\\python.exe'))
  assert.deepEqual(calls[1][1].slice(0, -1), ['-I', '-B', '-X', 'utf8'])
  assert.ok(calls[1][1].at(-1).endsWith('hermes-answer.py'))
  assert.equal(calls[2][0], 'C:\\Windows\\System32\\taskkill.exe')
  assert.deepEqual(calls[2][1], ['/PID', '123', '/T', '/F'])
  for (const [, , options] of calls) {
    assert.equal(options.windowsHide, true)
    assert.equal(options.shell, false)
    assert.equal(options.cwd, 'C:\\Windows\\System32')
    assert.ok(!JSON.stringify(options.env).includes('untrusted'))
    assert.ok(!Object.keys(options.env).some(k => k.startsWith('SWITCHBOARD')))
  }
})

test('T16: cancel only OpenClaw, fence late replies and reject starts across new lines without an exact ack', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(process.stderr, 'write', () => true)
  for (const mode of ['confirmed', 'silent', 'early exit']) {
    const sent = [], reports = []
    const child = Object.assign(new PassThrough(), {
      stdin: new PassThrough(), stdout: new PassThrough(), pid: 123, exitCode: null, signalCode: null,
      send(message) { sent.push(message) },
    })
    let kills = 0
    const recipes = createRecipes(pc, () => child, () => { kills++; return { status: 0 } })
    const connect = () => createHost({ ...recipes, agents: ['openclaw-cloud', 'hermes-local'],
      stopped: () => false, loaded: () => false, safe: () => true, send: frame => reports.push(frame) })
    const first = connect()
    assert.ok(first.receive({ agent: 'openclaw-cloud', id: randomUUID(), text: 'synthetic' }))
    child.emit('spawn')
    first.close()
    assert.deepEqual(sent, ['cancel'])
    child.stdout.write(JSON.stringify({ text: 'late', tools: [] }))
    const next = connect()
    assert.equal(next.receive({ agent: 'hermes-local', id: randomUUID(), text: 'synthetic' }), false)
    next.close()
    child.emit('message', { status: 'cancelled' })
    t.mock.timers.tick(1499)
    assert.equal(kills, 0)
    if (mode === 'confirmed') child.emit('message', 'cancelled')
    if (mode !== 'silent') {
      child.exitCode = 0
      child.emit('close', 0)
    }
    t.mock.timers.tick(1)
    assert.equal(kills, mode === 'silent' ? 1 : 0)
    assert.deepEqual(reports.map(frame => frame.status), ['started', 'unresolved'])
    child.emit('message', 'cancelled')
    if (mode === 'confirmed') assert.doesNotThrow(() => recipes.start('hermes-local'))
    else assert.throws(() => recipes.start('openclaw-cloud'), /cleanup/)
  }
})

test('unconfirmed gateway cancellation blocks starts across reconnects', () => {
  let failures = 0
  const recipes = createRecipes(pc, () => new PassThrough(), undefined, () => { failures++ })
  recipes.start('openclaw-cloud').emit('exit', 78)
  assert.equal(failures, 1)
  assert.throws(() => recipes.start('hermes-local'), /cleanup unconfirmed/)
})

test('PC tree cleanup failure kills the parent and fences further launches', t => {
  const log = t.mock.method(process.stderr, 'write', () => true)
  let killed = false
  const { start, terminate } = createRecipes(pc, () => assert.fail('unexpected launch'), () => ({ status: null }))
  terminate({ pid: 123, kill() { killed = true } })
  assert.equal(killed, true)
  assert.equal(log.mock.calls[0].arguments[0], 'Tree cleanup unconfirmed. PC launches disabled.\n')
  assert.throws(() => start('hermes-local'), /cleanup/)
})

test('PC pressure refuses unknown, stale, bad and hot samples, requires cool headroom to recover', () => {
  let now = 0
  const pressure = createPressure(() => now)
  let total = 0, idle = 0
  function step(free, rest) {
    now += 1000
    pressure.sample({ cores: 2, total: total += 100, idle: idle += rest, free: free * 2 ** 30 })
    return pressure.loaded()
  }
  assert.equal(pressure.loaded(), true)
  assert.equal(step(2, 90), true)
  step(2, 90)
  assert.equal(step(2, 90), false)
  assert.equal(step(2, 5), true)
  assert.equal(step(2, 15), true)
  assert.equal(step(2, 90), true)
  assert.equal(step(1.5, 90), false)
  assert.equal(step(0.9, 90), true)
  assert.equal(step(NaN, 90), true)
  assert.equal(step(2, 120), true)
  step(2, 90)
  assert.equal(step(2, 90), false)
  now += 10000
  assert.equal(pressure.loaded(), true)
  pressure.sample(null)
  assert.equal(pressure.loaded(), true)
})

test('PC stop checks unattended global state, full agent identity and runtime alias', () => {
  let global = false, paused
  const stopped = localStop(
    options => {
      assert.equal(options.isUnattended, true)
      assert.equal(options.actionClass, 'send')
      return { blocked: global }
    },
    ({ agentId }) => ({ blocked: agentId === paused }),
  )
  assert.equal(stopped('openclaw-cloud'), false)
  for (paused of ['hermes-local', 'hermes']) {
    assert.equal(stopped('hermes-local'), true)
    assert.equal(stopped('openclaw-cloud'), false)
  }
  global = true
  assert.equal(stopped('openclaw-cloud'), true)
  global = undefined
  assert.equal(stopped('openclaw-cloud'), true)
  assert.equal(localStop(() => { throw Error('unreadable') })('hermes-local'), true)
})
