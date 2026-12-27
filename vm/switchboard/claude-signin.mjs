// Gives this service its own year-long login to the owner's Claude plan, with the unmodified program's own
// "claude setup-token". Run by the service script's ClaudeSignIn. The program shows the login once, in this window, and
// the owner pastes it back. It goes into one file beside the locked program. The owner's own Claude login is neither read nor changed.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { LOGIN_SHAPE } from './claude-answer.mjs'

// This runs as administrator, so everything it writes goes beside the locked program, where the service's own account
// can't put anything in its way.
export async function signInClaude(file, program, { show = console.log, input = process.stdin, screen = process.stdout, source = process.env, launch = spawn, limitMs = 15 * 60_000 } = {}) {
  // The program shows the login, so nothing may record it, and the window can be cleared.
  if (!input.isTTY || !screen.isTTY) throw new Error('This needs a real window')
  const home = mkdtempSync(path.join(path.dirname(file), 'sign-in-'))
  try {
    const work = path.join(home, 'empty')
    mkdirSync(work)
    const env = {
      HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), TEMP: home, TMP: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    }
    for (const name of ['SystemRoot', 'WINDIR', 'ProgramData', 'ProgramFiles']) if (source[name]) env[name] = source[name]
    if (source.SystemRoot) env.PATH = path.join(source.SystemRoot, 'System32')
    await new Promise((resolve, reject) => {
      const child = launch(program, ['setup-token'], { cwd: work, env, shell: false, stdio: 'inherit' })
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Timed out')) }, limitMs)
      child.once('error', () => { clearTimeout(timer); reject(new Error('Claude did not start')) })
      child.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('The sign-in was not finished')) })
    })
    show('Copy the long code above that starts with sk-ant-oat, paste it here and press Enter. What you paste stays hidden:')
    writeFileSync(file, await readLogin(input, show, limitMs), { flag: 'wx' })
  } finally {
    screen.write('\x1b[2J\x1b[3J\x1b[H') // Also after a sign-in that was given up.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

function readLogin(input, show, limitMs) {
  // In a real window this turns the window's own echo off, and what readline would show goes nowhere.
  const typed = createInterface({ input, output: new Writable({ write: (chunk, encoding, done) => done() }), terminal: Boolean(input.isTTY) })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out')), limitMs)
    let parts = ''
    typed.on('line', line => {
      // A narrow window can split a copied code over two lines.
      parts += line.trim()
      if (LOGIN_SHAPE.test(parts)) return resolve(parts)
      if (parts.startsWith('sk-ant-oat') && parts.length < 108) return
      parts = ''
      show('That was not it. Please try again:')
    }).on('close', () => reject(new Error('Nothing was entered'))).on('SIGINT', () => reject(new Error('Cancelled')))
    typed.once('close', () => clearTimeout(timer))
  }).finally(() => typed.close())
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [file, program, ...rest] = process.argv.slice(2)
    if (!program || rest.length) throw new Error('Unexpected arguments')
    await signInClaude(file, program)
  } catch (error) {
    process.stderr.write(`Not signed in: ${error?.code ?? error?.message ?? 'unknown'}\n`)
    process.exitCode = 1
  }
  process.stdin.destroy()
}
