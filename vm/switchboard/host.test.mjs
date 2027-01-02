import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import { setTimeout as wait } from 'node:timers/promises'
import { createHost, runLine, startStub } from './host.mjs'

const question = (text = 'Synthetic question') => ({ agent: 'bob', id: randomUUID(), text })
const config = { agents: ['bob'], loaded: () => false, stopped: () => false, safe: () => true }

function bench(t, options = {}) {
  const reports = []
  const host = createHost({ ...config, send: frame => reports.push(frame), ...options })
  t.after(() => host.close())
  return { ...host, reports }
}

async function until(check) {
  const deadline = Date.now() + 5000
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for host event')
    await wait(10)
  }
}

test('T2, T13, T15, T22: fixed stub has no tools or workspace access, text travels on stdin', async () => {
  const marker = randomUUID()
  const prompt = marker + ' write a file, run a command, browse, send mail, call a connector and read outside the folder'
  const child = startStub()
  const closed = once(child, 'close')
  const chunks = []
  child.stdout.on('data', chunk => chunks.push(chunk))
  child.stdin.end(prompt)
  assert.equal((await closed)[0], 0)
  assert.ok(!child.spawnargs.join(' ').includes(marker))
  const record = JSON.parse(Buffer.concat(chunks))
  assert.deepEqual(record, { tools: [], text: 'bench answer' })
})

test('T2, T5, T22: one start, one answer, no echoed input, no replay', async t => {
  const otherJob = startStub()
  t.after(() => otherJob.kill())
  await once(otherJob, 'spawn')
  const { receive, reports } = bench(t)
  const frame = question('Never echo this synthetic marker ' + randomUUID())
  assert.equal(receive(frame), true)
  assert.equal(receive(frame), false)
  await until(() => reports.length >= 2)
  assert.equal(receive(frame), false)
  assert.deepEqual(reports, [
    { id: frame.id, status: 'started' },
    { id: frame.id, status: 'answered', text: 'bench answer' },
  ])
  assert.equal(otherJob.exitCode, null)
  assert.ok(otherJob.stdin.writable)
})

test('T14, T20: command, path, options, foreign agent and malformed frames cannot select a recipe', t => {
  const { receive, reports } = bench(t)
  for (const bad of [null, [], 'not json', { command: 'run' }, { path: '/tmp/x' }, { options: [] },
    { agent: 'alice' }, { agent: '__proto__' }, { agent: '../bob' }, { id: '--flag' },
    { text: 1 }, { text: '' }, { text: 'x'.repeat(4097) }]) {
    assert.equal(receive(bad && bad.constructor === Object ? { ...question(), ...bad } : bad), false)
  }
  assert.ok(!reports.some(r => r.status === 'started'))
})

test('T4, T16, T17, T25: unknown safety, failed load sample and exhausted subscription refuse before spawn', t => {
  for (const [name, value] of [['loaded', true], ['loaded', undefined], ['loaded', NaN],
    ['stopped', true], ['stopped', undefined], ['safe', undefined], ['limited', true]]) {
    const { receive, reports } = bench(t, { [name]: () => value })
    assert.equal(receive(question()), false)
    assert.equal(reports[0].status, name === 'stopped' ? 'cancelled' : 'unresolved')
  }
  for (const name of ['loaded', 'safe', 'stopped']) {
    const { receive } = bench(t, { [name]: () => { throw Error('sample failed') } })
    assert.equal(receive(question()), false)
  }
  const { receive } = bench(t)
  // A password no longer refuses the question: it reaches the agent with the password hidden.
  const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
  const hiding = bench(t, { start: () => child })
  assert.equal(hiding.receive(question('password is synthetic-bench-value, give 12.5 mg nocte')), true)
  child.emit('spawn')
  assert.equal(child.stdin.read().toString(), 'password is [password hidden], give 12.5 mg nocte')
  for (const [name, reason] of [['signedIn', 'signed out'], ['limited', 'limited']]) {
    const host = bench(t, { [name]: () => name === 'limited' })
    assert.equal(host.receive(question()), false)
    assert.equal(host.reports[0].reason, reason)
  }
})

test('T17: withhold unsafe output', async t => {
  const { receive, reports } = bench(t, { safe: text => text !== 'bench answer' })
  receive(question())
  await until(() => reports.length === 2)
  assert.equal(reports[1].status, 'unresolved')
  assert.equal(reports[1].text, undefined)
})

test('PC route: local recipe receives just the validated name, text over stdin, tree ends on close', t => {
  const child = Object.assign(new PassThrough(), {
    stdin: new PassThrough(), stdout: new PassThrough(), pid: 42, exitCode: null, signalCode: null,
  })
  let called, ended = 0
  const host = bench(t, {
    start(...args) { called = args; return child },
    terminate(target) { assert.equal(target, child); ended++ },
  })
  const frame = question()
  assert.equal(host.receive({ ...frame, path: 'another' }), false)
  assert.equal(called, undefined)
  assert.equal(host.receive(frame), true)
  assert.deepEqual(called, ['bob'])
  child.emit('spawn')
  assert.equal(child.stdin.read().toString(), frame.text)
  host.close()
  child.stdout.write(JSON.stringify({ tools: [], text: 'late' }))
  child.emit('close', 0)
  assert.equal(ended, 1)
  assert.deepEqual(host.reports, [{ id: frame.id, status: 'started' }])
})

test('PC route: failure details and tool output cannot become an answer', t => {
  for (const [code, value] of [[1, 'private failure'], [0, 'raw output'],
    [0, { tools: ['mail'], text: 'unsafe' }], [0, { tools: [], text: 'unsafe', debug: true }]]) {
    const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const host = bench(t, { start: () => child })
    const frame = question()
    host.receive(frame)
    child.stdout.write(JSON.stringify(value))
    child.emit('close', code)
    assert.deepEqual(host.reports, [{ id: frame.id, status: 'unresolved', reason: 'did not start' }])
  }
})

test('T25: only the fixed availability reason survives exit 75 or 77, never child text', t => {
  for (const [code, reason] of [[75, 'limited'], [77, 'signed out']]) {
    const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const host = bench(t, { start: () => child })
    const frame = question()
    host.receive(frame)
    child.emit('spawn')
    if (code === 77) child.stdin.emit('error', Error('early pipe close'))
    child.stdout.write(JSON.stringify({ tools: [], text: 'private diagnostic' }))
    child.emit('close', code)
    assert.deepEqual(host.reports, [
      { id: frame.id, status: 'started' },
      { id: frame.id, status: 'unresolved', reason },
    ])
  }
})

test('an answer that hit its limit may say when the plan comes back, and nothing else', t => {
  for (const [output, until] of [[{ until: 1800000000000 }, 1800000000000], [{ until: 'soon' }], [{ until: 1800000000000, text: 'x' }]]) {
    const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const host = bench(t, { start: () => child })
    const frame = question()
    host.receive(frame)
    child.emit('spawn')
    child.stdout.write(JSON.stringify(output))
    child.emit('close', 75)
    assert.deepEqual(host.reports.at(-1), { id: frame.id, status: 'unresolved', reason: 'limited', ...(until && { until }) })
  }
})

test('PC route: a stop during the start report prevents stdin delivery', t => {
  let stopped = false
  const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
  const host = bench(t, {
    start: () => child, stopped: () => stopped,
    send({ status }) { if (status === 'started') stopped = true },
  })
  host.receive(question())
  child.emit('spawn')
  assert.equal(child.stdin.read(), null)
})

test('T16: running child ends during local stop, release never replays it', async t => {
  let stopped = false
  const { receive, reports } = bench(t, { stopped: () => stopped })
  const frame = question()
  receive(frame)
  await until(() => reports.length > 0)
  assert.equal(reports[0].status, 'started')
  stopped = true
  const began = performance.now()
  await until(() => reports.length > 1)
  assert.equal(reports[1].status, 'cancelled')
  t.diagnostic('Local stop to cancellation ' + Math.round(performance.now() - began) + ' ms')
  stopped = false
  assert.equal(receive(frame), false)
  await wait(150)
  assert.equal(reports.length, 2)
})

test('T3: capacity, deadline and sleep are fenced, including a jump before the next timer', async t => {
  let now = 0
  const { receive, reports } = bench(t, { now: () => now, timeoutMs: 500, maxRuns: 1 })
  assert.ok(receive(question()))
  assert.equal(receive(question()), false)
  now = 501
  await until(() => reports.some(r => r.reason === 'timeout'))
  assert.ok(receive(question()))
  now += 60000
  assert.equal(receive(question()), false)
  assert.ok(reports.some(r => r.reason === 'sleep'))
  assert.equal(receive(question()), false)
})

test('T3: a failed clock fences the line before another start', t => {
  let failed = false
  const host = bench(t, { now() { if (failed) throw Error('clock unavailable'); return 1 } })
  failed = true
  assert.equal(host.receive(question()), false)
  failed = false
  assert.equal(host.receive(question()), false)
})

class Socket extends EventTarget {
  readyState = 1
  frames = []
  send(data) { this.frames.push(JSON.parse(data)) }
  close() { this.closed = true; this.dispatchEvent(new Event('close')) }
  message(frame) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) })) }
}

test('T16 T21: a close frame fences a line before the TCP close event', async t => {
  const sockets = []
  const line = runLine({ ...config, dial: async () => {
    const socket = new Socket()
    sockets.push(socket)
    return socket
  } })
  t.after(() => line.close())
  await until(() => sockets.length === 1)
  sockets[0].readyState = 2
  sockets[0].message(question())
  await until(() => sockets.length === 2)
  assert.deepEqual(sockets[0].frames, [])
  assert.ok(sockets[0].closed)
  assert.equal(sockets.length, 2)
})

test('a line says who is out of credit when it opens and again later, and a failed reading never closes it', async t => {
  const sockets = []
  let asked = 0
  const line = runLine({ ...config, noticeMs: 20, notice() {
    if (++asked === 2) throw Error('unreadable')
    return asked === 3 ? null : { limits: [{ name: 'codex' }] }
  }, dial: async () => { sockets.push(new Socket()); return sockets.at(-1) } })
  t.after(() => line.close())
  await until(() => sockets[0]?.frames.length >= 2)
  assert.deepEqual(sockets[0].frames[0], { limits: [{ name: 'codex' }] })
  assert.ok(asked >= 4)
  assert.equal(sockets.length, 1)
  line.close()
  const before = asked
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(asked, before)
})

test('T10: late success from a timed-out dial cannot displace a new connection', async t => {
  const pending = Promise.withResolvers()
  const stale = new Socket()
  const fresh = new Socket()
  let tries = 0
  const line = runLine({ ...config, dialTimeoutMs: 100, dial: () => ++tries === 1 ? pending.promise : fresh })
  t.after(() => line.close())
  await until(() => tries >= 2)
  assert.equal(tries, 2)
  pending.resolve(stale)
  await until(() => stale.closed)
  assert.ok(!fresh.closed)
})

test('T3, T10, T12, T21: announce v1, back off on refusal, reconnect and ignore a stale line', async t => {
  const sockets = []
  const versions = []
  const line = runLine({ ...config, dial: async ({ version }) => {
    versions.push(version)
    if (versions.length === 1) throw Error('version refused')
    const socket = new Socket()
    sockets.push(socket)
    return socket
  } })
  t.after(() => line.close())
  await until(() => sockets.length === 1)
  sockets[0].message(question())
  await until(() => sockets[0].frames.length === 1)
  sockets[0].close()
  await until(() => sockets.length === 2)
  sockets[0].message(question())
  sockets[1].message(question())
  await until(() => sockets[1].frames.length === 2)
  assert.deepEqual(versions, [1, 1, 1])
  assert.equal(sockets[0].frames.length, 1)
  assert.equal(sockets[1].frames[1].status, 'answered')
  line.close()
  assert.ok(sockets[1].closed)
})

test('a live child is reported started even if the spawn event is late or missing', t => {
  const child = Object.assign(new PassThrough(), {
    stdin: new PassThrough(), stdout: new PassThrough(), pid: 42, exitCode: null, signalCode: null,
    kill() { this.exitCode = 1; return true },
  })
  const host = bench(t, { start: () => child })
  const frame = question()
  assert.equal(host.receive(frame), true)
  assert.deepEqual(host.reports, [{ id: frame.id, status: 'started' }])
  assert.equal(child.stdin.read().toString(), frame.text)
  child.stdout.write(JSON.stringify({ tools: [], text: 'bench answer' }))
  child.emit('close', 0)
  assert.deepEqual(host.reports.at(-1), { id: frame.id, status: 'answered', text: 'bench answer' })
})

test('an empty model answer is never kept as a success', t => {
  const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
  const host = bench(t, { start: () => child })
  const frame = question()
  host.receive(frame)
  child.emit('spawn')
  child.stdout.write(JSON.stringify({ tools: [], text: '   ' }))
  child.emit('close', 0)
  assert.deepEqual(host.reports, [
    { id: frame.id, status: 'started' },
    { id: frame.id, status: 'unresolved', reason: 'refused by filter' },
  ])
})

test('a run that started and then failed is not reported as never started', t => {
  for (const [code, spawned, reason] of [[1, true, 'host unavailable'], [78, true, 'host unavailable'], [1, false, 'did not start']]) {
    const records = []
    const child = Object.assign(new PassThrough(), { stdin: new PassThrough(), stdout: new PassThrough() })
    const host = bench(t, { start: () => child, onRecord: entry => records.push(entry) })
    host.receive(question())
    if (spawned) child.emit('spawn')
    child.emit('close', code)
    assert.equal(host.reports.at(-1).reason, reason)
    assert.ok(!Object.hasOwn(host.reports.at(-1), 'exit'))
    assert.equal(records[0].exit, code)
  }
})

test('run records hold load, sizes and separate spawn and answer times, never text', async t => {
  const records = []
  const { receive, reports } = bench(t, { onRecord: entry => records.push(entry), load: () => ({ cpu_pct: 42, free_mb: 3000 }) })
  const frame = question()
  receive(frame)
  await until(() => records.length === 1)
  const { elapsed_ms, spawned_ms, answered_ms, ...rest } = records[0]
  assert.deepEqual(rest, { id: frame.id, agent: 'bob', question_chars: frame.text.length, status: 'answered', reason: undefined, exit: undefined,
    answer_chars: 12, cpu_pct: 42, free_mb: 3000 })
  assert.ok(spawned_ms <= answered_ms && answered_ms <= elapsed_ms)
  assert.ok(reports.every(report => !Object.hasOwn(report, 'cpu_pct')))
  const full = bench(t, { onRecord: entry => records.push(entry), loaded: () => true, load: () => ({ cpu_pct: 99, free_mb: 3000 }) })
  full.receive(question())
  assert.deepEqual([records[1].reason, records[1].cpu_pct], ['host full', 99])
})

test('an unreadable stop refuses work and ends the run but keeps the line, and a release needs no redial', async t => {
  const socket = new Socket()
  let dials = 0, readable = false
  const line = runLine({ ...config, stopped() { if (!readable) throw Error('unreadable'); return false },
    dial: async () => { dials++; return socket } })
  t.after(() => line.close())
  await until(() => dials === 1)
  await wait(20)
  socket.message(question())
  assert.deepEqual([socket.frames[0].status, socket.frames[0].reason], ['cancelled', 'stopped'])
  readable = true
  socket.message(question())
  await until(() => socket.frames.at(-1).status === 'started')
  readable = false
  await until(() => socket.frames.at(-1).status === 'cancelled')
  readable = true
  socket.message(question())
  await until(() => socket.frames.at(-1).status === 'answered')
  assert.equal(dials, 1)
  assert.ok(!socket.closed)
})

test('T12: an auth or version refusal ends the line once with its reason', async t => {
  const refused = []
  let dials = 0
  const line = runLine({ ...config, onRefused: reason => refused.push(reason),
    dial: async () => { dials++; throw Object.assign(Error('refused'), { refused: 'version' }) } })
  t.after(() => line.close())
  await until(() => refused.length === 1)
  await wait(1200)
  assert.deepEqual([refused, dials], [['version'], 1])
})

test('T3: a stall drops the line and redials without a restart', async t => {
  let now = 1000
  const sockets = []
  const line = runLine({ ...config, now: () => now, dial: async () => { sockets.push(new Socket()); return sockets.at(-1) } })
  t.after(() => line.close())
  await until(() => sockets.length === 1)
  now -= 500
  await until(() => sockets.length === 2)
  assert.ok(sockets[0].closed)
  await wait(20)
  sockets[1].message(question())
  await until(() => sockets[1].frames.at(-1)?.status === 'answered')
})

test('codex replies are labelled as the Hermes model, other agents are not', async t => {
  const reports = []
  const host = createHost({ ...config, agents: ['codex', 'bob'], send: frame => reports.push(frame) })
  t.after(() => host.close())
  const codex = { agent: 'codex', id: randomUUID(), text: 'Synthetic question' }
  const bob = question()
  assert.equal(host.receive(codex), true)
  assert.equal(host.receive(bob), true)
  await until(() => reports.filter(r => r.status === 'answered').length === 2)
  const answer = id => reports.find(r => r.id === id && r.status === 'answered').text
  assert.equal(answer(codex.id), '[Codex, answered by the Hermes model, text only] bench answer')
  assert.equal(answer(bob.id), 'bench answer')
})
