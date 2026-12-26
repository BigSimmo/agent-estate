// Signs this service in to Antigravity once, with the unmodified program's own sign-in. Run by the service script's
// AntigravitySignIn. The login goes into one file beside the locked program, never the Windows credential store, so the
// owner's own Antigravity login is neither read nor changed. A finished sign-in replaces an earlier one, which is never read.
import { spawn } from 'node:child_process'
import { mkdtempSync, renameSync, rmSync, statSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const LIMIT_MS = 15 * 60_000

// This runs as administrator, so everything it writes goes beside the locked program, where the service's own account
// can't put anything in its way.
export async function signInAgy(file, program, { show = console.log, input = process.stdin, source = process.env, launch = spawn, limitMs = LIMIT_MS } = {}) {
  const home = mkdtempSync(path.join(path.dirname(file), 'sign-in-'))
  // In a real window this turns the window's own echo off, and what readline would show goes nowhere.
  const typed = createInterface({ input, output: new Writable({ write: (chunk, encoding, done) => done() }), terminal: Boolean(input.isTTY) })
  try {
    const env = {
      HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), TEMP: home, TMP: home,
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1',
    }
    for (const name of ['SystemRoot', 'WINDIR', 'ProgramData', 'ProgramFiles']) if (source[name]) env[name] = source[name]
    if (source.SystemRoot) env.PATH = path.join(source.SystemRoot, 'System32')
    await new Promise((resolve, reject) => {
      const child = launch(program, ['login', '--no-browser'], { cwd: home, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
      let output = '', stage = 'link', plans = 0, failed
      const end = why => { failed ??= new Error(why); child.kill('SIGKILL') }
      const timer = setTimeout(() => end('Timed out after 15 minutes'), limitMs)
      const waiting = []
      let ended = false
      // Only these two answers are passed on. Neither is ever shown again.
      const take = () => {
        while (waiting.length && (stage === 'code' || stage === 'choice')) {
          const answer = waiting.shift().trim()
          if (stage === 'code' && /^[\x21-\x7e]{10,4000}$/.test(answer)) stage = 'plan'
          else if (stage === 'choice' && /^\d{1,2}$/.test(answer) && Number(answer) >= 1 && Number(answer) <= plans) stage = 'end'
          else { show('That was not it. Please try again:'); continue }
          child.stdin.write(`${answer}\n`)
        }
        if (ended && (stage === 'code' || stage === 'choice')) end('Nothing was entered')
      }
      typed.on('line', line => { waiting.push(line); take() }).on('close', () => { ended = true; take() }).on('SIGINT', () => end('Cancelled'))
      child.stdin.on('error', () => {})
      child.stdout.setEncoding('utf8').on('data', part => {
        output = (output + part).slice(-50_000)
        if (stage === 'link') {
          const link = output.match(/^\s*(https:\/\/accounts\.google\.com\/\S+)\s/m)?.[1]
          if (!link || !/paste the authorization code/i.test(output)) return
          stage = 'code'
          show(`Open this link and sign in: ${link}`)
          show('Then paste the code that Google shows into this window and press Enter. It stays hidden:')
          take()
        } else if (stage === 'plan') {
          plans = Number(output.match(/Enter plan number \(1-(\d{1,2}),/)?.[1] ?? 0)
          if (!plans) return
          if (plans === 1) { stage = 'end'; return child.stdin.write('1\n') }
          stage = 'choice'
          for (const [line] of output.matchAll(/^ {2}\d{1,2}\. [^\r\n]{1,120}/gm)) show(line)
          show("Type the number of the personal plan and press Enter:")
          take()
        }
      })
      child.once('error', () => { clearTimeout(timer); reject(new Error('Antigravity did not start')) })
      child.once('close', code => {
        clearTimeout(timer)
        if (failed) reject(failed)
        else if (code !== 0) reject(new Error(stage === 'link' ? 'No sign-in link' : 'Refused, or the code was wrong'))
        else resolve()
      })
    })
    const made = path.join(home, '.gemini/antigravity-cli', path.basename(file))
    if (statSync(made).size < 20) throw new Error('No login')
    renameSync(made, file) // Moved whole, so there is never a second copy.
  } finally {
    typed.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, program, ...rest] = process.argv.slice(2)
    if (!program || rest.length) throw new Error('Unexpected arguments')
    await signInAgy(file, program)
  } catch (error) {
    process.stderr.write(`Not signed in: ${error?.code ?? error?.message ?? 'unknown'}\n`)
    process.exitCode = 1
  }
  process.stdin.destroy()
}
