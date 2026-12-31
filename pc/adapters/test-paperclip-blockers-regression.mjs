import "./tests/fixtures/paperclip-filters.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import http from "node:http";
import {
  chooseLocalSpecialist,
  extractSpecialistFocusText,
  isCeoCoordinationPrompt,
  shouldAutoRouteLocalCoding,
  tryRouteLocalCodingSpecialist,
} from "./run-hermes-cloud.mjs";
import { classifyOpenClawReply, evaluateOpenClawOutput } from "./run-openclaw.mjs";

const HERMES_CLOUD_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-cloud.mjs";
const GROK_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-grok.mjs";
const CLAUDE_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-claude.mjs";
const AGY_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-agy.mjs";
const CODEX_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-codex.mjs";
const HERMES_LOCAL_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-hermes-local.mjs";
const OPENCLAW_ADAPTER = "C:\\Users\\joshs\\.paperclip\\adapters\\run-openclaw.mjs";
const OPENCLAW_DPAPI_PY = "C:\\Users\\joshs\\.paperclip\\adapters\\openclaw-dpapi-task.py";
const NOTION_DISPATCH_PY = "C:\\Users\\joshs\\.paperclip\\bridges\\notion-to-hermes-cloud.py";

function buildRealNotionDispatchBrief({ title, notionProject, nextAction, body }) {
  const pyCode = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('nthc', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "payload = json.loads(sys.argv[2])",
    "print(mod.build_dispatch_brief(",
    "  title=payload['title'],",
    "  notion_project=payload['notionProject'],",
    "  page_id='abcdef0123456789abcdef0123456789',",
    "  page_url='https://www.notion.so/abcdef0123456789abcdef0123456789',",
    "  next_action=payload['nextAction'],",
    "  body=payload['body'],",
    "))",
  ].join("\n");
  return execFileSync(
    "python",
    ["-B", "-c", pyCode, NOTION_DISPATCH_PY, JSON.stringify({ title, notionProject, nextAction, body })],
    { encoding: "utf8", windowsHide: true },
  ).trim();
}

async function withMockPaperclip(handler, fn) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      const parsedBody = raw ? JSON.parse(raw) : null;
      requests.push({ method: req.method, url: req.url, body: parsedBody });
      const reply = handler(req.method, req.url, parsedBody);
      res.statusCode = reply.status ?? 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(reply.body ?? null));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const prevEnv = {
    PAPERCLIP_API_URL: process.env.PAPERCLIP_API_URL,
    PAPERCLIP_API_KEY: process.env.PAPERCLIP_API_KEY,
    PAPERCLIP_COMPANY_ID: process.env.PAPERCLIP_COMPANY_ID,
    PAPERCLIP_AGENT_ID: process.env.PAPERCLIP_AGENT_ID,
    PAPERCLIP_RUN_ID: process.env.PAPERCLIP_RUN_ID,
    PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE: process.env.PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE,
  };

  process.env.PAPERCLIP_API_URL = `http://127.0.0.1:${addr.port}`;
  process.env.PAPERCLIP_API_KEY = "mock-regression-key";
  process.env.PAPERCLIP_COMPANY_ID = "comp-regression-1";
  process.env.PAPERCLIP_AGENT_ID = "ag-hermes-cloud";
  process.env.PAPERCLIP_RUN_ID = "run-regression-1";
  delete process.env.PAPERCLIP_DISABLE_LOCAL_CODING_ROUTE;

  try {
    await fn(requests);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

test("A1: real build_dispatch_brief output stays routed to hermes-cloud and is never hijacked to claude-cli", async () => {
  const realBrief = buildRealNotionDispatchBrief({
    title: "Plan Ward Flow unit test rollout",
    notionProject: "Ward Flow",
    nextAction: "Review scope and split into subtasks",
    body: "Coordinate a focused Ward Flow unit test improvement and open a pull request.",
  });

  // Confirm the real Python output indeed contains the boilerplate that previously caused hijacking.
  assert.match(realBrief, /\[notion-agent-dispatch\]/);
  assert.match(realBrief, /\bclaude-cli\b/);

  const issue = {
    id: "iss-notion-1",
    identifier: "JOSA-401",
    companyId: "comp-regression-1",
    title: "Plan Ward Flow unit test rollout",
    description: realBrief,
    status: "in_progress",
  };
  const wrappedPrompt = `Paperclip Task JOSA-401: ${issue.title}\nStatus: in_progress\n\n${realBrief}`;

  assert.equal(isCeoCoordinationPrompt(issue, wrappedPrompt), true);
  assert.equal(shouldAutoRouteLocalCoding(issue, wrappedPrompt), false);

  await withMockPaperclip(
    () => ({ status: 500, body: { error: "should not query or reassign agents for Notion CEO dispatch" } }),
    async (requests) => {
      const routed = await tryRouteLocalCodingSpecialist({
        issue,
        prompt: wrappedPrompt,
        comments: [],
      });
      assert.equal(routed, null, "Notion CEO dispatch must remain on hermes-cloud (not rerouted)");
      assert.equal(requests.length, 0, "No Paperclip agent reassignment calls should occur");
    },
  );
});

test("A1: explicit CEO coordination markers stay on hermes-cloud", () => {
  for (const marker of ["[ceo-plan]", "[ceo-coordination]", "[hermes-cloud-only]"]) {
    const issue = {
      id: "iss-ceo-1",
      companyId: "comp-regression-1",
      title: `${marker} Refactor PsychSift pipeline`,
      description: "Coordinate across codex and claude-cli workers.",
    };
    assert.equal(isCeoCoordinationPrompt(issue, issue.description), true);
    assert.equal(shouldAutoRouteLocalCoding(issue, issue.description), false);
  }
});

test("A1: chooseLocalSpecialist matches only title/first paragraph and ignores boilerplate worker lists", async () => {
  const issue = {
    id: "iss-local-1",
    companyId: "comp-regression-1",
    title: "Fix TypeScript bug in Ward Flow handover",
    description: [
      "Fix the null check in shift handover formatting and add a unit test.",
      "Standard escalation notes: available PC workers include codex, claude-cli, antigravity, and hermes-local.",
    ].join("\n\n"),
  };
  const wrappedPrompt = `Paperclip Task JOSA-402: ${issue.title}\nStatus: in_progress\n\n${issue.description}`;

  const focus = extractSpecialistFocusText(issue, wrappedPrompt);
  assert.doesNotMatch(focus, /claude-cli/);
  assert.equal(shouldAutoRouteLocalCoding(issue, wrappedPrompt), true);
  assert.deepEqual(chooseLocalSpecialist(wrappedPrompt, [], issue), { worker: "codex", resumed: false });

  // Explicit title/first-paragraph specialist request still works.
  const claudeIssue = {
    id: "iss-local-2",
    companyId: "comp-regression-1",
    title: "Use claude-cli for Ward Flow refactor",
    description: "Clean up the shift modal component.",
  };
  assert.deepEqual(chooseLocalSpecialist(claudeIssue.description, [], claudeIssue), {
    worker: "claude-cli",
    resumed: false,
  });

  const agyIssue = {
    id: "iss-local-3",
    companyId: "comp-regression-1",
    title: "Ward Flow UI bug fix",
    description: "Have antigravity inspect the sidebar layout.\n\nBoilerplate: claude-cli is also available.",
  };
  assert.deepEqual(chooseLocalSpecialist(agyIssue.description, [], agyIssue), {
    worker: "antigravity",
    resumed: false,
  });

  // Resuming prior worker from comments still takes precedence.
  assert.deepEqual(
    chooseLocalSpecialist(wrappedPrompt, [{ body: "[claude-cli] Completed first pass" }], issue),
    { worker: "claude-cli", resumed: true },
  );
});

test("A4: run-grok.mjs supports --dry-run, model/effort overrides, metachar passthrough, and blocks PHI with exit 2 and 0 spawn", () => {
  const dry = spawnSync(process.execPath, [GROK_ADAPTER, "--dry-run"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_GROK_MODEL: "", PAPERCLIP_GROK_EFFORT: "" },
  });
  assert.equal(dry.status, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout.trim());
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.wrapper, "run-grok");
  assert.equal(dryJson.model, "grok-4.7-build-fast");
  assert.equal(dryJson.shell, false);
  assert.equal(dryJson.windowsHide, true);
  assert.ok(dryJson.args.includes("-m"));
  assert.ok(dryJson.args.includes("grok-4.7-build-fast"));

  const overrideDry = spawnSync(process.execPath, [GROK_ADAPTER, "--dry-run", "--prompt", "hello"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_GROK_MODEL: "grok-4.7", PAPERCLIP_GROK_EFFORT: "medium" },
  });
  assert.equal(overrideDry.status, 0, overrideDry.stderr);
  const overrideJson = JSON.parse(overrideDry.stdout.trim());
  assert.equal(overrideJson.model, "grok-4.7");
  assert.equal(overrideJson.reasoningEffort, "medium");
  assert.ok(overrideJson.args.includes("grok-4.7"));
  assert.ok(overrideJson.args.includes("--reasoning-effort"));
  assert.ok(overrideJson.args.includes("medium"));

  // Synthetic PHI block: dynamically constructed marker, must exit 2 before spawning grok.exe.
  const syntheticPhiPrompt = `Synthetic test record for Mrs Jane Citizen with ${"UM" + "RN"} 9999999 and ${"Med" + "icare"} card`;
  const blocked = spawnSync(process.execPath, [GROK_ADAPTER, "--prompt", syntheticPhiPrompt], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /Blocked dispatch due to sensitive marker: patient_identifier_umrn/);
  assert.equal(blocked.stdout.trim(), "");

  // Raw passthrough metacharacter dry-run parity with verify-all.mjs Check 4.
  const metaArg = 'a | b & "quoted"';
  const metaDry = spawnSync(process.execPath, [GROK_ADAPTER, metaArg, "--flag=x"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_WRAPPER_DRY_RUN: "1" },
  });
  assert.equal(metaDry.status, 0, metaDry.stderr);
  const metaJson = JSON.parse(metaDry.stdout.trim());
  assert.equal(metaJson.shell, false);
  assert.ok(metaJson.args.includes(metaArg));
});

test("A4: run-claude.mjs defaults to sonnet, honors PAPERCLIP_CLAUDE_MODEL/EFFORT, and avoids duplicate --model", () => {
  const defRes = spawnSync(process.execPath, [CLAUDE_ADAPTER, "--dry-run"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_CLAUDE_MODEL: "", PAPERCLIP_CLAUDE_EFFORT: "" },
  });
  assert.equal(defRes.status, 0, defRes.stderr);
  const defJson = JSON.parse(defRes.stdout.trim());
  assert.equal(defJson.model, "sonnet");
  assert.ok(defJson.args.includes("--model"));
  assert.ok(defJson.args.includes("sonnet"));

  const ovRes = spawnSync(process.execPath, [CLAUDE_ADAPTER, "--dry-run"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_CLAUDE_MODEL: "haiku", PAPERCLIP_CLAUDE_EFFORT: "low" },
  });
  assert.equal(ovRes.status, 0, ovRes.stderr);
  const ovJson = JSON.parse(ovRes.stdout.trim());
  assert.equal(ovJson.model, "haiku");
  assert.equal(ovJson.effort, "low");
  assert.ok(ovJson.args.includes("haiku"));
  assert.ok(ovJson.args.includes("--effort"));
  assert.ok(ovJson.args.includes("low"));

  const explicitRes = spawnSync(
    process.execPath,
    [CLAUDE_ADAPTER, "--dry-run", "--prompt", "check", "--model", "opus"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(explicitRes.status, 0, explicitRes.stderr);
  const explicitJson = JSON.parse(explicitRes.stdout.trim());
  assert.equal(explicitJson.args.filter((a) => a === "--model").length, 1);
  assert.ok(explicitJson.args.includes("opus"));
});

test("A4: run-agy.mjs and run-hermes-local.mjs honor verified CLI model/effort env overrides", () => {
  const agyDef = spawnSync(process.execPath, [AGY_ADAPTER, "--dry-run"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_AGY_MODEL: "", PAPERCLIP_AGY_EFFORT: "" },
  });
  assert.equal(agyDef.status, 0, agyDef.stderr);
  const agyDefJson = JSON.parse(agyDef.stdout.trim());
  assert.equal(agyDefJson.args.includes("--model"), false);
  assert.equal(agyDefJson.args.includes("--effort"), false);

  const agyOv = spawnSync(process.execPath, [AGY_ADAPTER, "--dry-run"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_AGY_MODEL: "gemini-3.8-flash-medium", PAPERCLIP_AGY_EFFORT: "medium" },
  });
  assert.equal(agyOv.status, 0, agyOv.stderr);
  const agyOvJson = JSON.parse(agyOv.stdout.trim());
  assert.ok(agyOvJson.args.includes("--model"));
  assert.ok(agyOvJson.args.includes("gemini-3.8-flash-medium"));
  assert.ok(agyOvJson.args.includes("--effort"));
  assert.ok(agyOvJson.args.includes("medium"));

  const hlOv = spawnSync(process.execPath, [HERMES_LOCAL_ADAPTER, "--dry-run", "--prompt", "hi"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_HERMES_LOCAL_MODEL: "MiniMax-M3", PAPERCLIP_HERMES_LOCAL_REASONING: "medium" },
  });
  assert.equal(hlOv.status, 0, hlOv.stderr);
  const hlOvJson = JSON.parse(hlOv.stdout.trim());
  assert.ok(hlOvJson.args.includes("-m"));
  assert.ok(hlOvJson.args.includes("MiniMax-M3"));
  assert.ok(hlOvJson.args.includes("--reasoning"));
  assert.ok(hlOvJson.args.includes("medium"));

  // Ensure run-hermes-cloud.mjs --check still runs cleanly as a CLI script.
  const hcCheck = spawnSync(process.execPath, [HERMES_CLOUD_ADAPTER, "--check"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(hcCheck.status, 0, hcCheck.stderr);
  assert.equal(JSON.parse(hcCheck.stdout.trim()).wrapper, "run-hermes-cloud");
});

test("A4: run-codex.mjs defaults to danger-full-access + approval_policy=never and honors PAPERCLIP_CODEX_SANDBOX", () => {
  const codexAdapter = "C:\\Users\\joshs\\.paperclip\\adapters\\run-codex.mjs";
  const defRes = spawnSync(process.execPath, [codexAdapter, "--dry-run", "--prompt", "check"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_CODEX_SANDBOX: "", PAPERCLIP_CODEX_UNSAFE_BYPASS: "" },
  });
  assert.equal(defRes.status, 0, defRes.stderr);
  const defJson = JSON.parse(defRes.stdout.trim());
  assert.equal(defJson.sandbox, "danger-full-access");
  assert.ok(defJson.args.includes("--sandbox"));
  assert.ok(defJson.args.includes("danger-full-access"));
  assert.ok(defJson.args.includes('approval_policy="never"'));

  const ovRes = spawnSync(process.execPath, [codexAdapter, "--dry-run", "--prompt", "check"], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PAPERCLIP_CODEX_SANDBOX: "workspace-write", PAPERCLIP_CODEX_UNSAFE_BYPASS: "" },
  });
  assert.equal(ovRes.status, 0, ovRes.stderr);
  const ovJson = JSON.parse(ovRes.stdout.trim());
  assert.equal(ovJson.sandbox, "workspace-write");
  assert.ok(ovJson.args.includes("workspace-write"));

  const extraRes = spawnSync(process.execPath, [codexAdapter, "--dry-run", "--prompt", "check", "--search"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(extraRes.status, 0, extraRes.stderr);
  const extraJson = JSON.parse(extraRes.stdout.trim());
  assert.ok(extraJson.args.includes("--search"));
  assert.ok(extraJson.args.indexOf("--search") < extraJson.args.indexOf("check"));
});

test("P1-2: run-claude uses --permission-mode auto (never bypassPermissions) and run-agy passes --new-project", () => {
  const claudeDry = spawnSync(
    process.execPath,
    [CLAUDE_ADAPTER, "--dry-run", "--prompt", "check", "--permission-mode", "bypassPermissions", "--dangerously-skip-permissions"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(claudeDry.status, 0, claudeDry.stderr);
  const claudeJson = JSON.parse(claudeDry.stdout.trim());
  assert.equal(claudeJson.args.includes("bypassPermissions"), false);
  assert.equal(claudeJson.args.includes("--dangerously-skip-permissions"), false);
  const pmIdx = claudeJson.args.indexOf("--permission-mode");
  assert.ok(pmIdx !== -1 && claudeJson.args[pmIdx + 1] === "auto");

  const agyDry = spawnSync(process.execPath, [AGY_ADAPTER, "--dry-run", "--prompt", "check"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(agyDry.status, 0, agyDry.stderr);
  const agyJson = JSON.parse(agyDry.stdout.trim());
  assert.ok(agyJson.args.includes("--new-project"));
});

test("P1-2: run-openclaw waits < 900s provision-org timeout and openclaw-dpapi-task handles 50-msg window slide & pending on poll error", () => {
  const ocDry = spawnSync(process.execPath, [OPENCLAW_ADAPTER, "--dry-run", "--prompt", "ping", "--target", "cloud"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(ocDry.status, 0, ocDry.stderr);
  const ocJson = JSON.parse(ocDry.stdout.trim());
  const waitIdx = ocJson.args.indexOf("--wait");
  assert.ok(waitIdx !== -1);
  assert.ok(Number(ocJson.args[waitIdx + 1]) < 900);
  assert.ok(ocJson.timeoutMs < 900_000);

  const pyCode = [
    "import importlib.util, sys",
    "spec = importlib.util.spec_from_file_location('oc_dpapi', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "before = [{'id': f'm{i}', 'role': 'assistant' if i % 2 else 'user', 'content': f'msg {i}'} for i in range(50)]",
    "before_sigs = [mod.message_signature(m) for m in before]",
    "after = before[2:] + [{'id': 'm50', 'role': 'user', 'content': 'new prompt'}, {'id': 'm51', 'role': 'assistant', 'content': 'msg 49'}]",
    "new_msgs = mod.find_new_messages(after, before_sigs)",
    "assert [m['id'] for m in new_msgs] == ['m50', 'm51'], new_msgs",
    "print('OK_50_SLIDE')",
  ].join("\n");
  const pyRes = spawnSync("python", ["-B", "-c", pyCode, OPENCLAW_DPAPI_PY], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(pyRes.status, 0, pyRes.stderr);
  assert.match(pyRes.stdout, /OK_50_SLIDE/);
});

function runNodeAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("P1-2: all 6 local adapters skip unowned non-mention issues via pre-run ownsActiveIssue check", async () => {
  const unownedIssue = {
    id: "iss-unowned-1",
    identifier: "JOSA-998",
    companyId: "comp-regression-1",
    assigneeAgentId: "other-agent",
    status: "in_progress",
    executionRunId: "other-run",
    checkoutRunId: "other-run",
    description: "Unowned issue test",
  };
  await withMockPaperclip((method, url) => {
    if (method === "GET" && url === "/api/heartbeat-runs/run-regression-1") {
      return { body: { id: "run-regression-1", contextSnapshot: { issueId: unownedIssue.id, wakeReason: "issue_assigned" } } };
    }
    if (method === "GET" && url === `/api/issues/${unownedIssue.id}`) {
      return { body: unownedIssue };
    }
    if (method === "GET" && url.includes("/comments")) return { body: [] };
    if (method === "GET" && url.includes("/documents")) return { body: [] };
    return { status: 404, body: { error: "unexpected" } };
  }, async () => {
    for (const adapter of [
      CODEX_ADAPTER,
      CLAUDE_ADAPTER,
      AGY_ADAPTER,
      GROK_ADAPTER,
      HERMES_LOCAL_ADAPTER,
      OPENCLAW_ADAPTER,
    ]) {
      const res = await runNodeAsync([adapter], process.env);
      assert.equal(res.status, 0, `${adapter} stderr=${res.stderr}`);
      const out = JSON.parse(res.stdout.trim());
      assert.equal(out.skipped, "issue_not_owned", `${adapter} output=${res.stdout}`);
    }
  });
});

test("OpenClaw regression: refusal, clarification, uncertainty, and error replies never resolve as done", () => {
  const nonClosingCases = [
    {
      label: "refusal",
      reply: "I cannot complete this task because I do not have write access to that repository.",
      expectedStatus: "blocked",
      expectedDisposition: "blocked",
    },
    {
      label: "unable",
      reply: "Unable to verify the deployment; the remote endpoint is unreachable.",
      expectedStatus: "blocked",
      expectedDisposition: "blocked",
    },
    {
      label: "missing_param",
      reply: "Missing required file path in the request.",
      expectedStatus: "blocked",
      expectedDisposition: "blocked",
    },
    {
      label: "error_prefix",
      reply: "Error: command failed with exit code 1.",
      expectedStatus: "blocked",
      expectedDisposition: "blocked",
    },
    {
      label: "issue_blocked_marker",
      reply: "JOSA-456 is blocked: waiting for credentials.",
      expectedStatus: "blocked",
      expectedDisposition: "blocked",
    },
    {
      label: "clarification_question",
      reply: "Which branch should I target before making edits?",
      expectedStatus: "needs_input",
      expectedDisposition: undefined,
    },
    {
      label: "clarification_phrase",
      reply: "Please clarify whether you want Option A or Option B before I proceed.",
      expectedStatus: "needs_input",
      expectedDisposition: undefined,
    },
    {
      label: "uncertainty",
      reply: "I'm not sure if the migration ran cleanly; still checking the logs.",
      expectedStatus: "incomplete",
      expectedDisposition: undefined,
    },
    {
      label: "partial_wip",
      reply: "Step 1 finished; remaining steps are work in progress and not yet verified.",
      expectedStatus: "incomplete",
      expectedDisposition: undefined,
    },
    {
      label: "pending_status",
      reply: "Queued for worker execution.",
      expectedStatus: "incomplete",
      expectedDisposition: undefined,
    },
  ];

  for (const tc of nonClosingCases) {
    // Even with ok: true and no status (tray route shape), must NEVER resolve as done.
    const trayEval = evaluateOpenClawOutput({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ ok: true, model: "gpt-test", reply: tc.reply }),
      issueIdentifier: "JOSA-456",
      target: "local",
    });
    assert.equal(trayEval.explicitlyCompleted, false, `${tc.label} must not mark explicitlyCompleted`);
    assert.notEqual(trayEval.disposition, "done", `${tc.label} must not close issue as done`);
    assert.equal(trayEval.disposition, tc.expectedDisposition, `${tc.label} disposition mismatch`);

    // Even if a caller passed status: "done", refusal/question/incomplete replies must still be caught.
    const overriddenEval = evaluateOpenClawOutput({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ ok: true, status: "done", model: "gpt-test", reply: tc.reply }),
      issueIdentifier: "JOSA-456",
      target: "local",
    });
    assert.notEqual(overriddenEval.disposition, "done", `${tc.label} with status=done must not auto-close`);
  }

  // Genuine completions (including benign negations like "0 errors, 0 failed") still resolve as done.
  for (const doneReply of [
    "Completed the audit. All 12 tests passed (0 failed, 0 errors).",
    "Done. Updated config.json and verified health endpoint returns 200 OK.",
  ]) {
    const doneEval = evaluateOpenClawOutput({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ ok: true, status: "done", model: "gpt-test", reply: doneReply }),
      issueIdentifier: "JOSA-456",
      target: "local",
    });
    assert.equal(doneEval.explicitlyCompleted, true, `Genuine completion should pass: ${doneReply}`);
    assert.equal(doneEval.disposition, "done");

    const trayDoneEval = evaluateOpenClawOutput({
      exitCode: 0,
      timedOut: false,
      stdout: JSON.stringify({ ok: true, model: "gpt-test", reply: doneReply }),
      issueIdentifier: "JOSA-456",
      target: "local",
    });
    assert.equal(trayDoneEval.disposition, "done", `Tray route genuine completion should pass: ${doneReply}`);
  }

  // Structured status contract compatibility: explicit blocked/needs_input/pending/done.
  assert.equal(
    evaluateOpenClawOutput({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, status: "blocked", reply: "Waiting on upstream" }),
    }).disposition,
    "blocked",
  );
  assert.equal(
    evaluateOpenClawOutput({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, status: "needs_input", reply: "Need branch name" }),
    }).disposition,
    undefined,
  );
  assert.equal(
    evaluateOpenClawOutput({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, status: "done" }),
    }).disposition,
    undefined, // An empty reply never closes a task (A3-11).
  );

  assert.equal(classifyOpenClawReply('{"status":"blocked","reason":"missing token"}'), "blocked");
  assert.equal(classifyOpenClawReply('{"ok":false,"error":"failed"}'), "blocked");
  assert.equal(classifyOpenClawReply("All checks passed."), "done");

  // Python openclaw-dpapi-task.py classify_reply_status parity check.
  const pyCode = [
    "import importlib.util, json, sys",
    "spec = importlib.util.spec_from_file_location('oc_dpapi', sys.argv[1])",
    "mod = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(mod)",
    "cases = json.loads(sys.argv[2])",
    "for c in cases:",
    "    got = mod.classify_reply_status(c['reply'])",
    "    assert got == c['expectedStatus'], (c['label'], got, c['expectedStatus'])",
    "assert mod.classify_reply_status('Partial text', stop_reason='length') == 'incomplete'",
    "assert mod.classify_reply_status('Any text', stop_reason='error') == 'blocked'",
    "assert mod.classify_reply_status('All 12 tests passed (0 failed, 0 errors).') == 'done'",
    "print('OK_DPAPI_CLASSIFY')",
  ].join("\n");
  const pyRes = spawnSync("python", ["-B", "-c", pyCode, OPENCLAW_DPAPI_PY, JSON.stringify(nonClosingCases)], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(pyRes.status, 0, pyRes.stderr);
  assert.match(pyRes.stdout, /OK_DPAPI_CLASSIFY/);
});

test("CLI wrapper regression: preceding CLI flags do not bypass Paperclip PHI guard or dry-run mode", () => {
  const syntheticPhiPrompt = `Synthetic record for Mrs Jane Citizen ${"UM" + "RN"} 9999999`;
  const wrappers = [
    { name: "run-codex", file: CODEX_ADAPTER, precedingFlags: ["--search"] },
    { name: "run-claude", file: CLAUDE_ADAPTER, precedingFlags: ["--model", "opus"] },
    { name: "run-grok", file: GROK_ADAPTER, precedingFlags: ["-m", "grok-4.7"] },
    { name: "run-agy", file: AGY_ADAPTER, precedingFlags: ["--model", "gemini-3.8-flash-medium"] },
  ];

  for (const w of wrappers) {
    const phiRes = spawnSync(
      process.execPath,
      [w.file, ...w.precedingFlags, "--prompt", syntheticPhiPrompt],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(phiRes.status, 2, `${w.name} should block PHI when flags precede --prompt (stderr=${phiRes.stderr})`);
    assert.match(phiRes.stderr, /Blocked dispatch due to sensitive marker: patient_identifier_umrn/);
    assert.equal(phiRes.stdout.trim(), "");

    const dryRes = spawnSync(
      process.execPath,
      [w.file, ...w.precedingFlags, "--dry-run", "--prompt", "safe check"],
      { encoding: "utf8", windowsHide: true },
    );
    assert.equal(dryRes.status, 0, `${w.name} dry-run failed: ${dryRes.stderr}`);
    const dryJson = JSON.parse(dryRes.stdout.trim());
    assert.equal(dryJson.wrapper, w.name);
    assert.equal(dryJson.shell, false);
    assert.ok(dryJson.args.includes("safe check"));
  }
});

test("reviews labelled for Hermes Cloud are not routed to a local coding agent", () => {
  const issue = {
    id: "33333333-3333-4333-8333-333333333333",
    title: "Independent code review of a pull request",
    description: "Review only: read the TypeScript changes in the pull request and report the findings here.",
  };
  assert.equal(shouldAutoRouteLocalCoding(issue, issue.description), true, "unlabelled wording still routes");
  for (const kvLabels of [
    { kind: "review" },
    { kind: " Review " },
    { reviewer: "hermes-cloud" },
    { kind: "check", reviewer: "Hermes-Cloud" },
  ]) {
    assert.equal(shouldAutoRouteLocalCoding({ ...issue, kvLabels }, issue.description), false, JSON.stringify(kvLabels));
  }
  for (const kvLabels of [{}, null, { kind: "build" }, { reviewer: "codex" }, { for: "hermes-cloud" }]) {
    assert.equal(shouldAutoRouteLocalCoding({ ...issue, kvLabels }, issue.description), true, JSON.stringify(kvLabels));
  }
});
