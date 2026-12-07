/**
 * Admin-secret gate for /authorize.
 *
 * The OAuth flow's /authorize endpoint is reachable by anyone on the public
 * internet (it's referenced from /.well-known/oauth-authorization-server, so
 * claude.ai / any MCP client can find it). Without an extra gate, any random
 * visitor could complete the consent flow and attach themselves as an OAuth
 * client to the single tenant's Open Brain.
 *
 * The pre-shared ADMIN_SECRET (Wrangler secret) is appended to the /authorize
 * URL as ?admin=<secret>. Constant-time-compared at the top of the consent
 * flow. Without it, the flow renders a 200 instruction page and never calls
 * completeAuthorization().
 *
 * Copied verbatim from the actual-mcp / freeagent-mcp workers (security-reviewed).
 * The compare is constant-time; the redactor matches the admin key
 * case-insensitively so ?ADMIN= / ?Admin= can't escape log scrubbing.
 */
export function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function checkAdminSecret(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false;
  return constantTimeStringEqual(provided, expected);
}

/**
 * Strip the `admin` query parameter from a URL before it can be logged.
 * Cloudflare logs URLs verbatim, so admin=<secret> would leak unless we
 * sanitize before logging. Match keys case-insensitively.
 */
export function redactAdminParam(urlString: string): string {
  try {
    const u = new URL(urlString);
    const keysToRedact: string[] = [];
    u.searchParams.forEach((_value, key) => {
      if (key.toLowerCase() === "admin") keysToRedact.push(key);
    });
    for (const key of keysToRedact) {
      u.searchParams.set(key, "<redacted>");
    }
    return u.toString();
  } catch {
    return urlString.replace(/([?&])([Aa][Dd][Mm][Ii][Nn])=[^&]+/g, "$1$2=<redacted>");
  }
}
