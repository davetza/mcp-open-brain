-- ============================================================
-- ROLLBACK for 0011 — thought audit log.
--
-- TWO levels. Pick one.
--
-- (A) EMERGENCY STOP — the trigger is misbehaving in production and breaking
--     writes to `thoughts`. Stop recording, KEEP everything logged so far.
--     This is the "one DROP TRIGGER, no data touched" path.
--
--     DROP TRIGGER IF EXISTS trg_thought_events ON public.thoughts;
--
-- (B) FULL TEARDOWN — remove the feature entirely, including the log. Only when
--     abandoning P2. This DESTROYS the audit history, so take a backup first
--     (jobs/backup.ts writes thought-events/<date>.json once the new worker is
--     deployed; otherwise dump thought_events manually).
-- ============================================================

-- DEFAULT = (A) emergency stop. Running this file as-is stops recording and
-- touches NO data — matching the rollback promise in the 0011 header. The
-- destructive teardown is commented out; uncomment it DELIBERATELY, and only
-- after backing up thought_events.

-- (A) Emergency stop (active):
DROP TRIGGER IF EXISTS trg_thought_events ON public.thoughts;

-- (B) Full teardown — DESTROYS the audit history. Uncomment only when
--     abandoning P2, after dumping thought_events:
-- DROP FUNCTION IF EXISTS public.log_thought_event();
-- DROP TABLE IF EXISTS public.thought_events;
