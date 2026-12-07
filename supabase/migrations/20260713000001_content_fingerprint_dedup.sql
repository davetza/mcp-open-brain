-- ============================================================
-- Content-fingerprint dedup — FOUNDATION migration (apply first)
--
-- Based on OB1 recipes/content-fingerprint-dedup, but adapted to this brain's
-- SYNCHRONOUS embed-on-capture flow. Stock OB1 stores content+metadata via
-- upsert_thought(TEXT, JSONB) and adds the embedding later in an async
-- enrichment pass. This brain embeds at capture time, so we provide our own
-- capture_thought_dedup(content, embedding, metadata) that dedups AND stores the
-- vector in one call — no enrichment job required, semantic search works
-- immediately.
--
-- Also creates the content_fingerprint column + partial unique index that the
-- later enhanced-thoughts migration's own upsert_thought / search_thoughts_text
-- assume already exist.
--
-- NON-DESTRUCTIVE: existing duplicate rows are NOT deleted. During backfill only
-- the earliest row of each duplicate group receives a fingerprint; later dupes
-- keep NULL, so the partial unique index (WHERE content_fingerprint IS NOT NULL)
-- builds cleanly without losing any data. New captures dedup going forward.
--
-- Idempotent. Safe to run more than once.
-- ============================================================

SET search_path TO public, extensions;

-- Columns ---------------------------------------------------------------------
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS content_fingerprint TEXT;
ALTER TABLE thoughts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now();

-- Canonical fingerprint: lowercase, trim, collapse whitespace, SHA-256 hex.
-- One definition reused by the backfill, the unique index feed, and the RPC so
-- they can never drift.
CREATE OR REPLACE FUNCTION brain_fingerprint(p_content TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT encode(
    sha256(convert_to(lower(trim(regexp_replace(coalesce(p_content, ''), '\s+', ' ', 'g'))), 'UTF8')),
    'hex'
  );
$$;

-- Backfill: earliest row per duplicate group gets the fingerprint; later dupes
-- stay NULL so the partial unique index can build without deleting anything.
WITH ranked AS (
  SELECT
    id,
    brain_fingerprint(content) AS fp,
    row_number() OVER (
      PARTITION BY brain_fingerprint(content)
      ORDER BY created_at ASC, id ASC
    ) AS rn
  FROM thoughts
  WHERE content_fingerprint IS NULL
)
UPDATE thoughts t
SET content_fingerprint = r.fp
FROM ranked r
WHERE t.id = r.id
  AND r.rn = 1;

-- Partial unique index: multiple NULLs allowed (older dupes), one row per fp.
CREATE UNIQUE INDEX IF NOT EXISTS idx_thoughts_fingerprint
  ON thoughts (content_fingerprint)
  WHERE content_fingerprint IS NOT NULL;

-- Capture RPC: embed-in-place dedup upsert. Returns { id, deduped }.
--   deduped = false → a new row was inserted
--   deduped = true  → identical content already existed; metadata was merged
CREATE OR REPLACE FUNCTION capture_thought_dedup(
  p_content   TEXT,
  p_embedding vector(1536),
  p_metadata  JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path TO public, extensions
AS $$
DECLARE
  v_fp       TEXT;
  v_id       UUID;
  v_inserted BOOLEAN;
BEGIN
  v_fp := brain_fingerprint(p_content);

  INSERT INTO thoughts (content, embedding, metadata, content_fingerprint)
  VALUES (p_content, p_embedding, COALESCE(p_metadata, '{}'::jsonb), v_fp)
  ON CONFLICT (content_fingerprint) WHERE content_fingerprint IS NOT NULL
  DO UPDATE SET
    metadata   = public.thoughts.metadata || COALESCE(EXCLUDED.metadata, '{}'::jsonb),
    updated_at = now()
  RETURNING id, (xmax = 0) INTO v_id, v_inserted;

  RETURN jsonb_build_object('id', v_id, 'deduped', NOT v_inserted);
END;
$$;

GRANT EXECUTE ON FUNCTION capture_thought_dedup(TEXT, vector(1536), JSONB) TO service_role;

-- Reload PostgREST schema cache so the new RPC is callable immediately.
NOTIFY pgrst, 'reload schema';
