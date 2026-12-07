# Connecting AI clients to Open Brain

The worker at `https://open-brain-mcp.example.com/mcp` is a standard MCP server
(Streamable HTTP) with OAuth 2.1: PKCE, Dynamic Client Registration (RFC 7591),
and RFC 8414 metadata. Any MCP-capable client can connect; the consent screen is
gated by the admin secret (`op://<vault>/open-brain-mcp/ADMIN_SECRET`). Scopes are
`brain.read` + `brain.write`; a client that omits the scope param gets both.
Write tools (`capture_thought`, `update_thought`, `supersede_thought`,
`delete_thought`, `agent_remember`, `agent_confirm_memory`) require
`brain.write` — enforcement is fail-closed (`SCOPE_FAIL_CLOSED = "true"`).

## Connected clients

| Client | Since | Notes |
|---|---|---|
| claude.ai (Claude connector) | 2026-07-14 | reconnected post-v2.1 for the full 12-tool surface |
| Grok CLI | 2026-07-16 | `~/.grok/config.toml` `[mcp_servers.open-brain]` |
| Grok (web/iOS/Android) | 2026-07-21 | grok.com custom connector; separate grant from the CLI |
| Codex CLI | 2026-07-20 | `~/.codex/config.toml` `[mcp_servers.open-brain]` |

## Recipes

### Codex CLI
```toml
# ~/.codex/config.toml
[mcp_servers.open-brain]
url = "https://open-brain-mcp.example.com/mcp"
```
Then `codex mcp login open-brain` → browser OAuth → enter the admin secret on
the consent page. Optional: `default_tools_approval_mode = "writes"` prompts
only on write tools.

### Grok CLI
```toml
# ~/.grok/config.toml
[mcp_servers.open-brain]
url = "https://open-brain-mcp.example.com/mcp"
enabled = true
```
OAuth is auto-detected; the grant lands in `~/.grok/mcp_credentials.json`.

### Grok (web / iOS / Android)
1. grok.com → **Skills and Connectors** → Connectors → **New Connector** → **Custom**.
2. Name `Open Brain`, Server URL `https://open-brain-mcp.example.com/mcp`
   → **Add Connector**. DCR + OAuth are discovered automatically (the dialog's
   `/sse` placeholder is cosmetic — Streamable HTTP works).
3. Complete consent in the popup (admin secret). Grok omits the scope param, so
   the grant comes back with `brain.read brain.write`.
4. Tools surface namespaced as `open_brain___<tool>`, e.g.
   `open_brain___thought_stats`. The connector list shows only Connected /
   Reauthenticate / Disconnect — there is no tool inventory in the UI, so verify
   by calling a tool in a chat.

This is a *separate* grant from the Grok CLI — both appear independently in
OAUTH_KV and are revoked independently.

### ChatGPT (web) — Developer Mode
1. Settings → Security and login → enable **Developer mode** (Plus/Pro).
2. Settings → Connectors → **+** → URL `https://open-brain-mcp.example.com/mcp`
   → auth: OAuth → complete consent (admin secret).
3. Caveats (as of Jul 2026): web only; ChatGPT re-prompts per write call each
   new conversation; write actions have open bugs on Business workspaces.

### Gemini CLI
```json
// ~/.gemini/settings.json
{ "mcpServers": { "open-brain": {
    "httpUrl": "https://open-brain-mcp.example.com/mcp",
    "authProviderType": "dynamic_discovery" } } }
```

### Cursor / Raycast
- Cursor: `~/.cursor/mcp.json` → `{"mcpServers":{"open-brain":{"url":"https://open-brain-mcp.example.com/mcp"}}}` (OAuth auto-detected).
- Raycast AI: add MCP server → URL above → Dynamic OAuth → Sign In.

### Not viable today (Jul 2026)
- Gemini consumer app: no self-serve custom-MCP path.
- Microsoft 365 Copilot chat: federated connectors are read-only + tenant-admin
  gated (Copilot Studio would work but is a heavy lift).

## Hygiene
- Each client completes its own consent → its own grant in OAUTH_KV; revoke a
  client by deleting its grant.
- Every capture should self-label via the `source` metadata (claude-ai, grok,
  codex, …) so provenance stays per-client.
- The nightly R2 backup + `tools/cleanup/apply-actions.mjs` are the recovery
  path if any client misbehaves with write tools.
