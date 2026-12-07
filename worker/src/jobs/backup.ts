/**
 * Nightly backup of the Open Brain to R2.
 *
 * Dumps the full `thoughts` table (paginated) to a dated JSON object in the
 * BACKUP_BUCKET. Embeddings are EXCLUDED — they're deterministically
 * recomputable from content via the same embedding model, so omitting them
 * keeps backups small and memory-safe as the brain grows (a restore re-embeds).
 * Everything else needed to reconstruct the brain is included.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { Env } from "../env.js";

const PAGE = 1000;
// Everything needed to reconstruct a thought EXCEPT the embedding (regenerable
// from content by design — see the note below). Includes the provenance columns
// (derived_from / derivation_method / derivation_layer / supersedes) and the
// lifecycle/status/enriched flags so a restore preserves history and retirement
// state, not just active content.
// ORDERING: `lifecycle` only exists once migration 0009 is applied — apply the
// migration BEFORE deploying this build, or the nightly backup 400s on select.
const COLUMNS =
  "id,content,metadata,content_fingerprint,type,source_type,importance,quality_score,sensitivity_tier,status,status_updated_at,enriched,derived_from,derivation_method,derivation_layer,supersedes,lifecycle,created_at,updated_at";

// Audit-log export (migration 0011). The `thoughts` dump above is a FULL
// snapshot each night; thought_events grows unbounded, so it is exported
// INCREMENTALLY — a rolling window, not the whole table. The window is 48h, not
// a single calendar day, so one missed nightly run self-heals the next night
// (overlaps are harmless: consumers dedupe on event_id). old_row/new_row are
// already embedding-free by construction (the trigger strips it).
const EVENTS_WINDOW_HOURS = 48;
const EVENT_COLUMNS = "event_id,thought_id,op,at,actor,old_row,new_row";

export interface BackupResult {
  key: string;
  count: number;
  bytes: number;
  events: { key: string; count: number; bytes: number };
}

export async function runBackup(env: Env): Promise<BackupResult> {
  const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const rows: unknown[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb
      .from("thoughts")
      .select(COLUMNS)
      .order("created_at", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`backup query failed at offset ${from}: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE) break;
  }

  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const key = `thoughts/${date}.json`;
  const body = JSON.stringify({
    exported_at: now.toISOString(),
    table: "thoughts",
    note: "embeddings excluded — recompute from content on restore",
    columns: COLUMNS.split(","),
    count: rows.length,
    rows,
  });

  await env.BACKUP_BUCKET.put(key, body, {
    httpMetadata: { contentType: "application/json" },
  });

  // Audit log — a HARD step, not best-effort. A silently-unbacked audit log is
  // worse than a visible failure, so a query error here throws and fails the
  // whole backup (surfaced in the cron log and the /admin/backup response).
  const events = await backupThoughtEvents(sb, env, now, date);

  return { key, count: rows.length, bytes: body.length, events };
}

async function backupThoughtEvents(
  sb: SupabaseClient,
  env: Env,
  now: Date,
  date: string,
): Promise<{ key: string; count: number; bytes: number }> {
  const since = new Date(now.getTime() - EVENTS_WINDOW_HOURS * 3600_000).toISOString();

  const rows: unknown[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb
      .from("thought_events")
      .select(EVENT_COLUMNS)
      .gte("at", since)
      .order("event_id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`thought_events backup query failed at offset ${from}: ${error.message}`);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE) break;
  }

  const key = `thought-events/${date}.json`;
  const body = JSON.stringify({
    exported_at: now.toISOString(),
    table: "thought_events",
    note: `incremental — events with at >= ${since} (${EVENTS_WINDOW_HOURS}h rolling window; dedupe on event_id)`,
    window_hours: EVENTS_WINDOW_HOURS,
    since,
    columns: EVENT_COLUMNS.split(","),
    count: rows.length,
    rows,
  });

  await env.BACKUP_BUCKET.put(key, body, {
    httpMetadata: { contentType: "application/json" },
  });

  return { key, count: rows.length, bytes: body.length };
}
