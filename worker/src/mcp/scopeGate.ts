/**
 * Pre-transport scope gate — makes a denial VISIBLE to the MCP client.
 *
 * WHY THIS EXISTS
 * ---------------
 * handler.ts already enforces scope inside the CallTool handler, but by then
 * the MCP SDK owns the response and can only emit JSON-RPC: HTTP 200 with
 * `isError: true`. Per Anthropic's connector docs a 200+isError NEVER triggers
 * re-auth — the model reads the text and moves on. So with SCOPE_FAIL_CLOSED
 * on, a grant issued before scope was persisted into props is permanently
 * broken with no automatic path back, and the failure is invisible: it looks
 * like the tool declined rather than like an auth problem.
 *
 * A real 401/403 with a WWW-Authenticate challenge is the only thing an MCP
 * client will act on, and it has to be emitted BEFORE the request reaches
 * `transport.handleRequest`. Hence this gate.
 *
 * The in-handler check is deliberately KEPT as defense in depth. If this gate
 * ever fails to recognise a request shape, the JSON-RPC-level deny still fires
 * and the tool still does not run. Removing it would trade one failure mode for
 * another.
 *
 * HEADER SAFETY
 * -------------
 * The tool name is client-controlled. A quote or CRLF in it would inject
 * auth-params into WWW-Authenticate, so it is NEVER interpolated into a header
 * — it goes to the structured log line only. Every header value here is built
 * from module constants plus a sanitised host (see `challengesFor`).
 */

import { READ_SCOPE, WRITE_SCOPE } from "../oauth/scopes.js";

export type ToolAccess = "read" | "write" | undefined;

export interface GateDenial {
  status: 401 | 403;
  wwwAuthenticate: string;
  body: string;
  /** For logging only — never goes into a header. */
  log: { tool: string; required: string; legacy: boolean };
}

/**
 * Sanitise the public host into something that cannot carry auth-param
 * syntax. WORKER_PUBLIC_HOST is a wrangler [vars] value (server-controlled,
 * not a request Host header), but stripping here means a typo or a stray
 * newline in the config can never produce a malformed challenge.
 */
function safeHost(host: string): string {
  const cleaned = (host || "").replace(/[^A-Za-z0-9.\-:]/g, "");
  // An empty result would yield `https:///.well-known/...` — an authority-less
  // URL that a client cannot resolve, which would defeat the whole point of
  // advertising resource_metadata. Fall back to the known production host.
  return cleaned || FALLBACK_HOST;
}

/** Used only if WORKER_PUBLIC_HOST is missing or sanitises away to nothing. */
const FALLBACK_HOST = "open-brain-mcp.example.com";

export interface Challenges {
  invalidToken: string;
  insufficient: Record<string, string>;
}

/**
 * Build the (two) possible challenge strings once per request. Values are
 * constants apart from the sanitised host.
 */
export function challengesFor(publicHost: string): Challenges {
  const rm = `https://${safeHost(publicHost)}/.well-known/oauth-protected-resource`;
  const mk = (scope: string) =>
    `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${rm}"`;
  return {
    invalidToken:
      `Bearer error="invalid_token", ` +
      `error_description="Token predates scope enforcement; re-authorization required", ` +
      `resource_metadata="${rm}"`,
    insufficient: { [READ_SCOPE]: mk(READ_SCOPE), [WRITE_SCOPE]: mk(WRITE_SCOPE) },
  };
}

export interface ScopeGateArgs {
  /** Raw request body, already buffered. */
  bodyText: string;
  /** Granted scopes from token props, or undefined for a legacy token. */
  grantedScopes: string[] | undefined;
  /** SCOPE_FAIL_CLOSED — whether a legacy token is denied. */
  failClosed: boolean;
  publicHost: string;
  /** Injected so this module stays free of the tools/Supabase import graph. */
  accessOf: (name: string) => ToolAccess;
}

/**
 * Returns a denial to emit as a raw HTTP response, or `null` to let the request
 * proceed to the MCP transport untouched.
 *
 * Only `tools/call` is gated. Everything else — `initialize`, `tools/list`,
 * notifications, anything unparseable — falls through, so a malformed body
 * still gets the SDK's own protocol error rather than an invented one.
 */
export function scopeGate(args: ScopeGateArgs): GateDenial | null {
  const { bodyText, grantedScopes, failClosed, publicHost, accessOf } = args;

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return null; // not our problem — let the SDK answer.
  }

  // JSON-RPC permits a batch. Deny the whole batch if any member is denied:
  // partial execution of a batch we have already refused would be worse.
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  const legacy = grantedScopes === undefined;

  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    if (e.method !== "tools/call") continue;

    const params = typeof e.params === "object" && e.params !== null ? (e.params as Record<string, unknown>) : {};
    const name = params.name;
    if (typeof name !== "string") continue;

    const access = accessOf(name);
    if (access === undefined) continue; // unclassified tool — callTool answers "Unknown tool"

    const required = access === "write" ? WRITE_SCOPE : READ_SCOPE;
    const denied = legacy ? failClosed : !grantedScopes.includes(required);
    if (!denied) continue;

    // Built here, not before the loop: almost every request is allowed, and
    // there is no reason to assemble two header strings we then discard.
    const challenges = challengesFor(publicHost);

    // Legacy token → 401 invalid_token. This is the branch that actually works
    // across the client fleet: Claude Code (#19066) ignores the challenged
    // scope on a 403 and Codex (#20518) has no 403 handler at all, but both
    // re-run the full authorization flow on a 401. A 403 is still correct for
    // a token that genuinely carries a narrower scope, so both exist.
    return legacy
      ? {
          status: 401,
          wwwAuthenticate: challenges.invalidToken,
          body: JSON.stringify({
            error: "invalid_token",
            error_description: "This token was issued before scope enforcement. Re-authorize to continue.",
          }),
          log: { tool: name, required, legacy },
        }
      : {
          status: 403,
          wwwAuthenticate: challenges.insufficient[required],
          body: JSON.stringify({
            error: "insufficient_scope",
            error_description: `This token does not carry the '${required}' scope.`,
            scope: required,
          }),
          log: { tool: name, required, legacy },
        };
  }

  return null;
}
