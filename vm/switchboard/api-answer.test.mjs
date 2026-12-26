import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Exit, PROVIDERS, answer, reserve } from './api-answer.mjs'

const KEY = 'synthetic-key-0123456789abcdef'

async function bench(t) {
  const dir = await mkdtemp(join(tmpdir(), 'sb-api-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = join(dir, 'k.key')
  await writeFile(keyFile, KEY + '\n')
  return { dir, keyFile, ledgerDir: join(dir, 'spend') }
}

function reply(status, body) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return { status, ok: status >= 200 && status < 300, json: async () => body }
  }
  return { calls, fetchImpl }
}

const from = (provider, message = { content: 'Synthetic answer.' }, extra = {}) => ({ model: PROVIDERS[provider].model, choices: [{ finish_reason: 'stop', message }], ...extra })
const gemini = from('gemini'), xai = from('xai')

test('no key file means signed out, and no call is made or reserved', async t => {
  const { ledgerDir } = await bench(t)
  const { calls, fetchImpl } = reply(200, gemini)
  await assert.rejects(answer({ provider: 'gemini', keyFile: join(ledgerDir, 'missing.key'), ledgerDir, text: 'Synthetic question', fetchImpl }),
    e => e instanceof Exit && e.code === 77)
  assert.equal(calls.length, 0)
})

test('every request forbids storage and training, caps price and output, offers no tools and returns text only', async t => {
  const b = await bench(t)
  for (const [provider, model] of [['gemini', 'google/gemini-3.8-flash'], ['xai', 'x-ai/grok-4.3'], ['anthropic', 'anthropic/claude-sonnet-5.6']]) {
    const { calls, fetchImpl } = reply(200, from(provider))
    assert.deepEqual(await answer({ provider, ...b, text: 'Synthetic question', fetchImpl }), { text: 'Synthetic answer.', tools: [] })
    const [{ url, init, body }] = calls
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions')
    assert.equal(init.headers.authorization, `Bearer ${KEY}`)
    assert.equal(init.redirect, 'error')
    assert.equal(body.model, model)
    assert.deepEqual(body.provider, { zdr: true, data_collection: 'deny', max_price: PROVIDERS[provider].price })
    assert.equal(body.max_tokens, 1000)
    for (const key of ['tools', 'plugins', 'models', 'route']) assert.equal(body[key], undefined)
    assert.deepEqual(body.reasoning, provider === 'anthropic' ? { effort: 'low' } : undefined)
  }
})

test('a reply from another model, a tool call, a refusal or an error is never passed on', async t => {
  const b = await bench(t)
  const ask = body => answer({ provider: 'anthropic', ...b, text: 'Synthetic question', fetchImpl: reply(200, body).fetchImpl })
  const model = PROVIDERS.anthropic.model
  assert.equal((await ask(from('anthropic', undefined, { model: model + '-20261221' }))).text, 'Synthetic answer.')
  for (const bad of [
    from('anthropic', undefined, { model: 'anthropic/claude-haiku-5.5' }), from('anthropic', undefined, { model: model + '-other' }),
    from('anthropic', undefined, { model: undefined }), from('anthropic', undefined, { error: { code: 502 } }),
    from('anthropic', { content: 'hi', tool_calls: [{ id: 'x' }] }), from('anthropic', { content: 'hi', tool_calls: 'x' }),
    from('anthropic', { content: 'hi', function_call: {} }), from('anthropic', { content: null }), from('anthropic', { content: ' ' }),
    from('anthropic', { content: 'no', refusal: 'no' }),
    { model, choices: [{ finish_reason: 'content_filter', message: { content: 'hi' } }] }, { model, choices: [] }, {},
  ]) await assert.rejects(ask(bad), e => e instanceof Exit && e.code === 1, JSON.stringify(bad))
})

test('402 (no credit or key cap) and 429 are limited, 401 is signed out, oversized input is refused before any call', async t => {
  const b = await bench(t)
  await assert.rejects(answer({ provider: 'xai', ...b, text: 'q', fetchImpl: reply(402, {}).fetchImpl }), e => e.code === 75)
  await assert.rejects(answer({ provider: 'xai', ...b, text: 'q', fetchImpl: reply(429, {}).fetchImpl }), e => e.code === 75)
  await assert.rejects(answer({ provider: 'xai', ...b, text: 'q', fetchImpl: reply(401, {}).fetchImpl }), e => e.code === 77)
  const big = reply(200, xai)
  await assert.rejects(answer({ provider: 'xai', ...b, text: 'x'.repeat(4097), fetchImpl: big.fetchImpl }), e => e.code === 1)
  assert.equal(big.calls.length, 0)
})

test('the monthly cap is a hard stop, counted per provider and month, and a damaged ledger fails closed', async t => {
  const { ledgerDir } = await bench(t)
  const now = new Date('2027-01-15T00:00:00Z')
  await writeFile(join(ledgerDir, '..', 'placeholder'), '')
  reserve(ledgerDir, 'gemini', now)
  const file = join(ledgerDir, 'gemini-2027-01.json')
  await writeFile(file, JSON.stringify({ used: PROVIDERS.gemini.monthlyCalls - 1 }))
  assert.equal(reserve(ledgerDir, 'gemini', now), PROVIDERS.gemini.monthlyCalls)
  assert.throws(() => reserve(ledgerDir, 'gemini', now), e => e.code === 75)
  assert.equal(JSON.parse(await readFile(file, 'utf8')).used, PROVIDERS.gemini.monthlyCalls)
  assert.equal(reserve(ledgerDir, 'xai', now), 1)
  assert.equal(reserve(ledgerDir, 'gemini', new Date('2027-02-01T00:00:00Z')), 1)
  await writeFile(file, 'not json')
  assert.throws(() => reserve(ledgerDir, 'gemini', now), e => e.code === 1)
  await writeFile(file + '.lock', '')
  assert.throws(() => reserve(ledgerDir, 'gemini', now), e => e.code === 75)
})
