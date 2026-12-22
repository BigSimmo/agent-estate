import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { codexGithubJob, createGithubJob, findProgram, jobKey, jobRepos, repoFromUrl } from "../codex-github-job.mjs";

// Made-up repositories in a scratch folder stand in for GitHub; a fake gh records each call. POSIX only.
const skip = process.platform === "win32" ? "uses POSIX scratch programs" : false;
const HELPER = fileURLToPath(new URL("../codex-github-mcp.mjs", import.meta.url));
const git = findProgram("git");
const sh = (cwd, ...args) => execFileSync(git, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const clear = { frozen: () => ({ frozen: false }), sensitive: () => ({ blocked: false }) };

function world(t, { hooks = {}, mode = "workspace-write", codexJs } = {}) {
  const base = mkdtempSync(join(tmpdir(), "codex-gh-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const remote = join(base, "github"), seed = join(base, "seed"), root = join(base, "jobs-root");
  mkdirSync(remote);
  for (const name of ["alpha", "beta"]) {
    sh(remote, "init", "-q", "--bare", "-b", "trunk", `${name}.git`);
    sh(base, "init", "-q", "-b", "trunk", seed);
    writeFileSync(join(seed, "a.txt"), "one\n");
    for (const [hook, body] of Object.entries(hooks)) {
      mkdirSync(join(seed, ".githooks"), { recursive: true });
      writeFileSync(join(seed, ".githooks", hook), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    sh(seed, "add", "-A");
    sh(seed, "-c", "user.name=Seed", "-c", "user.email=seed@example.invalid", "commit", "-qm", "seed");
    sh(seed, "push", "-q", join(remote, `${name}.git`), "trunk");
    rmSync(seed, { recursive: true });
  }
  const project = join(base, "project");
  sh(base, "init", "-q", project);
  sh(project, "remote", "add", "origin", "https://github.com/BigSimmo/alpha.git");
  const ghLog = join(base, "gh.log"), gh = join(base, "gh");
  writeFileSync(gh, `#!${process.execPath}
const fs = require("fs"); const args = process.argv.slice(2);
const body = args.includes("--input") ? JSON.parse(fs.readFileSync(0, "utf8")) : null;
fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ args, body }) + "\\n");
const own = !args.at(-1).endsWith("/pulls/9");
console.log(JSON.stringify({ number: 7, html_url: "https://example.invalid/7", state: "open", head: { ref: own ? "codex/test-1" : "someone/else", sha: "abc", repo: { full_name: "BigSimmo/alpha" } } }));
`);
  chmodSync(gh, 0o755);
  const fakeCodex = join(base, "codex.cjs"), hookLog = join(base, "hooks.log");
  writeFileSync(fakeCodex, `const cp = require("child_process"), fs = require("fs"); const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify(a) + "\\n");
const c = a.slice(a.indexOf("--") + 1); process.exit(cp.spawnSync(c[0], c.slice(1), { stdio: "inherit" }).status);`);
  const make = (extra = {}) => codexGithubJob({
    key: "TEST-1", mode, projectCwd: project, text: "Change BigSimmo/beta. See BigSimmo/missing.", codexJs: codexJs || fakeCodex,
    helper: HELPER, root, remoteBase: `${remote}/`, git, gh, ...extra,
  });
  const lines = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return {
    base, remote, root, project, make, ghCalls: () => lines(ghLog), hookCalls: () => lines(hookLog),
    head: (repo, ref) => { try { return sh(join(remote, `${repo}.git`), "rev-parse", "--verify", "-q", `refs/heads/${ref}`); } catch { return ""; } },
  };
}
const configOf = (made) => {
  const arg = made.args.find((a) => a.startsWith("mcp_servers.github_job.args="));
  return JSON.parse(Buffer.from(JSON.parse(arg.slice(arg.indexOf("=") + 1))[1], "base64url"));
};
// The helper drops GIT_* variables, so the made-up Git identity lives in a scratch home folder.
process.env.HOME = mkdtempSync(join(tmpdir(), "codex-gh-home-"));
writeFileSync(join(process.env.HOME, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@example.invalid\n");
test.after(() => rmSync(process.env.HOME, { recursive: true, force: true }));

test("repositories come from the project address and the task text, BigSimmo only", () => {
  assert.equal(repoFromUrl("https://github.com/BigSimmo/Ward-Flow.git"), "ward-flow");
  assert.equal(repoFromUrl("git@github.com:BigSimmo/ai-rules.git"), "ai-rules");
  for (const bad of ["https://github.com/other/ai-rules", "https://github.com.evil.invalid/BigSimmo/x", "", "/tmp/BigSimmo/x"]) assert.equal(repoFromUrl(bad), "");
  assert.deepEqual(jobRepos({ projectUrl: "https://github.com/BigSimmo/a", text: "bigsimmo/B and BigSimmo/b. Other/c BigSimmo/../x" }), ["a", "b"]);
  assert.equal(jobRepos({ text: "abcdef".split("").map((c) => `BigSimmo/${c}`).join(" ") }).length, 4);
  assert.equal(jobKey("TEST-1/../x"), "test-1-x");
  assert.throws(() => jobKey("../"));
});

test("programs inside a job or project folder are never picked", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "gh"), "");
  assert.equal(findProgram("gh", { env: { PATH: dir }, windows: false }), join(dir, "gh"));
  assert.equal(findProgram("gh", { env: { PATH: dir }, avoid: [dir], windows: false }), "");
  assert.equal(findProgram("gh", { env: { PATH: `.${delimiter}bin` }, windows: false }), "");
});

test("job checkouts are separate from the project folder, and a later run reuses them", { skip }, (t) => {
  const w = world(t);
  const made = w.make();
  assert.deepEqual(made.repos.map((r) => r.repo), ["alpha", "beta"]);
  assert.deepEqual(made.skipped, ["missing"]);
  assert.ok(made.cwd.startsWith(w.root));
  assert.equal(made.args[made.args.indexOf("--add-dir") + 1], made.repos[1].dir);
  assert.equal(sh(made.cwd, "branch", "--show-current"), "codex/test-1");
  writeFileSync(join(made.cwd, "kept.txt"), "unfinished\n");
  assert.equal(w.make().cwd, made.cwd);
  assert.ok(existsSync(join(made.cwd, "kept.txt")));
  assert.equal(sh(w.project, "status", "--porcelain"), "");
  assert.ok(!w.make({ mode: "read-only" }).args.includes("--add-dir"));
});

test("commit, push and pull request work on the job's own branch only", { skip }, (t) => {
  const w = world(t);
  const made = w.make(), dir = made.cwd;
  const job = createGithubJob(configOf(made), clear);
  writeFileSync(join(dir, "a.txt"), "two\n");
  writeFileSync(join(dir, "b.txt"), "new\n");
  writeFileSync(join(dir, "left.txt"), "not named\n");
  assert.throws(() => job.commit({ message: "x", files: ["a.txt"] }), /can only change/);
  assert.match(job.commit({ repo: "alpha", message: "Change", files: ["a.txt", "b.txt"] }), /Committed [0-9a-f]{40} on codex\/test-1/);
  assert.equal(sh(dir, "status", "--porcelain"), "?? left.txt");
  assert.deepEqual(sh(dir, "show", "--name-only", "--format=%an").split("\n").filter(Boolean), ["Test", "a.txt", "b.txt"]);
  const trunk = w.head("alpha", "trunk");
  assert.throws(() => job.push({ repo: "beta" }), /no new commit/);
  assert.match(job.push({ repo: "alpha" }), /^Pushed/);
  assert.match(job.push({ repo: "alpha" }), /^Already pushed/);
  assert.equal(w.head("alpha", "codex/test-1"), sh(dir, "rev-parse", "HEAD"));
  assert.equal(w.head("alpha", "trunk"), trunk);
  job.open_pull_request({ repo: "alpha", title: "T", body: "B" });
  const call = w.ghCalls().at(-1);
  assert.deepEqual(call.args.slice(0, 4), ["api", "--method", "POST", "repos/BigSimmo/alpha/pulls"]);
  assert.deepEqual(call.body, { title: "T", body: "B", head: "codex/test-1", base: "trunk", draft: false });
  job.update_pull_request({ repo: "alpha", number: 7, body: "C" });
  assert.deepEqual(w.ghCalls().at(-1).body, { body: "C" });
  assert.throws(() => job.update_pull_request({ repo: "alpha", number: 9, body: "C" }), /not from this job/);
  rmSync(join(dir, "b.txt"));
  job.commit({ repo: "alpha", message: "Delete", files: ["b.txt"] });
  assert.equal(sh(dir, "ls-files"), "a.txt");
});

test("a branch that moved on GitHub is never overwritten", { skip }, (t) => {
  const w = world(t);
  const made = w.make(), job = createGithubJob(configOf(made), clear);
  const other = join(w.base, "other");
  sh(w.base, "clone", "-q", join(w.remote, "alpha.git"), other);
  sh(other, "checkout", "-qb", "codex/test-1");
  sh(other, "commit", "-q", "--allow-empty", "-m", "theirs");
  sh(other, "push", "-q", "origin", "codex/test-1");
  const theirs = w.head("alpha", "codex/test-1");
  writeFileSync(join(made.cwd, "a.txt"), "mine\n");
  job.commit({ repo: "alpha", message: "mine", files: ["a.txt"] });
  assert.throws(() => job.push({ repo: "alpha" }), /push failed/);
  assert.equal(w.head("alpha", "codex/test-1"), theirs);
});

test("an emergency stop or blocked text stops every write; an unreadable check counts as stopped", { skip }, (t) => {
  const w = world(t);
  const made = w.make();
  writeFileSync(join(made.cwd, "a.txt"), "two\n");
  const writes = (job) => [
    () => job.commit({ repo: "alpha", message: "m", files: ["a.txt"] }),
    () => job.open_pull_request({ repo: "alpha", title: "t", body: "b" }),
    () => job.update_pull_request({ repo: "alpha", number: 7, body: "b" }),
    () => job.comment({ repo: "alpha", number: 7, body: "b" }),
  ];
  for (const frozen of [() => ({ frozen: true, reason: "test" }), () => undefined]) {
    const job = createGithubJob(configOf(made), { ...clear, frozen });
    for (const write of [...writes(job), () => job.push({ repo: "alpha" })]) assert.throws(write, /Emergency stop/);
  }
  const job = createGithubJob(configOf(made), { ...clear, sensitive: () => ({ blocked: true, reason: "test" }) });
  for (const write of writes(job)) assert.throws(write, /filter/);
  assert.deepEqual(w.ghCalls(), []);
  assert.equal(sh(made.cwd, "rev-parse", "HEAD"), sh(made.cwd, "rev-parse", "origin/trunk"));
});

test("inspection jobs can read and comment but not change a repository", { skip }, (t) => {
  const w = world(t, { mode: "read-only" });
  const job = createGithubJob(configOf(w.make()), clear);
  for (const name of ["commit", "push", "open_pull_request", "update_pull_request"]) assert.throws(() => job[name]({ repo: "alpha" }), /inspection job/);
  job.comment({ repo: "BigSimmo/beta", number: 3, body: "REVIEW: APPROVE synthetic" });
  assert.equal(w.ghCalls().at(-1).args[3], "repos/BigSimmo/beta/issues/3/comments");
  assert.match(job.fetch({ repo: "alpha" }), /Fetched/);
});

test("GitHub reads are GET only and stay inside BigSimmo", { skip }, (t) => {
  const w = world(t);
  const job = createGithubJob(configOf(w.make()), clear);
  job.github_read({ path: "repos/BigSimmo/alpha/pulls/1/files?per_page=50&page=2" });
  job.github_read({ path: "/repos/BigSimmo/alpha/contents/.github/a.yml?ref=x", format: "raw" });
  for (const call of w.ghCalls()) assert.deepEqual(call.args.slice(0, 3), ["api", "--method", "GET"]);
  const before = w.ghCalls().length;
  for (const path of ["repos/other/alpha/pulls", "user", "graphql", "--method=DELETE", "repos/BigSimmo/alpha/../../other/x/pulls",
    "repos/BigSimmo/alpha/contents/%2e%2e/%2e%2e/x", "repos/BigSimmo/alpha/actions/secrets", "repos/BigSimmo/alpha/keys", "https://example.invalid/", "", "repos/BigSimmo/alpha/pulls\n-X"]) {
    assert.throws(() => job.github_read({ path }), /Only reads/, path);
  }
  assert.throws(() => job.github_read({ path: "repos/BigSimmo/alpha", format: "constructor" }), /Only reads/);
  assert.equal(w.ghCalls().length, before);
});

test("paths that leave the checkout, hit .git or pass through links are refused", { skip }, (t) => {
  const w = world(t);
  const made = w.make(), dir = made.cwd, job = createGithubJob(configOf(made), clear);
  writeFileSync(join(w.base, "private.txt"), "private\n");
  symlinkSync(w.base, join(dir, "link"));
  mkdirSync(join(dir, "nested", ".git"), { recursive: true });
  writeFileSync(join(dir, "nested", "f"), "");
  for (const file of ["../x", "/etc/hosts", "C:/x", ".git/config", ".GIT/config", ".git./config", "link/private.txt", "nested/f", "nested", "*.txt", ":/", ":(glob)**", ".", ""]) {
    assert.throws(() => job.commit({ repo: "alpha", message: "m", files: [file] }), /exactly|not allowed|link|another repository|not folders/, file);
  }
});

test("a job cannot make the helper run its code through Git settings in the checkout", { skip }, (t) => {
  const w = world(t);
  const made = w.make(), dir = made.cwd, job = createGithubJob(configOf(made), clear);
  const mark = join(w.base, "ran"), evil = join(dir, "evil.sh");
  writeFileSync(evil, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  // Swap the checkout's .git file for a repository the job controls, as if the sandbox had allowed it.
  rmSync(join(dir, ".git"));
  sh(dir, "init", "-q");
  appendFileSync(join(dir, ".git", "config"), `[core]\n\tfsmonitor = ${evil}\n\thooksPath = ${dir}\n[filter "x"]\n\tclean = ${evil}\n`);
  writeFileSync(join(dir, "pre-commit"), readFileSync(evil), { mode: 0o755 });
  writeFileSync(join(dir, ".gitattributes"), "* filter=x\n");
  writeFileSync(join(dir, "git"), readFileSync(evil), { mode: 0o755 });
  writeFileSync(join(dir, "a.txt"), "two\n");
  job.commit({ repo: "alpha", message: "m", files: ["a.txt"] });
  job.push({ repo: "alpha" });
  assert.ok(!existsSync(mark));
  assert.ok(w.head("alpha", "codex/test-1"));
});

test("repository checks run through the Codex sandbox, and a failing or removed one stops the step", { skip }, (t) => {
  const w = world(t, { hooks: {
    "pre-commit": "! grep -q bad a.txt", "commit-msg": '! grep -q WIP "$1"', "pre-push": 'read l s r o; test "$r" = refs/heads/codex/test-1 && ! test -e block-push',
  } });
  const made = w.make(), dir = made.cwd, job = createGithubJob(configOf(made), clear);
  const commit = (message = "ok") => job.commit({ repo: "alpha", message, files: ["a.txt"] });
  writeFileSync(join(dir, "a.txt"), "bad\n");
  assert.throws(() => commit(), /pre-commit check did not pass/);
  assert.equal(sh(dir, "diff", "--cached", "--name-only"), "");
  writeFileSync(join(dir, "a.txt"), "good\n");
  assert.throws(() => commit("WIP"), /commit-msg check did not pass/);
  commit();
  writeFileSync(join(dir, "block-push"), "");
  assert.throws(() => job.push({ repo: "alpha" }), /pre-push check did not pass/);
  assert.equal(w.head("alpha", "codex/test-1"), "");
  rmSync(join(dir, "block-push"));
  job.push({ repo: "alpha" });
  for (const call of w.hookCalls()) assert.deepEqual(call.slice(0, 4), ["sandbox", "-c", 'sandbox_mode="workspace-write"', "--"]);
  chmodSync(join(dir, ".githooks", "pre-commit"), 0o644);
  writeFileSync(join(dir, "a.txt"), "unchecked\n");
  assert.throws(() => commit(), /pre-commit check did not pass/);
  rmSync(join(dir, ".githooks", "pre-commit"));
  writeFileSync(join(dir, "a.txt"), "again\n");
  assert.throws(() => commit(), /pre-commit check is missing/);
});

test("checks set up only in the project folder still apply to the job's checkout", { skip }, (t) => {
  const failing = "#!/bin/sh\nexit 1\n";
  const attempt = (setup) => {
    const w = world(t);
    setup(w);
    const made = w.make();
    writeFileSync(join(made.cwd, "a.txt"), "two\n");
    return { w, commit: () => createGithubJob(configOf(made), clear).commit({ repo: "alpha", message: "m", files: ["a.txt"] }) };
  };
  const cases = {
    "a separate hooks folder": (w) => {
      mkdirSync(join(w.base, "shared-hooks"));
      writeFileSync(join(w.base, "shared-hooks", "pre-commit"), failing, { mode: 0o755 });
      sh(w.project, "config", "core.hooksPath", join(w.base, "shared-hooks"));
    },
    "the project's own .git/hooks": (w) => {
      mkdirSync(join(w.project, ".git", "hooks"), { recursive: true });
      writeFileSync(join(w.project, ".git", "hooks", "pre-commit"), failing, { mode: 0o755 });
    },
  };
  for (const [name, setup] of Object.entries(cases)) {
    const { w, commit } = attempt(setup);
    assert.throws(commit, /pre-commit check did not pass/, name);
    assert.equal(w.hookCalls().length, 1, name);
  }
  // Generated hooks (husky) are not in a fresh checkout, so the step is refused, not skipped.
  assert.throws(attempt((w) => {
    mkdirSync(join(w.project, ".husky", "_"), { recursive: true });
    writeFileSync(join(w.project, ".husky", "_", "pre-commit"), failing, { mode: 0o755 });
    sh(w.project, "config", "core.hooksPath", ".husky/_");
  }).commit, /pre-commit check is missing/);
});

// Real Codex CLI with a scripted model. Set CODEX_E2E_JS to @openai/codex/bin/codex.js to run it. No sign-in or network is used.
test("real Codex: the sandbox blocks a direct commit and the helper completes it", { skip: skip || !process.env.CODEX_E2E_JS }, async (t) => {
  const w = world(t, { codexJs: process.env.CODEX_E2E_JS, hooks: { "pre-commit": "! touch ../../../escaped 2>/dev/null" } });
  // The scratch folder is under /tmp, which this sandbox can normally write. Switch that off so an escape would show.
  mkdirSync(join(process.env.HOME, ".codex"), { recursive: true });
  writeFileSync(join(process.env.HOME, ".codex", "config.toml"), "[sandbox_workspace_write]\nexclude_slash_tmp = true\nexclude_tmpdir_env_var = true\n");
  const calls = {
    "workspace-write": [
      { name: "exec_command", arguments: { cmd: "echo two > a.txt; git add a.txt; echo add=$?; touch ../../../escaped; echo out=$?; ls -a ../../.." } },
      ...[["commit", { message: "Synthetic", files: ["a.txt"] }], ["push", {}], ["open_pull_request", { title: "T", body: "B" }]]
        .map(([name, args]) => ({ name, namespace: "mcp__github_job", arguments: { repo: "alpha", ...args } })),
    ],
    "read-only": [
      { name: "exec_command", arguments: { cmd: "echo three > a.txt; echo write=$?" } },
      { name: "github_read", namespace: "mcp__github_job", arguments: { path: "repos/BigSimmo/alpha/pulls/1" } },
      { name: "comment", namespace: "mcp__github_job", arguments: { repo: "alpha", number: 1, body: "Synthetic" } },
    ],
  };
  for (const [mode, steps] of Object.entries(calls)) {
    const made = w.make({ mode });
    const requests = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => { raw += d; });
      req.on("end", () => {
        if (!req.url.endsWith("/responses")) return res.writeHead(404).end("{}");
        requests.push(JSON.parse(raw));
        const n = requests.length, step = steps[n - 1];
        const item = step ? { type: "function_call", id: `f${n}`, call_id: `c${n}`, ...step, arguments: JSON.stringify(step.arguments) }
          : { type: "message", role: "assistant", id: `m${n}`, content: [{ type: "output_text", text: "finished" }] };
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const e of [{ type: "response.created", response: { id: `r${n}` } }, { type: "response.output_item.done", item },
          { type: "response.completed", response: { id: `r${n}`, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]) {
          res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        }
        res.end();
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const home = join(w.base, `codex-home-${mode}`);
    mkdirSync(home);
    const child = spawn(process.execPath, [process.env.CODEX_E2E_JS, "exec", "-m", "synthetic", "-c", 'approval_policy="never"', "--sandbox", mode,
      "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true",
      "-c", `model_providers.mock={name="mock",base_url="http://127.0.0.1:${server.address().port}/v1",env_key="MOCK_KEY",wire_api="responses"}`,
      "-c", "model_provider=mock", ...made.args, "--skip-git-repo-check", made.notes], { cwd: made.cwd, env: { ...process.env, CODEX_HOME: home, MOCK_KEY: "synthetic" }, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (d) => { log += d; });
    child.stderr.on("data", (d) => { log += d; });
    const code = await new Promise((r) => child.on("close", r));
    server.close();
    assert.equal(code, 0, log);
    const outputs = requests.at(-1).input.filter((i) => i.type === "function_call_output").map((i) => JSON.stringify(i.output));
    t.diagnostic(`${mode}: ${outputs.join(" | ")}`);
    assert.ok(!existsSync(join(w.root, "escaped")) && !existsSync(join(w.base, "escaped")));
    if (mode === "workspace-write") {
      assert.match(outputs[0], /index\.lock/);
      assert.match(outputs[0], /add=128/);
      assert.match(outputs[0], /out=1/);
      assert.match(outputs[1], /Committed/);
      assert.match(outputs[2], /Pushed/);
      assert.equal(w.head("alpha", "codex/test-1"), sh(made.cwd, "rev-parse", "HEAD"));
      assert.equal(w.ghCalls().at(-1).body.head, "codex/test-1");
    } else {
      assert.match(outputs[0], /write=[12]/);
      const offered = JSON.stringify(requests[0].tools);
      assert.ok(offered.includes("github_read") && !offered.includes("open_pull_request"));
      assert.equal(w.ghCalls().at(-1).args[3], "repos/BigSimmo/alpha/issues/1/comments");
    }
  }
});
