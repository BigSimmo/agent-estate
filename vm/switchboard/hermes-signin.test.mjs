import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { signIn } from './hermes-signin.mjs'

// A made-up sign-in service. Each entry in `polls` is the answer to one check.
function service(polls, tokens = { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' }) {
  const seen = []
  const reply = (status, body) => new Response(JSON.stringify(body), { status })
  return {
    seen,
    async request(url, { body, redirect }) {
      assert.equal(redirect, 'error')
      seen.push([url, body])
      if (url.endsWith('/usercode')) return reply(200, { user_code: 'ABCD-1234', device_auth_id: 'device', interval: '5' })
      if (url.endsWith('/deviceauth/token')) {
        const next = polls.shift()
        if (next instanceof Error) throw next
        return reply(next, next === 200 ? { authorization_code: 'approved', code_verifier: 'verifier' } : {})
      }
      return reply(tokens ? 200 : 400, tokens ?? {})
    },
  }
}

test('one approved sign-in is kept in the form Hermes reads, and is never shown', async t => {
  const root = mkdtempSync(join(tmpdir(), 'hermes-signin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'hermes', 'auth.json')
  const shown = [], waits = []
  const run = (polls, tokens) => {
    const fake = service(polls, tokens)
    return signIn(file, { ...fake, show: line => shown.push(line), pause: async ms => { waits.push(ms) } }).then(() => fake.seen)
  }
  // Nothing is kept unless every step succeeds.
  await assert.rejects(run([403, 500]), /Refused \(500\)/)
  await assert.rejects(run(Array(6).fill(new Error('synthetic'))), /No connection/)
  await assert.rejects(run([200], { access_token: 'only' }), /No login/)
  await assert.rejects(run([200], null), /No login \(400\)/)
  assert.equal(existsSync(file), false)

  const seen = await run([403, new Error('synthetic'), 404, 200])
  assert.ok(seen.every(([url]) => url.startsWith('https://auth.openai.com/')))
  assert.match(seen.at(-1)[1], /grant_type=authorization_code&code=approved/)
  const login = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(login.active_provider, 'openai-codex')
  assert.deepEqual(login.providers['openai-codex'].tokens, { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' })
  assert.equal(login.providers['openai-codex'].auth_mode, 'chatgpt')
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.ok(waits.every(ms => ms === 5000))
  assert.match(shown.at(-1), /auth\.openai\.com\/codex\/device .* ABCD-1234/)
  assert.ok(!shown.join().includes('synthetic-'))
  await assert.rejects(run([200]), /Already signed in/)
})

test('it gives up after fifteen minutes', async () => {
  let now = 0
  const fake = service(Array(500).fill(403))
  await assert.rejects(signIn(join(tmpdir(), 'hermes-signin-never', 'auth.json'),
    { ...fake, show() {}, clock: () => now, pause: async ms => { now += ms } }), /Timed out/)
  assert.ok(now >= 15 * 60_000 && now < 16 * 60_000)
})
