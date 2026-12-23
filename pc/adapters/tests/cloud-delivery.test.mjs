import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { approvalWait, checkDelivery, reportCloudResult } from "../run-hermes-cloud.mjs";

const id = "run_" + "b".repeat(32);
const row = minutes => ({authorAgentId: "seat", createdAt: new Date(minutes * 60000).toISOString(),
  body: "[hermes-cloud] Cloud run " + id + " is waiting for approval on Hermes Cloud."});

test("deadline uses first trusted wait, survives recovery noise and ignores other seats", () => {
  const history = [row(28), row(1), {...row(0), authorAgentId: "other"}];
  assert.equal(approvalWait(history, id, 30*60000, {}, "seat").remaining, 60000);
  assert.equal(approvalWait(history, id, 6*60000, {HERMES_APPROVAL_WAIT_MIN:"5"}, "seat").remaining, 0);
  assert.equal(approvalWait(history, "other", 0, {}, "seat").seen, false);
});

test("expired wait names the run once and is silent after blocking", async t => {
  const old = process.env.PAPERCLIP_AGENT_ID;
  t.after(() => { if (old == null) delete process.env.PAPERCLIP_AGENT_ID; else process.env.PAPERCLIP_AGENT_ID = old; });
  process.env.PAPERCLIP_AGENT_ID = "seat";
  const opts = { useApi:true, acceptedRunId:id, planId:"PLAN", recentComments:[row(1)],
    receipt:{status:"waiting_for_approval", run_id:id, plan_id:"PLAN"}, res:{exitCode:0} };
  const first = await reportCloudResult({}, opts);
  assert.match(first.note, /Approval deadline reached/);
  assert.doesNotMatch(first.note, /is waiting for approval on Hermes Cloud/);
  assert.doesNotMatch(first.note, /no notice to him/);
  assert.match((await reportCloudResult({}, { ...opts, untold:true })).note, /no notice to him is confirmed yet/);
  const history = [{authorAgentId:"seat", body:first.note}, ...opts.recentComments];
  assert.equal(approvalWait(history,id,Date.now(),{},"seat").blocked,true);
});

test("an unconfirmed notice is still reported when the wait itself posts nothing", async t => {
  const posts = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; }).on("end", () => {
      if (req.method === "POST" && req.url.endsWith("/comments")) posts.push(JSON.parse(body).body);
      res.writeHead(200, { "content-type": "application/json", connection: "close" }).end("{}");
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const fixture = { PAPERCLIP_AGENT_ID: "seat", PAPERCLIP_RUN_ID: "run-1", PAPERCLIP_API_KEY: "fixture",
    PAPERCLIP_API_URL: `http://127.0.0.1:${server.address().port}` };
  const saved = Object.keys(fixture).map(name => [name, process.env[name]]);
  t.after(() => {
    server.close();
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  });
  Object.assign(process.env, fixture);
  const deadline = {authorAgentId:"seat", createdAt:new Date().toISOString(), body:"[hermes-cloud] Approval deadline reached for " + id + "."};
  const opts = { useApi:true, acceptedRunId:id, planId:"PLAN", receipt:{status:"waiting_for_approval", run_id:id, plan_id:"PLAN"}, res:{exitCode:0} };
  for (const recentComments of [[row(1), deadline], [row(Date.now() / 60000)]]) {
    posts.length = 0;
    await reportCloudResult({ wakeReason: "issue_comment_mentioned", issue: { id: "issue-1", identifier: "JOSA-500" } }, { ...opts, recentComments });
    assert.equal(posts.filter(body => /no notice to him is confirmed yet/.test(body)).length, 0);
    await reportCloudResult({ wakeReason: "issue_comment_mentioned", issue: { id: "issue-1", identifier: "JOSA-500" } }, { ...opts, recentComments, untold: true });
    assert.equal(posts.filter(body => /no notice to him is confirmed yet/.test(body)).length, 1);
  }
});

test("only health probes retry, with backoff and a hard ceiling", async () => {
  const delays = [];
  const fail = await checkDelivery(() => "seat error", ms => delays.push(ms));
  assert.deepEqual(delays,[2000,5000]);
  assert.equal(fail.ok,false);
  const recovered = await checkDelivery(i => i ? null : "offline", () => {});
  assert.deepEqual(recovered,{ok:true,firstFailure:"offline"});
});

test("two prompts in one run have independent deadlines", () => {
  const first = row(1);
  first.body += "\n[hermes-prompt] " + "a".repeat(64);
  assert.equal(approvalWait([first], id, Date.now(), {}, "seat", "b".repeat(64)).seen, false);
});
