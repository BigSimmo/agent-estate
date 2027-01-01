import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { lightText } from '../../pc/worker/vendor/light-filter.mjs'
import { createBackoff } from './pc-pipe.mjs'
import { answerLabel } from './agents.mjs'

const recipe = fileURLToPath(new URL('./stub.mjs', import.meta.url))
const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function startStub() {
  return spawn(process.execPath, [permission, '--disallow-code-generation-from-strings', recipe], {
    shell: false, windowsHide: true, detached: true, env: {}, stdio: ['pipe', 'pipe', 'ignore'],
  })
}

function confirmed(check, value, arg) {
  try { return check(arg) === value } catch { return false }
}

function stopStub(child) {
  // The permission-limited stub cannot create descendants.
  if (process.platform === 'win32') return child.kill('SIGKILL')
  try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
}

// One host per authenticated line. Every predicate is synchronous and host-owned.
export function createHost({
  agents, send, stopped, loaded, safe, limited = () => false, signedIn = () => true,
  start = startStub, terminate = stopStub,
  now = Date.now, maxRuns = 2, timeoutMs = 90000, onDrop = () => {}, connected = () => true,
  load = () => null, onRecord = () => {},
}) {
  if (!Array.isArray(agents) || !agents.length || agents.some(a => typeof a !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(a)) ||
      !Number.isSafeInteger(maxRuns) || maxRuns < 1 || !Number.isSafeInteger(timeoutMs) ||
      timeoutMs < 1 || timeoutMs > 90000 || typeof send !== 'function') throw Error('invalid host configuration')
  const allowed = new Set(agents)
  const active = new Map()
  const seen = new Set()
  let closed = false
  function clock() {
    try { return now() } catch { return NaN }
  }
  let last = clock()
  const timer = setInterval(poll, 100)
  timer.unref()

  function report(frame) {
    if (closed) return
    try { send(frame) } catch { close(); onDrop() }
  }

  // Ids, sizes, times and states only. Never message text.
  function record(entry) {
    try { onRecord({ ...entry, ...load() }) } catch {}
  }

  function close() {
    closed = true
    clearInterval(timer)
    for (const run of active.values()) run.finish('unresolved', 'line down')
  }

  function poll() {
    if (closed) return false
    // The peer's close frame can precede the TCP close event by several seconds.
    if (!confirmed(connected, true)) {
      close()
      onDrop()
      return false
    }
    const time = clock()
    if (!Number.isSafeInteger(time) || !Number.isSafeInteger(last) || time < last || time - last > 5000) {
      for (const run of active.values()) run.finish('unresolved', 'sleep')
      close()
      onDrop()
      return false
    }
    last = time
    for (const run of active.values()) {
      if (!confirmed(stopped, false, run.agent)) run.finish('cancelled', 'stopped')
      else if (time >= run.deadline) run.finish('unresolved', 'timeout')
    }
    return !closed
  }

  // Labelled patient numbers, Medicare numbers and passwords are hidden and the message goes on. Null only for a
  // message that is empty, too long or not plain text.
  function clean(text) {
    if (typeof text !== 'string' || text.length > 4096 || !text.trim() || !confirmed(safe, true, text)) return null
    try { return lightText(text) } catch { return null }
  }

  function receive(frame) {
    if (!poll() || !frame || Object.getPrototypeOf(frame) !== Object.prototype ||
        Object.keys(frame).length !== 3 || !['agent', 'id', 'text'].every(k => Object.hasOwn(frame, k))) return false
    const { agent, id, text } = frame
    if (typeof agent !== 'string' || !allowed.has(agent) || typeof id !== 'string' || !uuid.test(id) || seen.has(id)) return false
    // Bound the replay cache without forgetting any claim on a live line.
    if (seen.size >= 4096) { close(); onDrop(); return false }
    seen.add(id)
    const base = { id, agent, question_chars: typeof text === 'string' ? text.length : 0 }
    function refuse(reason) {
      record({ ...base, status: reason === 'stopped' ? 'cancelled' : 'unresolved', reason })
      report({ id, status: reason === 'stopped' ? 'cancelled' : 'unresolved', reason })
      return false
    }
    const shown = clean(text)
    if (shown === null) return refuse('refused by filter')
    if (!confirmed(signedIn, true, agent)) return refuse('signed out')
    if (!confirmed(limited, false, agent)) return refuse('limited')
    if (active.size >= maxRuns || !confirmed(loaded, false)) return refuse('host full')
    if (!confirmed(stopped, false, agent)) return refuse('stopped')
    let child
    try { child = start(agent) } catch { return refuse('did not start') }
    // The exchange stores 'host unavailable' for a run that started and then failed.
    const failed = exit => finish('unresolved', spawnedAt === undefined ? 'did not start' : 'host unavailable', undefined, exit)
    const began = last
    let output = '', inputFailed = false, spawnedAt
    function finish(status, reason, answer, exit) {
      if (!active.delete(id)) return
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        terminate(child, agent)
      }
      report(status === 'answered' ? { id, status, text: answer } : { id, status, reason, ...(reason === 'limited' && until && { until }) })
      const elapsed = Math.max(0, clock() - began)
      record({
        ...base, status, reason: reason ?? undefined, exit: Number.isInteger(exit) ? exit : undefined, elapsed_ms: Number.isFinite(elapsed) ? elapsed : undefined,
        spawned_ms: spawnedAt, ...(status === 'answered' ? { answered_ms: elapsed, answer_chars: answer.length } : {}),
      })
    }
    active.set(id, { agent, deadline: last + timeoutMs, finish })
    let beganSpawn = false
    let until
    function onSpawn() {
      if (beganSpawn || !active.has(id)) return
      beganSpawn = true
      spawnedAt = Math.max(0, clock() - began)
      if (!poll() || !active.has(id)) return
      // On the wire 'started' means only that the process exists, not that the model replied.
      report({ id, status: 'started' })
      if (poll() && active.has(id)) child.stdin.end(shown)
    }
    function onClose(code) {
      if (!poll() || !active.has(id)) return
      // All that is ever read from an answer that hit its limit is when the plan comes back.
      if (code === 75) try { const said = JSON.parse(output); if (Object.keys(said).length === 1 && Number.isSafeInteger(said.until)) until = said.until } catch {}
      if (code === 75 || code === 77) return finish('unresolved', code === 75 ? 'limited' : 'signed out')
      if (code !== 0 || inputFailed) return failed(code)
      let result
      try { result = JSON.parse(output) } catch { return failed() }
      if (!Array.isArray(result?.tools) || result.tools.length || typeof result.text !== 'string' ||
          Object.keys(result).length !== 2) return failed()
      const answer = clean(result.text)
      if (answer === null) return finish('unresolved', 'refused by filter')
      if (poll()) finish('answered', null, answerLabel(agent) + answer)
    }
    child.once('error', () => failed())
    // An unavailable runtime can exit before consuming stdin. Prefer its explicit exit status.
    child.stdin.on('error', () => { inputFailed = true })
    child.stdout.on('error', () => failed())
    child.once('spawn', onSpawn)
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (!active.has(id)) return
      output += chunk
      if (output.length > 8192) failed()
    })
    child.once('close', onClose)
    // The exchange treats a missing 'started' report as 'did not start'. A live child already
    // has a pid, so do not wait only for the spawn event. A child that ended before these
    // listeners were attached still has to settle, or the claim sits until the start window closes.
    if (Number.isInteger(child.pid) && child.pid > 0) onSpawn()
    if (Number.isInteger(child.exitCode) || typeof child.signalCode === 'string') onClose(child.exitCode)
    return true
  }
  return { receive, close }
}

// dial resolves only once the exchange has accepted the version and the socket is open.
// notice gives an optional frame about this host's agents, sent when the line opens and every noticeMs after that.
export function runLine({ dial, dialTimeoutMs = 5000, onRefused = () => {}, notice = () => null, noticeMs = 300_000, ...options }) {
  if (typeof dial !== 'function' || !Number.isSafeInteger(dialTimeoutMs) ||
      dialTimeoutMs < 1 || dialTimeoutMs > 60000) throw Error('invalid dial configuration')
  let retry, socket, host, controller, ended = false
  const backoff = createBackoff()
  function drop() {
    const old = socket
    socket = null
    controller?.abort()
    host?.close()
    // A piped line can be replaced without ending the pipe that carries it.
    try { if (ended || !old?.drop) old?.close(); else old.drop() } catch {}
    if (!ended && !retry) retry = setTimeout(connect, backoff.delay())
  }
  async function connect() {
    retry = null
    controller = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(drop, dialTimeoutMs)
    signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
    try {
      const ws = await dial({ version: 1, signal })
      clearTimeout(timeout)
      if (signal.aborted) return ws.close()
      socket = ws
      host = createHost({
        ...options, onDrop: drop, connected: () => ws === socket && ws.readyState === 1,
        send: frame => ws.send(JSON.stringify(frame)),
      })
      for (const type of ['error', 'close']) ws.addEventListener(type, () => { if (ws === socket) drop() })
      ws.addEventListener('message', ({ data }) => {
        if (ws !== socket) return
        if (typeof data !== 'string' || data.length > 32768) return drop()
        try { host.receive(JSON.parse(data)) } catch { drop() }
      })
      backoff.up()
      const tell = () => {
        if (ws !== socket) return
        try { const frame = notice(); if (frame) ws.send(JSON.stringify(frame)) } catch {}
      }
      const telling = setInterval(tell, noticeMs)
      signal.addEventListener('abort', () => clearInterval(telling), { once: true })
      tell()
    } catch (error) {
      if (signal.aborted) return
      if (error?.refused) ended = true
      drop()
      if (error?.refused) onRefused(error.refused)
    }
  }
  connect()
  return { close() { ended = true; clearTimeout(retry); drop() } }
}
