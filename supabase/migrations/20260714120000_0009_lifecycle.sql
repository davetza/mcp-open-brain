-- ============================================================
-- 0009 — Lifecycle management (update / supersede / archive / delete)
--
-- Adds a `lifecycle` column that soft-retires thoughts WITHOUT deleting them:
--   NULL         → active (the default; everything today)
--   'superseded' → replaced by a newer thought (supersedes chain)
--   'archived'   → intentionally set aside (kept for provenance, hidden from reads)
--
-- Read paths (semantic / recency / full-text search) are updated to hide
-- non-active rows by default so retired thoughts stop polluting results while
-- their history stays intact and traceable via trace_thought / the provenance
-- chain. Hard DELETE remains available (see the worker's delete_thought tool),
-- but the lifecycle column is the preferred, reversible mechanism.
--
-- Also adds supersede_thought(): a single-transaction "replace X with new
-- content" primitive that inserts the replacement, links supersedes=X, and marks
-- X lifecycle='superseded' atomically.
--
-- Additive + idempotent. Safe to run more than once. Follows the conventions of
-- 0001-0008: `SET search_path`, IF NOT EXISTS guards, DROP-then-ADD for the
-- CHECK constraint, service_role-only grants, NOTIFY pgrst at the end.
--
-- NOTE ON SIGNATURES: the three search RPCs are re-created with their EXACT live
-- signatures (verified against a pg_dump on 2026-07-14) so CREATE OR REPLACE
-- swaps only the body — existing grants and PostgREST call compatibility are
-- preserved. An `include_inactive` parameter was deliberately NOT added: adding
-- an optional trailing param creates a second overload (defaults make a 4-arg
-- call ambiguous under PostgREST), which would change call resolution. Callers
-- that need retired rows read the column directly.
-- ============================================================

SET search_path TO public, extensions;

-- ── 1. lifecycle column ──────────────────────────────────────────────────────
ALTER TABLE public.thoughts ADD COLUMN IF NOT EXISTS lifecycle TEXT DEFAULT NULL;

COMMENT ON COLUMN public.thoughts.lifecycle IS
  'Soft-retirement state: NULL = active, ''superseded'' = replaced by a newer thought, ''archived'' = intentionally set aside. Non-active rows are hidden from search/list by default but kept for provenance.';

-- DROP-then-ADD keeps the CHECK constraint idempotent (mirrors 0008).
ALTER TABLE public.thoughts DROP CONSTRAINT IF EXISTS thoughts_lifecycle_check;
ALTER TABLE public.thoughts
  ADD CONSTRAINT thoughts_lifecycle_check
  CHECK (lifecycle IS NULL OR lifecycle IN ('superseded', 'archived'));

-- Partial index: only the (rare) retired rows are indexed; active-row reads use
-- the existing indexes and just add an `IS NULL` predicate.
CREATE INDEX IF NOT EXISTS idx_thoughts_lifecycle
  ON public.thoughts (lifecycle) WHERE lifecycle IS NOT NULL;

-- ── 2. Search RPCs — hide non-active rows by default ─────────────────────────
-- Bodies are the exact live definitions with a single `AND t.lifecycle IS NULL`
-- predicate added to each row-selecting WHERE clause.

-- 2a. match_thoughts (core semantic search; pre-VCS March schema, signature preserved)
CREATE OR REPLACE FUNCTION public.match_thoughts(
  query_embedding extensions.vector,
  match_threshold double precision DEFAULT 0.7,
  match_count integer DEFAULT 10,
  filter jsonb DEFAULT '{}'::jsonb
)
RETURNS TABLE(
  id uuid,
  content text,
  metadata jsonb,
  similarity double precision,
  created_at timestamp with time zone
)
LANGUAGE plpgsql
AS $$
begin
  return query
  select
    t.id,
    t.content,
    t.metadata,
    1 - (t.embedding <=> query_embedding) as similarity,
    t.created_at
  from thoughts t
  where 1 - (t.embedding <=> query_embedding) > match_threshold
    and (filter = '{}'::jsonb or t.metadata @> filter)
    and t.lifecycle is null
  order by t.embedding <=> query_embedding
  limit match_count;
end;
$$;

-- 2b. match_thoughts_recency (recency-blended variant)
CREATE OR REPLACE FUNCTION public.match_thoughts_recency(
  query_embedding extensions.vector,
  match_threshold double precision DEFAULT 0.7,
  match_count integer DEFAULT 10,
  filter jsonb DEFAULT '{}'::jsonb,
  recency_weight double precision DEFAULT 0.0,
  half_life_days double precision DEFAULT 90.0
)
RETURNS TABLE(
  id uuid,
  content text,
  metadata jsonb,
  similarity double precision,
  created_at timestamp with time zone
)
LANGUAGE plpgsql
STABLE
PARALLEL SAFE
AS $$
BEGIN
  -- Clamp inputs to sensible ranges. The CREATE OR REPLACE will not
  -- recurse, but an over-eager caller passing recency_weight = 5.0
  -- should not blow up the ranking — cap it at 1.0.
  IF recency_weight < 0.0 THEN recency_weight := 0.0; END IF;
  IF recency_weight > 1.0 THEN recency_weight := 1.0; END IF;
  IF half_life_days <= 0.0 THEN half_life_days := 90.0; END IF;

  RETURN QUERY
  SELECT
    t.id,
    t.content,
    t.metadata,
    -- Blended score: similarity * (1 - w) + recency_factor * w
    -- recency_factor = exp(-age_days / half_life_days)
    -- age_days comes from extract(epoch) converted to days.
    (
      (1 - (t.embedding <=> query_embedding)) * (1.0 - recency_weight)
      +
      exp(
        -GREATEST(
          extract(epoch FROM (now() - t.created_at)) / 86400.0,
          0.0
        ) / half_life_days
      ) * recency_weight
    )::float AS similarity,
    t.created_at
  FROM public.thoughts t
  WHERE
    -- Threshold gates on the RAW cosine similarity so its semantics
    -- stay consistent with the core match_thoughts RPC. Without this,
    -- a high recency weight would let completely irrelevant recent
    -- thoughts surface.
    (1 - (t.embedding <=> query_embedding)) >= match_threshold
    -- Metadata containment filter — empty '{}' matches everything.
    AND (filter = '{}'::jsonb OR t.metadata @> filter)
    -- Lifecycle: hide superseded/archived rows from default reads.
    AND t.lifecycle IS NULL
  ORDER BY
    -- Order by the same blended score returned in the similarity
    -- column, so the client gets results ranked exactly as the
    -- similarity value implies.
    (
      (1 - (t.embedding <=> query_embedding)) * (1.0 - recency_weight)
      +
      exp(
        -GREATEST(
          extract(epoch FROM (now() - t.created_at)) / 86400.0,
          0.0
        ) / half_life_days
      ) * recency_weight
    ) DESC
  LIMIT match_count;
END;
$$;

-- 2c. search_thoughts_text (keyword / full-text search)
CREATE OR REPLACE FUNCTION public.search_thoughts_text(
  p_query text,
  p_limit integer DEFAULT 25,
  p_filter jsonb DEFAULT '{}'::jsonb,
  p_offset integer DEFAULT 0
)
RETURNS TABLE(
  id uuid,
  content text,
  type text,
  source_type text,
  importance smallint,
  quality_score numeric,
  sensitivity_tier text,
  metadata jsonb,
  created_at timestamp with time zone,
  rank real,
  total_count bigint
)
LANGUAGE plpgsql
STABLE
SET statement_timeout TO '25s'
AS $$
BEGIN
  RETURN QUERY
  WITH query_input AS (
    SELECT
      trim(coalesce(p_query, '')) AS raw_query,
      websearch_to_tsquery('simple', trim(coalesce(p_query, ''))) AS ts_query
  ),
  -- Phase 1: GIN-indexed tsvector search (fast, uses index)
  tsvector_hits AS (
    SELECT t.id AS hit_id
    FROM public.thoughts t
    CROSS JOIN query_input q
    WHERE q.raw_query <> ''
      AND to_tsvector('simple', coalesce(t.content, '')) @@ q.ts_query
      AND t.metadata @> coalesce(p_filter, '{}'::jsonb)
      AND t.lifecycle IS NULL
    LIMIT 2000
  ),
  -- Phase 2: ILIKE fallback when tsvector finds fewer than needed
  ilike_hits AS (
    SELECT t.id AS hit_id
    FROM public.thoughts t
    CROSS JOIN query_input q
    WHERE q.raw_query <> ''
      AND (SELECT count(*) FROM tsvector_hits) < (p_limit + p_offset)
      AND t.content ILIKE '%' || q.raw_query || '%'
      AND t.metadata @> coalesce(p_filter, '{}'::jsonb)
      AND t.lifecycle IS NULL
      AND NOT EXISTS (SELECT 1 FROM tsvector_hits th WHERE th.hit_id = t.id)
    LIMIT 500
  ),
  all_hits AS (
    SELECT hit_id FROM tsvector_hits
    UNION
    SELECT hit_id FROM ilike_hits
  ),
  hit_count AS (
    SELECT count(*) AS cnt FROM all_hits
  ),
  ranked AS (
    SELECT
      t.id,
      t.content,
      t.type,
      t.source_type,
      t.importance,
      t.quality_score,
      t.sensitivity_tier,
      t.metadata,
      t.created_at,
      (
        greatest(
          ts_rank_cd(
            to_tsvector('simple', coalesce(t.content, '')),
            q.ts_query
          ),
          CASE
            WHEN q.raw_query <> '' AND t.content ILIKE '%' || q.raw_query || '%'
              THEN 0.35
            ELSE 0
          END
        )
        -- importance is 1..5; max bonus 5/20 = 0.25
        + (coalesce(t.importance, 3) / 20.0)::real
        -- quality_score is 0..100; max bonus 100/500 = 0.20
        + (coalesce(t.quality_score, 50) / 500.0)::real
      )::real AS rank
    FROM public.thoughts t
    CROSS JOIN query_input q
    WHERE t.id IN (SELECT ah.hit_id FROM all_hits ah)
    ORDER BY rank DESC, t.created_at DESC
  )
  SELECT
    r.id, r.content, r.type, r.source_type, r.importance,
    r.quality_score, r.sensitivity_tier, r.metadata, r.created_at,
    r.rank,
    hc.cnt AS total_count
  FROM ranked r
  CROSS JOIN hit_count hc
  OFFSET greatest(0, coalesce(p_offset, 0))
  LIMIT greatest(1, least(coalesce(p_limit, 25), 100));
END;
$$;

-- ── 2d. capture_thought_dedup — re-capture revives a retired row ─────────────
-- Verbatim live definition (pg_dump 2026-07-14) with ONE addition to the
-- ON CONFLICT DO UPDATE SET list: `lifecycle = NULL`. A fresh capture of
-- identical content is an assertion that the fact is live again, so the dedup
-- merge revives a superseded/archived row instead of leaving it hidden.
CREATE OR REPLACE FUNCTION public.capture_thought_dedup(
  p_content           text,
  p_embedding         extensions.vector,
  p_metadata          jsonb DEFAULT '{}'::jsonb,
  p_source_refs       text[] DEFAULT NULL::text[],
  p_derivation_method text DEFAULT NULL::text,
  p_derived_from      uuid[] DEFAULT NULL::uuid[],
  p_supersedes        uuid DEFAULT NULL::uuid,
  p_derivation_layer  text DEFAULT NULL::text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'public', 'extensions'
AS $$
DECLARE
  v_fp       TEXT;
  v_id       UUID;
  v_inserted BOOLEAN;
  v_meta     JSONB;
  v_refs     JSONB;
  v_derived  JSONB;
  v_layer    TEXT;
BEGIN
  v_fp    := brain_fingerprint(p_content);
  v_meta  := COALESCE(p_metadata, '{}'::jsonb);
  v_refs  := CASE WHEN p_source_refs IS NULL THEN NULL
                  ELSE to_jsonb(p_source_refs) END;
  v_derived := CASE WHEN p_derived_from IS NULL THEN NULL
                    ELSE to_jsonb(p_derived_from) END;
  -- Anything with a stated source/lineage is by definition not a primary capture.
  v_layer := COALESCE(
    p_derivation_layer,
    CASE WHEN p_source_refs IS NOT NULL OR p_derived_from IS NOT NULL
         THEN 'derived' ELSE 'primary' END
  );

  IF v_refs IS NOT NULL THEN
    v_meta := jsonb_set(v_meta, '{source_refs}', v_refs, true);
  END IF;

  INSERT INTO thoughts (
    content, embedding, metadata, content_fingerprint,
    derived_from, derivation_method, derivation_layer, supersedes
  )
  VALUES (
    p_content, p_embedding, v_meta, v_fp,
    v_derived, p_derivation_method, v_layer, p_supersedes
  )
  ON CONFLICT (content_fingerprint) WHERE content_fingerprint IS NOT NULL
  DO UPDATE SET
    -- Union source_refs across captures (dedup must not lose a receipt).
    metadata = jsonb_set(
      public.thoughts.metadata || COALESCE(EXCLUDED.metadata, '{}'::jsonb),
      '{source_refs}',
      COALESCE(
        (
          SELECT jsonb_agg(DISTINCT r)
          FROM jsonb_array_elements(
                 COALESCE(public.thoughts.metadata->'source_refs', '[]'::jsonb)
                 || COALESCE(EXCLUDED.metadata->'source_refs', '[]'::jsonb)
               ) AS r
        ),
        '[]'::jsonb
      ),
      true
    ),
    derived_from      = COALESCE(EXCLUDED.derived_from, public.thoughts.derived_from),
    derivation_method = COALESCE(EXCLUDED.derivation_method, public.thoughts.derivation_method),
    supersedes        = COALESCE(EXCLUDED.supersedes, public.thoughts.supersedes),
    -- Lifecycle revival: re-capturing identical content asserts it is live again.
    lifecycle         = NULL,
    updated_at        = now()
  RETURNING id, (xmax = 0) INTO v_id, v_inserted;

  RETURN jsonb_build_object('id', v_id, 'deduped', NOT v_inserted);
END;
$$;

-- ── 3. supersede_thought() — atomic replace-with-history ─────────────────────
-- Inserts a replacement thought, links it to the old row via supersedes, and
-- marks the old row lifecycle='superseded' — all in one transaction. Use for a
-- factual correction that should preserve the original for provenance (contrast
-- with update_thought = in-place edit, delete_thought = hard removal).
--
-- p_metadata defaults to NULL = "inherit the old thought's full metadata": the
-- replacement corrects the same fact, so type/topics/people carry over. Pass an
-- explicit jsonb object to override instead.
CREATE OR REPLACE FUNCTION public.supersede_thought(
  p_old_id    uuid,
  p_content   text,
  p_embedding extensions.vector,
  p_metadata  jsonb DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $$
DECLARE
  v_old_lifecycle TEXT;
  v_old_metadata  JSONB;
  v_exists        BOOLEAN;
  v_fp            TEXT;
  v_new_id        UUID;
BEGIN
  -- Old row must exist AND still be active. Superseding an already-retired
  -- thought is almost always a mistake (double-supersede / superseding an
  -- archived row) — fail loudly rather than silently chaining.
  SELECT true, lifecycle, metadata INTO v_exists, v_old_lifecycle, v_old_metadata
  FROM public.thoughts
  WHERE id = p_old_id;

  IF v_exists IS NOT TRUE THEN
    RAISE EXCEPTION 'supersede_thought: no thought with id %', p_old_id
      USING ERRCODE = 'no_data_found';
  END IF;
  IF v_old_lifecycle IS NOT NULL THEN
    RAISE EXCEPTION 'supersede_thought: thought % is already % — cannot supersede a retired thought',
      p_old_id, v_old_lifecycle
      USING ERRCODE = 'raise_exception';
  END IF;

  v_fp := brain_fingerprint(p_content);

  -- Insert the replacement. A fingerprint collision means the "new" content is
  -- identical to an existing active thought — superseding into a duplicate is
  -- meaningless, so surface a clear, actionable error instead of a raw 23505.
  BEGIN
    INSERT INTO public.thoughts (
      content, embedding, metadata, content_fingerprint,
      supersedes, derivation_layer, derivation_method
    )
    VALUES (
      -- NULL p_metadata → inherit the superseded thought's metadata wholesale.
      p_content, p_embedding, COALESCE(p_metadata, v_old_metadata, '{}'::jsonb), v_fp,
      p_old_id, 'primary', 'user-correction'
    )
    RETURNING id INTO v_new_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'supersede_thought: replacement content already exists as another thought (fingerprint collision) — edit or delete that thought instead of superseding into a duplicate'
      USING ERRCODE = 'unique_violation';
  END;

  -- Retire the old row.
  UPDATE public.thoughts
  SET lifecycle = 'superseded',
      updated_at = now()
  WHERE id = p_old_id;

  RETURN v_new_id;
END;
$$;

-- service_role only (mirrors capture_thought_dedup's grant posture). This is
-- SECURITY DEFINER + writes, so it must never be reachable by anon/authenticated.
REVOKE ALL ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) TO service_role;

-- Reload PostgREST schema cache so the new RPC is callable immediately.
NOTIFY pgrst, 'reload schema';
