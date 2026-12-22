import { once } from 'node:events'
import { createRelayDial, scrubPcEnv, startPcLine } from './pc-line.mjs'
import { bridgeDial, runRelay } from './pc-pipe.mjs'

const guardDir = new URL('../../guards/', import.meta.url)
const tokenBytes = 43

export function readRelayToken(input, signal) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      input.off('readable', read)
      input.off('end', invalid)
      signal.removeEventListener('abort', invalid)
    }
    function invalid() {
      cleanup()
      reject(Error('Invalid relay credential frame'))
    }
    function read() {
      // Read only the credential prefix. Any frame bytes stay in the pipe buffer.
      const prefix = input.read(tokenBytes + 1)
      if (prefix === null) return
      const token = prefix.toString('latin1', 0, tokenBytes)
      const valid = prefix[tokenBytes] === 10 && /^[A-Za-z0-9_-]{43}$/.test(token)
      prefix.fill(0)
      if (!valid) return invalid()
      cleanup()
      resolve(token)
    }
    if (signal.aborted || input.readableEnded || input.destroyed) return invalid()
    input.on('readable', read)
    input.once('end', invalid)
    signal.addEventListener('abort', invalid, { once: true })
  })
}

export async function runSession(mode, input, output, {
  makeRelayDial = createRelayDial, startDesktop = startPcLine, onCleanupFailure = () => {},
  onCleanupRecovered = () => {}, onRecord = () => {},
} = {}) {
  const controller = new AbortController()
  const { signal } = controller
  const stop = () => controller.abort()
  let pipeStarted = false
  // Once started, the pipe reports its own errors before the session shuts down.
  const stopAtStartup = () => { if (!pipeStarted) stop() }
  input.once('close', stopAtStartup)
  input.once('error', stopAtStartup)
  output.once('close', stopAtStartup)
  output.once('error', stopAtStartup)
  output.once('finish', stopAtStartup)
  try {
    if (input.destroyed || output.destroyed || output.writableEnded) return
    if (mode === 'relay') {
      const token = await readRelayToken(input, signal)
      if (!signal.aborted) {
        pipeStarted = true
        await runRelay(input, output, makeRelayDial(token), signal)
      }
    } else if (mode === 'desktop') {
      let failed = false
      // Only the end of the pipe ends the session. A lost line is redialled through it.
      const dial = bridgeDial(input, output, () => { failed = true }, stop)
      const line = await startDesktop(options => {
        pipeStarted = true
        return dial(options)
      }, {
        rules: guardDir,
        // Longer than the relay's own handshake limit.
        dialTimeoutMs: 20_000,
        onRecord,
        reportCleanup: () => onCleanupFailure(),
        reportRecovered: () => onCleanupRecovered(),
      })
      try {
        if (!signal.aborted) await once(signal, 'abort')
      } finally {
        line.close()
      }
      if (failed) throw Error('Desktop session failed')
    } else {
      throw Error('Invalid child mode')
    }
  } finally {
    input.destroy()
    if (!output.destroyed && !output.writableEnded) output.end()
  }
}

// Validate the installed relay's ability to reach the disabled trial. Never
// send the credential, open a websocket or start the desktop agent driver.
export async function probeDisabled(input, request = fetch) {
  const signal = AbortSignal.timeout(12000)
  try {
    await readRelayToken(input, signal)
    const response = await request('https://switchboard-test.joshsimpson.workers.dev/line?version=1',
      { signal, redirect: 'error', cache: 'no-store' })
    return response.status === 503 && await response.text() === '{"error":"disabled"}' ? 79 : 1
  } finally {
    input.destroy()
  }
}

if (import.meta.main) {
  try {
    if (process.platform !== 'win32' || process.versions.node.split('.')[0] !== '24' || process.argv.length !== 3) {
      throw Error('Unsupported child runtime')
    }
    scrubPcEnv(process.env)
    if (process.argv[2] === 'probe') process.exitCode = await probeDisabled(process.stdin)
    else {
      process.stderr.on('error', () => {})
      await runSession(process.argv[2], process.stdin, process.stdout, {
        // 78 stands only while an earlier run's end is still unconfirmed.
        onCleanupFailure() { process.exitCode = 78 },
        onCleanupRecovered() { process.exitCode = undefined },
        onRecord(entry) { process.stderr.write(JSON.stringify(entry) + '\n') },
      })
    }
  } catch (error) {
    if (error?.refused) {
      process.stderr.write(`Session refused: ${error.refused}\n`)
      process.exitCode = 80
    }
    process.exitCode ||= 1
  }
}
