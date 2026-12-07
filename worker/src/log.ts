/**
 * Workers logger writes to console; picked up by `wrangler tail`.
 *
 * SECURITY (PII): captured thoughts are personal and can contain names, plans,
 * and private notes. This logger must NEVER receive thought content or request
 * bodies — only structured metadata (tool name, status, latency, oauth subject,
 * result counts). See mcp/handler.ts.
 */
export interface Logger {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
}

/**
 * Make a client-controlled value safe to interpolate into a log line.
 *
 * Log lines are one-per-line and structured `key=value`; an unsanitised value
 * containing a newline lets a caller forge entries (e.g. a fake
 * `tool=delete_thought ok=true`), which corrupts the only audit trail this
 * worker has. Collapses control characters and caps length.
 */
export function safeLogValue(value: string, max = 80): string {
  const flat = value.replace(/[\u0000-\u001F\u007F]/g, "\u00b7");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export const consoleLogger: Logger = {
  info: (m) => console.log(`[open-brain info] ${m}`),
  warn: (m) => console.warn(`[open-brain warn] ${m}`),
  error: (m) => console.error(`[open-brain error] ${m}`),
};
