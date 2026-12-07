-- ============================================================
-- Widen thoughts_derivation_method_check.
--
-- OB1's provenance-chains ships CHECK (derivation_method IS NULL OR
-- derivation_method = 'synthesis') — it only anticipated its own wiki-synthesis
-- recipe. Real receipts need to name the producer of the thought
-- ("chief-of-staff-daily-brief", "chat-extract", "weekly-digest", …), so the
-- single-value allowlist blocks the entire point of the column.
--
-- Replaced with a shape check (non-empty, <= 64 chars) rather than a new
-- allowlist, so adding a producer later doesn't require a migration.
-- 'synthesis' remains valid, so OB1 recipes are unaffected.
-- Idempotent.
-- ============================================================

ALTER TABLE public.thoughts
  DROP CONSTRAINT IF EXISTS thoughts_derivation_method_check;

ALTER TABLE public.thoughts
  ADD CONSTRAINT thoughts_derivation_method_check
  CHECK (
    derivation_method IS NULL
    OR (length(btrim(derivation_method)) BETWEEN 1 AND 64)
  );

NOTIFY pgrst, 'reload schema';
