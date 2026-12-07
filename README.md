# mcp-open-brain

> I built this for myself and I run it every day. The code is here as a reference. Hostnames, IDs and email addresses are placeholders, so set your own before you deploy.

Personal "Open Brain" — a database-backed, MCP-connected memory that any AI
client (Claude, ChatGPT, Codex…) can query. Based on Nate B. Jones' Open Brain /
[OB1](https://github.com/NateBJones-Projects/OB1) design (FSL-1.1-MIT), adapted
to the `*.example.com` house pattern.

## Architecture

```
claude.ai / MCP client
        │  OAuth 2.1 (DCR + PKCE)
        ▼
open-brain-mcp.example.com        ← Cloudflare Worker (this repo, worker/)
  · @cloudflare/workers-oauth-provider  (admin-gated consent, OAUTH_KV)
  · in-worker MCP server (Streamable HTTP, stateless JSON)
  · tools: capture / search / search_text / list / stats
        │  service-role key (server-side only)
        ▼
Supabase Postgres + pgvector       ← the brain (supabase/)
  · thoughts(content, embedding vector(1536), metadata jsonb, …)
  · RPCs: match_thoughts, match_thoughts_recency, search_thoughts_text
  · embeddings + classification via OpenRouter
```

Slack capture (`supabase/functions/ingest-thought`) remains a Supabase Edge
Function webhook for now.

## Layout

| Path | What |
|------|------|
| `worker/` | Cloudflare Worker — OAuth-protected MCP server (house pattern, cf. actual-mcp / hmrc-mcp) |
| `supabase/` | Postgres project: `migrations/` (schema), `functions/ingest-thought` (Slack), legacy `functions/open-brain-mcp` (pre-Worker, retired at cutover) |

## Secrets

No secret values live in this repo. All secrets are Supabase-dashboard env vars
or Cloudflare Worker secrets (`wrangler secret put`), sourced from 1Password
(`op://<vault>/...`). See `worker/wrangler.toml` for the required bindings.

## History

- v1 (2026-03): Supabase Edge Function MCP + Slack ingest. 4 tools.
- v2 (live 2026-07-14 at open-brain-mcp.example.com): rewrite MCP as a Cloudflare
  Worker + OAuth; Phase-1 retrieval upgrades (recency-boosted match, hybrid
  full-text, content dedup) ported from OB1 `schemas/` + `recipes/`. v1 edge
  function deleted at cutover.
- v2.1 (2026-07-14): lifecycle management — `lifecycle` column hides
  superseded/archived thoughts from every read path; `update_thought` /
  `supersede_thought` / `delete_thought` MCP tools; real OAuth write-scope
  enforcement (`SCOPE_FAIL_CLOSED`); one-off audited cleanup of the corpus
  (78 actions: junk, duplicates, corrections, stale-task closures) via
  `tools/cleanup/apply-actions.mjs`.

## Licence

This repo includes code and schemas from [OB1](https://github.com/NateBJones-Projects/OB1),
copyright 2026 Nate B. Jones, used under the Functional Source License,
Version 1.1, MIT Future License (FSL-1.1-MIT). The whole repo is shared under
the same licence. See [LICENSE.md](LICENSE.md). My changes are copyright 2026
David Tucker.
