import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { runLine } from './host.mjs'
import { readRelayToken, runSession, probeDisabled } from './pc-session.mjs'

const token = 'a'.repeat(43)
const within = { timeout: 3000 }

test('restricted probe recognizes only the disabled response and sends no credential', within, async () => {
  for (const [status, body, code] of [[503,'{"error":"disabled"}',79],[503,'unavailable',1],[200,'{"error":"disabled"}',1]]) {
    const input = new PassThrough()
    input.end(token + '\n')
    assert.equal(await probeDisabled(input, async (url, options) => {
      assert.equal(url,'https://switchboard-test.joshsimpson.workers.dev/line?version=1')
      assert.deepEqual(Object.keys(options).sort(),['cache','redirect','signal'])
      assert.equal(options.redirect,'error')
      return new Response(body,{status})
    }),code)
  }
})

test('relay token consumes exactly 44 bytes across chunks and leaves the next UTF-8 frame intact', within, async () => {
  const input = new PassThrough()
  const { signal } = new AbortController()
  const pending = readRelayToken(input, signal)
  input.write(token.slice(0, 20))
  await nextTurn()
  const nextFrame = '{"text":"✨"}\n'
  input.write(token.slice(20) + '\n' + nextFrame)
  assert.equal(await pending, token)
  assert.equal(input.read().toString(), nextFrame)
  input.destroy()
})

test('short, non-ASCII, CRLF and wrong-length relay credentials never reach the dial', within, async () => {
  for (const prefix of [
    token.slice(1) + '\n', token + '\r\n', token + 'a\n',
    Buffer.concat([Buffer.from([0xe1]), Buffer.from(token.slice(1) + '\n')]),
  ]) {
    const input = new PassThrough()
    const output = new PassThrough()
    const pending = runSession('relay', input, output, { makeRelayDial() { assert.fail('unexpected dial') } })
    input.end(prefix)
    await assert.rejects(pending, /Invalid relay credential frame/)
    assert.equal(input.destroyed, true)
    assert.equal(output.readableLength, 0)
  }
})

test('a parent pipe error during credential read stops the relay without output', within, async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const pending = runSession('relay', input, output, { makeRelayDial() { assert.fail('unexpected dial') } })
  input.write(token.slice(0, 20))
  output.destroy(Error('synthetic parent pipe error'))
  await assert.rejects(pending, /Invalid relay credential frame/)
  assert.equal(input.destroyed, true)
  assert.equal(output.readableLength, 0)
})

test('relay dial rejection reaches the session without emitting credentials or diagnostics', within, async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const pending = runSession('relay', input, output, {
    makeRelayDial(credential) {
      return async () => { throw Error('synthetic private dial error ' + credential) }
    },
  })
  input.write(token + '\n')
  await assert.rejects(pending, { message: 'Relay session failed' })
  assert.equal(input.destroyed, true)
  assert.equal(output.readableLength, 0)
})

test('relay exchanges only frames, resolves on pipe close and rejects pipe errors', within, async () => {
  for (const [failed, closePipe] of [
    [false, input => input.end()],
    [false, input => input.destroy()],
    [false, (_, output) => output.destroy()],
    [true, input => input.destroy(Error('synthetic parent pipe error'))],
  ]) {
    const input = new PassThrough()
    const output = new PassThrough()
    const sent = []
    let dials = 0, closed = false
    const gateway = Object.assign(new EventTarget(), {
      readyState: 1, bufferedAmount: 0,
      send(data) { sent.push(data) },
      close() { closed = true },
    })
    const pending = runSession('relay', input, output, {
      makeRelayDial(credential) {
        assert.equal(credential, token)
        return async () => { dials++; return gateway }
      },
    })
    const ready = once(output, 'data')
    input.write(token + '\n')
    assert.equal((await ready)[0].toString(), 'READY\n')
    input.write('{"request":"synthetic"}\n')
    await nextTurn()
    assert.deepEqual(sent, ['{"request":"synthetic"}'])
    const response = once(output, 'data')
    gateway.dispatchEvent(new MessageEvent('message', { data: '{"reply":"synthetic"}' }))
    assert.equal((await response)[0].toString(), '{"reply":"synthetic"}\n')
    const outcome = failed ? assert.rejects(pending, { message: 'Relay session failed' }) : pending
    closePipe(input, output)
    await outcome
    assert.equal(dials, 1)
    assert.equal(closed, true)
    assert.equal(input.destroyed, true)
  }
})

test('desktop accepts a coalesced READY and request, then distinguishes EOF from a malformed frame', within, async () => {
  for (const tail of ['', '[]\n']) {
    const input = new PassThrough()
    const output = new PassThrough()
    let closed = false, dials = 0
    const pending = runSession('desktop', input, output, {
      makeRelayDial() { assert.fail('desktop must not dial the gateway') },
      startDesktop(open) {
        const line = runLine({
          dial(options) {
            dials++
            return open(options)
          },
          agents: ['hermes-local'], stopped: () => false,
          loaded: () => true, safe: () => true,
          start() { assert.fail('unexpected launch') },
        })
        return { close() { closed = true; line.close() } }
      },
    })
    const report = once(output, 'data')
    const id = 'ed936413-6448-45c5-92ca-afe61bc68a01'
    input.write('READY\n' + JSON.stringify({ agent: 'hermes-local', text: 'synthetic', id }) + '\n')
    assert.deepEqual(JSON.parse((await report)[0]), { id, status: 'unresolved', reason: 'host full' })
    const outcome = tail ? assert.rejects(pending, { message: 'Desktop session failed' }) : pending
    input.end(tail)
    await outcome
    assert.equal(closed, true)
    assert.equal(dials, 1)
  }
})

test('one session answers again after a lost line, without a restart', { timeout: 8000 }, async t => {
  const up = new PassThrough()
  const down = new PassThrough()
  const gateways = []
  class Gateway extends EventTarget {
    readyState = 1
    bufferedAmount = 0
    sent = []
    send(data) { this.sent.push(JSON.parse(data)) }
    close() { this.readyState = 3 }
    ask(id) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ agent: 'hermes-local', text: 'synthetic', id }) })) }
  }
  const until = async check => { while (!check()) await new Promise(resolve => setTimeout(resolve, 10)) }
  const relay = runSession('relay', up, down, {
    makeRelayDial: () => async () => { gateways.push(new Gateway()); return gateways.at(-1) },
  })
  up.write(token + '\n')
  let settings
  const desktop = runSession('desktop', down, up, {
    startDesktop(open, options) {
      settings = options
      return runLine({ dial: open, dialTimeoutMs: options.dialTimeoutMs, agents: ['hermes-local'],
        stopped: () => false, loaded: () => false, safe: () => true, maxRuns: 1 })
    },
  })
  await until(() => gateways.length === 1)
  await until(() => { gateways[0].ask(randomUUID()); return gateways[0].sent.length })
  gateways[0].dispatchEvent(new Event('close'))
  const before = gateways[0].sent.length
  await until(() => gateways.length === 2)
  const id = randomUUID()
  await new Promise(resolve => setTimeout(resolve, 20))
  gateways[1].ask(id)
  await until(() => gateways[1].sent.length === 2)
  assert.deepEqual(gateways[1].sent, [{ id, status: 'started' }, { id, status: 'answered', text: 'bench answer' }])
  assert.equal(gateways[0].sent.length, before)
  // An unconfirmed cleanup no longer ends the session.
  settings.reportCleanup()
  await nextTurn()
  assert.equal(down.destroyed, false)
  down.end()
  await Promise.allSettled([relay, desktop])
})
