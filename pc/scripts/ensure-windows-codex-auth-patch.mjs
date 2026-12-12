import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  CODEX_BACKUP_DIR,
  DEFAULT_RUNTIME_DIR,
  MCP_REFRESH_V2_MARKER,
  MCP_REFRESH_V3_MARKER,
  backupLiveFile,
  createDurablePrpSpec,
  createOauthOfflineRefreshSpec,
  isLiveRuntimeTarget,
  parsePatchCliArgs,
  runNodeSyntaxCheck,
  selfTestDurablePrp,
  serverDistFromRuntime,
} from "./patch-common.mjs";

const { mode: CLI_MODE, runtimeDir: RUNTIME_DIR } = parsePatchCliArgs(process.argv.slice(2));
const SERVER_DIST = serverDistFromRuntime(RUNTIME_DIR);
const LIVE_SERVER_DIST = serverDistFromRuntime(DEFAULT_RUNTIME_DIR);
const BACKUP_DIR = CODEX_BACKUP_DIR;

const WIN_CODEX_MARKER = "/* PAPERCLIP_WINDOWS_CODEX_AUTH_PATCH_V1 */";
const WIN32_WSL_DOT_RUNNER_MARKER = "/* PAPERCLIP_WIN32_WSL_DOT_RUNNER_PATCH_V1 */";
const DOT_RESPONSE_PUB_MARKER = "/* PAPERCLIP_DOT_RESPONSE_PUBLICATION_PATCH_V1 */";
const DOT_TERMINAL_RECONCILE_MARKER = "/* PAPERCLIP_DOT_TERMINAL_RECONCILE_PATCH_V1 */";
const MCP_REFRESH_MARKER = "/* PAPERCLIP_MCP_OFFLINE_REFRESH_PATCH_V1 */";
const PATCH_VERSION = 8;

const TARGETS = {
  browserLogin: path.join(SERVER_DIST, "services", "local-ai-browser-login.js"),
  credentialFile: path.join(SERVER_DIST, "services", "local-ai-credential-file.js"),
  discovery: path.join(SERVER_DIST, "services", "public-mcp", "discovery.js"),
  publicMcp: path.join(SERVER_DIST, "routes", "public-mcp.js"),
  oauth: path.join(SERVER_DIST, "services", "public-mcp", "oauth.js"),
  durablePrp: path.join(SERVER_DIST, "vendor", "paperclip-runner", "control-plane", "durable-prp-control-plane.js"),
  nativeSessionExecutor: path.join(SERVER_DIST, "services", "native-runtime", "native-session-executor.js"),
  heartbeatRunSummary: path.join(SERVER_DIST, "services", "heartbeat-run-summary.js"),
  nativeRunFinalizer: path.join(SERVER_DIST, "services", "native-runtime", "native-run-finalizer.js"),
  nativeResponsePresentationQuery: path.join(SERVER_DIST, "services", "native-runtime", "native-response-presentation-query.js"),
  heartbeat: path.join(SERVER_DIST, "services", "heartbeat.js"),
};

const SPECS = [
  {
    key: "browserLogin",
    file: TARGETS.browserLogin,
    marker: WIN_CODEX_MARKER,
    apply(source) {
      let updated = source;
      if (!updated.includes('import { existsSync } from "node:fs";')) {
        const anchor = /import path from "node:path";\r?\n/;
        if (!anchor.test(updated)) return { ok: false, anchor: "browserLogin.imports" };
        updated = updated.replace(
          anchor,
          `import path from "node:path";\nimport { existsSync } from "node:fs";\nimport { createRequire } from "node:module";\n`
        );
      }

      if (!updated.includes("function resolveWindowsCodexLaunch(")) {
        const helperAnchor = /export function startLocalBrowserLogin\(provider, home\) \{/;
        if (!helperAnchor.test(updated)) return { ok: false, anchor: "browserLogin.helper" };
        const helperBlock = `${WIN_CODEX_MARKER}
function resolveWindowsCodexLaunch(args) {
    const candidates = [
        process.env.APPDATA ? path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : "",
        process.env.USERPROFILE ? path.join(process.env.USERPROFILE, "AppData", "Roaming", "npm", "node_modules", "@openai", "codex", "bin", "codex.js") : "",
    ].filter(Boolean);
    const codexJs = candidates.find((candidate) => existsSync(candidate));
    if (!codexJs)
        return null;
    try {
        const req = createRequire(codexJs);
        const isArm64 = process.arch === "arm64";
        const pkgName = isArm64 ? "@openai/codex-win32-arm64" : "@openai/codex-win32-x64";
        const targetTriple = isArm64 ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
        const pkgJsonPath = req.resolve(\`\${pkgName}/package.json\`);
        const nativeExe = path.join(path.dirname(pkgJsonPath), "vendor", targetTriple, "bin", "codex.exe");
        if (existsSync(nativeExe)) {
            return { command: nativeExe, launchArgs: args };
        }
    }
    catch {
        // Fall back to Node + codex.js below when platform package resolution fails.
    }
    return { command: process.execPath, launchArgs: [codexJs, ...args] };
}
export function startLocalBrowserLogin(provider, home) {`;
        updated = updated.replace(helperAnchor, helperBlock);
      }

      const startAnchor = /([ \t]*async start\(_command, onData\) \{\r?\n)([ \t]*let executable = "claude";)/;
      if (!startAnchor.test(updated)) return { ok: false, anchor: "browserLogin.driverStart" };
      updated = updated.replace(
        startAnchor,
        `$1            if (process.platform === "win32" && provider === "openai") {
                const winLaunch = resolveWindowsCodexLaunch(args);
                if (!winLaunch) {
                    state.error = "Codex browser sign-in requires an installed Windows Codex CLI (@openai/codex). Install it and start sign-in again.";
                    throw new Error("Browser login runtime unavailable");
                }
                if (controller.signal.aborted)
                    throw new Error("Local sign-in cancelled before launch");
                const env = { ...process.env,
                    ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "",
                    OPENAI_API_KEY: "", CODEX_API_KEY: "",
                    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
                    CODEX_HOME: home,
                    BROWSER: "true",
                };
                return new Promise((resolve, reject) => {
                    child = spawn(winLaunch.command, winLaunch.launchArgs, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
                    child.stdout.on("data", (bytes) => onData(bytes.toString("utf8")));
                    // Provider output may contain secrets. Never log or retain stderr.
                    child.stderr.resume();
                    child.once("error", () => {
                        state.error = "Codex browser sign-in failed to start the Windows Codex CLI. Ensure @openai/codex is installed and start sign-in again.";
                        reject(new Error("Browser login terminal unavailable"));
                    });
                    child.once("close", (exitCode) => resolve({ exitCode }));
                });
            }
$2`
      );

      const stopDisposeAnchor = /stop\(\) \{ child\?\.kill\("SIGTERM"\); \},\r?\n[ \t]*async dispose\(\) \{ child\?\.kill\("SIGTERM"\); \},/;
      if (stopDisposeAnchor.test(updated)) {
        updated = updated.replace(
          stopDisposeAnchor,
          `stop() { try { child?.kill("SIGTERM"); } catch {} },\n        async dispose() { try { child?.kill("SIGTERM"); } catch {} },`
        );
      }

      return { ok: true, updated };
    },
  },
  {
    key: "credentialFile",
    file: TARGETS.credentialFile,
    marker: WIN_CODEX_MARKER,
    apply(source) {
      let updated = source;
      const topAnchor = /import \{ openRunnerApiWorkspaceFile \} from "\.\/native-runtime\/runner-api-files\.js";\r?\nconst MAX_CREDENTIAL_BYTES = 64 \* 1024;/;
      if (!topAnchor.test(updated)) return { ok: false, anchor: "credentialFile.imports" };
      updated = updated.replace(
        topAnchor,
        `${WIN_CODEX_MARKER}
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { openRunnerApiWorkspaceFile } from "./native-runtime/runner-api-files.js";
const MAX_CREDENTIAL_BYTES = 64 * 1024;`
      );

      const fnAnchor = /(export async function readLocalAiCredentialFile\(filename\) \{\r?\n)/;
      if (!fnAnchor.test(updated)) return { ok: false, anchor: "credentialFile.readFn" };
      updated = updated.replace(
        fnAnchor,
        `$1    if (process.platform === "win32") {
        if (!isAbsolute(filename))
            throw new Error("Workspace file must have a canonical absolute path");
        const linkStat = await lstat(filename);
        if (linkStat.isSymbolicLink() || !linkStat.isFile() || linkStat.size > MAX_CREDENTIAL_BYTES) {
            throw new Error("Invalid credential file");
        }
        const file = await open(filename, constants.O_RDONLY);
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > MAX_CREDENTIAL_BYTES) {
                throw new Error("Invalid credential file");
            }
            const bytes = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
            let size = 0;
            while (size < bytes.length) {
                const read = await file.read(bytes, size, bytes.length - size, size);
                if (!read.bytesRead)
                    break;
                size += read.bytesRead;
            }
            if (size > MAX_CREDENTIAL_BYTES)
                throw new Error("Invalid credential file");
            return bytes.subarray(0, size).toString("utf8");
        }
        finally {
            await file.close();
        }
    }
`
      );
      return { ok: true, updated };
    },
  },
  {
    key: "discovery",
    file: TARGETS.discovery,
    marker: MCP_REFRESH_MARKER,
    apply(source) {
      const anchor = /scopes_supported: dot \? scopes : scopes\.slice\(0, 3\)/;
      if (!anchor.test(source)) return { ok: false, anchor: "discovery.scopesSupported" };
      const updated = source.replace(anchor, `${MCP_REFRESH_MARKER} scopes_supported: scopes`);
      return { ok: true, updated };
    },
  },
  {
    key: "publicMcp",
    file: TARGETS.publicMcp,
    marker: MCP_REFRESH_V2_MARKER,
    apply(source) {
      const anchor =
        /agentConnection \? (?:DOT_RUNNER_MCP_SCOPES\.join\(" "\)|"paperclip:agent") : "paperclip:read paperclip:write paperclip:configure(?: offline_access" \/\* PAPERCLIP_MCP_OFFLINE_REFRESH_PATCH_V1 \*\/|")/;
      if (!anchor.test(source)) return { ok: false, anchor: "publicMcp.wwwAuthenticate" };
      const updated = source.replace(
        anchor,
        `agentConnection ? "paperclip:agent offline_access" : "paperclip:read paperclip:write paperclip:configure offline_access" ${MCP_REFRESH_V2_MARKER}`
      );
      return { ok: true, updated };
    },
  },
  createOauthOfflineRefreshSpec(RUNTIME_DIR),
  createDurablePrpSpec(RUNTIME_DIR),
  {
    key: "nativeSessionExecutor",
    file: TARGETS.nativeSessionExecutor,
    marker: WIN32_WSL_DOT_RUNNER_MARKER,
    apply(source) {
      const anchor =
        /([ \t]*const remoteDot = target\.kind === "remote"\r?\n[ \t]*\? await prepareRemoteExternalRunner\(\{ input, target, runner: remoteCommandRunner, root,\r?\n[ \t]*identity: \{ runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,\r?\n[ \t]*runId: input\.execution\.binding\.runId, normalizedSessionId: nativeSessionKey\(input\.execution\),\r?\n[ \t]*turnId: `turn-\$\{input\.execution\.binding\.runId\}`, itemId: `item-\$\{input\.execution\.binding\.runId\}` \} \}\)\r?\n)([ \t]*): null;/;
      if (!anchor.test(source)) return { ok: false, anchor: "nativeSessionExecutor.remoteDot" };
      const updated = source.replace(
        anchor,
        `$1$2: process.platform === "win32" ${WIN32_WSL_DOT_RUNNER_MARKER}
$2? await (await import("file:///C:/Users/joshs/.paperclip/scripts/win32-wsl-dot-runner.mjs")).prepareWslExternalRunner({
$2    input, root,
$2    identity: { runnerInstanceId: effectiveRunnerInstanceId, environmentLeaseId: effectiveEnvironmentLeaseId,
$2        runId: input.execution.binding.runId, normalizedSessionId: nativeSessionKey(input.execution),
$2        turnId: \`turn-\${input.execution.binding.runId}\`, itemId: \`item-\${input.execution.binding.runId}\` },
$2    nativeRunnerCheckpointRegistration, nativeRunnerCheckpointPersistence, detachNativeSessionsForRestart,
$2  })
$2: null;`
      );
      return { ok: true, updated };
    },
  },
  {
    key: "heartbeatRunSummary",
    file: TARGETS.heartbeatRunSummary,
    marker: DOT_RESPONSE_PUB_MARKER,
    apply(source) {
      const fnAnchor = /export function readCompletedAssistantMessageCandidate\(input\) \{[\s\S]*?return \{\r?\n[ \t]*seq: input\.seq,[\s\S]*?\r?\n[ \t]*\};\r?\n\}/;
      if (!fnAnchor.test(source)) return { ok: false, anchor: "heartbeatRunSummary.readCompletedAssistantMessageCandidate" };
      const replacement = `export function readCompletedAssistantMessageCandidate(input) {
    ${DOT_RESPONSE_PUB_MARKER}
    const prpEvent = record(input.prpEvent);
    const payload = record(prpEvent.payload);
    const item = record(payload.item);
    const kind = payload.kind ?? item.kind ?? item.type;
    const channel = payload.channel ?? item.channel ?? (item.phase === "final_answer" ? "final" : undefined);
    const rawText = typeof payload.text === "string" ? payload.text : item.text;
    if (kind !== "agentMessage" && kind !== "assistant_message") {
        return null;
    }
    if (channel !== "final" && channel !== "unknown") {
        return null;
    }
    const itemId = typeof prpEvent.itemId === "string" ? prpEvent.itemId
        : typeof payload.itemId === "string" ? payload.itemId
            : typeof item.id === "string" ? item.id : null;
    const proposed = itemId !== null && input.proposedItemIds?.has(itemId) === true;
    const text = readCommentText(typeof rawText === "string" && proposed ? withoutProposedPlanBlock(rawText) : rawText);
    if (!text)
        return null;
    return {
        seq: input.seq,
        text,
        sourceEventId: readCommentText(prpEvent.sourceEventId),
        channel,
        ...(isBoundedRunEventText(rawText) ? { bounded: true } : {}),
    };
}`;
      return { ok: true, updated: source.replace(fnAnchor, () => replacement) };
    },
  },
  {
    key: "nativeRunFinalizer",
    file: TARGETS.nativeRunFinalizer,
    marker: DOT_RESPONSE_PUB_MARKER,
    apply(source) {
      const col = "${heartbeatRunEvents.payload}";
      const kindSql =
        "sql `coalesce(" + col + " #>> '{prpEvent,payload,kind}', " + col + " #>> '{prpEvent,payload,item,kind}', " + col + " #>> '{prpEvent,payload,item,type}') in ('agentMessage', 'assistant_message')`";
      const chanExpr =
        "coalesce(" + col + " #>> '{prpEvent,payload,channel}', " + col + " #>> '{prpEvent,payload,item,channel}', case when " + col + " #>> '{prpEvent,payload,item,phase}' = 'final_answer' then 'final' else null end)";
      const convRe =
        /sql `\$\{heartbeatRunEvents\.payload\} #>> '\{prpEvent,payload,kind\}' = 'agentMessage'`, currentConversation\r?\n([ \t]*)\? inArray\(sql `\$\{heartbeatRunEvents\.payload\} #>> '\{prpEvent,payload,channel\}'`, \["final", "unknown"\]\)\r?\n([ \t]*): sql `\$\{heartbeatRunEvents\.payload\} #>> '\{prpEvent,payload,channel\}' = 'final'`/;
      if (convRe.test(source)) {
        return {
          ok: true,
          updated: source.replace(
            convRe,
            (_m, ind1, ind2) =>
              `${DOT_RESPONSE_PUB_MARKER} ${kindSql}, currentConversation\n${ind1}? inArray(sql \`${chanExpr}\`, ["final", "unknown"])\n${ind2}: sql \`${chanExpr} = 'final'\``
          ),
        };
      }
      const target =
        "sql `" + col + " #>> '{prpEvent,payload,kind}' = 'agentMessage'`, sql `" + col + " #>> '{prpEvent,payload,channel}' = 'final'`";
      if (!source.includes(target)) return { ok: false, anchor: "nativeRunFinalizer.finalAgentMessageSql" };
      const replacement =
        DOT_RESPONSE_PUB_MARKER + " " + kindSql + ", sql `" + chanExpr + " = 'final'`";
      return { ok: true, updated: source.replace(target, () => replacement) };
    },
  },
  {
    key: "nativeResponsePresentationQuery",
    file: TARGETS.nativeResponsePresentationQuery,
    marker: DOT_RESPONSE_PUB_MARKER,
    apply(source) {
      const col = "${heartbeatRunEvents.payload}";
      const target =
        "sql `" + col + " #>> '{prpEvent,payload,kind}' = 'agentMessage'`, sql `" + col + " #>> '{prpEvent,payload,channel}' = 'final'`, sql `" + col + " #>> '{prpEvent,payload,text}' ~ '[^[:space:]]'`";
      if (!source.includes(target)) return { ok: false, anchor: "nativeResponsePresentationQuery.finalAgentMessageSql" };
      const replacement =
        DOT_RESPONSE_PUB_MARKER + " " +
        "sql `coalesce(" + col + " #>> '{prpEvent,payload,kind}', " + col + " #>> '{prpEvent,payload,item,kind}', " + col + " #>> '{prpEvent,payload,item,type}') in ('agentMessage', 'assistant_message')`, " +
        "sql `coalesce(" + col + " #>> '{prpEvent,payload,channel}', " + col + " #>> '{prpEvent,payload,item,channel}', case when " + col + " #>> '{prpEvent,payload,item,phase}' = 'final_answer' then 'final' else null end) = 'final'`, " +
        "sql `coalesce(" + col + " #>> '{prpEvent,payload,text}', " + col + " #>> '{prpEvent,payload,item,text}') ~ '[^[:space:]]'`";
      return { ok: true, updated: source.replace(target, () => replacement) };
    },
  },
  {
    key: "heartbeatDotTerminalReconcile",
    file: TARGETS.heartbeat,
    marker: DOT_TERMINAL_RECONCILE_MARKER,
    apply(source) {
      const target = [
        "        canStartNewExternalBotWork: async (agent) => {",
        '            if (agent.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== "grok_bot")',
        "                return true;",
      ].join("\n");
      const targetCrlf = target.replace(/\n/g, "\r\n");
      const matched = source.includes(target) ? target : source.includes(targetCrlf) ? targetCrlf : null;
      if (!matched) return { ok: false, anchor: "heartbeat.canStartNewExternalBotWork" };
      const eol = matched.includes("\r\n") ? "\r\n" : "\n";
      const replacement = [
        "        canStartNewExternalBotWork: async (agent) => {",
        `            ${DOT_TERMINAL_RECONCILE_MARKER}`,
        '            if (agent.adapterType === "paperclip_runner" && agent.adapterConfig.provider === "openai_dot") {',
        "                const dotBindingId = readNonEmptyString(agent.adapterConfig.dotBindingId);",
        "                if (dotBindingId) {",
        "                    await dotRunnerBroker(db).reconcileTerminalAssignments(agent.companyId, agent.id, dotBindingId).catch((err) => {",
        '                        logger.warn({ err, agentId: agent.id, bindingId: dotBindingId }, "Dot terminal assignment reconciliation deferred");',
        "                    });",
        "                }",
        "                return true;",
        "            }",
        '            if (agent.adapterType !== "paperclip_runner" || agent.adapterConfig.provider !== "grok_bot")',
        "                return true;",
      ].join(eol);
      return { ok: true, updated: source.replace(matched, () => replacement) };
    },
  },
];

function checkMode() {
  const details = {};
  let allOk = true;
  for (const spec of SPECS) {
    if (!fs.existsSync(spec.file)) {
      details[spec.key] = { ok: false, status: "missing" };
      allOk = false;
      continue;
    }
    const syntax = runNodeSyntaxCheck(spec.file);
    if (!syntax.ok) {
      details[spec.key] = { ok: false, status: "syntax-error" };
      allOk = false;
      continue;
    }
    const source = fs.readFileSync(spec.file, "utf8");
    const hasMarker = source.includes(spec.marker);
    details[spec.key] = { ok: hasMarker, status: hasMarker ? "patched" : "missing-marker" };
    if (!hasMarker) allOk = false;
  }
  console.log(JSON.stringify({ ok: allOk, status: allOk ? "patched" : "unpatched", version: PATCH_VERSION, details }));
  process.exit(allOk ? 0 : 1);
}

function applyMode() {
  const results = {};
  let changedCount = 0;

  for (const spec of SPECS) {
    if (!fs.existsSync(spec.file)) {
      console.error(JSON.stringify({ ok: false, status: "missing-target", key: spec.key, version: PATCH_VERSION }));
      process.exit(2);
    }
    const original = fs.readFileSync(spec.file, "utf8");
    if (original.includes(spec.marker)) {
      const syntax = runNodeSyntaxCheck(spec.file);
      if (syntax.ok) {
        results[spec.key] = "already-patched";
        continue;
      }
    }

    const res = spec.apply(original);
    if (!res.ok || !res.updated.includes(spec.marker)) {
      console.error(JSON.stringify({ ok: false, status: "upstream-drift", key: spec.key, anchor: res.anchor ?? "marker", version: PATCH_VERSION }));
      process.exit(2);
    }

    let backupPath = null;
    if (isLiveRuntimeTarget(spec.file, path.join(LIVE_SERVER_DIST, path.relative(SERVER_DIST, spec.file)))) {
      backupPath = backupLiveFile(spec.file, BACKUP_DIR, path.basename(spec.file, ".js"), original);
    }

    fs.writeFileSync(spec.file, res.updated, "utf8");
    const syntax = runNodeSyntaxCheck(spec.file);
    if (!syntax.ok) {
      fs.writeFileSync(spec.file, original, "utf8");
      console.error(JSON.stringify({ ok: false, status: "syntax-error-restored", key: spec.key, backupPath, version: PATCH_VERSION }));
      process.exit(1);
    }
    changedCount += 1;
    results[spec.key] = "patched";
  }

  console.log(JSON.stringify({
    ok: true,
    status: changedCount > 0 ? "patched" : "already-patched",
    version: PATCH_VERSION,
    results,
  }));
  process.exit(0);
}

async function selfTestMode() {
  for (const spec of SPECS) {
    if (!fs.existsSync(spec.file)) {
      console.log(JSON.stringify({ ok: false, status: "missing", key: spec.key, version: PATCH_VERSION }));
      process.exit(1);
    }
    const source = fs.readFileSync(spec.file, "utf8");
    if (!source.includes(spec.marker)) {
      console.log(JSON.stringify({ ok: false, status: "unpatched", key: spec.key, version: PATCH_VERSION }));
      process.exit(1);
    }
    const syntax = runNodeSyntaxCheck(spec.file);
    if (!syntax.ok) {
      console.log(JSON.stringify({ ok: false, status: "syntax-error", key: spec.key, version: PATCH_VERSION }));
      process.exit(1);
    }
  }

  // 1. Test Windows device-auth spawn + URL/code parse without exposing the live code.
  const { startLocalBrowserLogin } = await import(pathToFileURL(TARGETS.browserLogin).href);
  const loginTmp = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-codex-selftest-"));
  let loginPromptOk = false;
  let loginState = null;
  try {
    fs.writeFileSync(path.join(loginTmp, "config.toml"), 'cli_auth_credentials_store = "file"\n', "utf8");
    loginState = startLocalBrowserLogin("openai", loginTmp);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (
        loginState.authorizationUrl === "https://auth.openai.com/codex/device" &&
        typeof loginState.code === "string" &&
        /^[A-Za-z0-9]{4}-[A-Za-z0-9]{5}$/.test(loginState.code)
      ) {
        loginPromptOk = true;
        break;
      }
      if (loginState.outcome === "failure" || loginState.error) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  } finally {
    try {
      loginState?.abort();
    } catch {
      // Best-effort abort.
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    fs.rmSync(loginTmp, { recursive: true, force: true });
  }

  // 2. Test Windows bounded credential reader (accepts normal file, rejects >64KB file).
  const { readLocalAiCredentialFile } = await import(pathToFileURL(TARGETS.credentialFile).href);
  const credTmp = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-cred-selftest-"));
  let credSmallOk = false;
  let credLargeRejected = false;
  try {
    const smallPath = path.join(credTmp, "auth.json");
    const largePath = path.join(credTmp, "too-big.json");
    fs.writeFileSync(smallPath, '{"ok":true}', "utf8");
    fs.writeFileSync(largePath, "x".repeat(65 * 1024), "utf8");
    const readBack = await readLocalAiCredentialFile(smallPath);
    credSmallOk = readBack === '{"ok":true}';
    try {
      await readLocalAiCredentialFile(largePath);
    } catch {
      credLargeRejected = true;
    }
  } finally {
    fs.rmSync(credTmp, { recursive: true, force: true });
  }

  // 3. Test OAuth discovery advertises offline_access.
  const { mcpDiscoveryDocuments } = await import(pathToFileURL(TARGETS.discovery).href);
  const docs = mcpDiscoveryDocuments({
    origin: "https://paperclip-hub.joshsimpson.workers.dev",
    authorizationOrigin: "https://paperclip-hub.joshsimpson.workers.dev",
    profiles: ["personal-mcp"],
  });
  const resourceDoc = docs.find((d) => d.path === "/.well-known/oauth-protected-resource")?.document;
  const discoveryOfflineAccessOk = Array.isArray(resourceDoc?.scopes_supported) && resourceDoc.scopes_supported.includes("offline_access");

  // 4. Test durable PRP canonicalJson node limit (15k succeeds, >100k throws).
  let durablePrpJsonLimitOk = false;
  try {
    const prpCheck = await selfTestDurablePrp(TARGETS.durablePrp);
    durablePrpJsonLimitOk = Boolean(prpCheck.ok);
  } catch {
    durablePrpJsonLimitOk = false;
  }

  // 5. Test live Win32 -> WSL2 linux-x64 paperclip-runnerd listen_ws PRP handshake & clean shutdown.
  let wslDotRunnerHandshakeOk = false;
  const wslTmp = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-wsl-selftest-"));
  const testRunId = randomUUID();
  const testSessionId = `selftest-${testRunId}`;
  const testSessionHash = createHash("sha256").update(testSessionId).digest("hex");
  let registration = null;
  let core = null;
  let wslHomePath = null;
  process.env.PAPERCLIP_RUNTIME_DIR = RUNTIME_DIR;
  try {
    const { DurablePrpControlPlane, spawnRunner } = await import(pathToFileURL(TARGETS.durablePrp).href);
    const { readRunnerdArtifactBinding } = await import(
      pathToFileURL(path.join(SERVER_DIST, "vendor", "paperclip-runner", "index.js")).href
    );
    const { prepareWslExternalRunner, getWslHome } = await import(
      "file:///C:/Users/joshs/.paperclip/scripts/win32-wsl-dot-runner.mjs"
    );
    wslHomePath = getWslHome();
    const cpDir = path.join(wslTmp, "control-plane");
    fs.mkdirSync(cpDir, { recursive: true, mode: 0o700 });
    const testIdentity = {
      runnerInstanceId: `runner-${testRunId}`,
      environmentLeaseId: `lease-${testRunId}`,
      runId: testRunId,
      normalizedSessionId: testSessionId,
      turnId: `turn-${testRunId}`,
      itemId: `item-${testRunId}`,
    };
    const bridge = await prepareWslExternalRunner({
      input: {
        execution: {
          provider: { kind: "openai_dot" },
          binding: { runId: testRunId, companyId: "selftest-co", issueId: "selftest-issue" },
        },
      },
      root: wslTmp,
      identity: testIdentity,
    });
    if (bridge) {
      const artifact = readRunnerdArtifactBinding(bridge.runnerBinary);
      core = new DurablePrpControlPlane({
        identity: testIdentity,
        stateDirectory: cpDir,
        expectedRunnerVersion: artifact.version,
        expectedRunnerDigest: artifact.digest,
        connectionLeaseTtlMs: 60_000,
      });
      registration = await bridge.controlPlaneRegistration(core, testIdentity);
      const ticket = core.issueBootstrapTicket(60_000);
      await core.flushCheckpoint();
      const proc = spawnRunner({
        processLauncher: bridge.runnerProcessLauncher,
        connection: registration.connection,
        stateDirectory: bridge.runnerStateDirectory,
        identity: testIdentity,
        ticket,
        runnerBinaryPath: bridge.runnerBinary,
        runnerVersion: artifact.version,
        runnerDigest: artifact.digest,
        maxOutboxBytes: 1024 * 1024,
        p0ReserveBytes: 64 * 1024,
        maxRuntimeMs: 30_000,
        reconnectGraceMs: 15_000,
        environment: { PATH: process.env.PATH },
      });
      registration.activate();
      await registration.ready();
      core.queueCommand("runner.shutdown", {}, `shutdown_${testRunId}`, true);
      const exitResult = await Promise.race([
        proc.completion,
        new Promise((_, reject) => setTimeout(() => reject(new Error("wsl_selftest_shutdown_timeout")), 10_000)),
      ]);
      wslDotRunnerHandshakeOk = exitResult.code === 0;
    }
  } catch (err) {
    console.error("wslDotRunnerHandshakeOk error:", err?.message ?? err);
    wslDotRunnerHandshakeOk = false;
  } finally {
    await registration?.release?.().catch(() => {});
    await core?.stop?.().catch(() => {});
    fs.rmSync(wslTmp, { recursive: true, force: true });
    if (wslHomePath) {
      try {
        execFileSync(
          "wsl.exe",
          ["-d", process.env.PAPERCLIP_WSL_DISTRO || "Ubuntu", "--", "/bin/sh", "-c", 'rm -rf "$1"', "_", `${wslHomePath}/.paperclip-runner/sessions/${testSessionHash}`],
          { windowsHide: true, timeout: 10_000 }
        );
      } catch {
        // best-effort WSL temp cleanup
      }
    }
  }

  // 6. Test Dot nested payload.item & flat payload candidate parsing.
  let dotResponseCandidateOk = false;
  try {
    const { readCompletedAssistantMessageCandidate } = await import(pathToFileURL(TARGETS.heartbeatRunSummary).href);
    const nestedFinal = readCompletedAssistantMessageCandidate({
      seq: 8,
      prpEvent: {
        sourceEventId: "ev-dot-1",
        payload: { item: { id: "i1", type: "agentMessage", phase: "final_answer", text: "DOT-OK" }, provider: "openai_dot" },
      },
    });
    const flatFinal = readCompletedAssistantMessageCandidate({
      seq: 9,
      prpEvent: {
        sourceEventId: "ev-flat-1",
        payload: { kind: "agentMessage", channel: "final", text: "FLAT-OK" },
      },
    });
    const commentaryRejected = readCompletedAssistantMessageCandidate({
      seq: 10,
      prpEvent: {
        sourceEventId: "ev-commentary-1",
        payload: { item: { id: "i2", type: "agentMessage", phase: "commentary", text: "NOPE" }, provider: "openai_dot" },
      },
    });
    dotResponseCandidateOk =
      nestedFinal?.text === "DOT-OK" &&
      nestedFinal?.channel === "final" &&
      flatFinal?.text === "FLAT-OK" &&
      commentaryRejected === null;
  } catch {
    dotResponseCandidateOk = false;
  }

  // 7. Test Dot + personal permanent offline_access WWW-Authenticate & rotating null-expiry refresh markers.
  let dotAgentRefreshPatchOk = false;
  try {
    const publicMcpSrc = fs.readFileSync(TARGETS.publicMcp, "utf8");
    const oauthSrc = fs.readFileSync(TARGETS.oauth, "utf8");
    dotAgentRefreshPatchOk =
      publicMcpSrc.includes('"paperclip:agent offline_access"') &&
      publicMcpSrc.includes(MCP_REFRESH_V2_MARKER) &&
      oauthSrc.includes(MCP_REFRESH_V3_MARKER) &&
      oauthSrc.includes("permanentRotatingRefresh ? null");
  } catch {
    dotAgentRefreshPatchOk = false;
  }

  const allPassed =
    loginPromptOk &&
    credSmallOk &&
    credLargeRejected &&
    discoveryOfflineAccessOk &&
    durablePrpJsonLimitOk &&
    wslDotRunnerHandshakeOk &&
    dotResponseCandidateOk &&
    dotAgentRefreshPatchOk;
  console.log(JSON.stringify({
    ok: allPassed,
    status: "self-test",
    version: PATCH_VERSION,
    checks: {
      loginPromptOk,
      credSmallOk,
      credLargeRejected,
      discoveryOfflineAccessOk,
      durablePrpJsonLimitOk,
      wslDotRunnerHandshakeOk,
      dotResponseCandidateOk,
      dotAgentRefreshPatchOk,
    },
  }));
  process.exit(allPassed ? 0 : 1);
}

const mode = CLI_MODE;
if (mode === "check") {
  checkMode();
} else if (mode === "self-test") {
  await selfTestMode();
} else {
  applyMode();
}
