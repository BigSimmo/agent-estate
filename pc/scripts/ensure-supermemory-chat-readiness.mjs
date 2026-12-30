import fs from "node:fs";
import path from "node:path";

const SCRIPT_VERSION = 1;
const BACKUP_DIR = "C:\\Users\\joshs\\Backups\\claude-work\\paperclip-supermemory-readiness";

const PATHS = {
  claudeInstalledPlugins: "C:\\Users\\joshs\\.claude\\plugins\\installed_plugins.json",
  claudeSupermemoryCacheDir: "C:\\Users\\joshs\\.claude\\plugins\\cache\\supermemory-plugins\\supermemory",
  claudeSettings: "C:\\Users\\joshs\\.claude\\settings.json",
  antigravitySettings: "C:\\Users\\joshs\\.gemini\\antigravity-cli\\settings.json",
  antigravityHooks: "C:\\Users\\joshs\\.gemini\\config\\hooks.json",
  codexConfig: "C:\\Users\\joshs\\.codex\\config.toml",
  codexSupermemoryConfig: "C:\\Users\\joshs\\.codex\\supermemory.json",
  codexNativeProcessMode: "C:\\Users\\joshs\\.codex\\supermemory\\native-process-mode.py",
  codexPrivacyPolicy: "C:\\Users\\joshs\\.codex\\supermemory\\privacy-policy.cjs",
  grokHooks: "C:\\Users\\joshs\\.grok\\hooks\\supermemory.json",
  grokConfig: "C:\\Users\\joshs\\.grok\\config.toml",
  hermesConfig: "C:\\Users\\joshs\\AppData\\Local\\hermes\\config.yaml",
  hermesSupermemoryConfig: "C:\\Users\\joshs\\AppData\\Local\\hermes\\supermemory\\config.json",
  runClaude: "C:\\Users\\joshs\\.paperclip\\adapters\\run-claude.mjs",
};

const REQUIRED_CLAUDE_MCP_ALLOW = [
  "mcp__paperclip__paperclipAddComment",
  "mcp__paperclip__paperclipUpdateIssue",
  "mcp__paperclip__paperclipGetIssue",
  "mcp__plugin_supermemory_supermemory__recall",
  "mcp__plugin_supermemory_supermemory__memory",
];

const FULL_CLAUDE_MCP_ALLOW = [
  "mcp__paperclip__paperclipMe",
  "mcp__paperclip__paperclipInboxLite",
  "mcp__paperclip__paperclipListAgents",
  "mcp__paperclip__paperclipListSkills",
  "mcp__paperclip__paperclipGetAgent",
  "mcp__paperclip__paperclipListIssues",
  "mcp__paperclip__paperclipGetIssue",
  "mcp__paperclip__paperclipGetHeartbeatContext",
  "mcp__paperclip__paperclipListComments",
  "mcp__paperclip__paperclipGetComment",
  "mcp__paperclip__paperclipListIssueApprovals",
  "mcp__paperclip__paperclipListDocuments",
  "mcp__paperclip__paperclipGetDocument",
  "mcp__paperclip__paperclipListDocumentRevisions",
  "mcp__paperclip__paperclipListProjects",
  "mcp__paperclip__paperclipGetProject",
  "mcp__paperclip__paperclipListGoals",
  "mcp__paperclip__paperclipGetGoal",
  "mcp__paperclip__paperclipListApprovals",
  "mcp__paperclip__paperclipGetApproval",
  "mcp__paperclip__paperclipGetApprovalIssues",
  "mcp__paperclip__paperclipListApprovalComments",
  "mcp__paperclip__paperclipCreateIssue",
  "mcp__paperclip__paperclipUpdateIssue",
  "mcp__paperclip__paperclipCheckoutIssue",
  "mcp__paperclip__paperclipReleaseIssue",
  "mcp__paperclip__paperclipAddComment",
  "mcp__paperclip__paperclipUpsertIssueDocument",
  "mcp__paperclip__paperclipCreateApproval",
  "mcp__paperclip__paperclipAddApprovalComment",
  "mcp__paperclip__paperclipAskUserQuestions",
  "mcp__paperclip__paperclipRequestConfirmation",
  "mcp__plugin_supermemory_supermemory__memory",
  "mcp__plugin_supermemory_supermemory__recall",
  "mcp__plugin_supermemory_supermemory__listProjects",
  "mcp__plugin_supermemory_supermemory__whoAmI",
  "mcp__supermemory__search_memory",
  "mcp__supermemory__get_profile",
  "mcp__supermemory__list_documents",
  "mcp__supermemory__get_document",
  "mcp__supermemory__list_memories",
  "mcp__supermemory__list_spaces",
  "mcp__supermemory__who_am_i",
  "mcp__supermemory__add_memory",
];

function parseArgs(argv) {
  let mode = "apply";
  for (const arg of argv) {
    if (arg === "--check") {
      mode = "check";
    } else if (arg === "--self-test") {
      mode = "self-test";
    } else if (arg === "--apply") {
      mode = "apply";
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node ensure-supermemory-chat-readiness.mjs [--check|--self-test|--apply]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { mode };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function backupFileOnce(filePath, label) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(BACKUP_DIR, `${label}-${stamp}${path.extname(filePath) || ".bak"}`);
  fs.copyFileSync(filePath, dest);
  return dest;
}

function extractIniSection(text, sectionName) {
  const escaped = sectionName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const headerRe = new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`, "m");
  const m = headerRe.exec(text);
  if (!m) return "";
  const rest = text.slice(m.index + m[0].length);
  const nextHeader = rest.search(/^\s*\[[^\]]+\]/m);
  return nextHeader === -1 ? rest : rest.slice(0, nextHeader);
}

function resolveClaudeSupermemoryHooksPath() {
  if (fs.existsSync(PATHS.claudeInstalledPlugins)) {
    try {
      const installed = readJson(PATHS.claudeInstalledPlugins);
      const entries = installed?.plugins?.["supermemory@supermemory-plugins"];
      if (Array.isArray(entries)) {
        const userEntry = entries.find((e) => e?.scope === "user" && e?.installPath) || entries[0];
        if (userEntry?.installPath) {
          const cand = path.join(userEntry.installPath, "hooks", "hooks.json");
          if (fs.existsSync(cand)) return cand;
        }
      }
    } catch {
      // Fall through to cache directory scan.
    }
  }
  if (fs.existsSync(PATHS.claudeSupermemoryCacheDir)) {
    const dirs = fs
      .readdirSync(PATHS.claudeSupermemoryCacheDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({
        name: d.name,
        hooksPath: path.join(PATHS.claudeSupermemoryCacheDir, d.name, "hooks", "hooks.json"),
        mtimeMs: fs.statSync(path.join(PATHS.claudeSupermemoryCacheDir, d.name)).mtimeMs,
      }))
      .filter((d) => fs.existsSync(d.hooksPath))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    if (dirs.length > 0) return dirs[0].hooksPath;
  }
  return null;
}

function checkClaudeSupermemorySyncStop(apply) {
  const hooksPath = resolveClaudeSupermemoryHooksPath();
  if (!hooksPath) {
    return { name: "claude_supermemory_sync_stop", ok: false, healed: false, detail: "hooks.json not found" };
  }
  const doc = readJson(hooksPath);
  const stopBlocks = Array.isArray(doc?.hooks?.Stop) ? doc.hooks.Stop : [];
  let hasAsyncCapture = false;
  for (const block of stopBlocks) {
    for (const h of Array.isArray(block?.hooks) ? block.hooks : []) {
      if (typeof h?.command === "string" && h.command.includes("capture.js") && h.async === true) {
        hasAsyncCapture = true;
        if (apply) {
          delete h.async;
        }
      }
    }
  }
  if (!hasAsyncCapture) {
    return { name: "claude_supermemory_sync_stop", ok: true, healed: false, detail: `synchronous (${hooksPath})` };
  }
  if (!apply) {
    return { name: "claude_supermemory_sync_stop", ok: false, healed: false, detail: `Stop hook has async=true in ${hooksPath}` };
  }
  backupFileOnce(hooksPath, "claude-supermemory-hooks");
  fs.writeFileSync(hooksPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return { name: "claude_supermemory_sync_stop", ok: true, healed: true, detail: `removed async=true in ${hooksPath}` };
}

function isMcpToolAllowed(allowRules, toolName) {
  return allowRules.some((rule) => {
    if (typeof rule !== "string") return false;
    if (rule === toolName) return true;
    if (rule.endsWith("*")) {
      return toolName.startsWith(rule.slice(0, -1));
    }
    return false;
  });
}

function checkClaudeHeadlessMcpPermissions(apply) {
  if (!fs.existsSync(PATHS.claudeSettings)) {
    return { name: "claude_headless_mcp_permissions", ok: false, healed: false, detail: "settings.json not found" };
  }
  const doc = readJson(PATHS.claudeSettings);
  const allow = Array.isArray(doc?.permissions?.allow) ? doc.permissions.allow : [];
  const missingCore = REQUIRED_CLAUDE_MCP_ALLOW.filter((item) => !isMcpToolAllowed(allow, item));
  const missingAny = FULL_CLAUDE_MCP_ALLOW.filter((item) => !isMcpToolAllowed(allow, item));
  if (missingCore.length === 0 && missingAny.length === 0) {
    return { name: "claude_headless_mcp_permissions", ok: true, healed: false, detail: "scoped MCP tools allowed" };
  }
  if (missingCore.length === 0) {
    return { name: "claude_headless_mcp_permissions", ok: true, healed: false, detail: "core headless MCP tools allowed" };
  }
  if (!apply) {
    return { name: "claude_headless_mcp_permissions", ok: false, healed: false, detail: `missing: ${missingCore.join(", ")}` };
  }
  backupFileOnce(PATHS.claudeSettings, "claude-settings");
  doc.permissions = doc.permissions && typeof doc.permissions === "object" ? doc.permissions : {};
  doc.permissions.allow = [...allow, ...missingAny];
  fs.writeFileSync(PATHS.claudeSettings, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return { name: "claude_headless_mcp_permissions", ok: true, healed: true, detail: `added ${missingAny.length} MCP allow rule(s)` };
}

function checkAntigravityHeadlessMcpPermissions(apply) {
  const hooksOk =
    fs.existsSync(PATHS.antigravityHooks) &&
    fs.readFileSync(PATHS.antigravityHooks, "utf8").includes("supermemory_hook.py");
  if (!fs.existsSync(PATHS.antigravitySettings)) {
    return { name: "antigravity_headless_mcp_permissions", ok: false, healed: false, detail: "antigravity-cli/settings.json not found" };
  }
  const doc = readJson(PATHS.antigravitySettings);
  const allow = Array.isArray(doc?.permissions?.allow) ? doc.permissions.allow : [];
  const required = ["mcp(paperclip/*)", "mcp(supermemory/*)"];
  const missing = required.filter((r) => !allow.includes(r));
  if (missing.length === 0 && hooksOk) {
    return { name: "antigravity_headless_mcp_permissions", ok: true, healed: false, detail: "mcp(paperclip/*) & mcp(supermemory/*) + hook present" };
  }
  if (!hooksOk) {
    return { name: "antigravity_headless_mcp_permissions", ok: false, healed: false, detail: "supermemory_hook.py missing from hooks.json" };
  }
  if (!apply) {
    return { name: "antigravity_headless_mcp_permissions", ok: false, healed: false, detail: `missing: ${missing.join(", ")}` };
  }
  backupFileOnce(PATHS.antigravitySettings, "antigravity-cli-settings");
  doc.permissions = doc.permissions && typeof doc.permissions === "object" ? doc.permissions : {};
  doc.permissions.allow = [...allow, ...missing];
  fs.writeFileSync(PATHS.antigravitySettings, JSON.stringify(doc, null, 2) + "\n", "utf8");
  return { name: "antigravity_headless_mcp_permissions", ok: true, healed: true, detail: `added ${missing.join(", ")}` };
}

function checkCodexPaperclipAndSupermemory(apply) {
  if (!fs.existsSync(PATHS.codexConfig) || !fs.existsSync(PATHS.codexSupermemoryConfig)) {
    return { name: "codex_paperclip_env_passthrough", ok: false, healed: false, detail: "codex config.toml or supermemory.json missing" };
  }
  const tomlText = fs.readFileSync(PATHS.codexConfig, "utf8");
  const pclipSec = extractIniSection(tomlText, "mcp_servers.paperclip");
  const hasRunIdEnv = /\benv_vars\s*=.*PAPERCLIP_RUN_ID/.test(pclipSec);
  const hasApiKeyEnv = /\benv_vars\s*=.*PAPERCLIP_API_KEY/.test(pclipSec);
  const usesMcpHub = /\burl\s*=\s*["']http:\/\/127\.0\.0\.1:8746\/paperclip(?:\/codex)?["']/.test(pclipSec);
  const launcherPath = "C:\\Users\\joshs\\.gemini\\config\\launch-paperclip-mcp.mjs";
  const launcher = usesMcpHub && fs.existsSync(launcherPath) ? fs.readFileSync(launcherPath, "utf8") : "";
  // A shared URL has no caller-specific environment. Only dedicated clients can pass a run.
  const sharedHubOk = /\brunId:\s*null\b/.test(launcher) && !launcher.includes("resolveDynamicRunId");
  const envPassthroughOk = usesMcpHub ? sharedHubOk : hasRunIdEnv && hasApiKeyEnv;

  const smCfg = readJson(PATHS.codexSupermemoryConfig);
  const smCfgOk = smCfg?.captureEveryNTurns === 0 && smCfg?.recallMode === "direct";

  let nativeOk = false;
  let nativeHealed = false;
  if (fs.existsSync(PATHS.codexNativeProcessMode)) {
    let pyText = fs.readFileSync(PATHS.codexNativeProcessMode, "utf8");
    const hasCodexBin = pyText.includes("(?:codex|bin)/codex\\.exe");
    if (hasCodexBin) {
      nativeOk = true;
    } else if (apply && !hasCodexBin && pyText.includes("/vendor/[^/]+/bin/codex\\.exe")) {
      backupFileOnce(PATHS.codexNativeProcessMode, "codex-native-process-mode");
      pyText = pyText.replace("/vendor/[^/]+/bin/codex\\.exe", "/vendor/[^/]+/(?:codex|bin)/codex\\.exe");
      fs.writeFileSync(PATHS.codexNativeProcessMode, pyText, "utf8");
      nativeOk = true;
      nativeHealed = true;
    }
  }

  let policyOk = false;
  if (fs.existsSync(PATHS.codexPrivacyPolicy)) {
    const policyText = fs.readFileSync(PATHS.codexPrivacyPolicy, "utf8");
    policyOk = policyText.includes("stripInjectedWrappers") && policyText.includes("hasPrivateTag");
  }

  const ok = envPassthroughOk && smCfgOk && nativeOk && policyOk;
  const problems = [];
  if (!envPassthroughOk) problems.push("codex config.toml [mcp_servers.paperclip] requires dedicated env_vars passthrough or a shared hub without run inference");
  if (!smCfgOk) problems.push("codex supermemory.json captureEveryNTurns/recallMode mismatch");
  if (!nativeOk) problems.push("codex native-process-mode.py missing (?:codex|bin)/codex.exe matcher");
  if (!policyOk) problems.push("codex privacy-policy.cjs missing stripInjectedWrappers or hasPrivateTag guard");

  return {
    name: "codex_paperclip_env_passthrough",
    ok,
    healed: nativeHealed,
    detail: ok ? (usesMcpHub ? "shared hub without run attribution" : "env_vars passthrough") + " + direct recall + native process/privacy guards ready" : problems.join("; "),
  };
}

function checkGrokSingleWriter() {
  if (!fs.existsSync(PATHS.grokHooks) || !fs.existsSync(PATHS.grokConfig)) {
    return { name: "grok_supermemory_single_writer", ok: false, healed: false, detail: "grok hooks/config missing" };
  }
  const hookOk = fs.readFileSync(PATHS.grokHooks, "utf8").includes("supermemory_hook.py");
  const cfgText = fs.readFileSync(PATHS.grokConfig, "utf8");
  const pluginsSec = extractIniSection(cfgText, "plugins");
  const pluginDisabled = /\bdisabled\s*=\s*\[[^\]]*"supermemory"/i.test(pluginsSec);
  const ok = hookOk && pluginDisabled;
  return {
    name: "grok_supermemory_single_writer",
    ok,
    healed: false,
    detail: ok
      ? "supermemory_hook.py sole writer (built-in supermemory plugin disabled)"
      : `hookOk=${hookOk}, builtinDisabled=${pluginDisabled}`,
  };
}

function checkHermesLocalProvider() {
  if (!fs.existsSync(PATHS.hermesConfig) || !fs.existsSync(PATHS.hermesSupermemoryConfig)) {
    return { name: "hermes_local_supermemory_provider", ok: false, healed: false, detail: "hermes config missing" };
  }
  const yamlText = fs.readFileSync(PATHS.hermesConfig, "utf8");
  const memMatch = /^memory:\s*\r?\n((?:[ \t]+.*\r?\n)*)/m.exec(yamlText);
  const memBlock = memMatch ? memMatch[1] : "";
  const providerOk = /^\s+provider:\s*supermemory\b/m.test(memBlock);
  const smCfg = readJson(PATHS.hermesSupermemoryConfig);
  const smOk = smCfg?.auto_recall === true && smCfg?.auto_capture === true;
  const ok = providerOk && smOk;
  return {
    name: "hermes_local_supermemory_provider",
    ok,
    healed: false,
    detail: ok
      ? "memory.provider=supermemory, auto_recall=true, auto_capture=true"
      : `providerOk=${providerOk}, auto_recall=${smCfg?.auto_recall}, auto_capture=${smCfg?.auto_capture}`,
  };
}

function checkRunClaudeSessionPersistence() {
  if (!fs.existsSync(PATHS.runClaude)) {
    return { name: "run_claude_session_persistence", ok: false, healed: false, detail: "run-claude.mjs missing" };
  }
  const src = fs.readFileSync(PATHS.runClaude, "utf8");
  const hasFlag = src.includes("--no-session-persistence");
  return {
    name: "run_claude_session_persistence",
    ok: !hasFlag,
    healed: false,
    detail: hasFlag ? "--no-session-persistence found in run-claude.mjs" : "session persistence enabled",
  };
}

function main() {
  const { mode } = parseArgs(process.argv.slice(2));
  const apply = mode === "apply";

  const checks = [
    checkClaudeSupermemorySyncStop(apply),
    checkClaudeHeadlessMcpPermissions(apply),
    checkAntigravityHeadlessMcpPermissions(apply),
    checkCodexPaperclipAndSupermemory(apply),
    checkGrokSingleWriter(),
    checkHermesLocalProvider(),
    checkRunClaudeSessionPersistence(),
  ];

  const allOk = checks.every((c) => c.ok);
  const healedCount = checks.filter((c) => c.healed).length;
  const status = mode === "self-test" ? (allOk ? "self-test" : "drift") : !allOk ? "drift" : healedCount > 0 ? "healed" : "ok";

  console.log(
    JSON.stringify({
      ok: allOk,
      status,
      version: SCRIPT_VERSION,
      healedCount,
      checks,
    }),
  );
  process.exit(allOk ? 0 : 1);
}

main();
