import { spawnSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

function resolveTimeoutMs(defaultTimeoutMs) {
  const raw = process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS?.trim();
  if (!raw) return defaultTimeoutMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultTimeoutMs;
}

const windows = process.platform === "win32";

// GitHub App: agents' gh runs as bigsimmo-agents[bot] through the shim folder
// (docs/github-app-switch-20261219.md). Undo: return process.env unchanged.
function agentEnv() {
  if (!windows) return process.env;
  const shim = join(homedir(), ".agent-bin");
  if (!existsSync(shim)) return process.env;
  const { Path, ...rest } = process.env;
  return { ...rest, PATH: `${shim};${process.env.PATH ?? Path ?? ""}` };
}

// On Windows child.kill terminates the leader immediately. taskkill must
// get the still-live PID first so it can discover descendants.
function stopTree(child, signal) {
  if (!child.pid) return;
  if (windows) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true, stdio: "ignore", timeout: 5000 });
    if (result.status !== 0) child.kill("SIGKILL");
    return;
  }
  try { process.kill(-child.pid, signal); }
  catch (error) {
    if (error.code !== "ESRCH") child.kill(signal);
  }
}

/**
 * Spawn an agent CLI binary directly without shell interpolation.
 */
export function runCliWrapper({
  executable,
  prefixArgs = [],
  defaultTimeoutMs = 15 * 60 * 1000,
  graceMs = 5000,
}) {
  if (!existsSync(executable)) {
    process.stderr.write(`Executable not found: ${executable}\n`);
    process.exit(127);
  }

  const forwardedArgs = process.argv.slice(2);
  const fullArgs = [...prefixArgs, ...forwardedArgs];
  const timeoutMs = resolveTimeoutMs(defaultTimeoutMs);
  const spawnOptions = {
    shell: false,
    detached: !windows, // own process group, including descendants
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    env: agentEnv(),
  };

  if (process.env.PAPERCLIP_WRAPPER_DRY_RUN === "1") {
    process.stdout.write(
      `${JSON.stringify({
        executable,
        args: fullArgs,
        shell: spawnOptions.shell,
        stdin: spawnOptions.stdio[0],
        windowsHide: spawnOptions.windowsHide,
        timeoutMs,
      })}\n`,
    );
    process.exit(0);
  }

  const child = spawn(executable, fullArgs, spawnOptions);

  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);

  let interrupted;
  let forceKillTimer;
  const stop = (code) => {
    if (interrupted) return;
    interrupted = code;
    stopTree(child, "SIGTERM");
    if (!windows) forceKillTimer = setTimeout(() => stopTree(child, "SIGKILL"), graceMs);
  };
  process.on("SIGINT", () => stop(130));
  process.on("SIGTERM", () => stop(143));
  if (windows) process.on("SIGBREAK", () => stop(131));

  const timeoutTimer = setTimeout(() => {
    process.stderr.write(`[paperclip-wrapper] Timeout after ${timeoutMs}ms\n`);
    stop(124);
  }, timeoutMs);
  timeoutTimer.unref?.();

  const clearTimers = () => {
    clearTimeout(timeoutTimer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
  };

  child.on("error", (err) => {
    clearTimers();
    process.stderr.write(
      `[paperclip-wrapper] Failed to spawn ${executable}: ${err.message}\n`,
    );
    process.exit(1);
  });

  child.on("close", (code, signal) => {
    clearTimers();
    if (interrupted) {
      if (!windows) stopTree(child, "SIGKILL");
      process.exit(interrupted);
    }
    if (typeof code === "number") {
      process.exit(code);
    }
    process.stderr.write(
      `[paperclip-wrapper] ${executable} terminated by signal ${signal ?? "unknown"}\n`,
    );
    process.exit(1);
  });
}
