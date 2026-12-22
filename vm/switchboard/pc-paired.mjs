// Standalone cross-repository integration check. All credentials are synthetic.
// Set BENCH_EXCHANGE to servers/switchboard and MINIFLARE_PATH to the installed package.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { PassThrough, Readable } from 'node:stream'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { runSession } from './pc-session.mjs'
import { runLine } from './host.mjs'
import { runScheduledSender } from './pc-send.mjs'
import { makeAsk } from './trial.mjs'

test('restricted sender to local Worker to relay to desktop to stub, in both directions', {timeout:30000}, async t => {
  const { makeBench } = await import(pathToFileURL(resolve(process.env.BENCH_EXCHANGE, 'test/fixture.mjs')))
  const agents = ['openclaw-cloud', 'hermes-local']
  const tokens = Object.fromEntries([...agents, 'pc'].map(name => [name, randomBytes(32).toString('base64url')]))
  const manifest = Object.fromEntries(Object.entries(tokens).map(([name,key]) =>
    [name, createHash('sha256').update(key).digest('hex')]))
  const flags = { global:false, hermes:false, openclaw:false }
  const mf = makeBench({}, 0, {
    bindings: { MODE:'trial', ENABLED:'true', SWITCHBOARD_VERIFIERS:JSON.stringify(manifest) },
    hub: async () => Response.json({ ...flags, at: Date.now() }),
  })
  // Start the local runtime before timing the actual relay handshake.
  t.after(() => mf.dispose())
  await mf.ready
  const up = new PassThrough(), down = new PassThrough()
  const wakes = []
  let ready = false, leaked = false
  const relay = runSession('relay', up, down, {
    makeRelayDial: token => async ({ version }) => {
      const res = await mf.dispatchFetch('https://trial.invalid/line?version=' + version, {
        headers: { Upgrade:'websocket', Authorization:'Bearer ' + token },
      })
      res.webSocket.accept()
      res.webSocket.addEventListener('message', e => wakes.push(JSON.parse(e.data).agent))
      return res.webSocket
    },
  })
  up.write(Buffer.from(tokens.pc + '\n'))
  const desktop = runSession('desktop', down, up, {
    startDesktop: async (open, { onDisconnect }) => runLine({
      agents, maxRuns:1, stopped:()=>false, loaded:()=>false, safe:()=>true,
      dial: async options => {
        options.signal.addEventListener('abort', onDisconnect, { once:true })
        const socket = await open(options)
        ready = true
        return socket
      },
    }),
  })
  t.after(async () => {
    down.destroy()
    up.destroy()
    await Promise.all([relay, desktop])
  })
  down.on('data', chunk => { if (Object.values(tokens).some(token => chunk.includes(token))) leaked = true })
  for (let n = 0; !ready && n < 200; n++) await delay(25)
  assert.ok(ready)
  const start = Date.now()
  for (const index of [0,1]) {
    const send = () => runScheduledSender([String(2-index),String(start)],
      Readable.from([Buffer.from(tokens[agents[index]] + '\n')]), {
        now: () => start + index * 3456000, stopped:()=>false,
        makeClient: key => makeAsk(key, (url, opts) => mf.dispatchFetch(url, opts)),
      })
    for (let count = 0; count < 2; count++) {
      const result = JSON.parse(await send())
      assert.equal(result.status,'answered')
      assert.equal(result.index,index)
      assert.equal(Object.hasOwn(result,'answer'),false)
    }
  }
  assert.deepEqual(wakes,agents.toReversed())
  assert.equal(leaked,false)
})
