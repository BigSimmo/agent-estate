import { spawn, spawnSync } from 'node:child_process'
import { cpus, freemem } from 'node:os'
import { win32 as path } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const agents = ['openclaw-cloud', 'hermes-local']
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
    const socket = new Socket(endpoint, { headers: { Authorization: 'Bearer ' + token } })
    function cleanup() {
      signal.removeEventListener('abort', fail)
      socket.removeEventListener('error', fail)
      socket.removeEventListener('close', fail)
    }
    function fail() {
      cleanup()
      reject(Error('line unavailable'))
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

export function createRecipes(source, launch = spawn, kill = spawnSync, reportCleanup = logCleanup) {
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
    ['openclaw-cloud', [path.join(env.USERPROFILE, 'Tools/OpenClaw/BrowserNode/runtime/node.exe'),
      [fileURLToPath(new URL('./openclaw-answer.mjs', import.meta.url))]]],
    ['hermes-local', [path.join(env.LOCALAPPDATA, 'hermes/hermes-agent/venv/Scripts/python.exe'),
      ['-I', '-B', '-X', 'utf8', fileURLToPath(new URL('./hermes-answer.py', import.meta.url))]]],
  ])
  // The recipe set outlives a socket. A reconnect cannot clear unconfirmed cancellation.
  let cleanupFailed = false, cancelling = false
  function fence(message) {
    cleanupFailed = true
    reportCleanup(message)
  }
  function killTree(child) {
    try {
      const result = kill(path.join(cwd, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { ...options, stdio: 'ignore', timeout: 1500 })
      if (result.status === 0) return
    } catch {}
    try { child.kill('SIGKILL') } catch {}
    fence('Tree cleanup unconfirmed. PC launches disabled.\n')
  }
  return {
    start(agent) {
      if (cleanupFailed || cancelling) throw Error('cleanup unconfirmed')
      const recipe = recipes.get(agent)
      if (!recipe) throw Error('unknown agent')
      const stdio = ['pipe', 'pipe', 'ignore']
      if (agent === 'openclaw-cloud') stdio.push('ipc')
      const child = launch(...recipe, { ...options, detached: true, stdio })
      if (agent === 'openclaw-cloud') child.once('exit', code => {
        // A lost gateway connection may leave the remote run active.
        if (code === 78 || code === null) fence()
      })
      return child
    },
    terminate(child, agent) {
      if (agent !== 'openclaw-cloud') return killTree(child)
      cancelling = true
      let confirmed = false
      function ack(message) { if (message === 'cancelled') confirmed = true }
      function settle() {
        clearTimeout(timer)
        child.off('message', ack)
        child.off('close', settle)
        if (!confirmed) fence('Cancellation unconfirmed. PC launches disabled.\n')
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

// Block immediately on a bad or hot sample. Two cool intervals restore capacity.
export function createPressure(clock = Date.now) {
  let last, at, cool = 0, blocked = true
  function fresh(t) { return Number.isFinite(t) && t >= at && t - at <= 3000 }
  function sample(next) {
    const now = clock()
    const old = last
    const stale = !fresh(now)
    at = now
    last = next
    const elapsed = next?.total - old?.total
    const idle = next?.idle - old?.idle
    if (stale || !Number.isSafeInteger(next?.cores) || next.cores < 1 || next.cores !== old?.cores || !Number.isFinite(next.free) ||
        !Number.isFinite(elapsed) || !(elapsed > 0 && idle >= 0 && idle <= elapsed)) {
      blocked = true
      cool = 0
      return
    }
    const busy = 1 - idle / elapsed
    if (busy >= 0.95 || next.free < 2 ** 30) blocked = true
    cool = busy < 0.85 && next.free >= 1.5 * 2 ** 30 ? cool + 1 : 0
    if (cool >= 2) blocked = false
  }
  return { sample, loaded: () => blocked || !fresh(clock()) }
}

export function localStop(estopStatus, checkAgentPause) {
  return agent => {
    try {
      return !agents.includes(agent) || estopStatus({ isUnattended: true, actionClass: 'send' }).blocked !== false ||
        [agent, agent.split('-')[0]].some(agentId => checkAgentPause({ agentId }).blocked !== false)
    } catch { return true }
  }
}

export async function startPcLine(open, {
  rules = pathToFileURL(path.join(process.env.USERPROFILE, 'ai-rules') + '\\'),
  onDisconnect, reportCleanup,
} = {}) {
  const { runLine } = await import('./host.mjs')
  const recipes = createRecipes(process.env, undefined, undefined, reportCleanup)
  const { estopStatus } = await import(new URL('protect-ward-flow.mjs', rules))
  const { checkAgentPause } = await import(new URL('hardstops.mjs', rules))
  const stopped = localStop(estopStatus, checkAgentPause)
  function dial(options) {
    if (onDisconnect) options.signal.addEventListener('abort', onDisconnect, { once: true })
    if (agents.every(stopped)) throw Error('stopped')
    return open(options)
  }
  const pressure = createPressure()
  function sample() {
    try { pressure.sample(readLoad()) } catch { pressure.sample(null) }
  }
  sample()
  const timer = setInterval(sample, 1000)
  // host.mjs always applies the shared filter on both sides of the child.
  const line = runLine({ ...recipes, dial, agents, stopped, loaded: pressure.loaded, safe: text => text.isWellFormed(), maxRuns: 1 })
  return { close() { clearInterval(timer); line.close() } }
}

async function main() {
  const open = createDial(takeConnection(process.env))
  if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '24') throw Error('unsupported runtime')
  const line = await startPcLine(open)
  const shutdown = () => line.close()
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (import.meta.main) main().catch(() => {
  process.stderr.write('PC line could not start.\n')
  process.exitCode = 1
})
