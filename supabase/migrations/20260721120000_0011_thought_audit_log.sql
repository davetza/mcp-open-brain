-- ============================================================
-- 0011 — Append-only audit log for `thoughts`.
--
-- Every INSERT / UPDATE / DELETE on `thoughts` is recorded in `thought_events`
-- by an AFTER-ROW trigger. This is the single construct below PostgREST, the
-- RPCs, psql, the dashboard, AND tools/cleanup/apply-actions.mjs — which has
-- already mutated the live corpus outside the RPCs. An audit log with known
-- blind spots is worse than none, so it lives in the trigger, not in app code.
--
-- Ships BEFORE 0012 (the D1 index re-scope) deliberately, so 0012's row work is
-- itself recorded.
--
-- DEPLOY ORDERING (same invariant as 0009): this migration applies BEFORE the
-- worker build that reads `thought_events` in jobs/backup.ts. The trigger fires
-- on the CURRENTLY-deployed worker's writes the instant it is applied — that is
-- intended and safe: the old worker never references `thought_events`, so it is
-- inert to it. Additive + idempotent, matching 0001-0010.
--
-- ROLLBACK: `supabase/rollbacks/0011_thought_audit_log_rollback.sql` (kept OUT
--   of migrations/ so `supabase db push` never applies it as a migration).
--   Emergency stop (keep the log, stop recording): DROP TRIGGER only.
-- ============================================================

SET search_path TO public, extensions;

-- ── 1. The log ───────────────────────────────────────────────────────────────
-- NO foreign key to `thoughts`: a DELETE event is the ONLY surviving record of
-- a deleted row, so it must outlive the row it describes. `old_row`/`new_row`
-- are the full row snapshot MINUS the embedding (see the trigger for why).
CREATE TABLE IF NOT EXISTS public.thought_events (
  event_id   bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thought_id uuid        NOT NULL,
  op         text        NOT NULL CHECK (op IN ('INSERT', 'UPDATE', 'DELETE')),
  at         timestamptz NOT NULL DEFAULT now(),
  actor      jsonb,                 -- best-effort, NON-SENSITIVE identity only
  old_row    jsonb,                 -- OLD minus embedding (UPDATE + DELETE)
  new_row    jsonb                  -- NEW minus embedding (INSERT + UPDATE)
);

-- Trace one thought's history in order; scan the whole log chronologically.
CREATE INDEX IF NOT EXISTS idx_thought_events_thought ON public.thought_events (thought_id, at);
CREATE INDEX IF NOT EXISTS idx_thought_events_at      ON public.thought_events (at);

-- ── 2. The recorder ──────────────────────────────────────────────────────────
-- SECURITY DEFINER: the trigger appends as the table OWNER, so no client role
-- needs INSERT on thought_events — append-only by privilege, not convention.
CREATE OR REPLACE FUNCTION public.log_thought_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor   jsonb := jsonb_build_object('db_user', current_user);
  v_headers text;
BEGIN
  -- Identity capture must NEVER break a write, and must NEVER store a secret.
  -- PostgREST's `request.headers` GUC carries `authorization` + `apikey`, so we
  -- read ONLY an explicit non-sensitive allowlist out of it — never the blob —
  -- and wrap the whole thing so a missing or malformed GUC cannot fail a write.
  BEGIN
    v_headers := current_setting('request.headers', true);  -- missing_ok
    IF v_headers IS NOT NULL AND v_headers <> '' THEN
      v_actor := v_actor || jsonb_strip_nulls(jsonb_build_object(
        'client_id',  (v_headers::jsonb) ->> 'x-brain-client',
        'user_agent', (v_headers::jsonb) ->> 'user-agent'
      ));
    END IF;
  EXCEPTION WHEN others THEN
    NULL;  -- keep db_user only
  END;

  -- Branch on TG_OP explicitly: NEW is unassigned in a DELETE trigger and OLD
  -- is unassigned in an INSERT trigger, so touching the wrong one raises
  -- "record is not assigned yet". `to_jsonb(row) - 'embedding'` drops the 1536
  -- float4s (~28KB of JSON per snapshot) while capturing every OTHER column,
  -- including columns added in the future — the strip is by name, not position.
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.thought_events (thought_id, op, actor, new_row)
    VALUES (NEW.id, TG_OP, v_actor, to_jsonb(NEW) - 'embedding');
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO public.thought_events (thought_id, op, actor, old_row, new_row)
    VALUES (NEW.id, TG_OP, v_actor, to_jsonb(OLD) - 'embedding', to_jsonb(NEW) - 'embedding');
  ELSE  -- DELETE
    INSERT INTO public.thought_events (thought_id, op, actor, old_row)
    VALUES (OLD.id, TG_OP, v_actor, to_jsonb(OLD) - 'embedding');
  END IF;

  RETURN NULL;  -- AFTER trigger: the return value is ignored
END;
$$;

DROP TRIGGER IF EXISTS trg_thought_events ON public.thoughts;
CREATE TRIGGER trg_thought_events
  AFTER INSERT OR UPDATE OR DELETE ON public.thoughts
  FOR EACH ROW EXECUTE FUNCTION public.log_thought_event();

-- ── 3. Lock it down ──────────────────────────────────────────────────────────
-- anon / authenticated get nothing. service_role reads only — appends happen
-- SOLELY through the definer trigger, so a compromised service key still cannot
-- forge or erase history. Supabase's default privileges would otherwise grant
-- the API roles DML here, so the REVOKEs are load-bearing, not decorative.
ALTER TABLE public.thought_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.thought_events FROM anon, authenticated;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.thought_events FROM service_role;
GRANT SELECT ON public.thought_events TO service_role;
-- No RLS policy for anon/authenticated: they hold no grants at all, so RLS-on
-- with zero policies denies them by default. service_role SELECT bypasses RLS.
