#!/usr/bin/env node
/**
 * Staged Paperclip server upgrade orchestrator (F15).
 *
 * Default mode is DRY-RUN: prints the full step plan and executes zero mutating commands.
 * Pass --execute explicitly to run the mutating pipeline:
 *   preflight -> backup -> [optional orphan-drain hook] -> install -> patch -> restart -> health
 * If install, patch, restart, or health fails during --execute, rolls back automatically:
 *   restore previous version -> re-apply rollback patches (if any) -> restart -> health check.
 *
 * Usage:
 *   node tools/patch-compat/upgrade-paperclip-staged.mjs --target-version <ver> [options]
 *
 * Options:
 *   --target-version <ver>    Required pinned @paperclipai/server version (strict semver)
 *   --current-version <ver>   Current installed version (defaults to reading package.json)
 *   --runtime-dir <dir>       Paperclip runtime dir (default: /home/paperclip/.paperclip/runtime)
 *   --backup-dir <dir>        Directory for rollback backups (default: /root/audit-fix-backups/paperclip-upgrade)
 *   --service <name>          systemd unit name (default: paperclip.service)
 *   --health-url <url>        Health probe URL (default: http://127.0.0.1:3100/api/health)
 *   --health-attempts <n>     Number of health check attempts (default: 10)
 *   --health-delay-ms <ms>    Delay between health check attempts (default: 2000)
 *   --orphan-drain-cmd <cmd>  Optional pre-upgrade orphan drain hook command (NOT implemented here; M4 owns it)
 *   --patches <csv>           Comma-separated patch script paths to re-apply after install
 *   --rollback-patches <csv>  Optional comma-separated patch scripts to re-apply on rollback (defaults to --patches)
 *   --compat-report <file>    Optional JSON report from check-patches.mjs; blocks install if broken patches remain
 *   --json                    Print machine-readable JSON result
 *   --execute                 Actually execute mutating steps (default is dry-run)
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const SERVICE_RE = /^[A-Za-z0-9_.@-]+$/;

const DEFAULT_RUNTIME_DIR = "/home/paperclip/.paperclip/runtime";
const DEFAULT_BACKUP_DIR = "/root/audit-fix-backups/paperclip-upgrade";
const DEFAULT_SERVICE = "paperclip.service";
const DEFAULT_HEALTH_URL = "http://127.0.0.1:3100/api/health";

export function parseUpgradeArgs(argv) {
  const opts = {
    targetVersion: null,
    currentVersion: null,
    runtimeDir: DEFAULT_RUNTIME_DIR,
    backupDir: DEFAULT_BACKUP_DIR,
    service: DEFAULT_SERVICE,
    healthUrl: DEFAULT_HEALTH_URL,
    healthAttempts: 10,
    healthDelayMs: 2000,
    orphanDrainCmd: null,
    patches: [],
    rollbackPatches: null,
    compatReport: null,
    allowUnverifiedSha: false,
    json: false,
    execute: false,
  };
  const readVal = (arg, idx) => {
    const eq = arg.indexOf("=");
    if (eq !== -1) return [arg.slice(eq + 1), idx];
    if (idx + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
    return [argv[idx + 1], idx + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") {
      opts.execute = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--allow-unverified-sha") {
      opts.allowUnverifiedSha = true;
    } else if (arg === "--target-version" || arg.startsWith("--target-version=")) {
      [opts.targetVersion, i] = readVal(arg, i);
    } else if (arg === "--current-version" || arg.startsWith("--current-version=")) {
      [opts.currentVersion, i] = readVal(arg, i);
    } else if (arg === "--runtime-dir" || arg.startsWith("--runtime-dir=")) {
      [opts.runtimeDir, i] = readVal(arg, i);
    } else if (arg === "--backup-dir" || arg.startsWith("--backup-dir=")) {
      [opts.backupDir, i] = readVal(arg, i);
    } else if (arg === "--service" || arg.startsWith("--service=")) {
      [opts.service, i] = readVal(arg, i);
    } else if (arg === "--health-url" || arg.startsWith("--health-url=")) {
      [opts.healthUrl, i] = readVal(arg, i);
    } else if (arg === "--health-attempts" || arg.startsWith("--health-attempts=")) {
      let raw;
      [raw, i] = readVal(arg, i);
      opts.healthAttempts = Number(raw);
    } else if (arg === "--health-delay-ms" || arg.startsWith("--health-delay-ms=")) {
      let raw;
      [raw, i] = readVal(arg, i);
      opts.healthDelayMs = Number(raw);
    } else if (arg === "--orphan-drain-cmd" || arg.startsWith("--orphan-drain-cmd=")) {
      [opts.orphanDrainCmd, i] = readVal(arg, i);
    } else if (arg === "--patches" || arg.startsWith("--patches=")) {
      let raw;
      [raw, i] = readVal(arg, i);
      opts.patches = raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--rollback-patches" || arg.startsWith("--rollback-patches=")) {
      let raw;
      [raw, i] = readVal(arg, i);
      opts.rollbackPatches = raw.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (arg === "--compat-report" || arg.startsWith("--compat-report=")) {
      [opts.compatReport, i] = readVal(arg, i);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function validateOptions(opts) {
  if (!opts.targetVersion || !SEMVER_RE.test(opts.targetVersion)) {
    throw new Error(`Invalid or missing --target-version (must be exact semver): ${opts.targetVersion ?? "(missing)"}`);
  }
  if (opts.currentVersion && !SEMVER_RE.test(opts.currentVersion)) {
    throw new Error(`Invalid --current-version (must be exact semver): ${opts.currentVersion}`);
  }
  if (!SERVICE_RE.test(opts.service)) {
    throw new Error(`Invalid --service unit name: ${opts.service}`);
  }
  if (!Number.isInteger(opts.healthAttempts) || opts.healthAttempts < 1) {
    throw new Error(`Invalid --health-attempts: ${opts.healthAttempts}`);
  }
  if (!Number.isFinite(opts.healthDelayMs) || opts.healthDelayMs < 0) {
    throw new Error(`Invalid --health-delay-ms: ${opts.healthDelayMs}`);
  }
  let healthUrlObj;
  try {
    healthUrlObj = new URL(opts.healthUrl);
  } catch {
    throw new Error(`Invalid --health-url: ${opts.healthUrl}`);
  }
  if (!["http:", "https:"].includes(healthUrlObj.protocol)) {
    throw new Error(`Unsupported --health-url protocol: ${healthUrlObj.protocol}`);
  }
  const invocationCwd = path.resolve(opts.cwd ?? process.cwd());
  const absRuntime = path.resolve(invocationCwd, opts.runtimeDir);
  const absBackup = path.resolve(invocationCwd, opts.backupDir);
  if (absBackup === absRuntime || absBackup.startsWith(absRuntime + path.sep)) {
    throw new Error(`--backup-dir must be outside --runtime-dir (${absBackup} vs ${absRuntime})`);
  }
}

function defaultRunCommand(step) {
  if (step.backupArchive) {
    fs.mkdirSync(path.dirname(step.backupArchive), { recursive: true });
  }
  if (step.shell === true) {
    return execFileSync("/bin/sh", ["-c", step.command], {
      cwd: step.cwd,
      env: step.env ?? process.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  return execFileSync(step.cmd, step.args, {
    cwd: step.cwd,
    env: step.env ?? process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

async function defaultCheckHealth(url, { attempts, delayMs }) {
  let lastError = "unknown";
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (res.ok) return { ok: true, status: res.status, attempt: i };
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err?.message || String(err);
    }
    if (i < attempts && delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return { ok: false, error: lastError, attempts };
}

function defaultReadJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function buildPatchCommand(patchPath, runtimeDir, backupDir, allowUnverifiedSha = false, invocationCwd = process.cwd()) {
  const resolvedPatchPath = path.resolve(invocationCwd, patchPath);
  const args = [resolvedPatchPath];
  const base = path.basename(resolvedPatchPath);
  if (base === "ensure-mcp-task-ops-patch.mjs") {
    args.push("--runtime-dir", runtimeDir, "--backup-dir", path.join(backupDir, "mcp-task-ops"), "--apply");
    if (allowUnverifiedSha) args.push("--allow-unverified-sha");
  } else if (base === "patch-claude-process-quota.mjs") {
    args.push("--apply", path.join(runtimeDir, "node_modules", "@paperclipai", "server", "dist", "adapters", "process", "execute.js"));
  }
  return {
    cmd: process.execPath,
    args,
    env: {
      ...process.env,
      PAPERCLIP_RUNTIME_DIR: runtimeDir,
      PAPERCLIP_PATCH_BACKUP_DIR: path.join(backupDir, base.replace(/\.mjs$/, "")),
    },
  };
}

function formatStepCommand(step) {
  if (step.shell) return `/bin/sh -c ${JSON.stringify(step.command)}`;
  if (step.kind === "health") return `GET ${step.url} (expect 2xx, attempts=${step.attempts})`;
  return [step.cmd, ...(step.args ?? [])].join(" ");
}

export function buildPlan(opts, currentVersion) {
  const invocationCwd = path.resolve(opts.cwd ?? process.cwd());
  const runtimeDir = path.resolve(invocationCwd, opts.runtimeDir);
  const backupDir = path.resolve(invocationCwd, opts.backupDir);
  const stamp = opts.backupStamp ?? "upgrade-backup";
  const snapshotFile = path.join(backupDir, `runtime-manifest-${stamp}.json`);
  const backupArchive = path.join(backupDir, `paperclip-runtime-${currentVersion ?? "unknown"}-${stamp}.tgz`);
  const patchEnvBackupDir = path.join(backupDir, "patches");

  const steps = [
    {
      name: "preflight",
      mutating: false,
      kind: "preflight",
      description: `Verify target @paperclipai/server@${opts.targetVersion}, current version (${currentVersion ?? "unknown"}), backup dir, and compat report`,
    },
    {
      name: "backup",
      mutating: true,
      kind: "command",
      cmd: "tar",
      args: ["-czf", backupArchive, "-C", runtimeDir, "package.json", "package-lock.json", "node_modules/@paperclipai/server"],
      cwd: runtimeDir,
      description: `Archive current runtime server package and lockfile to ${backupArchive} (manifest: ${snapshotFile})`,
      snapshotFile,
      backupArchive,
    },
  ];

  if (opts.orphanDrainCmd) {
    steps.push({
      name: "orphan-drain",
      mutating: true,
      kind: "command",
      shell: true,
      command: opts.orphanDrainCmd,
      cwd: runtimeDir,
      description: "Run caller-supplied orphan-drain hook before upgrading (owned by M4)",
    });
  }

  steps.push({
    name: "install",
    mutating: true,
    kind: "command",
    cmd: "npm",
    args: ["install", "--save-exact", `@paperclipai/server@${opts.targetVersion}`],
    cwd: runtimeDir,
    description: `Install pinned @paperclipai/server@${opts.targetVersion}`,
  });

  for (const patchPath of opts.patches) {
    const spec = buildPatchCommand(patchPath, runtimeDir, patchEnvBackupDir, Boolean(opts.allowUnverifiedSha), invocationCwd);
    steps.push({
      name: `patch:${patchPath}`,
      phase: "patch",
      mutating: true,
      kind: "command",
      cmd: spec.cmd,
      args: spec.args,
      env: spec.env,
      cwd: runtimeDir,
      description: `Re-apply overlay ${patchPath}`,
    });
  }

  steps.push({
    name: "restart",
    mutating: true,
    kind: "command",
    cmd: "systemctl",
    args: ["restart", opts.service],
    description: `Restart ${opts.service}`,
  });

  steps.push({
    name: "health",
    mutating: false,
    kind: "health",
    url: opts.healthUrl,
    attempts: opts.healthAttempts,
    delayMs: opts.healthDelayMs,
    description: `Verify ${opts.healthUrl} responds HTTP 2xx`,
  });

  const rollbackPatchList = opts.rollbackPatches ?? opts.patches;
  const rollbackSteps = [];
  if (currentVersion) {
    rollbackSteps.push({
      name: "rollback:restore-version",
      mutating: true,
      kind: "command",
      cmd: "npm",
      args: ["install", "--save-exact", `@paperclipai/server@${currentVersion}`],
      cwd: runtimeDir,
      description: `Reinstall previous pinned @paperclipai/server@${currentVersion}`,
    });
    for (const patchPath of rollbackPatchList) {
      const spec = buildPatchCommand(patchPath, runtimeDir, path.join(backupDir, "rollback-patches"), Boolean(opts.allowUnverifiedSha), invocationCwd);
      rollbackSteps.push({
        name: `rollback:patch:${patchPath}`,
        mutating: true,
        kind: "command",
        cmd: spec.cmd,
        args: spec.args,
        env: spec.env,
        cwd: runtimeDir,
        description: `Re-apply overlay ${patchPath} after rollback`,
      });
    }
    rollbackSteps.push({
      name: "rollback:restart",
      mutating: true,
      kind: "command",
      cmd: "systemctl",
      args: ["restart", opts.service],
      description: `Restart ${opts.service} on rolled-back version`,
    });
    rollbackSteps.push({
      name: "rollback:health",
      mutating: false,
      kind: "health",
      url: opts.healthUrl,
      attempts: opts.healthAttempts,
      delayMs: opts.healthDelayMs,
      description: `Verify ${opts.healthUrl} recovers after rollback`,
    });
  }

  return { steps, rollbackSteps };
}

export async function runStagedUpgrade(opts, deps = {}) {
  validateOptions(opts);
  const existsSync = deps.existsSync ?? fs.existsSync;
  const readJson = deps.readJson ?? defaultReadJson;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const checkHealth = deps.checkHealth ?? defaultCheckHealth;
  const invocationCwd = path.resolve(opts.cwd ?? process.cwd());
  const runtimeDir = path.resolve(invocationCwd, opts.runtimeDir);

  let currentVersion = opts.currentVersion;
  if (!currentVersion) {
    const installedPkgPath = path.join(runtimeDir, "node_modules", "@paperclipai", "server", "package.json");
    if (existsSync(installedPkgPath)) {
      const pkg = readJson(installedPkgPath);
      if (typeof pkg?.version === "string" && SEMVER_RE.test(pkg.version)) {
        currentVersion = pkg.version;
      }
    }
  }

  let compatCheck = null;
  if (opts.compatReport) {
    const compatReportPath = path.resolve(invocationCwd, opts.compatReport);
    if (!existsSync(compatReportPath)) {
      throw new Error(`Compat report not found: ${opts.compatReport}`);
    }
    const report = readJson(compatReportPath);
    const brokenServer = (report.patches ?? []).filter((p) => p.classification === "server" && p.status === "broken");
    compatCheck = {
      version: report.version ?? null,
      brokenCount: brokenServer.length,
      brokenPatches: brokenServer.map((p) => p.path),
    };
  }

  const { steps, rollbackSteps } = buildPlan({ ...opts, cwd: invocationCwd }, currentVersion);
  const formattedPlan = steps.map((s) => ({ name: s.name, mutating: s.mutating, command: formatStepCommand(s), description: s.description }));
  const formattedRollback = rollbackSteps.map((s) => ({ name: s.name, mutating: s.mutating, command: formatStepCommand(s), description: s.description }));

  if (!opts.execute) {
    return {
      ok: true,
      mode: "dry-run",
      currentVersion: currentVersion ?? null,
      targetVersion: opts.targetVersion,
      compatCheck,
      plan: formattedPlan,
      rollbackPlan: formattedRollback,
      executedSteps: [],
      rolledBack: false,
      rollbackSteps: [],
    };
  }

  // Preflight guards before any mutating command executes.
  if (!currentVersion) {
    throw new Error("Preflight failed: current @paperclipai/server version unknown (pass --current-version or point --runtime-dir at an installed runtime)");
  }
  if (compatCheck && compatCheck.version && compatCheck.version !== opts.targetVersion) {
    throw new Error(`Preflight failed: compat report is for ${compatCheck.version}, not target ${opts.targetVersion}`);
  }
  if (compatCheck && compatCheck.brokenCount > 0) {
    throw new Error(`Preflight failed: compat report lists ${compatCheck.brokenCount} broken server patch(es): ${compatCheck.brokenPatches.join(", ")}`);
  }

  const executedSteps = [];
  let mutatingStarted = false;
  let failedStep = null;
  let failureError = null;

  for (const step of steps) {
    if (step.kind === "preflight") {
      executedSteps.push({ name: step.name, ok: true });
      continue;
    }
    try {
      if (step.kind === "health") {
        const res = await checkHealth(step.url, { attempts: step.attempts, delayMs: step.delayMs });
        if (!res.ok) throw new Error(`Health check failed: ${res.error}`);
        executedSteps.push({ name: step.name, ok: true, status: res.status ?? 200 });
      } else {
        if (step.name !== "backup" && step.name !== "orphan-drain") {
          mutatingStarted = true;
        }
        await runCommand(step);
        executedSteps.push({ name: step.name, ok: true });
      }
    } catch (err) {
      failedStep = step.name;
      failureError = err?.message || String(err);
      executedSteps.push({ name: step.name, ok: false, error: failureError });
      break;
    }
  }

  if (!failedStep) {
    return {
      ok: true,
      mode: "execute",
      currentVersion,
      targetVersion: opts.targetVersion,
      compatCheck,
      plan: formattedPlan,
      rollbackPlan: formattedRollback,
      executedSteps,
      rolledBack: false,
      rollbackSteps: [],
    };
  }

  const executedRollback = [];
  let rolledBack = false;
  if (mutatingStarted && rollbackSteps.length > 0) {
    rolledBack = true;
    for (const rStep of rollbackSteps) {
      try {
        if (rStep.kind === "health") {
          const res = await checkHealth(rStep.url, { attempts: rStep.attempts, delayMs: rStep.delayMs });
          if (!res.ok) throw new Error(`Rollback health check failed: ${res.error}`);
          executedRollback.push({ name: rStep.name, ok: true, status: res.status ?? 200 });
        } else {
          await runCommand(rStep);
          executedRollback.push({ name: rStep.name, ok: true });
        }
      } catch (err) {
        rolledBack = false;
        executedRollback.push({ name: rStep.name, ok: false, error: err?.message || String(err) });
        break;
      }
    }
  }

  return {
    ok: false,
    mode: "execute",
    currentVersion,
    targetVersion: opts.targetVersion,
    compatCheck,
    failedStep,
    error: failureError,
    plan: formattedPlan,
    rollbackPlan: formattedRollback,
    executedSteps,
    rolledBack,
    rollbackSteps: executedRollback,
  };
}

function renderHuman(result) {
  const lines = [
    `upgrade-paperclip-staged: mode=${result.mode} current=${result.currentVersion ?? "unknown"} target=${result.targetVersion} ok=${result.ok}`,
  ];
  if (result.compatCheck) {
    lines.push(`compat-check: version=${result.compatCheck.version} broken=${result.compatCheck.brokenCount}`);
  }
  lines.push("plan:");
  for (const s of result.plan) {
    lines.push(`  - [${s.name}] ${s.command ?? s.description}`);
  }
  if (result.rollbackPlan.length > 0 && result.mode === "dry-run") {
    lines.push("rollback-plan:");
    for (const s of result.rollbackPlan) {
      lines.push(`  - [${s.name}] ${s.command ?? s.description}`);
    }
  }
  if (result.failedStep) {
    lines.push(`failed-step: ${result.failedStep} (${result.error})`);
    lines.push(`rolled-back: ${result.rolledBack}`);
  }
  return lines.join("\n") + "\n";
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const opts = parseUpgradeArgs(process.argv.slice(2));
    const result = await runStagedUpgrade(opts);
    if (opts.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    } else {
      process.stdout.write(renderHuman(result));
    }
    process.exitCode = result.ok ? 0 : 1;
  } catch (err) {
    console.error(`upgrade-paperclip-staged: ${err.message}`);
    process.exitCode = 2;
  }
}
