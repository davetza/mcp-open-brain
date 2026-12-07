import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";

import type { Env } from "./env.js";
import { errorPage } from "./html.js";
import { consoleLogger } from "./log.js";
import { adminRequiredPage, consentPage } from "./oauth/consent.js";
import { checkAdminSecret, redactAdminParam } from "./oauth/adminGate.js";
import { healGrantProps } from "./oauth/grantProps.js";
import { SCOPES } from "./oauth/scopes.js";
import mcpHandler from "./mcp/handler.js";
import { runBackup } from "./jobs/backup.js";
import { runDigest } from "./jobs/digest.js";

/**
 * Composition root for the OAuth 2.1 protected Open Brain MCP worker.
 * Structure mirrors actual-mcp / hmrc-mcp.
 *
 * The library owns: /.well-known/*, /oauth/token, /oauth/register, /oauth/revoke.
 * We own (defaultHandler): GET / (health), GET|POST /authorize (admin-gated
 * consent), GET /admin-gate (friendly alias). Anything under /mcp goes to the
 * apiHandler with a validated bearer.
 *
 * SCOPES lives in oauth/scopes.ts (shared with the handler's enforcement).
 */
interface ExtendedEnv extends Env {
  OAUTH_PROVIDER: OAuthHelpers;
}

const defaultApp = new Hono<{ Bindings: ExtendedEnv }>();

defaultApp.get("/", (c) =>
  c.text(
    "open-brain-mcp (OAuth 2.1 protected)\n" +
      "Endpoints:\n" +
      "  POST /mcp                                      — MCP Streamable HTTP (requires OAuth bearer)\n" +
      "  GET  /authorize?admin=...                      — Consent screen (admin-gated)\n" +
      "  POST /authorize?admin=...                      — Approve client (admin-gated)\n" +
      "  GET  /admin-gate                               — Friendly alias for /authorize\n" +
      "  GET  /.well-known/oauth-authorization-server   — RFC 8414 metadata (library)\n" +
      "  GET  /.well-known/oauth-protected-resource     — RFC 9728 metadata (library)\n" +
      "  POST /oauth/token | /oauth/register | /oauth/revoke — token lifecycle (library)\n",
    200,
  ),
);

defaultApp.get("/admin-gate", (c) => adminRequiredPage(c.req.url));

defaultApp.get("/authorize", async (c) => {
  const url = new URL(c.req.url);
  const adminProvided = url.searchParams.get("admin");
  const adminCorrect = checkAdminSecret(adminProvided, c.env.ADMIN_SECRET);

  consoleLogger.info(
    `GET /authorize from ${c.req.header("cf-connecting-ip") ?? "?"} url=${redactAdminParam(c.req.url)}`,
  );

  if (!adminCorrect) return adminRequiredPage(c.req.url);

  let authRequest;
  try {
    authRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (e) {
    consoleLogger.warn(`parseAuthRequest failed: ${redactAdminParam(e instanceof Error ? e.message : String(e))}`);
    return errorPage(400, "Invalid OAuth Request", "The authorization request could not be parsed. Re-initiate from your MCP client.");
  }

  const client = await c.env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  if (!client) return errorPage(400, "Unknown Client", `No registered OAuth client with id ${authRequest.clientId}.`);

  return consentPage({
    client,
    scope: authRequest.scope ?? [],
    adminSecret: adminProvided!,
    requestUrl: c.req.url,
  });
});

defaultApp.post("/authorize", async (c) => {
  const form = await c.req.formData().catch(() => new FormData());
  const adminProvided = (form.get("admin") as string | null) ?? new URL(c.req.url).searchParams.get("admin");
  if (!checkAdminSecret(adminProvided, c.env.ADMIN_SECRET)) {
    consoleLogger.warn("POST /authorize without valid admin secret — refused");
    return adminRequiredPage(c.req.url);
  }

  let authRequest;
  try {
    authRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (e) {
    consoleLogger.warn(`POST parseAuthRequest failed: ${redactAdminParam(e instanceof Error ? e.message : String(e))}`);
    return errorPage(400, "Invalid OAuth Request", "The authorization request could not be parsed. Re-initiate from your MCP client.");
  }

  // A client that omits the scope param may be parsed as scope: [] (not
  // undefined), so `??` alone would store an EMPTY grant and lock the client
  // out of every tool. Empty means "no specific request" → grant the defaults.
  const grantedScope = authRequest.scope?.length ? authRequest.scope : SCOPES;

  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: "david",
    metadata: {
      issued_at: new Date().toISOString(),
      client_name: (await c.env.OAUTH_PROVIDER.lookupClient(authRequest.clientId))?.clientName,
    },
    scope: grantedScope,
    // Persist the granted scope INTO props so the MCP apiHandler can enforce it
    // (ctx.props is the only channel the OAuth provider exposes to apiHandlers;
    // the grant's scope is otherwise invisible downstream). Without this, every
    // authorized client could call every tool regardless of scope.
    props: { tenant: "david", scope: grantedScope },
  });

  consoleLogger.info(`Consent approved for client=${authRequest.clientId} → ${new URL(redirectTo).origin}/...`);
  return Response.redirect(redirectTo, 302);
});

// Admin-gated manual backup trigger (for testing / on-demand snapshots).
defaultApp.get("/admin/backup", async (c) => {
  if (!checkAdminSecret(new URL(c.req.url).searchParams.get("admin"), c.env.ADMIN_SECRET)) {
    return adminRequiredPage(c.req.url);
  }
  try {
    const r = await runBackup(c.env);
    consoleLogger.info(
      `manual backup ok key=${r.key} count=${r.count} bytes=${r.bytes} ` +
        `events_key=${r.events.key} events_count=${r.events.count}`,
    );
    return c.json({ ok: true, ...r });
  } catch (e) {
    consoleLogger.error(`manual backup failed: ${e instanceof Error ? e.message : String(e)}`);
    return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

// Admin-gated manual digest trigger (for testing / on-demand review).
defaultApp.get("/admin/digest", async (c) => {
  if (!checkAdminSecret(new URL(c.req.url).searchParams.get("admin"), c.env.ADMIN_SECRET)) {
    return adminRequiredPage(c.req.url);
  }
  try {
    const r = await runDigest(c.env);
    consoleLogger.info(`manual digest ok thisWeek=${r.thisWeek}`);
    return c.json({ ok: true, ...r });
  } catch (e) {
    consoleLogger.error(`manual digest failed: ${e instanceof Error ? e.message : String(e)}`);
    return c.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

defaultApp.all("*", (c) => c.text("Not found", 404));

const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return mcpHandler.fetch(request, env, ctx);
  },
};

const provider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: mcpApiHandler,
  defaultHandler: { fetch: (req, env, ctx) => defaultApp.fetch(req, env, ctx) },

  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",

  scopesSupported: SCOPES,
  allowImplicitFlow: false,
  allowPlainPKCE: false,
  disallowPublicClientRegistration: false,

  accessTokenTTL: 3600,
  refreshTokenTTL: 30 * 24 * 3600,
  clientRegistrationTTL: 90 * 24 * 3600,

  /**
   * Heal grants issued before the granted scope was persisted into props, and
   * record the real client identity. See oauth/grantProps.ts for why this is
   * not an escalation.
   *
   * ⚠️ THE MOST DANGEROUS FUNCTION IN THIS WORKER. It runs on BOTH the
   * authorization-code and refresh-token grant types, so a throw here fails
   * POST /oauth/token outright: no client can refresh, AND no client can
   * complete a fresh consent. That is every MCP client dead until a redeploy,
   * with no way to authorize your way out of it.
   *
   * Consequently it is:
   *   - synchronous     — not async, so there is no promise to reject;
   *   - pure            — no fetch, no KV, no Supabase, nothing that can fail;
   *   - fully caught    — any throw degrades to `undefined`, i.e. "keep the
   *                       original props", which is exactly today's behaviour;
   *   - idempotent      — returns undefined once there is nothing left to heal.
   *
   * It also never returns `refreshTokenTTL`. Do NOT add it: the library's TYPE
   * DOCS claim it is "ignored" during a refresh exchange, but the shipped
   * implementation does something far worse — oauth-provider.js:1389 does
   *
   *     if ("refreshTokenTTL" in callbackResult)
   *       return this.createErrorResponse("invalid_request", ...)
   *
   * i.e. merely having the KEY PRESENT (even set to undefined) fails every
   * refresh for every client. That is the lockout described above, triggered by
   * a field the docs describe as harmless.
   *
   * `accessTokenProps` as well as `newProps` because `newProps` alone only
   * heals the grant (and so the NEXT token); the token being minted right now
   * would still be missing scope for its full hour.
   */
  tokenExchangeCallback: (options) => {
    try {
      const healed = healGrantProps(options);
      if (!healed) return undefined;
      consoleLogger.info(
        `token-exchange healed grant client=${options?.clientId ?? "?"} ` +
          `grantType=${options?.grantType ?? "?"} ` +
          `grantScopes=${healed.newProps.scope?.length ?? 0} ` +
          `tokenScopes=${healed.accessTokenProps.scope?.length ?? 0}`,
      );
      return healed;
    } catch (e) {
      // Deliberately swallowed. A broken backfill must never cost anyone their
      // ability to authenticate.
      consoleLogger.error(
        `tokenExchangeCallback failed (continuing with original props): ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  },
});

export default {
  // Cron dispatch: nightly backup + weekly digest (see wrangler.toml [triggers]).
  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event.cron === "15 3 * * *") {
      ctx.waitUntil(
        runBackup(env)
          .then((r) => consoleLogger.info(`cron backup ok key=${r.key} count=${r.count} events_count=${r.events.count}`))
          .catch((e) => consoleLogger.error(`cron backup failed: ${e instanceof Error ? e.message : String(e)}`)),
      );
    }
    if (event.cron === "0 7 * * 1") {
      ctx.waitUntil(
        runDigest(env)
          .then((r) => consoleLogger.info(`cron digest sent thisWeek=${r.thisWeek}`))
          .catch((e) => consoleLogger.error(`cron digest failed: ${e instanceof Error ? e.message : String(e)}`)),
      );
    }
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Rate-limit unauthenticated DCR. Fails OPEN; no-ops if binding absent.
    if (request.method === "POST" && url.pathname === "/oauth/register" && env.DCR_RATELIMIT) {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      try {
        const { success } = await env.DCR_RATELIMIT.limit({ key: ip });
        if (!success) {
          consoleLogger.warn(`/oauth/register rate-limited for ip=${ip}`);
          return new Response(
            JSON.stringify({ error: "rate_limit_exceeded", error_description: "Too many registration requests. Wait 60s." }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
          );
        }
      } catch (e) {
        consoleLogger.error(`DCR_RATELIMIT error (failing open): ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const response = await provider.fetch(request, env, ctx);

    const headers = new Headers(response.headers);
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
    headers.set("X-Content-Type-Options", "nosniff");
    if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "no-referrer");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
};
