import test from "node:test"
import assert from "node:assert/strict"
import {randomUUID} from "node:crypto"
import {createServer} from "node:http"
import {boardNotice} from "./board-notice.mjs"
import {resolvePaperclipTaskBrief} from "./paperclip-run-helper.mjs"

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
  assert.match(result.prompt, /^\[PC adapter coordination reminder/)
  assert.match(result.prompt, /does not verify the agent instruction file loaded/)
  assert.match(result.prompt,/shared-edits revision 4/)
  assert.ok(result.prompt.includes(id))
  assert.doesNotMatch(result.prompt,/unsafe/)
  assert.deepEqual(methods,Array(9).fill("GET"))
})

test("only scoped worker prompts get fallback guidance without network reads", async t => {
  const {buildAdapterTaskEnv} = await import("../worker/paperclip-pc-worker.mjs")
  const saved = process.env
  t.after(() => {process.env = saved})
  const worker = (overrides = {}) => buildAdapterTaskEnv({
    issue:{id:taskId, companyId, status:"in_progress", title:"Fixture", ...overrides},
    lease:{issueId:taskId, agentId}, companyId, worktreePath:"fixture"
  })
  const run = async (env, parsedArgs={}) => {
    process.env = {PAPERCLIP_BOARD_ISSUE_ID:boardId, PAPERCLIP_WORKER_LEASE_ID:id, ...env}
    return (await resolvePaperclipTaskBrief({parsedArgs})).prompt
  }
  const clean = worker()
  const result = await run(clean)
  assert.ok(result.includes(boardId) && result.endsWith(clean.PAPERCLIP_PROMPT))
  assert.doesNotMatch(result, /Paperclip shared updates/)
  assert.equal(await run(clean, {promptArg:"direct"}), "direct")
  for (const override of [{conversationAgentId:id}, {conversationUserId:id}, {companyId:id}, {id}, {status:"done"}]) {
    const env = worker(override)
    assert.equal(await run(env),env.PAPERCLIP_PROMPT)
  }
  for (const extra of [{PAPERCLIP_BOARD_ISSUE_ID:""}, {PAPERCLIP_BOARD_ISSUE_ID:"../bad"},
    {PAPERCLIP_WORKER_LEASE_ID:""}, {PAPERCLIP_BOARD_TASK_SCOPE:id}]) {
    assert.equal(await run({...clean,...extra}),clean.PAPERCLIP_PROMPT)
  }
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
