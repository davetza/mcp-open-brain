-- ============================================================
-- 0011a — Audit-log review fixes (follow-up to 0011).
--
-- 0011 is already applied to prod, so its file is frozen (same convention as
-- 0010 → 0009). This migration CREATE OR REPLACEs the trigger function and adds
-- one REVOKE. Additive + idempotent.
--
-- Fix 1 — actor identity was meaningless. The function is SECURITY DEFINER, so
--   `current_user` inside it is the function OWNER (postgres), not the caller —
--   `actor.db_user` was the constant 'postgres' on every event. `session_user`
--   is unaffected by SET ROLE and by SECURITY DEFINER, so it records the login
--   role: 'authenticator' for every API-path write (PostgREST) vs 'postgres'
--   for a direct psql / dashboard / migration write. That origin distinction is
--   the point of the field until P5 adds the real per-client x-brain-client id.
--
-- Fix 2 — TRUNCATE bypassed the audit log. A FOR EACH ROW trigger does not fire
--   on TRUNCATE, so `TRUNCATE thoughts` would erase the corpus unlogged. Nothing
--   in the app path issues TRUNCATE, so we simply remove the privilege from the
--   API roles (defense in depth; a statement-level AFTER TRUNCATE trigger would
--   be the alternative but there is no legitimate TRUNCATE to record).
-- ============================================================

SET search_path TO public, extensions;

-- Fix 1 — session_user instead of current_user (body otherwise identical to 0011).
CREATE OR REPLACE FUNCTION public.log_thought_event()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- session_user = the login role, NOT the definer. current_user here would be
  -- the function owner (postgres) on every event — see 0011a header, Fix 1.
  v_actor   jsonb := jsonb_build_object('db_user', session_user);
  v_headers text;
BEGIN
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

-- Fix 2 — TRUNCATE cannot be audited by a row trigger, so deny it to the API
-- roles. (No effect on the trigger; purely closes the unlogged-wipe path.)
REVOKE TRUNCATE ON public.thoughts FROM anon, authenticated, service_role;
