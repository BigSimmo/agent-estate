import test from "node:test"
import assert from "node:assert/strict"
import {randomUUID} from "node:crypto"
import {createServer} from "node:http"
import {boardNotice} from "./board-notice.mjs"
import {paperclipFetch, resolvePaperclipTaskBrief} from "./paperclip-run-helper.mjs"

const [boardId, companyId, agentId, taskId, id] = Array.from({length:5}, () => randomUUID())
const params = {boardId, companyId, agentId, taskId}
const doc = {key:"shared-edits", latestRevisionNumber:4, body:"unsafe"}
const comment = {companyId, issueId:boardId, id, body:"unsafe"}
const issue = {id:boardId, companyId, status:"todo"}
function fixture(data) {
  return async () => ({ok:true, body:data.shift()})
}
test("disabled, malformed or self routes never read", async () => {
  let calls = 0
  for (const value of ["", "../", taskId]) await boardNotice({...params,boardId:value,get:()=>calls++})
  assert.equal(calls,0)
})
test("reject mismatched scope and invalid revisions", async () => {
  for (const input of [[{...issue,companyId:agentId}], [issue,[]], [issue,[{...doc,latestRevisionNumber:"unsafe"}]],
    [issue,[doc],[{...comment,issueId:agentId}]]]) {
    assert.match(await boardNotice({...params,get:fixture(input)}), /unavailable/)
  }
})
test("exclude self, deduplicate and flag a full window", async () => {
  const rows = Array(19).fill(comment).concat({...comment,id:agentId,authorAgentId:agentId})
  const result = await boardNotice({...params,get:fixture([issue,[doc],rows])})
  assert.equal(result.split(id).length,2)
  assert.ok(!result.includes(agentId))
  assert.match(result,/Partial window/)
})
test("normal task brief reads board metadata only when enabled", async t => {
  const methods = []
  const server = createServer((req,res) => {
    methods.push(req.method)
    const board = req.url.includes(boardId)
    const value = req.url.includes("/documents") ? (board ? [doc] : []) :
      req.url.includes("/comments") ? (board ? [comment] : []) : board ? issue : {id:taskId,companyId,status:"todo"}
    res.end(JSON.stringify(value))
  })
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve))
  const saved = process.env
  t.after(() => {process.env = saved; server.close()})
  process.env = {PAPERCLIP_API_URL:"http://127.0.0.1:"+server.address().port, PAPERCLIP_API_KEY:"fixture",
    PAPERCLIP_TASK_ID:taskId, PAPERCLIP_AGENT_ID:agentId, PAPERCLIP_COMPANY_ID:companyId}
  const run = () => resolvePaperclipTaskBrief({parsedArgs:{}})
  assert.doesNotMatch((await run()).prompt,/shared-edits/)
  assert.equal(methods.length,3)
  process.env.PAPERCLIP_BOARD_ISSUE_ID = boardId
  const result = await run()
  assert.match(result.prompt,/PC adapter reminder/)
  assert.doesNotMatch(result.prompt,/Paperclip shared updates/)
  assert.match(result.prompt,/shared-edits revision 4/)
  assert.ok(result.prompt.includes(id))
  assert.doesNotMatch(result.prompt,/unsafe/)
  assert.deepEqual(methods,Array(9).fill("GET"))
})

test("refresh own board, validate optional updates and reject unknown state", async () => {
  assert.match(await boardNotice({...params,taskId:boardId}), /Refresh shared-edits/)
  const updates = {...doc,key:"agent-updates"}
  const get = fixture([issue,[doc,updates],[]])
  assert.match(await boardNotice({...params,get}), /agent-updates revision 4/)
  for (const input of [[{...issue,status:undefined}],[{...issue,status:"unknown"}],[issue,[doc,updates,updates]],[issue,[doc,{...updates,deletedAt:"yes"}]]]) {
    assert.match(await boardNotice({...params,get:fixture(input)}), /unavailable/)
  }
})

test("partial or failed comment responses preserve verified revisions only", async () => {
  const updates = {...doc,key:"agent-updates"}
  for (const page of [{ok:false}, {ok:true,body:[comment,{...comment,companyId:undefined}]},
    {ok:true,body:[{...comment,companyId:taskId}]}, null]) {
    const get = async path => {
      if (path.includes("/comments")) {
        if (!page) throw Error("unsafe")
        return page
      }
      return {ok:true,body:path.includes("/documents") ? [doc,updates] : issue}
    }
    const result = await boardNotice({...params,get})
    assert.match(result,/agent-updates revision 4/)
    assert.match(result,/Comments unavailable/)
    assert.doesNotMatch(result,/unsafe/)
    assert.ok(!result.includes(id))
  }
})

test("a hung board read is cancelled at the deadline", async () => {
  const rejections = []
  const onReject = error => rejections.push(error)
  process.on("unhandledRejection", onReject)
  let aborted = false
  let continued = false
  try {
    const started = Date.now()
    const result = await boardNotice({
      ...params,
      deadlineMs: 40,
      get: (_route, options) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          continued = true
          resolve({ ok: true, body: issue })
        }, 500)
        options?.signal?.addEventListener("abort", () => {
          clearTimeout(timer)
          aborted = true
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        }, { once: true })
      }),
    })
    assert.match(result, /unavailable/)
    assert.equal(aborted, true)
    assert.ok(Date.now() - started < 400)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(continued, false)
    assert.equal(rejections.length, 0)
  } finally {
    process.off("unhandledRejection", onReject)
  }
})

test("paperclipFetch stops a live request when the caller aborts", async () => {
  const server = createServer(() => {})
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const savedUrl = process.env.PAPERCLIP_API_URL
  const savedKey = process.env.PAPERCLIP_API_KEY
  process.env.PAPERCLIP_API_URL = "http://127.0.0.1:" + server.address().port
  process.env.PAPERCLIP_API_KEY = "fixture"
  const controller = new AbortController()
  try {
    const started = Date.now()
    const pending = paperclipFetch("/issues/fixture", { signal: controller.signal })
    setTimeout(() => controller.abort(), 20)
    const result = await pending
    assert.equal(result.ok, false)
    assert.ok(Date.now() - started < 1000)
  } finally {
    process.env.PAPERCLIP_API_URL = savedUrl
    process.env.PAPERCLIP_API_KEY = savedKey
    server.close()
  }
})
