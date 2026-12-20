export interface GuardEnv {
  EDGE_HUB_URL: string;
  ACCESS_TEAM_DOMAIN: string;
  READ_ONLY_MODE: string;
}

export interface AccessJwtClaims {
  iss?: string;
  sub?: string;
  email?: string;
  common_name?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  [key: string]: unknown;
}

export type AccessValidationResult =
  | { ok: true; claims: AccessJwtClaims }
  | { ok: false; status: 401 | 403; error: string };

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Tools explicitly denied across every portal and worker profile (including pc-operator).
 */
export const ALWAYS_DENIED_TOOLS: ReadonlySet<string> = new Set([
  "edge_pc_cmd_enqueue",
  "patient_lookup",
]);

export const KNOWN_CLIENT_PROFILES = [
  "dot",
  "hermes-cloud",
  "openclaw",
  "grok",
  "pc-operator",
] as const;

export const CLIENT_ALLOWLISTS: Record<string, readonly string[]> = {
  dot: [
    "control_health",
    "control_estop_status",
    "control_monitor_summary",
    "comms_health",
    "broker_health",
  ],
  "hermes-cloud": [
    "control_health",
    "control_estop_status",
    "control_monitor_summary",
    "control_deadman_status",
    "control_prod_window_status",
    "comms_health",
    "comms_recent_webhooks",
    "comms_watcher_snapshots",
    "comms_crosswalk_status",
    "broker_health",
    "broker_route_table",
    "broker_queue_backlog_summary",
    "broker_workflow_effect_status",
  ],
  openclaw: [
    "control_health",
    "control_estop_status",
    "control_monitor_summary",
    "control_deadman_status",
    "comms_health",
    "comms_crosswalk_status",
    "broker_health",
    "broker_route_table",
  ],
  grok: [
    "control_health",
    "control_estop_status",
    "comms_watcher_snapshots",
    "broker_q75_manifest_summary",
  ],
  "pc-operator": ["*"],
};

const ALLOWED_ACCESS_ALGS = new Set([
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
  "PS256",
  "EdDSA",
]);

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    return null;
  }
  const padded =
    segment.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (segment.length % 4)) % 4);
  try {
    const raw = atob(padded);
    const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Fail-closed structural and claim validation for Cloudflare Access JWT assertions.
 * Cryptographic signature verification also runs at the Cloudflare Access edge.
 */
export function validateCfAccessJwtAssertion(
  token: string | null,
  expectedTeamDomain: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): AccessValidationResult {
  const trimmed = token?.trim() ?? "";
  if (!trimmed) {
    return { ok: false, status: 403, error: "cloudflare_access_required" };
  }

  const parts = trimmed.split(".");
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) {
    return { ok: false, status: 401, error: "invalid_access_jwt" };
  }

  const [headerB64, payloadB64, sigB64] = parts;
  if (!/^[A-Za-z0-9_-]+$/.test(sigB64)) {
    return { ok: false, status: 401, error: "invalid_access_jwt_signature" };
  }

  const header = decodeBase64UrlJson(headerB64);
  const payload = decodeBase64UrlJson(payloadB64);
  if (!header || !payload) {
    return { ok: false, status: 401, error: "invalid_access_jwt" };
  }

  const alg = typeof header.alg === "string" ? header.alg.trim() : "";
  if (!ALLOWED_ACCESS_ALGS.has(alg)) {
    return { ok: false, status: 401, error: "invalid_access_jwt_alg" };
  }

  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return { ok: false, status: 401, error: "invalid_access_jwt_claims" };
  }
  if (payload.exp <= nowSeconds) {
    return { ok: false, status: 401, error: "expired_access_jwt" };
  }

  if (
    typeof payload.nbf === "number" &&
    Number.isFinite(payload.nbf) &&
    payload.nbf > nowSeconds
  ) {
    return { ok: false, status: 401, error: "not_yet_valid_access_jwt" };
  }

  const hasIdentity = [payload.sub, payload.email, payload.common_name].some(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
  if (!hasIdentity) {
    return { ok: false, status: 401, error: "invalid_access_jwt_claims" };
  }

  const normalizedDomain = expectedTeamDomain
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  const rawIss =
    typeof payload.iss === "string"
      ? payload.iss.trim().replace(/\/+$/, "").toLowerCase()
      : "";
  if (normalizedDomain && rawIss !== `https://${normalizedDomain}`) {
    return { ok: false, status: 403, error: "untrusted_access_issuer" };
  }

  return { ok: true, claims: payload as AccessJwtClaims };
}

export function isAlwaysDeniedTool(toolName: string): boolean {
  return ALWAYS_DENIED_TOOLS.has(toolName.trim().toLowerCase());
}

export function isToolAllowedForClient(
  clientId: string,
  toolName: string,
  registeredTools?: readonly string[],
  allowlists: Record<string, readonly string[]> = CLIENT_ALLOWLISTS,
): boolean {
  const tool = toolName.trim();
  if (!tool || isAlwaysDeniedTool(tool)) {
    return false;
  }
  if (registeredTools && !registeredTools.includes(tool)) {
    return false;
  }
  const normalizedClient = clientId.trim().toLowerCase();
  if (!normalizedClient || !Object.hasOwn(allowlists, normalizedClient)) {
    return false;
  }
  const allowed = allowlists[normalizedClient];
  return allowed.includes("*") || allowed.includes(tool);
}

/**
 * Maps an authenticated Cloudflare Access identity (service-token `common_name`,
 * i.e. "<client_id>.access", or a human email) to the ONE client profile it may use.
 * Keys are lower-case. Unmapped service-token identities are rejected (fail closed).
 *
 * TODO(owner): populate with the real Access service-token client ids once the owner
 * supplies them (deploying this guard without the real map makes every service token
 * return 403). Do not invent names. Example shape only:
 *   "<service-token-client-id>.access": "hermes-cloud",
 */
export const SERVICE_TOKEN_PROFILES: Readonly<Record<string, string>> = {};

export type ClientResolution =
  | { ok: true; profile: string }
  | { ok: false; error: string; client?: string };

function allowedSet(
  profile: string,
  allowlists: Record<string, readonly string[]>,
): readonly string[] {
  return allowlists[profile] ?? [];
}

/** True when every tool `candidate` may call is also callable by `required`. */
function isEqualOrLowerProfile(
  candidate: string,
  required: string,
  allowlists: Record<string, readonly string[]>,
): boolean {
  if (candidate === required) {
    return true;
  }
  const req = allowedSet(required, allowlists);
  if (req.includes("*")) {
    return true;
  }
  const cand = allowedSet(candidate, allowlists);
  return !cand.includes("*") && cand.every((tool) => req.includes(tool));
}

/**
 * The required profile comes ONLY from the authenticated Access claims. The
 * caller-supplied X-Portal-Client / X-Edge-Client-Id header may only narrow it
 * to an equal-or-lower profile; it can never raise privileges.
 */
export function resolveClientProfile(
  request: Request,
  claims: AccessJwtClaims,
  allowlists: Record<string, readonly string[]> = CLIENT_ALLOWLISTS,
  identityProfiles: Readonly<Record<string, string>> = SERVICE_TOKEN_PROFILES,
): ClientResolution {
  const identities = [claims.common_name, claims.email]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  let required: string | null = null;
  for (const id of identities) {
    if (Object.hasOwn(identityProfiles, id)) {
      required = identityProfiles[id].trim().toLowerCase();
      break;
    }
  }
  if (required === null) {
    const cn =
      typeof claims.common_name === "string"
        ? claims.common_name.trim().toLowerCase()
        : "";
    // Service tokens ("<client_id>.access") must be explicitly mapped.
    if (cn && !cn.endsWith(".access")) {
      required = cn.startsWith("mcp-portal-") ? cn.slice("mcp-portal-".length) : cn;
    }
  }
  if (required === null) {
    return { ok: false, error: "unmapped_access_identity" };
  }
  if (!Object.hasOwn(allowlists, required)) {
    return { ok: false, error: "unknown_client_profile", client: required };
  }

  const headerRaw =
    request.headers.get("X-Portal-Client") ??
    request.headers.get("X-Edge-Client-Id");
  if (headerRaw === null) {
    return { ok: true, profile: required };
  }
  const header = headerRaw.trim().toLowerCase();
  if (!Object.hasOwn(allowlists, header)) {
    return { ok: false, error: "unknown_client_profile", client: header };
  }
  if (!isEqualOrLowerProfile(header, required, allowlists)) {
    return { ok: false, error: "client_profile_escalation", client: header };
  }
  return { ok: true, profile: header };
}

export async function guardMcpRequest(
  request: Request,
  env: GuardEnv,
  options: {
    serviceName: string;
    registeredTools: readonly string[];
    allowlists?: Record<string, readonly string[]>;
    identityProfiles?: Readonly<Record<string, string>>;
  },
): Promise<Response | null> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    return Response.json({
      ok: true,
      service: options.serviceName,
      readOnly: true,
    });
  }

  const access = validateCfAccessJwtAssertion(
    request.headers.get("Cf-Access-Jwt-Assertion"),
    env.ACCESS_TEAM_DOMAIN,
  );
  if (!access.ok) {
    return Response.json({ error: access.error }, { status: access.status });
  }

  if (request.method === "POST") {
    const allowlists = options.allowlists ?? CLIENT_ALLOWLISTS;
    const resolved = resolveClientProfile(
      request,
      access.claims,
      allowlists,
      options.identityProfiles,
    );
    if (!resolved.ok) {
      return Response.json(
        { error: resolved.error, client: resolved.client },
        { status: 403 },
      );
    }
    const clientIdentity = resolved.profile;

    let body: unknown = null;
    try {
      body = await request.clone().json();
    } catch {
      return null;
    }

    const messages = Array.isArray(body)
      ? body
      : body && typeof body === "object"
        ? [body]
        : [];

    for (const msg of messages) {
      if (
        !msg ||
        typeof msg !== "object" ||
        Array.isArray(msg) ||
        (msg as Record<string, unknown>).method !== "tools/call"
      ) {
        continue;
      }
      const params = (msg as Record<string, unknown>).params;
      const toolName =
        params &&
        typeof params === "object" &&
        !Array.isArray(params) &&
        typeof (params as Record<string, unknown>).name === "string"
          ? ((params as Record<string, unknown>).name as string).trim()
          : "";

      if (!toolName) {
        return Response.json({ error: "missing_tool_name" }, { status: 400 });
      }
      if (isAlwaysDeniedTool(toolName)) {
        return Response.json(
          { error: "tool_explicitly_denied", tool: toolName },
          { status: 403 },
        );
      }
      if (!options.registeredTools.includes(toolName)) {
        return Response.json(
          { error: "unknown_or_unregistered_tool", tool: toolName },
          { status: 403 },
        );
      }
      if (
        !isToolAllowedForClient(
          clientIdentity,
          toolName,
          options.registeredTools,
          allowlists,
        )
      ) {
        return Response.json(
          {
            error: "client_tool_denied",
            client: clientIdentity,
            tool: toolName,
          },
          { status: 403 },
        );
      }
    }
  }

  return null;
}
