import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { REMOTE_COMMAND, SSH_ARGS, ask, frame } from './hermes-cloud-ssh.mjs'

const python = process.platform === 'win32' ? 'python' : 'python3'
const bootstrap = /-c '([^']+)'$/.exec(REMOTE_COMMAND)[1]

function fakeSsh(code) {
  const calls = []
  const spawn = (...args) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough() })
    let sent = ''
    child.stdin.setEncoding('utf8').on('data', chunk => { sent += chunk })
    child.stdin.on('end', () => { calls.push([...args, sent]); child.emit('close', code) })
    return child
  }
  return { calls, spawn }
}

test('the question travels only on stdin, to one fixed host and command', async () => {
  const { calls, spawn } = fakeSsh(0)
  const env = { SystemRoot: 'C:\\Windows' }
  assert.equal(await ask('synthetic "question" $(id)', env, spawn), 0)
  const [file, args, options, sent] = calls[0]
  assert.equal(file, 'C:\\Windows\\System32\\OpenSSH\\ssh.exe')
  assert.deepEqual(args, SSH_ARGS)
  assert.ok(!args.join(' ').includes('synthetic'))
  assert.equal(args.at(-2), 'hermes-cloud')
  for (const option of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ClearAllForwardings=yes']) assert.ok(args.includes(option))
  assert.equal(options.shell, false)
  assert.deepEqual(options.stdio, ['pipe', 'inherit', 'ignore'])
  assert.equal(JSON.parse(sent).prompt, 'synthetic "question" $(id)')
})

test('a limit passes through and every other failure is 1', async () => {
  for (const [code, expected] of [[75, 75], [255, 1], [124, 1], [137, 1], [1, 1], [null, 1]]) {
    assert.equal(await ask('synthetic', { SystemRoot: 'C:\\Windows' }, fakeSsh(code).spawn), expected)
  }
  for (const bad of ['', '  ', 'x'.repeat(16_385), null]) assert.throws(() => frame(bad))
})

test('the remote command is bounded, isolated and safe inside single quotes', () => {
  assert.ok(REMOTE_COMMAND.startsWith('HERMES_HOME=/opt/data exec timeout -k 5 60 /opt/hermes/.venv/bin/python -I -B -X utf8 -c '))
  assert.equal(REMOTE_COMMAND.split("'").length, 3)
})

test('the real remote Python runs the reviewed files in memory and answers or refuses', () => {
  // A stand-in answer function replaces the model call. Everything else is the shipped code.
  const payload = JSON.parse(frame('two plus two'))
  const run = input => spawnSync(python, ['-I', '-B', '-X', 'utf8', '-c', bootstrap], { input: JSON.stringify(input), encoding: 'utf8' })
  // No Hermes install here, so the shipped code must refuse without output.
  const refused = run(payload)
  assert.equal(refused.status, 1)
  assert.equal(refused.stdout, '')
  payload.cloud += '\nmain.__defaults__ = (lambda prompt: "answer to " + prompt,)\n'
  const answered = run(payload)
  assert.equal(answered.status, 0, answered.stderr)
  assert.deepEqual(JSON.parse(answered.stdout), { text: 'answer to two plus two', tools: [] })
})
