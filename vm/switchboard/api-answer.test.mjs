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

const gemini = { candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: 'Synthetic answer.' }] } }] }
const xai = { choices: [{ message: { role: 'assistant', content: 'Synthetic answer.' } }] }

test('no key file means signed out, and no call is made or reserved', async t => {
  const { ledgerDir } = await bench(t)
  const { calls, fetchImpl } = reply(200, gemini)
  await assert.rejects(answer({ provider: 'gemini', keyFile: join(ledgerDir, 'missing.key'), ledgerDir, text: 'Synthetic question', fetchImpl }),
    e => e instanceof Exit && e.code === 77)
  assert.equal(calls.length, 0)
})

test('gemini: request offers no tools, caps output, and returns text only', async t => {
  const b = await bench(t)
  const { calls, fetchImpl } = reply(200, gemini)
  assert.deepEqual(await answer({ provider: 'gemini', ...b, text: 'Synthetic question', fetchImpl }), { text: 'Synthetic answer.', tools: [] })
  const [{ url, init, body }] = calls
  assert.match(url, /generativelanguage\.googleapis\.com\/v1beta\/models\/gemini-3\.8-flash:generateContent$/)
  assert.equal(init.headers['x-goog-api-key'], KEY)
  assert.equal(body.tools, undefined)
  assert.equal(body.toolConfig, undefined)
  assert.equal(body.generationConfig.maxOutputTokens, 1000)
})

test('xai: request offers no tools, caps output, and refuses a tool call in the reply', async t => {
  const b = await bench(t)
  const ok = reply(200, xai)
  assert.equal((await answer({ provider: 'xai', ...b, text: 'Synthetic question', fetchImpl: ok.fetchImpl })).text, 'Synthetic answer.')
  const { url, init, body } = ok.calls[0]
  assert.equal(url, 'https://api.x.ai/v1/chat/completions')
  assert.equal(init.headers.authorization, `Bearer ${KEY}`)
  assert.equal(body.tools, undefined)
  assert.equal(body.max_tokens, 1000)
  const bad = reply(200, { choices: [{ message: { content: '', tool_calls: [{ id: 'x' }] } }] })
  await assert.rejects(answer({ provider: 'xai', ...b, text: 'Synthetic question', fetchImpl: bad.fetchImpl }), e => e.code === 1)
})

test('anthropic: request offers no tools, low effort, caps output, skips thinking and refuses a tool use block', async t => {
  const b = await bench(t)
  const ok = reply(200, { type: 'message', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Synthetic answer.' }] })
  assert.deepEqual(await answer({ provider: 'anthropic', ...b, text: 'Synthetic question', fetchImpl: ok.fetchImpl }), { text: 'Synthetic answer.', tools: [] })
  const { url, init, body } = ok.calls[0]
  assert.equal(url, 'https://api.anthropic.com/v1/messages')
  assert.equal(init.headers['x-api-key'], KEY)
  assert.equal(init.headers['anthropic-version'], '2023-06-01')
  assert.equal(init.redirect, 'error')
  assert.equal(body.model, 'claude-sonnet-5-6')
  assert.equal(body.tools, undefined)
  assert.equal(body.thinking, undefined)
  assert.deepEqual(body.output_config, { effort: 'low' })
  assert.equal(body.max_tokens, 1000)
  for (const bad of [
    { type: 'message', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'x', name: 'x', input: {} }] },
    { type: 'message', stop_reason: 'end_turn', content: [{ type: 'text', text: 'a' }, { type: 'tool_use', id: 'x' }] },
    { type: 'message', stop_reason: 'end_turn', content: [] },
    { type: 'message', stop_reason: 'refusal', content: [{ type: 'text', text: 'no' }] },
    { type: 'message', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }] },
    { type: 'error', error: { type: 'x' } },
  ]) {
    await assert.rejects(answer({ provider: 'anthropic', ...b, text: 'Synthetic question', fetchImpl: reply(200, bad).fetchImpl }), e => e.code === 1)
  }
  assert.equal(PROVIDERS.anthropic.monthlyCalls, 540)
})

test('gemini: a function call part is refused', async t => {
  const b = await bench(t)
  const { fetchImpl } = reply(200, { candidates: [{ content: { parts: [{ functionCall: { name: 'x' } }] } }] })
  await assert.rejects(answer({ provider: 'gemini', ...b, text: 'Synthetic question', fetchImpl }), e => e.code === 1)
})

test('provider 429 is limited, 401 is signed out, oversized input is refused before any call', async t => {
  const b = await bench(t)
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

test('xai: any non-empty tool_calls value is refused', async t => {
  const b = await bench(t)
  for (const tool_calls of [{ id: 'x' }, 'x', [{}]]) {
    const { fetchImpl } = reply(200, { choices: [{ message: { content: 'hi', tool_calls } }] })
    await assert.rejects(answer({ provider: 'xai', ...b, text: 'Synthetic question', fetchImpl }), e => e.code === 1)
  }
})
