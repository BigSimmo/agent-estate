import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { createHost } from './host.mjs'
import { channel } from 'node:diagnostics_channel'
import { CPU_LIMIT, createDial, createPressure, createRecipes, desktopStop, localStop, sampleLoad, takeConnection } from './pc-line.mjs'
import { senderStop } from './pc-send.mjs'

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
  start('grok-bot')
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[0][2].stdio, ['pipe', 'pipe', 'ignore', 'ipc'])
  assert.deepEqual(calls[1][2].stdio, ['pipe', 'pipe', 'ignore'])
  assert.ok(calls[0][0].endsWith('\\nodejs\\node.exe'))
  assert.equal(calls[0][1].length, 1)
  assert.ok(calls[0][1][0].endsWith('openclaw-answer.mjs'))
  assert.ok(calls[1][0].endsWith('\\SwitchboardTrial\\standing\\hermes\\python\\python.exe'))
  assert.deepEqual(calls[1][1].slice(0, -1), ['-I', '-B', '-X', 'utf8'])
  assert.ok(calls[1][1].at(-1).endsWith('hermes-answer.py'))
  // Grok Bot runs the same program, and only the added word picks its own login.
  assert.equal(calls[3][0], calls[1][0])
  assert.deepEqual(calls[3][1], [...calls[1][1], 'grok'])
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
  assert.equal(step(2, 15), false)
  assert.equal(step(2, 5), true)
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

test('desktop and sender share one stop check: a missing state folder is a stop', () => {
  const env = { LOCALAPPDATA: 'C:\\Bench\\Local' }
  const clear = () => ({ blocked: false })
  const paths = []
  const stopped = desktopStop(env, options => {
    assert.equal(options.estopPath, 'C:\\Bench\\Local\\hermes\\ESTOP')
    return { blocked: false }
  }, options => {
    assert.equal(options.pauseDir, 'C:\\Bench\\Local\\hermes\\agent-pauses')
    return { blocked: false }
  }, value => { paths.push(value); return { isDirectory: () => true } })
  assert.equal(stopped('hermes-local'), false)
  assert.ok(paths.includes('C:\\Bench\\Local\\hermes'))
  const explicit = { HERMES_ESTOP_PATH: 'C:\\State\\ESTOP', HERMES_AGENT_PAUSE_DIR: 'C:\\State\\pauses' }
  for (const make of [desktopStop, senderStop]) {
    assert.equal(make(explicit, clear, clear, () => { throw Object.assign(Error('gone'), { code: 'ENOENT' }) })('hermes-local'), true)
    assert.equal(make(explicit, clear, clear, value => {
      if (value.endsWith('pauses')) throw Object.assign(Error('gone'), { code: 'ENOENT' })
      return { isDirectory: () => true }
    })('hermes-local'), true, 'a missing pause folder is a stop')
    assert.equal(make(explicit, clear, clear, () => ({ isDirectory: () => true }))('hermes-local'), false, 'an empty one is clear')
  }
  assert.throws(() => desktopStop({}, clear, clear)('hermes-local') || assert.fail('stop skipped'), /stop path/)
})

test('PC dial reports an auth or version refusal and calls every other failure transient', async () => {
  const headers = channel('undici:request:headers')
  const origin = pc.SWITCHBOARD_URL
  for (const [seen, statusCode, expected] of [[origin, 401, 'auth'], [origin, 426, 'version'], [origin, 403], [origin, 503], [origin, 409],
    ['https://other.invalid', 401], [origin, undefined]]) {
    class Socket extends EventTarget {
      constructor() {
        super()
        queueMicrotask(() => {
          headers.publish({ request: { origin: seen, path: '/line?version=1' }, response: { statusCode } })
          this.dispatchEvent(new Event('error'))
        })
      }
      close() {}
    }
    await assert.rejects(createDial(pc, Socket)({ version: 1, signal: new AbortController().signal }), error => {
      assert.equal(error.refused, expected)
      assert.equal(error.transient, expected ? undefined : true)
      return !error.message.includes('synthetic')
    })
    assert.equal(headers.hasSubscribers, false)
  }
})

test('CPU threshold is one constant and samples are recorded', async () => {
  assert.equal(CPU_LIMIT, 0.95)
  let now = 0, total = 0, idle = 0
  const pressure = createPressure(() => now)
  function step(rest, free = 2) {
    now += 1000
    pressure.sample({ cores: 2, total: total += 100, idle: idle += rest, free: free * 2 ** 30 })
    return pressure.loaded()
  }
  assert.equal(pressure.load(), null)
  step(6); step(6)
  assert.equal(step(6), false)
  assert.deepEqual(pressure.load(), { cpu_pct: 94, free_mb: 2048 })
  assert.equal(step(4), true)
  assert.deepEqual(pressure.load(), { cpu_pct: 96, free_mb: 2048 })
  now += 10000
  assert.equal(pressure.load(), null)
  const reads = [{ total: 0, idle: 0 }, { total: 100, idle: 25, free: 2 ** 30 }]
  assert.deepEqual(await sampleLoad(() => reads.shift(), () => {}), { cpu_pct: 75, free_mb: 1024 })
  assert.equal(await sampleLoad(() => { throw Error('unreadable') }, () => {}), null)
})

const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(setImmediate) }
function fakeChild(sent) {
  return Object.assign(new PassThrough(), {
    stdin: new PassThrough(), stdout: new PassThrough(), pid: 123, exitCode: null, signalCode: null,
    send(message) { sent?.push(message) }, kill() {},
  })
}

test('an unconfirmed tree stays fenced until every process holding its output has gone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failures = 0, recovered = 0, kills = 0
  const child = fakeChild()
  const { start, terminate } = createRecipes(pc, () => child, () => { kills++; return { status: null } },
    () => failures++, () => recovered++)
  start('hermes-local')
  terminate(child, 'hermes-local')
  assert.throws(() => start('hermes-local'), /cleanup/)
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(kills, 2)
  // The parent has exited, but something still holds its output.
  child.signalCode = 'SIGKILL'
  child.emit('exit', null)
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(kills, 2, 'an exited pid is never killed again')
  assert.throws(() => start('hermes-local'), /cleanup/)
  child.emit('close', null)
  t.mock.timers.tick(4000)
  await flush()
  assert.doesNotThrow(() => start('hermes-local'))
  assert.deepEqual([failures, recovered], [1, 1])
})

test('a pid that taskkill cannot find stays fenced until its output closes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let failures = 0, recovered = 0
  const child = fakeChild()
  const { start, terminate } = createRecipes(pc, () => child, () => ({ status: 128 }), () => failures++, () => recovered++)
  start('hermes-local')
  terminate(child, 'hermes-local')
  assert.throws(() => start('hermes-local'), /cleanup/)
  t.mock.timers.tick(1000)
  await flush()
  assert.throws(() => start('hermes-local'), /cleanup/, 'a second 128 is no confirmation either')
  child.exitCode = 0
  child.emit('exit', 0)
  t.mock.timers.tick(2000)
  await flush()
  assert.throws(() => start('hermes-local'), /cleanup/)
  child.emit('close', 0)
  t.mock.timers.tick(4000)
  await flush()
  assert.doesNotThrow(() => start('hermes-local'))
  assert.deepEqual([failures, recovered], [1, 1])
})

test('a run id queued behind a blocking taskkill is read before the fence lifts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const remote = { sessionKey: 'agent:main:explicit:x', runId: 'run-1', agentId: 'main' }
  const child = fakeChild()
  let probes = 0, kills = 0
  const recipes = createRecipes(pc, (file, args) => {
    if (args.at(-1) !== 'confirm') return child
    probes++
    const probe = Object.assign(new PassThrough(), { stdin: new PassThrough(), kill() {} })
    queueMicrotask(() => probe.emit('exit', 1))
    return probe
  }, () => {
    if (++kills === 1) return { status: null }
    // Delivered by the event loop, as IPC is, only after the blocking call returns.
    setImmediate(() => child.emit('message', { run: remote }))
    return { status: 0 }
  }, () => {})
  recipes.start('openclaw-cloud')
  recipes.terminate(child, 'openclaw-cloud')
  t.mock.timers.tick(1500)
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(kills, 2)
  assert.equal(probes, 1)
  assert.throws(() => recipes.start('hermes-local'), /cleanup/)
})

test('an unacknowledged gateway abort is re-queried by exact run, in bounded rounds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const remote = { sessionKey: 'agent:main:explicit:x', runId: 'run-1', agentId: 'main' }
  const child = fakeChild()
  const probes = []
  let answer = 1, failures = 0, recovered = 0
  const recipes = createRecipes(pc, (file, args, options) => {
    if (args.at(-1) !== 'confirm') return child
    const probe = Object.assign(new PassThrough(), { stdin: new PassThrough(), kill() {} })
    probes.push({ args, options, input: () => probe.stdin.read()?.toString() })
    queueMicrotask(() => probe.emit('exit', answer))
    return probe
  }, () => ({ status: 0 }), () => failures++, () => recovered++)
  recipes.start('openclaw-cloud')
  child.emit('message', { run: remote })
  child.exitCode = 78
  child.emit('exit', 78)
  child.emit('close', 78)
  for (const ms of [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000, 30000]) {
    t.mock.timers.tick(ms)
    await flush()
  }
  assert.equal(probes.length, 8)
  assert.deepEqual(JSON.parse(probes[0].input()), remote)
  assert.ok(!probes[0].args.join(' ').includes('run-1'))
  assert.equal(probes[0].options.shell, false)
  // The next question is refused but starts another round.
  answer = 0
  assert.throws(() => recipes.start('hermes-local'), /cleanup/)
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(probes.length, 9)
  assert.doesNotThrow(() => recipes.start('hermes-local'))
  assert.deepEqual([failures, recovered], [1, 1])
})
