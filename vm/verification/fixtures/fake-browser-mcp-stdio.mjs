import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export const BROWSER_MCP_TOOLS = [
  {
    name: "browser_exec",
    description: "Execute browser automation snippet in the active browser-use session.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" }
      },
      required: ["code"]
    }
  },
  {
    name: "browser_screenshot",
    description: "Capture a screenshot of the active page.",
    inputSchema: {
      type: "object",
      properties: {
        full: { type: "boolean", default: false },
        max_dim: { type: "integer", minimum: 1 }
      }
    }
  },
  {
    name: "browser_login",
    description: "Sign in to Browser Use Cloud.",
    inputSchema: {
      type: "object",
      properties: {
        force: { type: "boolean", default: false }
      }
    }
  },
  {
    name: "browser_feedback",
    description: "Submit feedback about browser-use MCP behavior.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string" },
        category: {
          type: "string",
          enum: ["bug", "docs", "missing", "other"],
          default: "bug"
        }
      },
      required: ["message"]
    }
  }
];

function stripHtmlText(html) {
  return String(html || "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function parseAttributes(attrText) {
  const attrs = new Map();
  const re = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g;
  for (const match of attrText.matchAll(re)) {
    const name = match[1].toLowerCase();
    const val = match[2] ?? match[3] ?? match[4] ?? "";
    attrs.set(name, val);
  }
  return attrs;
}


function originPlusPath(urlStr) {
  const u = new URL(urlStr);
  return `${u.origin}${u.pathname}`;
}

function looksLikeSelector(marker) {
  const trimmed = String(marker || "").trim();
  return trimmed.startsWith("#") || trimmed.startsWith(".") || trimmed.startsWith("[");
}

function matchesSelector(html, selector) {
  const s = String(selector || "").trim();
  if (!s) return false;
  const openTags = Array.from(String(html || "").matchAll(/<([A-Za-z0-9-]+)\s+([^>]+)>/g));

  if (s.startsWith("#")) {
    const targetId = s.slice(1);
    return openTags.some((m) => parseAttributes(m[2]).get("id") === targetId);
  }
  if (s.startsWith(".")) {
    const targetCls = s.slice(1);
    return openTags.some((m) => {
      const padded = ` ${parseAttributes(m[2]).get("class") || ""} `.replace(/\s+/g, " ");
      return padded.includes(` ${targetCls} `);
    });
  }
  const attrMatch = s.match(/^\[\s*([A-Za-z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\s*\]$/);
  if (attrMatch) {
    const attrName = attrMatch[1].toLowerCase();
    const hasExpected = attrMatch[2] !== undefined || attrMatch[3] !== undefined || attrMatch[4] !== undefined;
    const expected = attrMatch[2] ?? attrMatch[3] ?? (attrMatch[4] !== undefined ? attrMatch[4].trim() : "");
    return openTags.some((m) => {
      const attrs = parseAttributes(m[2]);
      return attrs.has(attrName) && (!hasExpected || attrs.get(attrName) === expected);
    });
  }
  return false;
}

function detectPromptIndicators(html) {
  const raw = String(html || "");
  const text = stripHtmlText(raw);
  const hasOtpInput =
    /\bautocomplete\s*=\s*["']?one-time-code["']?/i.test(raw) ||
    /\bname\s*=\s*["']?(?:otp|totp|2fa|mfa)["']?/i.test(raw);
  const hasTwoFactorText = /\b(two-factor|verification code|authenticator|one-time code)\b/i.test(text);
  const hasOwnerActionText = /\b(approve sign-in|captcha)\b/i.test(text);

  const twoFactor = hasOtpInput || hasTwoFactorText;
  const ownerPrompt = twoFactor || hasOwnerActionText;
  let ownerReason = null;
  if (twoFactor) {
    ownerReason = "2fa_page";
  } else if (hasOwnerActionText) {
    ownerReason = "owner_prompt";
  }
  return { owner_prompt: ownerPrompt, two_factor: twoFactor, owner_reason: ownerReason };
}

function detectLoginForm(html) {
  const raw = String(html || "");
  return /<form\b/i.test(raw) && /\btype\s*=\s*["']?password["']?/i.test(raw);
}

function extractFormAction(html, currentUrl) {
  const m = String(html || "").match(/<form\b[^>]*\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const action = (m && (m[1] ?? m[2] ?? m[3])) || currentUrl;
  return new URL(action, currentUrl).toString();
}

function parseBvgAssignments(code) {
  const vars = {};
  const re = /^\s*(?:const|let|var)?\s*(BVG_[A-Z0-9_]+)\s*=\s*("(?:\\.|[^"\\])*")/gm;
  for (const match of String(code || "").matchAll(re)) {
    vars[match[1]] = JSON.parse(match[2]);
  }
  return vars;
}

// Replies of the merged servers/pc/browser-use/bu_mcp_wrapper.py. One engine is one wrapper process.
const LOGIN_HINT =
  "Not signed in to Browser Use Cloud. Call the browser_login tool (it opens the browser to approve), then retry.";
const UNCERTAIN =
  "CLOUD_SESSION_UNCERTAIN: reconcile the previous operation with provider evidence before further execution or allocation.";
const UNRESOLVED = `${UNCERTAIN} Allocation ID unknown. Only browser_exec with code "" is allowed: it allocates nothing and waits for the start receipt.`;
const STILL_RUNNING = 'Browser server reply: (no output)Still running after 50 s; call browser_exec with code ""';

export function createBrowserMcpEngine(options = {}) {
  // none -> active -> stopped; "unresolved" is a start whose receipt has not arrived, "late" one that came late
  let lifecycle = "none";
  let emptyCells = 0;
  const sessionId = `fake-session-${process.pid}`;
  const vault = new Map(Object.entries(options.vault || {}));
  const cookies = new Map();
  let currentUrl = "";
  let currentHtml = "";
  let cleanupCalled = false;
  const execCalls = [];
  const log = (event) => options.logFile && appendFileSync(options.logFile, `${event}\n`);
  const error = (text) => ({ content: [{ type: "text", text }], isError: true });
  const owned = `${UNCERTAIN} Owned session ID: ${sessionId}.`;

  function storeSetCookies(res) {
    const headerList = typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [];
    for (const raw of headerList) {
      const pair = raw.split(";")[0];
      const eqIdx = pair.indexOf("=");
      if (eqIdx > 0) {
        const name = pair.slice(0, eqIdx).trim();
        const value = pair.slice(eqIdx + 1).trim();
        cookies.set(name, value);
      }
    }
  }

  function cookieHeader() {
    if (cookies.size === 0) return undefined;
    return Array.from(cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async function fetchWithCookies(url, init = {}) {
    let target = url;
    let method = (init.method || "GET").toUpperCase();
    let body = init.body;
    const headers = { ...(init.headers || {}) };

    for (let hop = 0; hop < 10; hop++) {
      const reqHeaders = { ...headers };
      const c = cookieHeader();
      if (c) reqHeaders.Cookie = c;

      const res = await fetch(target, {
        method,
        headers: reqHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual"
      });
      storeSetCookies(res);

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (!loc) {
          const text = await res.text();
          return { url: target, status: res.status, html: text };
        }
        target = new URL(loc, target).toString();
        if (res.status === 301 || res.status === 302 || res.status === 303) {
          method = "GET";
          body = undefined;
          delete headers["Content-Type"];
          delete headers["content-type"];
        }
        continue;
      }

      const html = await res.text();
      return { url: target, status: res.status, html };
    }
    throw new Error("Too many redirects");
  }

  function formatBvgResponse(payload) {
    const line = `__BVG_RESULT__${JSON.stringify(payload)}`;
    const text = options.leakText ? `extra trace: ${options.leakText}\n${line}` : line;
    return { content: [{ type: "text", text }], isError: false };
  }

  async function handleBrowserExec(args) {
    const code = String(args?.code || "");
    execCalls.push(code);

    const standalone = code.trim();
    if (lifecycle === "unresolved" && standalone === "") {
      emptyCells += 1;
      if (options.slowStart === "never" || emptyCells < 2) return error(`${UNRESOLVED}\n${STILL_RUNNING}`);
      lifecycle = "late";
      return error(`${owned} Only one stop_remote_daemon() with no arguments is allowed.`);
    }
    if (lifecycle === "unresolved") return error(UNRESOLVED);
    if (lifecycle === "stopped") return error(owned);
    if (lifecycle === "late" && standalone !== "stop_remote_daemon()") {
      return error(`${owned} Only one stop_remote_daemon() with no arguments is allowed.`);
    }

    if (standalone === "start_remote_daemon()") {
      if (lifecycle === "active") {
        return error("CLOUD_SESSION_ACTIVE: reuse or reconcile the existing owned session; no additional allocation.");
      }
      log("start");
      if (options.cloudAuthFail) return error(LOGIN_HINT);
      if (options.customExecErrorText || options.slowStart) {
        lifecycle = "unresolved";
        const reply = options.customExecErrorText ? `Browser server reply: ${options.customExecErrorText}` : STILL_RUNNING;
        return error(`${UNRESOLVED}\n${reply}`);
      }
      lifecycle = "active";
      if (options.profileFile && existsSync(options.profileFile)) {
        for (const [k, v] of JSON.parse(readFileSync(options.profileFile, "utf8"))) cookies.set(k, v);
      }
      const receipt = `BU-START-RECEIPT ${JSON.stringify({ id: sessionId, timeoutAt: "2030-01-01" })}`;
      return { content: [{ type: "text", text: `${receipt}\n${options.leakText || ""}` }], isError: false };
    }
    if (/\b(?:start|stop)_remote_daemon\(/.test(code) && standalone !== "stop_remote_daemon()") {
      return error("Lifecycle calls must be separate explicit start_remote_daemon() or stop_remote_daemon() requests.");
    }
    if (lifecycle === "none") {
      if (standalone === "" || standalone === "stop_remote_daemon()") {
        return { content: [{ type: "text", text: "No cloud browser is running in this server." }], isError: false };
      }
      return error("CLOUD_SESSION_REQUIRED: metered Cloud Browser Use requires a separate explicitly authorised and budgeted start.");
    }
    if (standalone === "stop_remote_daemon()") {
      log("stop");
      cleanupCalled = true;
      lifecycle = "stopped";
      if (options.failCleanup) return error(`Stop failed or was not confirmed. ${owned}`);
      return error(`Stop acknowledged, provider termination unverified. ${owned}`);
    }

    if (options.failWithLeakError && options.leakText) {
      return {
        content: [
          {
            type: "text",
            text: `Browser execution failed near credential ${options.leakText}`
          }
        ],
        isError: true
      };
    }

    if (standalone === "") return { content: [{ type: "text", text: "" }], isError: false }; // nothing pending

    const vars = parseBvgAssignments(code);
    const step = vars.BVG_STEP;
    if (step === options.hangStep) return new Promise(() => {}); // no reply, ever
    if (step === options.wrongStep) return formatBvgResponse({ step: "other", ok: true });
    if (step === options.failStep) return error("Traceback (most recent call last):");

    if (step === "open_login") {
      const loginUrl = vars.BVG_LOGIN_URL;
      const page = await fetchWithCookies(loginUrl, { method: "GET" });
      currentUrl = page.url;
      currentHtml = page.html;
      const indicators = detectPromptIndicators(currentHtml);
      return formatBvgResponse({
        step: "open_login",
        ok: true,
        url: originPlusPath(currentUrl),
        has_login_form: detectLoginForm(currentHtml),
        ...indicators
      });
    }

    if (step === "vault_sign_in") {
      if (options.skipFill) {
        return formatBvgResponse({
          step: "vault_sign_in",
          ok: true,
          filled: false,
          submitted: false,
          url: originPlusPath(currentUrl),
          owner_prompt: false,
          two_factor: false,
          owner_reason: null
        });
      }
      if (options.hostedSignIn && /^BVG_FRESH_SESSION_ALLOWED = False$/m.test(code)) {
        return formatBvgResponse({ step: "vault_sign_in", ok: false, needs_fresh_session: true });
      }
      const itemRef = vars.BVG_VAULT_ITEM;
      const cred = vault.get(itemRef);
      if (!cred) {
        return formatBvgResponse({
          step: "vault_sign_in",
          ok: false,
          filled: false,
          submitted: false,
          error: "vault item not found",
          owner_prompt: false,
          two_factor: false,
          owner_reason: null
        });
      }

      const actionUrl = extractFormAction(currentHtml, currentUrl);
      const formBody = new URLSearchParams({
        username: cred.username,
        password: cred.password
      }).toString();

      const page = await fetchWithCookies(actionUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formBody
      });
      if (options.hostedSignIn) {
        // The hosted run signs in elsewhere and saves cookies to the profile; this browser does not get them.
        log("hosted-run");
        writeFileSync(options.profileFile, JSON.stringify([...cookies]));
        cookies.clear();
        return formatBvgResponse({ step: "vault_sign_in", ok: true, filled: true, submitted: true, needs_fresh_session: true });
      }
      currentUrl = page.url;
      currentHtml = page.html;
      const indicators = detectPromptIndicators(currentHtml);
      if (options.overrideOwnerReason && (indicators.two_factor || indicators.owner_prompt)) {
        indicators.owner_reason = options.overrideOwnerReason;
      }
      return formatBvgResponse({
        step: "vault_sign_in",
        ok: true,
        filled: true,
        submitted: true,
        url: originPlusPath(currentUrl),
        ...indicators
      });
    }

    if (step === "verify_session") {
      const marker = vars.BVG_MARKER || "";
      const markerType = vars.BVG_MARKER_TYPE || "auto";
      const indicators = detectPromptIndicators(currentHtml);
      if (options.overrideOwnerReason && (indicators.two_factor || indicators.owner_prompt)) {
        indicators.owner_reason = options.overrideOwnerReason;
      }
      const text = stripHtmlText(currentHtml);

      let markerFound = false;
      let matchedBy = null;

      if (marker) {
        if (markerType === "selector") {
          if (matchesSelector(currentHtml, marker)) {
            markerFound = true;
            matchedBy = "selector";
          }
        } else if (markerType === "text") {
          if (text.includes(marker)) {
            markerFound = true;
            matchedBy = "text";
          }
        } else {
          if (looksLikeSelector(marker) && matchesSelector(currentHtml, marker)) {
            markerFound = true;
            matchedBy = "selector";
          } else if (text.includes(marker)) {
            markerFound = true;
            matchedBy = "text";
          }
        }
      }

      return formatBvgResponse({
        step: "verify_session",
        ok: true,
        url: originPlusPath(currentUrl),
        marker_found: markerFound,
        matched_by: matchedBy,
        ...indicators
      });
    }

    return {
      content: [{ type: "text", text: `Unsupported browser_exec step: ${step || "unknown"}` }],
      isError: true
    };
  }

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== "object") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request" }
      };
    }

    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined && msg.id !== null;
    const isNotification = msg.method === "notifications/initialized" || !hasId;

    if (msg.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fake-browser-use", version: "1.0.0" }
        }
      };
    }

    if (isNotification) {
      return null;
    }

    if (msg.method === "tools/list") {
      const tools = options.toolsOverride !== undefined ? options.toolsOverride : BROWSER_MCP_TOOLS;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools }
      };
    }

    if (msg.method === "tools/call") {
      const name = msg.params?.name;
      const args = msg.params?.arguments || {};
      let result;

      if (name === "browser_exec") {
        result = await handleBrowserExec(args);
      } else if (name === "browser_screenshot") {
        result = {
          content: [{ type: "text", text: JSON.stringify({ ok: true, width: 1280, height: 720 }) }],
          isError: false
        };
      } else if (name === "browser_login") {
        result = {
          content: [{ type: "text", text: JSON.stringify({ ok: true, signed_in: true }) }],
          isError: false
        };
      } else if (name === "browser_feedback") {
        result = {
          content: [{ type: "text", text: JSON.stringify({ ok: true, received: true }) }],
          isError: false
        };
      } else {
        result = {
          content: [{ type: "text", text: `Unknown tool: ${String(name)}` }],
          isError: true
        };
      }

      return { jsonrpc: "2.0", id: msg.id, result };
    }

    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${String(msg.method)}` }
    };
  }

  return {
    handleJsonRpc,
    getState: () => ({
      cleanupCalled,
      execCalls: [...execCalls],
      currentUrl
    })
  };
}

function isCliEntrypoint() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(process.argv[1]);
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isCliEntrypoint()) {
  let vaultObj = {};
  if (process.env.FAKE_BROWSER_VAULT_JSON) {
    vaultObj = JSON.parse(process.env.FAKE_BROWSER_VAULT_JSON);
  }
  const engine = createBrowserMcpEngine({
    vault: vaultObj,
    leakText: process.env.FAKE_BROWSER_LEAK_TEXT || "",
    cloudAuthFail: process.env.FAKE_BROWSER_CLOUD_AUTH_FAIL === "1",
    hostedSignIn: Boolean(process.env.FAKE_BROWSER_PROFILE_FILE),
    profileFile: process.env.FAKE_BROWSER_PROFILE_FILE,
    logFile: process.env.FAKE_BROWSER_LOG_FILE,
    failCleanup: process.env.FAKE_BROWSER_FAIL_CLEANUP === "1",
    slowStart: process.env.FAKE_BROWSER_SLOW_START
  });
  if (process.env.FAKE_BROWSER_STDOUT_BANNER) {
    process.stdout.write(`${process.env.FAKE_BROWSER_STDOUT_BANNER}\n`);
  }
  if (process.env.FAKE_BROWSER_PIPE_HOLDER) {
    // A leftover process, outside this one's group, that keeps the gate's pipes open.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"]
    });
    writeFileSync(process.env.FAKE_BROWSER_PIPE_HOLDER, String(holder.pid));
    holder.unref();
  }
  const crashOnCall = process.env.FAKE_BROWSER_CRASH_ON_CALL === "1";

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" }
        })}\n`
      );
      return;
    }

    if (crashOnCall && msg.method === "tools/call") {
      process.exit(1);
    }

    const reply = await engine.handleJsonRpc(msg);
    if (reply !== null) {
      process.stdout.write(`${JSON.stringify(reply)}\n`);
    }
  });
}
