import { spawn, spawnSync } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { lstatSync } from 'node:fs'
import { cpus, freemem } from 'node:os'
import { win32 as path } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AGENT_IDS, agentStopAliases, wakeRecipe, wakeRefusalReason } from './agents.mjs'
import { clearRuns } from './agy-answer.mjs'

const agents = [...AGENT_IDS]
const reviewedOrigin = 'https://switchboard-test.joshsimpson.workers.dev'
const pcFields = ['USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'USERNAME', 'TEMP', 'TMP',
  'SystemRoot', 'ProgramFiles', 'ProgramData']

export function scrubPcEnv(env) {
  const insecure = env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
  const keep = new Set([...pcFields, 'HARDSTOPS_STRICT', 'ESTOP_EDGE_REQUIRED',
    'HERMES_ESTOP_PATH', 'HERMES_AGENT_PAUSE_DIR'].map(name => name.toUpperCase()))
  for (const name of Object.keys(env)) if (!keep.has(name.toUpperCase())) delete env[name]
  if (insecure) throw Error('invalid TLS configuration')
}

export function takeConnection(env) {
  const { SWITCHBOARD_HOST_TOKEN, SWITCHBOARD_URL } = env
  scrubPcEnv(env)
  return { SWITCHBOARD_HOST_TOKEN, SWITCHBOARD_URL }
}

// A failed WebSocket hides the HTTP status, so read it from the handshake's own response event.
// 'refused' means redialling cannot help. Anything else, including 403 or an unreadable status, is transient.
const refusals = { 401: 'auth', 426: 'version' }

// The native Node 24 WebSocket handshake sets redirect mode to error.
export function createDial(env, Socket = WebSocket) {
  const token = env.SWITCHBOARD_HOST_TOKEN
  const origin = env.SWITCHBOARD_URL
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || typeof token !== 'string' || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) ||
      (origin !== reviewedOrigin && origin !== reviewedOrigin + '/')) {
    throw Error('invalid line configuration')
  }
  const endpoint = 'wss://' + new URL(reviewedOrigin).host + '/line?version=1'
  return ({ version, signal }) => new Promise((resolve, reject) => {
    if (version !== 1 || signal.aborted) return reject(Error('line unavailable'))
    let refused
    function observe({ request, response }) {
      if (String(request?.origin) === reviewedOrigin && request.path === '/line?version=1') refused = refusals[response?.statusCode]
    }
    subscribe('undici:request:headers', observe)
    const socket = new Socket(endpoint, { headers: { Authorization: 'Bearer ' + token } })
    function cleanup() {
      unsubscribe('undici:request:headers', observe)
      signal.removeEventListener('abort', fail)
      socket.removeEventListener('error', fail)
      socket.removeEventListener('close', fail)
    }
    function fail() {
      cleanup()
      reject(Object.assign(Error('line unavailable'), refused ? { refused } : { transient: true }))
      try { socket.close() } catch {}
    }
    signal.addEventListener('abort', fail, { once: true })
    socket.addEventListener('error', fail)
    socket.addEventListener('close', fail)
    socket.addEventListener('open', () => { cleanup(); resolve(socket) }, { once: true })
  })
}

export function createRelayDial(token) {
  return createDial({ SWITCHBOARD_HOST_TOKEN: token, SWITCHBOARD_URL: reviewedOrigin })
}

function logCleanup(message) {
  if (message) process.stderr.write(message)
}

// Delays between checks of a run whose end is unconfirmed. When they run out the fence stays,
// and the next question starts another round.
const recheckMs = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]
const queryMs = 25000

export function createRecipes(source, launch = spawn, kill = spawnSync, reportCleanup = logCleanup,
  reportRecovered = () => {}) {
  const env = {}
  for (const key of pcFields) {
    if (source[key]) env[key] = source[key]
  }
  for (const dir of [env.SystemRoot, env.ProgramFiles, env.USERPROFILE, env.LOCALAPPDATA]) {
    if (!/^[a-z]:\\/i.test(dir) || dir.includes(';')) throw Error('invalid PC configuration')
  }
  const cwd = path.join(env.SystemRoot, 'System32')
  env.WINDIR = env.SystemRoot
  env.ComSpec = path.join(cwd, 'cmd.exe')
  env.PATH = [cwd, env.SystemRoot, path.join(env.ProgramFiles, 'nodejs'), path.join(env.ProgramFiles, 'Git', 'cmd')].join(';')
  const options = { env, cwd, shell: false, windowsHide: true }
  const recipes = new Map([
    ['openclaw', [path.join(env.ProgramFiles, 'nodejs/node.exe'),
      [fileURLToPath(new URL('./openclaw-answer.mjs', import.meta.url))]]],
    ['hermes', [path.join(env.ProgramFiles, 'SwitchboardTrial/standing/hermes/python/python.exe'),
      ['-I', '-B', '-X', 'utf8', fileURLToPath(new URL('./hermes-answer.py', import.meta.url))]]],
    ['grok', [path.join(env.ProgramFiles, 'SwitchboardTrial/standing/hermes/python/python.exe'),
      ['-I', '-B', '-X', 'utf8', fileURLToPath(new URL('./hermes-answer.py', import.meta.url)), 'grok']]],
    ['hermes-cloud', [path.join(env.ProgramFiles, 'nodejs/node.exe'),
      [fileURLToPath(new URL('./hermes-cloud-ssh.mjs', import.meta.url))]]],
    ['antigravity', [path.join(env.ProgramFiles, 'nodejs/node.exe'),
      [fileURLToPath(new URL('./agy-answer.mjs', import.meta.url)),
        path.join(env.ProgramFiles, 'SwitchboardTrial/standing/antigravity/agy.exe'), path.join(env.LOCALAPPDATA, 'antigravity')]]],
    ['claude', [path.join(env.ProgramFiles, 'nodejs/node.exe'),
      [fileURLToPath(new URL('./claude-answer.mjs', import.meta.url)),
        path.join(env.ProgramFiles, 'SwitchboardTrial/standing/claude/claude.exe'), path.join(env.LOCALAPPDATA, 'claude-answers')]]],
  ])
  // The recipe set outlives a socket. A reconnect cannot clear unconfirmed cancellation.
  let cancelling = false
  const fenced = new Map()
  const runs = new WeakMap()
  function track(child) {
    if (!runs.has(child)) runs.set(child, { gone: false, cancelled: false, code: undefined, remote: null })
    return runs.get(child)
  }
  function fence(child, message) {
    if (fenced.has(child)) return
    const entry = { tries: 0, waiting: false }
    fenced.set(child, entry)
    reportCleanup(message)
    recheck(child, entry)
  }
  function recheck(child, entry) {
    if (entry.waiting || entry.tries >= recheckMs.length) return
    entry.waiting = true
    const timer = setTimeout(async () => {
      const ended = await confirmEnded(child).catch(() => false)
      entry.waiting = false
      if (!ended) return recheck(child, entry)
      fenced.delete(child)
      if (!fenced.size) reportRecovered()
    }, recheckMs[entry.tries++])
    timer.unref()
  }
  async function confirmEnded(child) {
    const run = track(child)
    // Windows cannot reuse the pid while Node holds the unexited child's handle.
    if (!run.gone && alive(child)) killPid(child)
    if (!run.gone) return false
    // The blocking taskkill can hold back a queued run id. Let it arrive before reading it.
    await new Promise(resolve => setImmediate(resolve))
    if (run.remote) return queryRemote(run.remote)
    // 78 says a gateway run may be active, so an unknown run can never be confirmed.
    return run.code !== 78
  }
  // Ask the gateway about the exact run. Only its ids travel, on stdin.
  function queryRemote(remote) {
    return new Promise(resolve => {
      const [file, args] = recipes.get('openclaw')
      const probe = launch(file, [...args, 'confirm'], { ...options, stdio: ['pipe', 'ignore', 'ignore'] })
      const timer = setTimeout(() => { probe.kill(); resolve(false) }, queryMs)
      timer.unref()
      function settle(code) { clearTimeout(timer); resolve(code === 0) }
      probe.once('error', () => settle(1))
      probe.once('exit', settle)
      probe.stdin.on('error', () => {})
      probe.stdin.end(JSON.stringify(remote))
      probe.unref?.()
    })
  }
  function alive(child) { return child.exitCode === null && child.signalCode === null }
  // Only 0 confirms the tree was ended. 128 finds no such process, but a descendant may survive it,
  // so 'close' has to clear that run.
  function killPid(child) {
    try {
      const { status } = kill(path.join(cwd, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { ...options, stdio: 'ignore', timeout: 1500 })
      if (status === 0) track(child).gone = true
      return status === 0
    } catch { return false }
  }
  function killTree(child) {
    if (killPid(child)) return
    try { child.kill('SIGKILL') } catch {}
    fence(child, 'Tree cleanup unconfirmed. PC launches disabled.\n')
  }
  return {
    start(agent) {
      if (cancelling || fenced.size) {
        for (const [child, entry] of fenced) {
          if (entry.waiting || entry.tries < recheckMs.length) continue
          entry.tries = 0
          recheck(child, entry)
        }
        throw Error('cleanup unconfirmed')
      }
      const refusal = wakeRefusalReason(agent)
      if (refusal) throw Error(refusal)
      const kind = wakeRecipe(agent)
      const recipe = kind && recipes.get(kind)
      if (!recipe) throw Error('unknown agent')
      const stdio = ['pipe', 'pipe', 'ignore']
      if (kind === 'openclaw') stdio.push('ipc')
      const child = launch(...recipe, { ...options, detached: true, stdio })
      const run = track(child)
      // 'close' also waits for every process that inherited stdout.
      child.once('close', () => { run.gone = true })
      // An answer that was cut off can't clear up after itself.
      if (kind === 'antigravity' || kind === 'claude') child.once('close', () => { try { clearRuns(recipe[1].at(-1), `${child.pid}-`) } catch {} })
      if (kind === 'openclaw') {
        child.on('message', message => {
          if (message === 'cancelled') { run.cancelled = true; run.remote = null }
          else if (message && Object.hasOwn(message, 'run')) run.remote = message.run
        })
        child.once('exit', code => {
          run.code = code
          // Exit 0 follows the gateway's final reply for this run.
          if (code === 0) run.remote = null
          // A lost gateway connection may leave the remote run active.
          if (code === 78 || (code === null && !run.cancelled)) fence(child)
        })
      }
      return child
    },
    terminate(child, agent) {
      if (wakeRecipe(agent) !== 'openclaw') return killTree(child)
      cancelling = true
      let confirmed = false
      function ack(message) { if (message === 'cancelled') confirmed = true }
      function settle() {
        clearTimeout(timer)
        child.off('message', ack)
        child.off('close', settle)
        if (!confirmed) fence(child, 'Cancellation unconfirmed. PC launches disabled.\n')
        if (child.exitCode === null && child.signalCode === null) killTree(child)
        cancelling = false
      }
      const timer = setTimeout(settle, 1500)
      child.on('message', ack)
      child.once('close', settle)
      try { child.send('cancel', () => {}) } catch {} // Disconnected wrappers also attempt the targeted abort.
    },
  }
}

function readLoad() {
  const cores = cpus()
  let total = 0, idle = 0
  for (const { times } of cores) {
    total += times.user + times.nice + times.sys + times.idle + times.irq
    idle += times.idle
  }
  return { total, idle, cores: cores.length, free: freemem() }
}

// The one CPU threshold. An answering run is a single short model call.
export const CPU_LIMIT = 0.95
const FREE_FLOOR = 2 ** 30
const FREE_RESUME = 1.5 * 2 ** 30

function busyShare(from, to) {
  const elapsed = to?.total - from?.total
  const idle = to?.idle - from?.idle
  return Number.isFinite(elapsed) && elapsed > 0 && idle >= 0 && idle <= elapsed ? 1 - idle / elapsed : null
}

function loadRecord(busy, free) {
  return { cpu_pct: Math.round(busy * 100), free_mb: Math.floor(free / 2 ** 20) }
}

// One reading for a slot record. An unreadable load is recorded as absent, never guessed.
export async function sampleLoad(read = readLoad, pause = () => delay(500)) {
  try {
    const from = read()
    await pause()
    const to = read()
    const busy = busyShare(from, to)
    return busy === null || !Number.isFinite(to.free) ? null : loadRecord(busy, to.free)
  } catch { return null }
}

// Block immediately on a bad or hot sample. Two cool intervals restore capacity.
export function createPressure(clock = Date.now) {
  let last, at, latest = null, cool = 0, blocked = true
  function fresh(t) { return Number.isFinite(t) && t >= at && t - at <= 3000 }
  function sample(next) {
    const now = clock()
    const old = last
    const stale = !fresh(now)
    at = now
    last = next
    const busy = busyShare(old, next)
    if (stale || !Number.isSafeInteger(next?.cores) || next.cores < 1 || next.cores !== old?.cores || !Number.isFinite(next.free) ||
        busy === null) {
      blocked = true
      latest = null
      cool = 0
      return
    }
    latest = loadRecord(busy, next.free)
    if (busy >= CPU_LIMIT || next.free < FREE_FLOOR) blocked = true
    cool = busy < CPU_LIMIT && next.free >= FREE_RESUME ? cool + 1 : 0
    if (cool >= 2) blocked = false
  }
  return { sample, loaded: () => blocked || !fresh(clock()), load: () => fresh(clock()) ? latest : null }
}

export function localStop(estopStatus, checkAgentPause) {
  return agent => {
    try {
      return !agents.includes(agent) || estopStatus({ isUnattended: true, actionClass: 'send' }).blocked !== false ||
        agentStopAliases(agent).some(agentId => checkAgentPause({ agentId }).blocked !== false)
    } catch { return true }
  }
}

// The one stop check for the desktop host and the senders. Missing markers mean clear only
// inside existing, readable state folders. A missing folder, the pause folder included, means stopped.
export function guardedStop(env, estopStatus, checkAgentPause, stat = lstatSync) {
  const { HERMES_ESTOP_PATH: estopPath, HERMES_AGENT_PAUSE_DIR: pauseDir } = env
  for (const value of [estopPath, pauseDir]) {
    if (typeof value !== 'string' || !/^[A-Za-z]:\\/.test(value) || /[:"<>|?*\x00-\x1f]/.test(value.slice(3)) ||
        path.normalize(value) !== value || value.endsWith('\\')) throw Error('Invalid stop path')
  }
  const stopped = localStop(
    options => estopStatus({ ...options, estopPath }),
    options => checkAgentPause({ ...options, pauseDir }),
  )
  return agent => {
    try {
      if (!stat(path.dirname(estopPath)).isDirectory() || !stat(pauseDir).isDirectory()) return true
      return stopped(agent)
    } catch { return true }
  }
}

// The desktop may rely on the guards' own default locations. Senders must be given explicit paths.
export function desktopStop(env, ...checks) {
  const hermes = path.join(String(env.LOCALAPPDATA), 'hermes')
  return guardedStop({
    HERMES_ESTOP_PATH: env.HERMES_ESTOP_PATH || path.join(hermes, 'ESTOP'),
    HERMES_AGENT_PAUSE_DIR: env.HERMES_AGENT_PAUSE_DIR || path.join(hermes, 'agent-pauses'),
  }, ...checks)
}

export async function startPcLine(open, {
  rules = pathToFileURL(path.join(process.env.USERPROFILE, 'ai-rules') + '\\'),
  dialTimeoutMs, onRefused = () => {}, onRecord, reportCleanup, reportRecovered,
} = {}) {
  const { runLine } = await import('./host.mjs')
  const recipes = createRecipes(process.env, undefined, undefined, reportCleanup, reportRecovered)
  for (const name of ['antigravity', 'claude-answers']) try { clearRuns(path.join(process.env.LOCALAPPDATA, name)) } catch {} // From a host that was cut off.
  const { estopStatus } = await import(new URL('protect-ward-flow.mjs', rules))
  const { checkAgentPause } = await import(new URL('hardstops.mjs', rules))
  // A stop refuses and ends runs, but keeps the line so that a release needs no restart.
  const stopped = desktopStop(process.env, estopStatus, checkAgentPause)
  const pressure = createPressure()
  function sample() {
    try { pressure.sample(readLoad()) } catch { pressure.sample(null) }
  }
  sample()
  const timer = setInterval(sample, 1000)
  // host.mjs always applies the shared filter on both sides of the child.
  const line = runLine({
    ...recipes, dial: open, dialTimeoutMs, agents, stopped, loaded: pressure.loaded, load: pressure.load, onRecord,
    safe: text => text.isWellFormed(), maxRuns: 1,
    onRefused(reason) { clearInterval(timer); onRefused(reason) },
  })
  return { close() { clearInterval(timer); line.close() } }
}

async function main() {
  const open = createDial(takeConnection(process.env))
  if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '24') throw Error('unsupported runtime')
  const line = await startPcLine(open, {
    onRefused(reason) {
      process.stderr.write(`PC line refused: ${reason}.\n`)
      process.exitCode = 80
    },
  })
  const shutdown = () => line.close()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (import.meta.main) main().catch(() => {
  process.stderr.write('PC line could not start.\n')
  process.exitCode = 1
})
