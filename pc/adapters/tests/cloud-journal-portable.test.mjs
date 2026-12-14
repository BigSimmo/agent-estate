import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const worker = `
  import assert from "node:assert/strict";
  import { homedir } from "node:os";
  import { cloudDispatchJournal } from ${JSON.stringify(new URL("../cloud-dispatch-journal.mjs", import.meta.url).href)};

  assert.equal(homedir(), process.env.HOME);
  let journal, release;
  process.on("message", ({ action, issue, review, plan }) => {
    if (action === "attach") journal = cloudDispatchJournal(issue, review);
    if (action === "reserve") {
      release = journal.reserve("api", plan);
      return process.send({ acquired: typeof release === "function", occupied: journal.occupied() });
    }
    if (action === "release") {
      assert.equal(typeof release, "function");
      release();
      release = undefined;
    }
    process.send({ occupied: journal.occupied() });
  });
`;

const issue = { companyId: "synthetic-company", id: "synthetic-issue", statusVersion: 9,
  assigneeAgentId: "seat-1", executionRunId: "wake-1" };
const laterWake = { ...issue, statusVersion: 10, assigneeAgentId: "seat-2", executionRunId: "wake-2" };
const free = { occupied: false };
const held = { occupied: true };
const acquired = { acquired: true, occupied: true };
const denied = { acquired: false, occupied: true };
const options = { timeout: 20_000 };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "cloud-journal-portable-"));
  const workers = [];
  t.after(async () => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(workers.map(({ closed }) => closed));
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const otherCwd = join(home, "other-wake");
  mkdirSync(otherCwd);

  function start(cwd = home) {
    const env = { HOME: home, USERPROFILE: home };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const child = spawn(process.execPath, ["--input-type=module", "--eval", worker], {
      cwd, env, stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", error => { stderr += error.message; });
    const closed = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal, stderr })));
    workers.push({ child, closed });

    function request(action, args) {
      const response = once(child, "message").then(([message]) => message);
      const sent = new Promise((_, reject) => child.send({ action, ...args }, error => { if (error) reject(error); }));
      return Promise.race([response, sent, closed.then(result => {
        assert.fail(`Journal worker exited during ${action}: ${JSON.stringify(result)}`);
      })]);
    }
    return {
      attach: (identity = issue, review = false) => request("attach", { issue: identity, review }),
      reserve: plan => request("reserve", { plan }),
      occupied: () => request("occupied"),
      release: () => request("release"),
      async crash() {
        assert.equal(child.kill("SIGKILL"), true);
        const { code, signal, stderr: error } = await closed;
        assert.equal(error, "");
        assert.ok(signal === "SIGKILL" || (Number.isInteger(code) && code !== 0),
          `Expected abrupt termination; code=${code}, signal=${signal}`);
      },
    };
  }
  return { start, otherCwd };
}

test("concurrent processes racing for the same execution get exactly one reservation", options, async t => {
  const { start } = fixture(t);
  const contenders = Array.from({ length: 4 }, () => start());
  // Every contender observes a free journal before any of them attempts to reserve.
  assert.deepEqual(await Promise.all(contenders.map(child => child.attach())), contenders.map(() => free));
  const results = await Promise.all(contenders.map((child, index) => child.reserve(`contender-${index}`)));
  assert.equal(results.filter(result => result.acquired).length, 1);
  const winner = results.findIndex(result => result.acquired);
  assert.deepEqual(results, contenders.map((_, index) => index === winner ? acquired : denied));
  assert.deepEqual(await contenders[winner].release(), free);
  const next = contenders.find((_, index) => index !== winner);
  assert.deepEqual(await next.reserve("after-release"), acquired);
  assert.deepEqual(await next.release(), free);
});

test("a killed owner's reservation survives process exit and blocks a later wake", options, async t => {
  const { start, otherCwd } = fixture(t);
  const owner = start();
  assert.deepEqual(await owner.attach(), free);
  assert.deepEqual(await owner.reserve("before-crash"), acquired);
  await owner.crash();

  const restart = start(otherCwd);
  assert.deepEqual(await restart.attach(laterWake), held);
  assert.deepEqual(await restart.reserve("after-crash"), denied);
});

test("reattachment shares company and issue identity; owner cleanup leaves other keys alone", options, async t => {
  const { start, otherCwd } = fixture(t);
  const owner = start();
  const wake = start(otherCwd);
  const otherCompany = start();
  const otherIssue = start();
  assert.deepEqual(await owner.attach(), free);
  assert.deepEqual(await owner.reserve("original-plan"), acquired);
  assert.deepEqual(await wake.attach(laterWake), held);
  assert.deepEqual(await wake.reserve("replacement-plan"), denied);
  assert.deepEqual(await otherCompany.attach({ ...issue, companyId: "other-company" }), free);
  assert.deepEqual(await otherCompany.reserve("original-plan"), acquired);
  assert.deepEqual(await otherIssue.attach({ ...issue, id: "other-issue" }), free);
  assert.deepEqual(await otherIssue.reserve("original-plan"), acquired);

  assert.deepEqual(await owner.release(), free);
  assert.deepEqual(await wake.occupied(), free);
  assert.deepEqual(await otherCompany.occupied(), held);
  assert.deepEqual(await otherIssue.occupied(), held);
  assert.deepEqual(await wake.reserve("replacement-plan"), acquired);
  assert.deepEqual(await wake.release(), free);
  assert.deepEqual(await otherCompany.release(), free);
  assert.deepEqual(await otherIssue.release(), free);
});

test("review and execution reservations do not block or release each other", options, async t => {
  const { start } = fixture(t);
  const execution = start();
  const review = start();
  const reviewWake = start();
  assert.deepEqual(await execution.attach(), free);
  assert.deepEqual(await execution.reserve("same-plan"), acquired);
  assert.deepEqual(await review.attach(issue, true), free);
  assert.deepEqual(await review.reserve("same-plan"), acquired);
  assert.deepEqual(await reviewWake.attach(laterWake, true), held);
  assert.deepEqual(await reviewWake.reserve("later-review"), denied);

  assert.deepEqual(await execution.release(), free);
  assert.deepEqual(await reviewWake.occupied(), held);
  assert.deepEqual(await execution.reserve("same-plan"), acquired);
  assert.deepEqual(await review.release(), free);
  assert.deepEqual(await reviewWake.occupied(), free);
  assert.deepEqual(await execution.occupied(), held);
  assert.deepEqual(await execution.release(), free);
});
