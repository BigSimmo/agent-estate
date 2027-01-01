// The installed release is an exact list of files, so a file the code needs but the list lacks fails only on the PC.
// Build that exact list in an empty folder and run the installed host from there.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const read = file => readFileSync(path.join(repo, file), 'utf8')
const sha = file => createHash('sha256').update(readFileSync(path.join(repo, file))).digest('hex').toUpperCase()
const rules = 'pc/worker/vendor/sensitive-patterns.json'
const release = read('pc/scripts/switchboard-release.ps1')
const checks = read('pc/scripts/switchboard-checks.ps1')
const required = release.slice(release.indexOf('$required = @('), release.indexOf('$optional'))
const list = text => [...text.matchAll(/'release1\\([^']+)'/g)].map(([, name]) => name.replaceAll('\\', '/'))
const installed = list(required)
// Everyday answering adds its own login files.
const extra = list(release.slice(release.indexOf('$optional = @('), release.indexOf('foreach ('))).filter(name => !name.startsWith('guards/'))
// The three guards come from another repository and are checked by their own fingerprints.
const files = [...installed, ...extra].filter(name => !name.startsWith('guards/'))
// Only the bench uses this default recipe. The trial always passes its own.
const benchOnly = ['vm/switchboard/stub.mjs']

function build(t, names) {
  const root = mkdtempSync(path.join(tmpdir(), 'switchboard-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of names) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    copyFileSync(path.join(repo, name), path.join(root, name))
  }
  return root
}

async function ask(root, text = 'Synthetic question. How many blocks are on the shelf?') {
  const { createHost } = await import(pathToFileURL(path.join(root, 'vm/switchboard/host.mjs')))
  const frames = []
  const host = createHost({
    agents: ['hermes-local'], loaded: () => false, stopped: () => false, safe: () => true,
    start: () => { throw new Error('synthetic: past the filter') }, send: frame => frames.push(frame),
  })
  host.receive({ agent: 'hermes-local', id: randomUUID(), text })
  host.close()
  return frames.map(({ reason }) => reason)
}

test('every file the installed code names is on the install list', () => {
  const missing = []
  for (const name of files.filter(file => file.endsWith('.mjs'))) {
    for (const [, target] of read(name).matchAll(/['"](\.\.?\/[^'"\s]+\.(?:mjs|py|json))['"]/g)) {
      const needed = path.posix.join(path.posix.dirname(name), target)
      if (!files.includes(needed) && !benchOnly.includes(needed)) missing.push(`${name} needs ${needed}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('the installed host lets a harmless question past the filter', async t => {
  assert.deepEqual(await ask(build(t, files)), ['did not start'])
})

// The filter falls back to its built-in rules, so the host keeps working and keeps hiding.
test('without the rules file the installed host still hides a password', async t => {
  const root = build(t, files.filter(name => name !== rules))
  assert.deepEqual(await ask(root), ['did not start'])
  const { lightText } = await import(pathToFileURL(path.join(root, 'pc/worker/vendor/light-filter.mjs')))
  assert.equal(lightText('password: synthetic-bench-value'), 'password: [password hidden]')
})

test('the install list, its sources and the script fingerprints agree', () => {
  const manifest = [...checks.matchAll(/^\s*'release1\\([^']+)'=@\{Source=/gm)].map(([, name]) => name.replaceAll('\\', '/'))
  assert.deepEqual(manifest.filter(name => name !== 'guards/sender-paths.txt').sort(), [...installed].sort())
  assert.ok(checks.includes(`sensitive-patterns.json';Hash='${sha(rules)}'`))
  for (const script of ['switchboard-checks.ps1', 'switchboard-pair-desktop.ps1']) {
    const text = read('pc/scripts/' + script)
    for (const [, name, hash] of text.matchAll(/^\s*'(switchboard-[a-z-]+\.ps1)'='([0-9A-F]{64})'/gm)) {
      assert.equal(sha('pc/scripts/' + name), hash, `${script} pins ${name}`)
    }
  }
})

test('the entry modules load from the installed list alone', t => {
  const root = build(t, files)
  for (const name of files.filter(file => file.endsWith('.mjs'))) assert.ok(existsSync(path.join(root, name)))
  for (const name of ['pc-session', 'pc-send', 'pc-line', 'trial-sender', 'agents']) {
    const url = pathToFileURL(path.join(root, `vm/switchboard/${name}.mjs`)).href
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
  }
})

test('the everyday host pins every installed file and script as committed', () => {
  const service = read('pc/scripts/switchboard-service.ps1')
  const pinned = [...service.matchAll(/^\s*'release1\\([^']+)'='([0-9A-F]{64})'/gm)]
  assert.deepEqual(pinned.map(([, name]) => name.replaceAll('\\', '/')).sort(), [...files].sort())
  for (const [, name, hash] of pinned) assert.equal(sha(name.replaceAll('\\', '/')), hash, name)
  const scripts = [...service.matchAll(/^\s*'(switchboard-[a-z-]+\.ps1)'='([0-9A-F]{64})'/gm)]
  assert.equal(scripts.length, 10)
  for (const [, name, hash] of scripts) assert.equal(sha('pc/scripts/' + name), hash, name)
})
