/**
 * Bindings exposed on the Worker's `env`. Non-public values are Wrangler
 * secrets (`wrangler secret put`, sourced from 1Password `op://<vault>/...`);
 * WORKER_PUBLIC_HOST is a `[vars]` entry.
 *
 * Unlike hmrc-mcp this server holds NO upstream OAuth credentials — the
 * Supabase backend is reached with a static service-role key. Unlike
 * actual-mcp there is no separate MCP backend container: this worker IS the
 * MCP server (see mcp/handler.ts), talking directly to Supabase Postgres.
 */
export interface Env {
  /**
   * KV namespace REQUIRED by @cloudflare/workers-oauth-provider. Holds issued
   * access tokens, refresh tokens, registered clients, PKCE state. The library
   * expects exactly this binding name. Sole KV binding.
   */
  OAUTH_KV: KVNamespace;

  /**
   * Optional Workers rate-limit binding guarding POST /oauth/register. Code
   * fails open and no-ops when absent, so the worker deploys without it.
   */
  DCR_RATELIMIT?: RateLimit;

  /** Pre-shared admin secret gating the /authorize consent flow. */
  ADMIN_SECRET: string;

  /** Public host for logs / health copy. */
  WORKER_PUBLIC_HOST: string;

  /**
   * "true" → legacy tokens that carry NO scope array in their props are DENIED
   * EVERY classified tool — reads as well as writes. (The docstring here used to
   * say "write tools"; that was wrong. Both enforcement points apply the flag to
   * whatever scope the tool requires, so a legacy token loses `search_thoughts`
   * exactly as it loses `capture_thought`. That is the intended behaviour: it is
   * what makes the 401 challenge fire on the very first call a client makes,
   * which is what drives re-authorization.) Default "false": such tokens fail
   * open (logged)
   * so grants issued before scope was persisted into props keep working until
   * their clients re-consent. Tokens WITH a scope array are always enforced.
   */
  SCOPE_FAIL_CLOSED?: string;

  /** Supabase project URL, e.g. https://YOUR_PROJECT_REF.supabase.co */
  SUPABASE_URL: string;

  /**
   * Supabase service-role key. Server-side ONLY — bypasses RLS. Never logged,
   * never advertised to MCP clients. The OAuth layer is what gates client
   * access; this key is the worker↔Postgres trust anchor.
   */
  SUPABASE_SERVICE_ROLE_KEY: string;

  /** OpenRouter API key for embeddings (text-embedding-3-small) + classification. */
  OPENROUTER_API_KEY: string;

  /** R2 bucket for nightly brain backups (dated JSON dumps of `thoughts`). */
  BACKUP_BUCKET: R2Bucket;

  /** Resend API key for the weekly digest email (house pattern: freeagent-mcp / portfolio-weekly). */
  RESEND_API_KEY: string;

  /** Digest sender — must be on a Resend-verified domain (example.com). */
  MAIL_FROM: string;

  /** Digest recipient. */
  MAIL_TO: string;
}

/** Minimal shape of the Workers rate-limit binding (unstable API). */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}
