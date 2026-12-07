/**
 * Generic HTML response helpers for the Open Brain MCP worker. Same shape as
 * the actual-mcp / freeagent-mcp workers' html.ts (escape + style + error).
 */

function escape(s: string): string {
  return s.replace(/[<>&"']/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c] ?? c),
  );
}

export const PAGE_STYLE =
  "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 40px; text-align: center; max-width: 600px; margin: 0 auto;";

export const PAGE_STYLE_LEFT =
  "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 40px; max-width: 640px; margin: 0 auto; line-height: 1.5; color: #111;";

export function successPage(): Response {
  const body = `<!doctype html>
<html><body style="${PAGE_STYLE}">
<h1 style="color: #22c55e;">Authorization Successful</h1>
<p>Your MCP client now has access to your Open Brain. You can close this tab and return to your session.</p>
</body></html>`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export function errorPage(status: number, title: string, detail: string): Response {
  const body = `<!doctype html>
<html><body style="${PAGE_STYLE}">
<h1 style="color: #dc2626;">${escape(title)}</h1>
<p>${escape(detail)}</p>
<p style="color: #666; font-size: 14px;">You can close this tab.</p>
</body></html>`;
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

export { escape };
