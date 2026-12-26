import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { signIn, signInGrok } from './hermes-signin.mjs'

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

// A made-up Grok sign-in. Each entry in `polls` is the answer to one check.
function grokService(polls, { endpoint = 'https://auth.x.ai/oauth2/token', page = 'https://accounts.x.ai/device' } = {}) {
  const seen = []
  const reply = (status, body) => new Response(JSON.stringify(body), { status })
  return {
    seen,
    async request(url, { body, redirect, method }) {
      assert.equal(redirect, 'error')
      seen.push([url, method, body])
      if (url.endsWith('/openid-configuration')) return reply(200, { token_endpoint: endpoint })
      if (url.endsWith('/device/code')) {
        return reply(200, { device_code: 'device', user_code: 'WXYZ-9876', verification_uri: page, verification_uri_complete: `${page}?user_code=WXYZ-9876`, expires_in: 900, interval: 5 })
      }
      const next = polls.shift()
      if (next instanceof Error) throw next
      return typeof next === 'string' ? reply(400, { error: next }) : reply(200, next)
    },
  }
}

test('one approved Grok sign-in is kept in the form Hermes reads, and is never shown', async t => {
  const root = mkdtempSync(join(tmpdir(), 'grok-signin-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'hermes-grok', 'auth.json')
  const shown = [], waits = []
  const run = (polls, places) => {
    const fake = grokService(polls, places)
    return signInGrok(file, { ...fake, show: line => shown.push(line), pause: async ms => { waits.push(ms) } }).then(() => fake.seen)
  }
  const login = { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' }
  await assert.rejects(run(['access_denied']), /Refused \(400\)/)
  await assert.rejects(run(Array(6).fill(new Error('synthetic'))), /No connection/)
  await assert.rejects(run([{ access_token: 'only' }]), /No login/)
  // A login may only ever go to xAI itself.
  for (const endpoint of ['https://x.ai.example/token', 'http://auth.x.ai/token', 'https://auth.x.ai@example.com/', undefined, 'not an address']) {
    await assert.rejects(run([login], { endpoint: endpoint ?? null }), /No sign-in service/)
  }
  await assert.rejects(run([login], { page: 'https://example.com/device' }), /No sign-in code/)
  assert.equal(existsSync(file), false)

  waits.length = 0
  const seen = await run(['authorization_pending', new Error('synthetic'), 'slow_down', login])
  assert.deepEqual(waits, [5000, 5000, 5000, 10000])
  assert.ok(seen.every(([url]) => url.startsWith('https://auth.x.ai/')))
  const kept = JSON.parse(readFileSync(file, 'utf8')).providers['xai-oauth']
  assert.deepEqual([kept.tokens.access_token, kept.tokens.refresh_token], ['synthetic-access', 'synthetic-refresh'])
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.match(shown.at(-1), /accounts\.x\.ai\/device\?user_code=WXYZ-9876 .* WXYZ-9876/)
  assert.ok(!shown.join().includes('synthetic-'))
  // xAI may have ended this login while it still looks good, or the file may be damaged. Only a finished sign-in replaces it.
  for (const earlier of [readFileSync(file, 'utf8'), '{"refresh_token":"synthetic-damaged']) {
    writeFileSync(file, earlier)
    await assert.rejects(run(['access_denied']), { message: 'Refused (400)' })
    assert.equal(readFileSync(file, 'utf8'), earlier)
    await run([{ ...login, refresh_token: 'synthetic-next' }])
    assert.match(readFileSync(file, 'utf8'), /synthetic-next/)
  }
  assert.ok(!shown.join().includes('synthetic-'))
  assert.deepEqual(readdirSync(join(root, 'hermes-grok')), ['auth.json'])

  let now = 0
  const slow = grokService(Array(500).fill('authorization_pending'))
  await assert.rejects(signInGrok(join(root, 'never', 'auth.json'), { ...slow, show() {}, clock: () => now, pause: async ms => { now += ms } }), /ran out/)
  assert.ok(now >= 15 * 60_000 && now < 16 * 60_000)
})
