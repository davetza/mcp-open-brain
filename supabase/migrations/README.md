# Migrations

Phase-1 retrieval upgrades for the Open Brain `thoughts` table. All are additive
and idempotent (safe to re-run). Apply **in order** — later ones depend on the
`content_fingerprint` column and enhanced columns created by earlier ones.

> **DEPLOY ORDERING — migration 0009 MUST be applied before the lifecycle
> worker build is deployed.** The worker's read paths, backup job, and the
> update/supersede/delete tools all reference the `lifecycle` column and the
> `supersede_thought()` RPC that only 0009 creates; deploying first would 400
> every filtered read (including the nightly backup). Apply 0009, then
> `wrangler deploy`. We control the sequence — there is no compatibility shim.

| # | File | Adds | Source |
|---|------|------|--------|
| 0001 | `content_fingerprint_dedup` | `content_fingerprint` + partial unique index, `brain_fingerprint()`, `capture_thought_dedup()` (embed-in-place dedup upsert) | ours, adapted from OB1 `recipes/content-fingerprint-dedup` |
| 0002 | `enhanced_thoughts` | structured columns (type, importance, …), tsvector index, `search_thoughts_text()`, stats/connections RPCs | OB1 `schemas/enhanced-thoughts` (verbatim) |
| 0003 | `text_search_trgm` | `pg_trgm` + trigram GIN index (fast ILIKE fallback) | OB1 `schemas/text-search-trgm` (verbatim) |
| 0004 | `match_thoughts_recency` | `match_thoughts_recency()` recency-blended vector search | OB1 `schemas/recency-boosted-match-thoughts` (verbatim) |
| 0009 | `0009_lifecycle` | `lifecycle` column (NULL/superseded/archived) + partial index; search RPCs (`match_thoughts`, `match_thoughts_recency`, `search_thoughts_text`) hide non-active rows; `supersede_thought()` atomic replace-with-history | ours |
| 0010 | `0010_lifecycle_hardening` | Codex review fixes: dedup re-capture revives archived rows only (superseded stay retired); capture with `p_supersedes` retires the old row in the same transaction; `supersede_thought()` locks the old row (`FOR UPDATE`) so concurrent supersedes serialize | ours |
| 0011 | `0011_thought_audit_log` | Append-only `thought_events` + `AFTER` trigger recording every INSERT/UPDATE/DELETE on `thoughts` (below PostgREST/RPCs/psql/dashboard/cleanup). No FK (delete events outlive the row); embedding stripped from snapshots; `SECURITY DEFINER` + column REVOKEs = append-only by privilege; actor capture is secret-safe (never stores `authorization`/`apikey`). Apply BEFORE the worker build that adds `thought-events/<date>.json` to `jobs/backup.ts`. Rollback: one `DROP TRIGGER` (`_rollback.sql`) | ours |

## Base schema (`20260306/07/08_base_schema_preexisting.sql`)

The base `thoughts` table + `match_thoughts()` were created during the original
March 2026 setup, **before** this project was under version control, and those
migration versions (`20260306/07/08`) already exist in the remote
`schema_migrations` history. The original SQL was not preserved on import.

The three `*_base_schema_preexisting.sql` files are **empty placeholders** so the
Supabase CLI recognises those versions as already-applied and `db push` will
apply the Phase-1 migrations. They are never executed and do **not** recreate the
base schema on a fresh database. To capture the real base schema later, run
`supabase db pull`.

## Applying

**Recommended (matches how the base schema was made):** paste each file, in
order, into the Supabase SQL editor and run. Safest — no migration-history drift.

**Or via CLI** (from the repo root, project already linked):

```bash
supabase db push          # applies everything in supabase/migrations/
```

`capture_thought_dedup` is our own RPC (stores the embedding at capture time).
We do **not** use OB1's `upsert_thought`, which stores content+metadata only and
relies on a separate async enrichment pass to add embeddings.
