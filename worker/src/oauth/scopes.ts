/**
 * OAuth scope vocabulary — single source of truth.
 *
 * index.ts advertises SCOPES to the OAuth provider and persists the granted
 * subset into token props; mcp/handler.ts enforces WRITE_SCOPE on write tools.
 * Both import from here so the strings can never drift.
 */
export const READ_SCOPE = "brain.read";
export const WRITE_SCOPE = "brain.write";
export const SCOPES = [READ_SCOPE, WRITE_SCOPE];
