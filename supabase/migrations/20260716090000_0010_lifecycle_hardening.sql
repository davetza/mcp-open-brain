-- ============================================================
-- 0010 — Lifecycle hardening (Codex PR review findings X1-X3)
--
-- 0009 is already applied to prod, so its file is frozen; this migration
-- CREATE OR REPLACEs the two affected functions with amended bodies.
--
--   X1 (P1) capture_thought_dedup: the dedup path's unconditional
--       `lifecycle = NULL` also resurrected SUPERSEDED rows. Re-capturing
--       content that was corrected away must not bring the stale version back —
--       its replacement is the live version. Now only ARCHIVED rows revive.
--   X2 (P2) capture_thought_dedup: a capture that names p_supersedes created
--       the receipt link but left the old row ACTIVE, so both versions kept
--       circulating. The insert path now retires the superseded row in the
--       same transaction (dedup path unchanged — merging into an existing row
--       is not a new correction).
--   X3 (P2) supersede_thought: the old-row read now takes FOR UPDATE so two
--       concurrent supersedes of the same thought serialize; the loser sees
--       lifecycle='superseded' and gets the clear "cannot supersede a retired
--       thought" error instead of creating a second replacement.
--
-- Signatures are unchanged from 0009, so CREATE OR REPLACE swaps bodies only
-- and existing grants are preserved. Additive + idempotent, same conventions
-- as 0001-0009.
-- ============================================================

SET search_path TO public, extensions;

-- ── 1. capture_thought_dedup — X1 (archived-only revival) + X2 (retire on supersede)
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
    -- X1: re-capturing identical content revives an ARCHIVED row (the capture
    -- asserts the fact is live again) but must NOT resurrect a SUPERSEDED row —
    -- its replacement is the live version; re-asserting corrected-away content
    -- does not undo the correction.
    lifecycle         = CASE WHEN public.thoughts.lifecycle = 'archived'
                             THEN NULL
                             ELSE public.thoughts.lifecycle END,
    updated_at        = now()
  RETURNING id, (xmax = 0) INTO v_id, v_inserted;

  -- X2: a NEW capture that declares itself the successor of p_supersedes must
  -- also retire that predecessor, or both versions keep circulating. Same
  -- transaction as the insert. Only the insert path: the dedup path merges
  -- into an existing row and is not a new correction. Only active predecessors
  -- transition (already-retired rows keep their state).
  IF v_inserted AND p_supersedes IS NOT NULL THEN
    UPDATE public.thoughts
    SET lifecycle = 'superseded',
        updated_at = now()
    WHERE id = p_supersedes
      AND lifecycle IS NULL;
  END IF;

  RETURN jsonb_build_object('id', v_id, 'deduped', NOT v_inserted);
END;
$$;

-- ── 2. supersede_thought — X3 (lock the old row: concurrent supersedes serialize)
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
  -- Old row must exist AND still be active. FOR UPDATE (X3) serializes
  -- concurrent supersedes of the same row: the second caller blocks here until
  -- the first commits, then sees lifecycle='superseded' and fails cleanly
  -- below instead of inserting a competing replacement.
  SELECT true, lifecycle, metadata INTO v_exists, v_old_lifecycle, v_old_metadata
  FROM public.thoughts
  WHERE id = p_old_id
  FOR UPDATE;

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

  -- Retire the old row (still locked by the FOR UPDATE above).
  UPDATE public.thoughts
  SET lifecycle = 'superseded',
      updated_at = now()
  WHERE id = p_old_id;

  RETURN v_new_id;
END;
$$;

-- Re-assert the grant posture from 0009 (CREATE OR REPLACE with an unchanged
-- signature preserves grants, but restating keeps this file self-describing
-- and safe if it is ever applied to a fresh database right after 0009).
REVOKE ALL ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) FROM anon;
REVOKE ALL ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.supersede_thought(uuid, text, extensions.vector, jsonb) TO service_role;

-- Reload PostgREST schema cache so the amended bodies serve immediately.
NOTIFY pgrst, 'reload schema';
