// Test only: a made-up Google and Anthropic for the real Antigravity and Claude programs, on a throwaway machine whose hosts file points here.
// It holds no real login. Each request is logged without its tokens.
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:https'

const [pfx, passphrase, log, port = '443'] = process.argv.slice(2)
const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const identity = `${part({ alg: 'none' })}.${part({ iss: 'https://accounts.google.com', email: 'made.up@example.com', sub: '1', aud: 'x', iat: 1, exp: 4e9 })}.x`
const tier = { id: 'made-up-tier', name: 'Made up plan', isDefault: true }
const model = 'gemini-4-neon-medium'
const replies = [
  [/^\/token$/, { access_token: 'made-up-access', refresh_token: 'made-up-refresh', expires_in: 3599, token_type: 'Bearer', id_token: identity }],
  [/userinfo/, { id: '1', email: 'made.up@example.com', verified_email: true, name: 'Made Up' }],
  [/loadCodeAssist/, { currentTier: tier, allowedTiers: [tier], paidTier: tier, cloudaicompanionProject: 'made-up-project' }],
  [/fetchAvailableModels/, {
    models: { [model]: { displayName: 'Gemini 4 Neon (Medium)', supportsThinking: true, recommended: true, model: 'MODEL_PLACEHOLDER_M1', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', modelProvider: 'MODEL_PROVIDER_GOOGLE', maxTokens: 1e6, maxOutputTokens: 65536, quotaInfo: { remainingFraction: 1 } } },
    defaultAgentModelId: model, agentModelSorts: [{ displayName: 'Recommended', groups: [{ modelIds: [model] }] }],
  }],
]
const answer = { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Synthetic answer.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } } }
// The parts of one streamed answer, in the order that the Anthropic API sends them.
const claudeAnswer = model => [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Synthetic answer.' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: 'message_stop' },
].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

createServer({ pfx: readFileSync(pfx), passphrase }, (request, response) => {
  const chunks = []
  request.on('data', chunk => chunks.push(chunk)).on('end', () => {
    const claude = request.url.startsWith('/v1/messages')
    const asks = request.url.includes('streamGenerateContent')
    const body = Buffer.concat(chunks).toString()
    const note = { host: request.headers.host, url: request.url.split('?')[0] }
    if (asks) {
      const { model, request: { contents, systemInstruction, tools = [] } } = JSON.parse(body)
      Object.assign(note, { model, contents, systemInstruction, tools: tools.flatMap(tool => tool.functionDeclarations?.map(({ name }) => name) ?? Object.keys(tool)) })
    }
    if (claude) {
      const { model, messages, system, tools } = JSON.parse(body)
      Object.assign(note, { model, contents: messages, system, tools, plan: /^Bearer sk-ant-oat01-/.test(request.headers.authorization) && !request.headers['x-api-key'] })
    }
    appendFileSync(log, `${JSON.stringify(note)}\n`)
    if (claude) return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(claudeAnswer(note.model))
    if (asks) return response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`)
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(replies.find(([path]) => path.test(request.url.split('?')[0]))?.[1] ?? {}))
  })
}).listen(Number(port), '127.0.0.1')
