import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";

function resolveTimeoutMs(defaultTimeoutMs) {
  const raw = process.env.PAPERCLIP_WRAPPER_TIMEOUT_MS?.trim();
  if (!raw) return defaultTimeoutMs;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultTimeoutMs;
}

function forceKillWindowsTree(pid) {
  if (process.platform !== "win32" || !pid || pid <= 0) return;
  try {
    execFile(
      "taskkill.exe",
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true },
      () => {},
    );
  } catch {
    // Best-effort cleanup after SIGTERM/SIGKILL.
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
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // GitHub App: agents' gh runs as bigsimmo-agents[bot] (undo: restore "env: process.env,")
    env: { ...process.env, PATH: `C:\\Users\\joshs\\.agent-bin;${process.env.PATH ?? process.env.Path ?? ""}`, Path: undefined },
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

  let nulStdinFd = null;
  let child;
  try {
    const childStdio =
      process.platform === "win32"
        ? ((nulStdinFd = openSync("\\\\.\\NUL", "r")), [nulStdinFd, "pipe", "pipe"])
        : spawnOptions.stdio;
    child = spawn(executable, fullArgs, { ...spawnOptions, stdio: childStdio });
  } finally {
    if (nulStdinFd !== null) {
      try {
        closeSync(nulStdinFd);
      } catch {
        // Ignore NUL descriptor cleanup errors.
      }
    }
  }

  child.stdout?.pipe(process.stdout);
  child.stderr?.pipe(process.stderr);

  let timedOut = false;
  let forceKillTimer = null;

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    process.stderr.write(
      `[paperclip-wrapper] Timeout after ${timeoutMs}ms; terminating ${executable}\n`,
    );
    try {
      child.kill("SIGTERM");
    } catch {
      // Child may already be exiting.
    }
    forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already dead.
        }
        forceKillWindowsTree(child.pid);
      }
    }, graceMs);
    forceKillTimer.unref?.();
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
    if (timedOut) {
      process.exit(124);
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
