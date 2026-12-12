import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RUNTIME_DIR = path.resolve(process.env.PAPERCLIP_RUNTIME_DIR || "C:\\Users\\joshs\\.paperclip\\runtime");
const SERVER_DIST = path.join(RUNTIME_DIR, "node_modules", "@paperclipai", "server", "dist");
const { default: WebSocket } = await import(
  pathToFileURL(path.join(RUNTIME_DIR, "node_modules", "ws", "index.js")).href
);
const { WsJsonWireConnection } = await import(
  pathToFileURL(path.join(SERVER_DIST, "realtime", "runner-prp-outbound.js")).href
);
const LINUX_RUNNER_WIN_PATH = path.join(SERVER_DIST, "vendor", "paperclip-runner", "bin", "linux-x64", "paperclip-runnerd");
const WIN_NATIVE_RUNNER_PATH = path.join(SERVER_DIST, "vendor", "paperclip-runner", "bin", "win32-x64", "paperclip-runnerd.exe");
const WSL_DISTRO = process.env.PAPERCLIP_WSL_DISTRO || "Ubuntu";
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_DIAGNOSTIC_BYTES = 16_384;
const STARTUP_DEADLINE_MS = 60_000;
const RECONNECT_GRACE_MS = 15_000;
const RETRY_DELAY_MS = 150;
const LIVENESS_INTERVAL_MS = 20_000;
const LIVENESS_TIMEOUT_MS = 90_000;
const WSL_EXEC_TIMEOUT_MS = 60_000;

const wslHomeCache = new Map();

/** Converts a Windows path (e.g. C:\foo\bar) to a WSL mount path (/mnt/c/foo/bar). */
export function winPathToWsl(filePath) {
  if (typeof filePath !== "string") return filePath;
  const match = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(filePath);
  if (!match) return filePath;
  const drive = match[1].toLowerCase();
  const rest = (match[2] ?? "").replace(/\\/g, "/");
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/** Resolves and caches $HOME inside the target WSL distribution. */
export function getWslHome(distro = WSL_DISTRO) {
  const cached = wslHomeCache.get(distro);
  if (cached) return cached;
  const home = execFileSync("wsl.exe", ["-d", distro, "--", "/bin/sh", "-c", 'printf "%s" "$HOME"'], {
    encoding: "utf8",
    windowsHide: true,
    timeout: WSL_EXEC_TIMEOUT_MS,
  }).trim();
  if (!home || !home.startsWith("/")) {
    throw new Error(`wsl_home_unavailable: unexpected WSL HOME for distro ${distro}`);
  }
  wslHomeCache.set(distro, home);
  return home;
}

/** Allocates an ephemeral TCP port on 127.0.0.1 for WSL listen_ws forwarding. */
export function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (!port) reject(new Error("loopback_port_allocation_failed"));
        else resolve(port);
      });
    });
  });
}

function isReadableFile(filePath) {
  if (!filePath) return false;
  try {
    accessSync(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function asRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
}

function delay(ms, signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function sanitizeRunnerArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--fake-harness" || arg === "--fake-harness-script") {
      i += 1;
      continue;
    }
    out.push(winPathToWsl(arg));
  }
  return out;
}

async function openLoopbackSocket(url, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = new WebSocket(url, {
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_FRAME_BYTES,
      handshakeTimeout: 10_000,
    });
    const wire = new WsJsonWireConnection(socket);
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      socket.removeAllListeners("open");
      socket.removeAllListeners("error");
      socket.removeAllListeners("unexpected-response");
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      wire.close(1001);
      socket.terminate();
      reject(new Error("wsl_runner_connection_cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    socket.once("unexpected-response", (_req, res) => {
      if (settled) return;
      settled = true;
      res?.resume();
      cleanup();
      socket.terminate();
      reject(new Error(`wsl_runner_upgrade_rejected:${res?.statusCode ?? "unknown"}`));
    });
    socket.once("open", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(wire);
    });
    socket.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

async function waitForAuthenticated(wire, isAuthenticated, deadline, signal) {
  while (!signal.aborted && wire.socket.readyState === WebSocket.OPEN && Date.now() < deadline) {
    if (isAuthenticated()) return true;
    await delay(25, signal);
  }
  return false;
}

/**
 * Bridges external Paperclip runs (openai_dot, grok_bot, muse) on Windows to
 * the bundled linux-x64 paperclip-runnerd inside WSL2 via listen_ws.
 */
export async function prepareWslExternalRunner({
  input,
  root,
  identity,
  nativeRunnerCheckpointRegistration,
  nativeRunnerCheckpointPersistence,
  detachNativeSessionsForRestart,
}) {
  if (process.platform !== "win32") return null;
  if (isReadableFile(process.env.PAPERCLIP_RUNNER_BINARY) || isReadableFile(WIN_NATIVE_RUNNER_PATH)) {
    return null;
  }
  if (!isReadableFile(LINUX_RUNNER_WIN_PATH)) {
    return null;
  }

  const sessionHash = createHash("sha256").update(identity.normalizedSessionId).digest("hex");
  const wslHome = getWslHome(WSL_DISTRO);
  const wslStateDir = `${wslHome}/.paperclip-runner/sessions/${sessionHash}/runner`;
  const wslBinaryPath = winPathToWsl(LINUX_RUNNER_WIN_PATH);
  const providerKind = input?.execution?.provider?.kind ?? "openai_dot";
  const muse = providerKind === "muse";
  const checkpointFile = muse ? "muse-provider-state.json" : "dot-provider-state.json";
  const checkpointSchema = muse ? "paperclip.runner.muse-provider-state.v1" : "paperclip.runner.dot-provider-state.v1";

  const readProviderState = async () => {
    const uncPath = `\\\\wsl.localhost\\${WSL_DISTRO}${wslStateDir.replace(/\//g, "\\")}\\${checkpointFile}`;
    if (!existsSync(uncPath)) return null;
    if (statSync(uncPath).size > 32 * 1024 * 1024) {
      throw new Error(`${muse ? "muse" : "dot"}_provider_checkpoint_too_large`);
    }
    const state = asRecord(JSON.parse(readFileSync(uncPath, "utf8")));
    if (
      state.schema !== checkpointSchema ||
      state.runId !== identity.runId ||
      state.sessionId !== identity.normalizedSessionId ||
      state.turnId !== identity.turnId
    ) {
      throw new Error("dot_runner_checkpoint_authority_mismatch");
    }
    const runnerMirrorDir = path.join(root, "runner");
    mkdirSync(runnerMirrorDir, { recursive: true, mode: 0o700 });
    const saved = path.join(runnerMirrorDir, checkpointFile);
    const temporary = `${saved}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
    renameSync(temporary, saved);
    return state;
  };

  const runnerProcessLauncher = (spec) => {
    const linuxArgs = sanitizeRunnerArgs(spec.args ?? []);
    const existingWslEnv = process.env.WSLENV ? `${process.env.WSLENV}:` : "";
    const wslEnv = {
      ...process.env,
      PAPERCLIP_RUNNER_BOOTSTRAP_TICKET: spec.nativeRunner.ticket,
      WSLENV: `${existingWslEnv}PAPERCLIP_RUNNER_BOOTSTRAP_TICKET/u`,
    };
    const child = spawn(
      "wsl.exe",
      [
        "-d",
        WSL_DISTRO,
        "--exec",
        "/bin/sh",
        "-c",
        'install -d -m 700 "$1" && shift && exec "$@"',
        "_",
        wslStateDir,
        wslBinaryPath,
        ...linuxArgs,
      ],
      {
        windowsHide: true,
        env: wslEnv,
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    const startedAt = new Date().toISOString();
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      stdout = `${stdout}${chunk}`.slice(-MAX_DIAGNOSTIC_BYTES);
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-MAX_DIAGNOSTIC_BYTES);
      void input?.onLog?.("stderr", chunk);
    });
    if (child.pid) {
      void input?.onSpawn?.({ pid: child.pid, processGroupId: null, startedAt });
    }
    const completion = new Promise((resolveCompletion, rejectCompletion) => {
      child.once("error", rejectCompletion);
      child.once("exit", (code, signal) => {
        resolveCompletion({ code, signal, stdout, stderr });
      });
    });
    return { child, completion, processGroupId: null, startedAt };
  };

  const controlPlaneRegistration = async (authority, attachmentIdentity) => {
    if (
      input?.controllerPersistence &&
      input?.execution?.binding?.issueId &&
      nativeRunnerCheckpointRegistration &&
      nativeRunnerCheckpointPersistence
    ) {
      const persistence = nativeRunnerCheckpointPersistence(
        input.db,
        input.controllerPersistence.bootId,
        input.execution.binding.runId,
        detachNativeSessionsForRestart
      );
      await nativeRunnerCheckpointRegistration({
        ...persistence,
        binding: {
          companyId: input.execution.binding.companyId,
          issueId: input.execution.binding.issueId,
          runId: input.execution.binding.runId,
        },
      })(authority, attachmentIdentity);
    }

    const port = await allocateLoopbackPort();
    const runId = attachmentIdentity?.runId ?? identity.runId;
    const listenPath = `/api/runner/v1/connect/${runId}`;
    const wsUrl = `ws://127.0.0.1:${port}${listenPath}`;
    await input?.onLog?.("stderr", "[paperclip-runner] transport mode=wsl_listen_ws state=connecting\n");

    const abort = new AbortController();
    const ownedWires = new Set();
    let readyResolve;
    let readyReject;
    let readySettled = false;
    const readyPromise = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    let failureReject;
    const failurePromise = new Promise((_resolve, reject) => {
      failureReject = reject;
    });
    void readyPromise.catch(() => undefined);
    void failurePromise.catch(() => undefined);

    const activate = () => {
      void (async () => {
        let recoveryDeadline = Date.now() + STARTUP_DEADLINE_MS;
        let lastErr = null;
        while (!abort.signal.aborted) {
          let wire = null;
          let stopLiveness = () => {};
          try {
            wire = await openLoopbackSocket(wsUrl, abort.signal);
            ownedWires.add(wire);
            wire.socket.once("close", () => ownedWires.delete(wire));
            const attachment = authority.attachWireConnection(wire);
            const ok = await waitForAuthenticated(
              wire,
              attachment.isAuthenticated,
              recoveryDeadline,
              abort.signal
            );
            if (!ok) {
              wire.close(1008);
              throw new Error("wsl_runner_auth_failed");
            }
            if (abort.signal.aborted) return;
            if (!readySettled) {
              readySettled = true;
              readyResolve();
              await input?.onLog?.(
                "stderr",
                "[paperclip-runner] transport mode=wsl_listen_ws state=authenticated\n"
              );
            }
            stopLiveness = wire.monitorLiveness({
              intervalMs: LIVENESS_INTERVAL_MS,
              timeoutMs: LIVENESS_TIMEOUT_MS,
            });
            await new Promise((resolve) => wire.onClose(() => resolve()));
            stopLiveness();
            if (abort.signal.aborted) return;
            recoveryDeadline = Date.now() + RECONNECT_GRACE_MS;
            lastErr = new Error("wsl_runner_connection_closed");
          } catch (err) {
            stopLiveness();
            if (wire) {
              try {
                wire.close(1001);
                wire.socket.terminate();
              } catch {
                // ignore cleanup errors
              }
              ownedWires.delete(wire);
            }
            if (abort.signal.aborted) return;
            lastErr = err instanceof Error ? err : new Error(String(err));
            if (Date.now() >= recoveryDeadline) {
              if (!readySettled) {
                readySettled = true;
                readyReject(lastErr);
              }
              failureReject(lastErr);
              return;
            }
            await delay(RETRY_DELAY_MS, abort.signal);
          }
        }
      })();
    };

    const release = async () => {
      abort.abort();
      for (const wire of [...ownedWires]) {
        try {
          wire.close(1001);
          wire.socket.terminate();
        } catch {
          // ignore close errors
        }
      }
      ownedWires.clear();
    };

    return {
      connection: {
        mode: "listen",
        listenAddress: "0.0.0.0",
        listenPort: port,
        listenPath,
      },
      activate,
      ready: async () => readyPromise,
      get failure() {
        return failurePromise;
      },
      startupFailureCode: "runner_local_connect_failed",
      release,
    };
  };

  return {
    runnerBinary: LINUX_RUNNER_WIN_PATH,
    runnerStateDirectory: wslStateDir,
    readProviderState,
    runnerProcessLauncher,
    controlPlaneRegistration,
    runnerReconnectGraceMs: RECONNECT_GRACE_MS,
  };
}
