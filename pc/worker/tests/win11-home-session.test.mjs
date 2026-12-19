// Windows 11 Home session detection: `query.exe` is absent there, so the worker
// must fall back to a tasklist/PowerShell probe instead of assuming no session.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  defaultQueryUserRunner,
  defaultWin11HomeSessionRunner,
  detectModernStandbyLoginScreen,
  PaperclipPcWorker,
  parseQueryUserActiveSession,
  parseTasklistInteractiveSession,
  parseWin11HomePowershellProbe,
} from "../paperclip-pc-worker.mjs";

// The probes only run on Windows. Run them under a temporary platform so the
// behaviour is covered by the Linux test run as well as the native PC run.
async function asWindows(fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  try {
    return await fn();
  } finally {
    if (original) Object.defineProperty(process, "platform", original);
    else delete process.platform;
  }
}

test("parseQueryUserActiveSession parses Active and inactive query user outputs", () => {
  assert.equal(
    parseQueryUserActiveSession("USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME\n>joshs                console             1  Active      none   12/17/2026 10:30 AM\n"),
    true,
  );
  assert.equal(
    parseQueryUserActiveSession("USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME\n joshs                                    1  Disc        none   12/17/2026 10:30 AM\n"),
    false,
  );
  assert.equal(parseQueryUserActiveSession(""), false);
});

test("parseTasklistInteractiveSession distinguishes unlocked desktop, lock screen, and pre-login", () => {
  const unlockedCsv = [
    '"svchost.exe","1020","Services","0","12,000 K"',
    '"explorer.exe","8848","Console","1","240,104 K"',
  ].join("\r\n");
  assert.equal(parseTasklistInteractiveSession(unlockedCsv), true);

  const lockedCsv = [
    '"explorer.exe","8848","Console","1","240,104 K"',
    '"LogonUI.exe","4120","Console","1","52,100 K"',
  ].join("\r\n");
  assert.equal(parseTasklistInteractiveSession(lockedCsv), false);

  const preLoginCsv = [
    '"svchost.exe","1020","Services","0","12,000 K"',
    '"LogonUI.exe","4120","Console","1","52,100 K"',
  ].join("\r\n");
  assert.equal(parseTasklistInteractiveSession(preLoginCsv), false);

  const servicesOnlyExplorer = '"explorer.exe","999","Services","0","10,000 K"';
  assert.equal(parseTasklistInteractiveSession(servicesOnlyExplorer), false);
  assert.equal(parseTasklistInteractiveSession("INFO: No tasks are running which match the specified criteria."), false);
});

test("parseWin11HomePowershellProbe requires non-empty user, explorer, and no LogonUI", () => {
  assert.equal(parseWin11HomePowershellProbe("USER=Josh\\joshs\nEXPLORER=True\nLOGONUI=False\n"), true);
  assert.equal(parseWin11HomePowershellProbe("USER=Josh\\joshs\nEXPLORER=True\nLOGONUI=True\n"), false);
  assert.equal(parseWin11HomePowershellProbe("USER=\nEXPLORER=False\nLOGONUI=True\n"), false);
  assert.equal(parseWin11HomePowershellProbe(""), false);
});

test("defaultQueryUserRunner falls back on ENOENT (Win11 Home) without breaking non-ENOENT failures", async () => {
 await asWindows(async () => {
  // ENOENT on query.exe + unlocked tasklist -> active session
  const unlockedExec = (file, _args, _opts, cb) => {
    if (file === "query.exe") {
      const err = new Error("spawn query.exe ENOENT");
      err.code = "ENOENT";
      cb(err, "", "");
      return;
    }
    if (file === "tasklist.exe") {
      cb(null, '"explorer.exe","8848","Console","1","240,104 K"\r\n', "");
      return;
    }
    cb(new Error(`unexpected call: ${file}`), "", "");
  };
  const unlockedRes = await defaultQueryUserRunner({ execFileFn: unlockedExec });
  assert.equal(unlockedRes.ok, true);
  assert.equal(unlockedRes.fallback, "win11_home_tasklist");
  assert.equal(unlockedRes.hasActiveSession, true);

  // ENOENT on query.exe + LogonUI in tasklist -> locked/login screen (false)
  const lockedExec = (file, _args, _opts, cb) => {
    if (file === "query.exe") {
      const err = new Error("spawn query.exe ENOENT");
      err.code = "ENOENT";
      cb(err, "", "");
      return;
    }
    if (file === "tasklist.exe") {
      cb(null, '"explorer.exe","8848","Console","1","240,104 K"\r\n"LogonUI.exe","5100","Console","1","45,000 K"\r\n', "");
      return;
    }
    cb(new Error(`unexpected call: ${file}`), "", "");
  };
  const lockedRes = await defaultQueryUserRunner({ execFileFn: lockedExec });
  assert.equal(lockedRes.ok, true);
  assert.equal(lockedRes.hasActiveSession, false);

  // ENOENT on query.exe + tasklist failure -> PowerShell CIM fallback
  const psExec = (file, _args, _opts, cb) => {
    if (file === "query.exe") {
      const err = new Error("spawn query.exe ENOENT");
      err.code = "ENOENT";
      cb(err, "", "");
      return;
    }
    if (file === "tasklist.exe") {
      cb(new Error("tasklist timed out"), "", "");
      return;
    }
    if (file === "powershell.exe") {
      cb(null, "USER=Josh\\joshs\nEXPLORER=True\nLOGONUI=False\n", "");
      return;
    }
    cb(new Error(`unexpected call: ${file}`), "", "");
  };
  const psRes = await defaultQueryUserRunner({ execFileFn: psExec });
  assert.equal(psRes.ok, true);
  assert.equal(psRes.fallback, "win11_home_powershell");
  assert.equal(psRes.hasActiveSession, true);

  // ENOENT on query.exe + both fallbacks fail -> fails closed
  const failAllExec = (_file, _args, _opts, cb) => {
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    cb(err, "", "");
  };
  const failAllRes = await defaultQueryUserRunner({ execFileFn: failAllExec });
  assert.equal(failAllRes.ok, false);
  assert.equal(failAllRes.hasActiveSession, false);

  // Non-ENOENT failure on query.exe -> does NOT fall back
  let fallbackCalled = false;
  const nonEnoentExec = (file, _args, _opts, cb) => {
    if (file === "query.exe") {
      const err = new Error("No User exists for *");
      err.code = 1;
      cb(err, "", "No User exists for *");
      return;
    }
    fallbackCalled = true;
    cb(null, "", "");
  };
  const nonEnoentRes = await defaultQueryUserRunner({ execFileFn: nonEnoentExec });
  assert.equal(fallbackCalled, false);
  assert.equal(nonEnoentRes.ok, false);
  assert.equal(nonEnoentRes.exitCode, 1);
 });
});

test("successful Win11 Home PowerShell fallback reports its own stderr", async () => {
  await asWindows(async () => {
    for (const stderr of ["PowerShell diagnostic", undefined]) {
      const execFileFn = (file, _args, _opts, cb) => {
        if (file === "tasklist.exe") return cb(new Error("tasklist timed out"), "", "tasklist diagnostic");
        assert.equal(file, "powershell.exe");
        cb(null, "USER=interactive\nEXPLORER=True\nLOGONUI=False\n", stderr);
      };
      const result = await defaultWin11HomeSessionRunner({ execFileFn });
      assert.equal(result.ok, true);
      assert.equal(result.fallback, "win11_home_powershell");
      assert.equal(result.stderr, stderr ?? "");
    }
  });
});

test("detectModernStandbyLoginScreen avoids 30-min lockout on ENOENT when unlocked, preserves lock/no-user detection", async () => {
 await asWindows(async () => {
  const unlocked = await detectModernStandbyLoginScreen({
    queryUserRunner: async () => ({ ok: false, stdout: "", stderr: "spawn query.exe ENOENT", exitCode: "ENOENT" }),
    fallbackSessionRunner: async () => ({ ok: true, hasActiveSession: true, stdout: "USERNAME SESSIONNAME ID STATE\ninteractive console 1 Active\n", exitCode: 0 }),
    uptimeSecondsFn: () => 120,
  });
  assert.equal(unlocked.isLoginScreen, false);
  assert.equal(unlocked.hasActiveSession, true);
  assert.equal(unlocked.reason, "active_session_present");

  const locked = await detectModernStandbyLoginScreen({
    queryUserRunner: async () => ({ ok: false, stdout: "", stderr: "spawn query.exe ENOENT", exitCode: "ENOENT" }),
    fallbackSessionRunner: async () => ({ ok: true, hasActiveSession: false, stdout: "", exitCode: 0 }),
    uptimeSecondsFn: () => 120,
  });
  assert.equal(locked.isLoginScreen, true);
  assert.equal(locked.hasActiveSession, false);
  assert.equal(locked.reason, "no_active_session_recent_boot");

  const proNoSession = await detectModernStandbyLoginScreen({
    queryUserRunner: async () => ({ ok: false, stdout: "", stderr: "No User exists", exitCode: 1 }),
    fallbackSessionRunner: async () => {
      throw new Error("should not invoke Win11 Home fallback on non-ENOENT exit");
    },
    uptimeSecondsFn: () => 120,
  });
  assert.equal(proNoSession.isLoginScreen, true);
  assert.equal(proNoSession.hasActiveSession, false);
  assert.equal(proNoSession.reason, "no_active_session_recent_boot");
 });
});

test("every sidecar request carries a timeout, so a stalled sidecar cannot hang the worker", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pc-worker-timeout-"));
  const calls = [];
  try {
    const worker = new PaperclipPcWorker({
      sidecarUrl: "https://example.invalid",
      workerToken: "unit-test-placeholder-value",
      worktreeBase: path.join(root, "wt"),
      activeRunsDir: path.join(root, "active"),
      freezeDir: path.join(root, "freeze"),
      queryUserRunner: async () => ({ ok: true, hasActiveSession: true, stdout: "USERNAME SESSIONNAME ID STATE\n u c 1 Active\n", exitCode: 0 }),
      fallbackSessionRunner: async () => ({ ok: true, hasActiveSession: true, stdout: "", exitCode: 0 }),
      uptimeSecondsFn: () => 120,
      logFn: () => {},
      fetchFn: async (url, init) => {
        calls.push({ url, signal: init?.signal });
        return { ok: true, status: 204, json: async () => null };
      },
    });

    await worker.pollOnce();
    await worker.relayEstopToCloud("estop_freeze_active");
    await worker.sendHeartbeat("lease-1");
    assert.ok(calls.length >= 3);
    for (const call of calls) {
      assert.ok(call.signal instanceof AbortSignal, `no timeout signal for ${call.url}`);
      // An AbortSignal.timeout is aborted by its own timer; a plain signal is not.
      assert.ok(typeof call.signal.aborted === "boolean");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
