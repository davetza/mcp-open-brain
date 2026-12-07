-- ============================================================
-- Receipts: make capture_thought_dedup provenance-aware.
--
-- The provenance-chains schema (0006) gave us derived_from / derivation_method /
-- derivation_layer / supersedes, but nothing wrote to them — we had the receipt
-- schema and zero receipts. This wires the capture path to it.
--
-- Two kinds of provenance:
--   * INTERNAL lineage — derived_from (array of parent THOUGHT uuids; the 0006
--     CHECK constrains elements to uuids) and supersedes (a thought this one
--     replaces). Walkable via trace_provenance / find_derivatives.
--   * EXTERNAL receipts — the source outside the brain that produced this thought
--     (a Jamie meeting, a Gmail thread). Cannot live in derived_from (uuid-only),
--     so it goes in metadata.source_refs as a string array, reusing the Chief of
--     Staff's existing sourceRef convention ("jamie:<id>", "gmail:<threadId>").
--
-- On dedup, source_refs are UNIONed rather than replaced — recapturing the same
-- decision from a second meeting adds that meeting to its receipt instead of
-- overwriting the first.
--
-- Signature changes, so DROP then CREATE (CREATE OR REPLACE cannot add params).
-- All new params default to NULL, so existing 3-arg callers are unaffected.
-- Idempotent.
-- ============================================================

SET search_path TO public, extensions;

DROP FUNCTION IF EXISTS capture_thought_dedup(TEXT, vector(1536), JSONB);

CREATE OR REPLACE FUNCTION capture_thought_dedup(
  p_content           TEXT,
  p_embedding         vector(1536),
  p_metadata          JSONB   DEFAULT '{}'::jsonb,
  p_source_refs       TEXT[]  DEFAULT NULL,
  p_derivation_method TEXT    DEFAULT NULL,
  p_derived_from      UUID[]  DEFAULT NULL,
  p_supersedes        UUID    DEFAULT NULL,
  p_derivation_layer  TEXT    DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path TO public, extensions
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
    updated_at        = now()
  RETURNING id, (xmax = 0) INTO v_id, v_inserted;

  RETURN jsonb_build_object('id', v_id, 'deduped', NOT v_inserted);
END;
$$;

GRANT EXECUTE ON FUNCTION capture_thought_dedup(
  TEXT, vector(1536), JSONB, TEXT[], TEXT, UUID[], UUID, TEXT
) TO service_role;

NOTIFY pgrst, 'reload schema';
