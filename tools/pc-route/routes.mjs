// Route order, LAN check and a one-send runner for raw shell commands to the PC. Built, not on: see README.md.
//
// A route is { name, dependency }. Cloudflare SSH and the Paperclip queue both rely on Cloudflare, so when one
// cannot connect the other is skipped. Tailscale SSH relies on Tailscale alone.
import { isIPv4, isIPv6 } from "node:net";

export const ROUTES = [
  { name: "cloudflare-ssh", dependency: "cloudflare" },
  { name: "tailscale-ssh", dependency: "tailscale" },
  { name: "paperclip-queue", dependency: "cloudflare" },
];

const RANK = { "cloudflare-ssh": 0, "tailscale-ssh": 1, "paperclip-queue": 2 };

/** Cloudflare, Tailscale, then the queue. On the same LAN Tailscale goes first. */
export function orderRoutes(routes, { sameLan = false } = {}) {
  const rank = (r) => (sameLan && r.name === "tailscale-ssh" ? -1 : RANK[r.name] ?? 99);
  return routes.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map(({ r }) => r);
}

// Splits "v4:port", "[v6]:port", "[v6]" or a bare address, and drops any zone suffix.
function hostOf(peer) {
  let s = String(peer ?? "").trim();
  const bracket = /^\[([^\]]*)\](?::\d+)?$/.exec(s);
  if (bracket) s = bracket[1];
  else if (/^[^:]+:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(":"));
  return s.replace(/%.*$/, "");
}

function groups(v6) {
  const [head, tail = null] = v6.split("::");
  const part = (t) => (t ? t.split(":") : []);
  let h = part(head);
  let t = part(tail);
  const dotted = [...h, ...t].find((g) => g.includes("."));
  if (dotted) {
    const [a, b, c, d] = dotted.split(".").map(Number);
    const word = (x, y) => (x << 8) | y;
    const swap = (list) => list.map((g) => (g === dotted ? `${word(a, b).toString(16)}:${word(c, d).toString(16)}` : g)).join(":");
    h = part(swap(h)); t = part(swap(t));
  }
  const hh = h.map((g) => parseInt(g, 16)), tt = t.map((g) => parseInt(g, 16));
  if (tail === null) return hh;
  return [...hh, ...Array(8 - hh.length - tt.length).fill(0), ...tt];
}

/** True only for a private LAN address. Tailscale, loopback and public addresses are not local. */
export function isSameLan(peerAddress) {
  const host = hostOf(peerAddress);
  if (isIPv4(host)) return isPrivateV4(host.split(".").map(Number));
  if (!isIPv6(host)) return false;
  const g = groups(host);
  if (g.length !== 8) return false;
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateV4([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255]);
  }
  if (g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0) return false; // Tailscale's range sits inside fc00::/7
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80;
}

function isPrivateV4([a, b]) {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const SHELL_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Safe ssh arguments. The ControlPath must differ for each route. Tokens never go here. */
export function sshArgs({ alias, controlPath, connectTimeout = 5 }) {
  if (!SHELL_ALIAS.test(alias ?? "")) throw new Error("invalid ssh alias");
  if (typeof controlPath !== "string" || !controlPath || /[\s%]/.test(controlPath)) throw new Error("invalid control path");
  return [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${Math.max(1, Math.floor(connectTimeout))}`,
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${controlPath}`,
    "-o", "ControlPersist=no",
    alias,
  ];
}

const TOKEN_KEYS = ["TUNNEL_SERVICE_TOKEN_ID", "TUNNEL_SERVICE_TOKEN_SECRET"];

/** Loads the two cloudflared variables from a protected KEY=value file. Errors never include a value. */
export function tokenEnv(readFile, path) {
  let text;
  try { text = readFile(path); } catch { throw new Error("token file missing or unreadable"); }
  if (typeof text !== "string") throw new Error("token file missing or unreadable");
  const found = {};
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const m = /^([A-Z_]+)=(\S*)$/.exec(t);
    if (!m) throw new Error("token file malformed");
    if (TOKEN_KEYS.includes(m[1])) found[m[1]] = m[2];
  }
  for (const key of TOKEN_KEYS) {
    if (!(key in found)) throw new Error(`token file missing ${key}`);
    if (!found[key]) throw new Error(`token file empty ${key}`);
  }
  return Object.fromEntries(TOKEN_KEYS.map((k) => [k, found[k]]));
}

/**
 * Sends one raw shell command at most once.
 *   probe(route)  cheap connect check; rejects when the route cannot connect.
 *   send(route)   resolves { code, stdout, stderr }. Any rejection, or code 255, means nobody knows if it ran.
 *   estop()       truthy when ESTOP is set. A throw counts as set.
 */
export async function runOnce({ routes, probe, send, estop }) {
  const stopped = async () => { try { return Boolean(await estop()); } catch { return true; } };
  const failed = new Set();
  for (const route of routes) {
    if (await stopped()) return { state: "refused", reason: "estop" };
    if (failed.has(route.dependency)) continue;
    try { await probe(route); } catch { failed.add(route.dependency); continue; }
    if (await stopped()) return { state: "refused", reason: "estop" };
    let out;
    try { out = await send(route); } catch { return { state: "uncertain", route: route.name }; }
    if (!out || !Number.isInteger(out.code) || out.code === 255) return { state: "uncertain", route: route.name };
    return { state: "completed", route: route.name, code: out.code, stdout: out.stdout ?? "", stderr: out.stderr ?? "" };
  }
  return { state: "no_route" };
}
