/**
 * Open Brain data client — Supabase Postgres (pgvector) + OpenRouter.
 *
 * Ported from the v1 Supabase Edge Function (supabase/functions/open-brain-mcp).
 * Behaviour is identical for the core path; Phase-1 enhancements (recency-boosted
 * match, full-text search, dedup upsert) call new RPCs and DEGRADE GRACEFULLY to
 * the original behaviour if those RPCs aren't installed yet — so the worker works
 * whether or not the Phase-1 migrations have been applied.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { Env } from "../env.js";
import { consoleLogger } from "../log.js";

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const EMBED_MODEL = "openai/text-embedding-3-small";
const CLASSIFY_MODEL = "openai/gpt-4o-mini";

export interface ThoughtRow {
  id?: string;
  content: string;
  metadata: Record<string, unknown>;
  similarity?: number;
  created_at: string;
}

export interface CaptureResult {
  metadata: Record<string, unknown>;
  deduped: boolean;
}

/**
 * Lifecycle chokepoint: restrict a `thoughts` query to ACTIVE rows
 * (lifecycle IS NULL — not superseded/archived). Every direct PostgREST read
 * of `thoughts` that should honour lifecycle MUST run through this helper
 * (the search RPCs apply the same filter server-side — see migration 0009),
 * so a future query site has one obvious pattern to follow.
 */
export function activeOnly<T extends { is(column: string, value: null): T }>(q: T): T {
  return q.is("lifecycle", null);
}

export class BrainClient {
  private readonly sb: SupabaseClient;
  constructor(private readonly env: Env) {
    this.sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });
  }

  // ── OpenRouter ────────────────────────────────────────────────────────────
  async embed(text: string): Promise<number[]> {
    const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: EMBED_MODEL, input: text }),
    });
    if (!r.ok) {
      throw new Error(`OpenRouter embeddings failed: ${r.status} ${await r.text().catch(() => "")}`);
    }
    const d = (await r.json()) as { data: { embedding: number[] }[] };
    return d.data[0].embedding;
  }

  async classify(text: string): Promise<Record<string, unknown>> {
    const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.env.OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: CLASSIFY_MODEL,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: `Extract metadata from the user's captured thought. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of implied to-dos (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "type": one of "observation", "task", "idea", "reference", "person_note"
Only extract what's explicitly there.`,
          },
          { role: "user", content: text },
        ],
      }),
    });
    const d = (await r.json()) as { choices: { message: { content: string } }[] };
    try {
      return JSON.parse(d.choices[0].message.content);
    } catch {
      return { topics: ["uncategorized"], type: "observation" };
    }
  }

  // ── Capture (with dedup upsert; falls back to plain insert) ────────────────
  // `overrides` (type/topics/people) win over the LLM classifier — used by
  // trusted callers like the Chief of Staff decision log so entries land with
  // deterministic metadata instead of whatever the classifier guesses.
  async capture(
    content: string,
    source: string,
    overrides?: {
      type?: string;
      topics?: string[];
      people?: string[];
      // Receipts (provenance-chains): where this thought came from.
      sourceRefs?: string[]; // external, e.g. ["jamie:<id>", "gmail:<threadId>"]
      derivationMethod?: string; // how it was produced, e.g. "chief-of-staff-daily-brief"
      derivedFrom?: string[]; // internal lineage: parent THOUGHT uuids
      supersedes?: string; // thought uuid this one replaces
    },
  ): Promise<CaptureResult> {
    const [embedding, metadata] = await Promise.all([this.embed(content), this.classify(content)]);
    const meta: Record<string, unknown> = { ...metadata, source };
    if (overrides?.type) meta.type = overrides.type;
    if (overrides?.topics?.length) meta.topics = overrides.topics;
    if (overrides?.people?.length) meta.people = overrides.people;

    // Phase 1: embed-in-place dedup upsert. Returns jsonb { id, deduped }.
    // (Our own RPC — not OB1's upsert_thought, which stores no embedding.)
    const up = await this.sb.rpc("capture_thought_dedup", {
      p_content: content,
      p_embedding: embedding,
      p_metadata: meta,
      p_source_refs: overrides?.sourceRefs?.length ? overrides.sourceRefs : null,
      p_derivation_method: overrides?.derivationMethod ?? null,
      p_derived_from: overrides?.derivedFrom?.length ? overrides.derivedFrom : null,
      p_supersedes: overrides?.supersedes ?? null,
    });
    if (!up.error) {
      const row = Array.isArray(up.data) ? up.data[0] : up.data;
      return { metadata: meta, deduped: Boolean((row as { deduped?: boolean } | null)?.deduped) };
    }
    if (!isMissingFunction(up.error)) {
      throw new Error(up.error.message);
    }

    // Fallback: original v1 insert (no dedup).
    const ins = await this.sb.from("thoughts").insert({ content, embedding, metadata: meta });
    if (ins.error) throw new Error(ins.error.message);
    return { metadata: meta, deduped: false };
  }

  // ── Semantic search (optional recency boost; falls back to match_thoughts) ─
  async search(
    query: string,
    limit: number,
    threshold: number,
    recencyWeight: number,
  ): Promise<ThoughtRow[]> {
    const qEmb = await this.embed(query);

    if (recencyWeight > 0) {
      const r = await this.sb.rpc("match_thoughts_recency", {
        query_embedding: qEmb,
        match_threshold: threshold,
        match_count: limit,
        filter: {},
        recency_weight: recencyWeight,
      });
      if (!r.error) return (r.data as ThoughtRow[]) ?? [];
      if (!isMissingFunction(r.error)) throw new Error(r.error.message);
      consoleLogger.warn("match_thoughts_recency absent — falling back to match_thoughts");
    }

    const r = await this.sb.rpc("match_thoughts", {
      query_embedding: qEmb,
      match_threshold: threshold,
      match_count: limit,
      filter: {},
    });
    if (r.error) throw new Error(r.error.message);
    return (r.data as ThoughtRow[]) ?? [];
  }

  // ── Full-text / keyword search (Phase 1; falls back to ILIKE) ──────────────
  async searchText(query: string, limit: number): Promise<ThoughtRow[]> {
    const r = await this.sb.rpc("search_thoughts_text", { p_query: query, p_limit: limit });
    if (!r.error) return (r.data as ThoughtRow[]) ?? [];
    if (!isMissingFunction(r.error)) throw new Error(r.error.message);

    // Fallback: ILIKE against content (works on the v1 schema, no index).
    // activeOnly = excludes superseded/archived rows, matching the RPC.
    const f = await activeOnly(
      this.sb
        .from("thoughts")
        .select("content, metadata, created_at")
        .ilike("content", `%${query}%`),
    )
      .order("created_at", { ascending: false })
      .limit(limit);
    if (f.error) throw new Error(f.error.message);
    return (f.data as ThoughtRow[]) ?? [];
  }

  // ── List recent with filters ───────────────────────────────────────────────
  async list(opts: {
    limit: number;
    type?: string;
    topic?: string;
    person?: string;
    days?: number;
  }): Promise<ThoughtRow[]> {
    let q = activeOnly(this.sb.from("thoughts").select("content, metadata, created_at"))
      .order("created_at", { ascending: false })
      .limit(opts.limit);
    if (opts.type) q = q.contains("metadata", { type: opts.type });
    if (opts.topic) q = q.contains("metadata", { topics: [opts.topic] });
    if (opts.person) q = q.contains("metadata", { people: [opts.person] });
    if (opts.days) {
      const since = new Date(Date.now() - opts.days * 86400_000);
      q = q.gte("created_at", since.toISOString());
    }
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return (data as ThoughtRow[]) ?? [];
  }

  // ── Lifecycle: fingerprint recompute ───────────────────────────────────────
  /**
   * Canonical content fingerprint. Prefers the DB's brain_fingerprint RPC so it
   * can NEVER drift from the value the unique index enforces; falls back to a
   * local SHA-256 with the EXACT normalization from migration 0001
   * (lower → trim → collapse whitespace) if the RPC is unavailable.
   */
  private async fingerprint(content: string): Promise<string> {
    const r = await this.sb.rpc("brain_fingerprint", { p_content: content });
    if (!r.error && typeof r.data === "string") return r.data;
    if (r.error && !isMissingFunction(r.error)) throw new Error(r.error.message);
    const normalized = content.toLowerCase().trim().replace(/\s+/g, " ");
    return sha256Hex(normalized);
  }

  // ── Lifecycle: in-place update ──────────────────────────────────────────────
  /**
   * Edit a thought in place. Use for typo/metadata fixes and archiving — NOT for
   * factual corrections that should preserve history (use supersede) or junk
   * removal (use delete).
   *
   * - content change → re-embeds (so semantic search stays correct) and
   *   recomputes the fingerprint. Metadata is NOT re-classified: existing
   *   metadata is preserved and only metadataPatch (+ outcome) is merged in.
   * - metadataPatch → shallow-merged over existing metadata.
   * - lifecycle → 'archived' (archive) or null (reactivate). GUARDED:
   *   'superseded' rows can never have their lifecycle changed here — they have
   *   a replacement, and silently resurrecting them would put two versions of
   *   the same fact in circulation. Reactivation (null) is only valid on
   *   'archived' rows.
   * - outcome → recorded at metadata.outcome (used when archiving).
   *
   * A fingerprint collision (23505 — new content already exists as another
   * thought) returns a clear error telling the caller to supersede or delete
   * instead.
   */
  async updateThought(
    id: string,
    patch: { content?: string; metadataPatch?: Record<string, unknown>; lifecycle?: string | null; outcome?: string },
  ): Promise<{ id: string }> {
    // Fetch current state once up front: metadata for the merge, lifecycle for
    // the resurrect guard, and a clean "no such thought" error before any work.
    const cur = await this.sb.from("thoughts").select("metadata,lifecycle").eq("id", id).limit(1);
    if (cur.error) throw new Error(cur.error.message);
    const current = ((cur.data as { metadata: Record<string, unknown>; lifecycle: string | null }[] | null) ?? [])[0];
    if (!current) throw new Error(`No thought with id ${id}`);

    // Lifecycle transition guards (F3): superseded rows are terminal here.
    if (patch.lifecycle !== undefined && current.lifecycle === "superseded") {
      const rep = await this.sb.from("thoughts").select("id").eq("supersedes", id).limit(1);
      const repId = ((rep.data as { id: string }[] | null) ?? [])[0]?.id;
      throw new Error(
        `Thought ${id} is superseded${repId ? ` by ${repId}` : ""} — its lifecycle cannot be changed. ` +
          `Work with the replacement thought instead${repId ? ` (${repId})` : ""}.`,
      );
    }
    if (patch.lifecycle === null && current.lifecycle !== "archived") {
      throw new Error(
        `Thought ${id} is not archived (lifecycle=${current.lifecycle ?? "active"}) — reactivate (archive:false) is only valid on archived thoughts.`,
      );
    }

    const update: Record<string, unknown> = { updated_at: new Date().toISOString() };

    if (typeof patch.content === "string" && patch.content.trim()) {
      const content = patch.content;
      const [embedding, fp] = await Promise.all([this.embed(content), this.fingerprint(content)]);
      update.content = content;
      update.embedding = embedding;
      update.content_fingerprint = fp;
    }

    // Merge metadata: preserve existing keys, overlay the patch + any outcome
    // (jsonb || isn't expressible through PostgREST, so merge in JS using the
    // row fetched above).
    const metaOverlay: Record<string, unknown> = { ...(patch.metadataPatch ?? {}) };
    if (typeof patch.outcome === "string" && patch.outcome.trim()) metaOverlay.outcome = patch.outcome.trim();
    if (Object.keys(metaOverlay).length) {
      update.metadata = { ...(current.metadata ?? {}), ...metaOverlay };
    }

    if (patch.lifecycle !== undefined) update.lifecycle = patch.lifecycle;

    const { data, error } = await this.sb.from("thoughts").update(update).eq("id", id).select("id");
    if (error) {
      if ((error as { code?: string }).code === "23505") {
        throw new Error(
          "Updated content collides with an existing thought (same fingerprint). Use supersede_thought to replace it, or delete the duplicate.",
        );
      }
      throw new Error(error.message);
    }
    const rows = (data as { id: string }[]) ?? [];
    if (!rows.length) throw new Error(`No thought with id ${id}`);
    return { id: rows[0].id };
  }

  // ── Lifecycle: supersede (replace, keeping history) ─────────────────────────
  /**
   * Replace an active thought with a corrected version. Embeds the new content
   * and calls the supersede_thought RPC, which atomically inserts the
   * replacement (supersedes=oldId) and marks the old row lifecycle='superseded'.
   *
   * By default (metadata omitted → NULL) the replacement INHERITS the old
   * thought's full metadata — it corrects the same fact, so type/topics/people
   * carry over. Pass an explicit metadata object to override.
   */
  async supersedeThought(
    oldId: string,
    content: string,
    metadata?: Record<string, unknown>,
  ): Promise<{ newId: string }> {
    const embedding = await this.embed(content);
    const r = await this.sb.rpc("supersede_thought", {
      p_old_id: oldId,
      p_content: content,
      p_embedding: embedding,
      p_metadata: metadata ?? null,
    });
    if (r.error) throw new Error(r.error.message);
    const newId = typeof r.data === "string" ? r.data : ((r.data as { id?: string } | null)?.id ?? null);
    if (!newId) throw new Error("supersede_thought returned no id");
    return { newId };
  }

  // ── Lifecycle: hard delete (guarded) ────────────────────────────────────────
  /**
   * Permanently remove a thought. REFUSES if anything references it — another
   * row supersedes it, or another row lists it in derived_from — so a delete can
   * never orphan a provenance chain (the supersedes FK is ON DELETE SET NULL,
   * derived_from is an unconstrained JSONB array, so we guard both in code).
   * Reserve for junk / exact duplicates; prefer archive for everything else.
   */
  async deleteThought(id: string): Promise<{ deleted: string }> {
    // If this row is itself a replacement (supersedes != null) and its
    // predecessor is still lifecycle='superseded', deleting it would leave that
    // fact with NO active version anywhere (the predecessor stays hidden from
    // every read path). Refuse and steer to archive/supersede instead.
    const self = await this.sb.from("thoughts").select("id,supersedes").eq("id", id).limit(1);
    if (self.error) throw new Error(self.error.message);
    const target = (((self.data as { id: string; supersedes: string | null }[] | null) ?? []))[0];
    if (!target) throw new Error(`No thought with id ${id}`);
    if (target.supersedes) {
      const pred = await this.sb
        .from("thoughts")
        .select("id,lifecycle")
        .eq("id", target.supersedes)
        .limit(1);
      if (pred.error) throw new Error(pred.error.message);
      const predecessor = (((pred.data as { id: string; lifecycle: string | null }[] | null) ?? []))[0];
      if (predecessor?.lifecycle === "superseded") {
        throw new Error(
          `Refusing to delete ${id}: this row is the active replacement for ${predecessor.id}; deleting it would leave that fact with no active version — archive this row, or supersede it with a further correction instead.`,
        );
      }
    }

    const bySupersedes = await this.sb.from("thoughts").select("id").eq("supersedes", id).limit(5);
    if (bySupersedes.error) throw new Error(bySupersedes.error.message);
    // derived_from is JSONB: pass a JSON string so PostgREST gets cs.["id"], not
    // the Postgres-array literal cs.{id} that a JS array serializes to (22P02).
    const byDerived = await this.sb.from("thoughts").select("id").contains("derived_from", JSON.stringify([id])).limit(5);
    if (byDerived.error) throw new Error(byDerived.error.message);

    const refs = [
      ...((bySupersedes.data as { id: string }[] | null) ?? []).map((r) => r.id),
      ...((byDerived.data as { id: string }[] | null) ?? []).map((r) => r.id),
    ];
    if (refs.length) {
      throw new Error(
        `Refusing to delete ${id}: it is referenced by ${refs.length} other thought(s) (${refs.join(", ")}). Archive it instead, or delete/repoint the referencing thoughts first.`,
      );
    }

    const del = await this.sb.from("thoughts").delete().eq("id", id).select("id");
    if (del.error) throw new Error(del.error.message);
    const rows = (del.data as { id: string }[]) ?? [];
    if (!rows.length) throw new Error(`No thought with id ${id}`);
    return { deleted: rows[0].id };
  }

  // ── Receipts: walk a thought's provenance chain ────────────────────────────
  /** Ancestors (what this was derived from) + descendants (what came from it). */
  async trace(id: string): Promise<{
    thought: (ThoughtRow & { derivation_method?: string; derivation_layer?: string; supersedes?: string }) | null;
    ancestors: { thought_id: string; depth: number; content: string; derivation_method: string | null }[];
    derivatives: { id: string; content: string }[];
  }> {
    const self = await this.sb
      .from("thoughts")
      .select("id,content,metadata,created_at,derivation_method,derivation_layer,supersedes")
      .eq("id", id)
      .limit(1);
    if (self.error) throw new Error(self.error.message);
    const thought = ((self.data as unknown[]) ?? [])[0] ?? null;
    if (!thought) return { thought: null, ancestors: [], derivatives: [] };

    const anc = await this.sb.rpc("trace_provenance", { p_thought_id: id });
    const der = await this.sb.rpc("find_derivatives", { p_thought_id: id });
    return {
      thought: thought as never,
      ancestors: anc.error ? [] : ((anc.data as never[]) ?? []),
      derivatives: der.error ? [] : ((der.data as never[]) ?? []),
    };
  }

  // ── Stats ──────────────────────────────────────────────────────────────────
  async stats(): Promise<{
    count: number;
    range: [string, string] | null;
    types: Record<string, number>;
    topics: Record<string, number>;
    people: Record<string, number>;
  }> {
    // Stats reflect the ACTIVE brain — superseded/archived rows are excluded so
    // totals/types/topics track what search & list actually surface.
    const { count } = await activeOnly(
      this.sb.from("thoughts").select("*", { count: "exact", head: true }),
    );
    const { data } = await activeOnly(
      this.sb.from("thoughts").select("metadata, created_at"),
    ).order("created_at", { ascending: false });

    const types: Record<string, number> = {};
    const topics: Record<string, number> = {};
    const people: Record<string, number> = {};
    const rows = (data as { metadata: Record<string, unknown>; created_at: string }[]) ?? [];
    for (const r of rows) {
      const m = r.metadata || {};
      if (m.type) types[m.type as string] = (types[m.type as string] || 0) + 1;
      if (Array.isArray(m.topics)) for (const t of m.topics) topics[t as string] = (topics[t as string] || 0) + 1;
      if (Array.isArray(m.people)) for (const p of m.people) people[p as string] = (people[p as string] || 0) + 1;
    }
    const range: [string, string] | null = rows.length
      ? [rows[rows.length - 1].created_at, rows[0].created_at]
      : null;
    return { count: count ?? rows.length, range, types, topics, people };
  }
}

export const MEMORY_TYPES = [
  "decision",
  "output",
  "lesson",
  "constraint",
  "open_question",
  "failure",
  "artifact_reference",
  "work_log",
] as const;

export interface AgentMemoryInput {
  summary: string;
  content: string;
  memory_type: string;
  project_id?: string;
  task_id?: string;
  confidence?: number;
  metadata?: Record<string, unknown>;
}

export interface AgentMemoryRow {
  id: string;
  summary: string;
  content: string;
  memory_type: string;
  project_id: string | null;
  review_status: string;
  provenance_status: string;
  confidence: number;
  can_use_as_instruction: boolean;
  can_use_as_evidence: boolean;
  created_at: string;
}

const MEMORY_COLS =
  "id,summary,content,memory_type,project_id,review_status,provenance_status,confidence,can_use_as_instruction,can_use_as_evidence,created_at";

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** PostgREST `or=` filters are comma/paren delimited — strip those from user input. */
function safeFilterTerm(s: string): string {
  return s.replace(/[,()*%\\]/g, " ").trim();
}

/**
 * Agent memory — governed write-back + recall (OB1 schemas/agent-memory).
 *
 * Writes always land as created_by=agent / provenance=generated / review=pending
 * and can_use_as_instruction=false. confirm() is what promotes a memory to
 * instruction-grade.
 *
 * WARNING — the human step is NOT enforced. The CHECK constraint on
 * agent_memories (migrations 20260714000005:90-93) is
 *
 *     can_use_as_instruction = false OR provenance_status IN ('user_confirmed','imported')
 *
 * which is a row-CONSISTENCY constraint: it governs what the columns may say
 * relative to each other, never who wrote them. confirm() sets both in a single
 * UPDATE, so it satisfies the CHECK trivially. Combined with RLS being
 * `service_role ... USING(true) WITH CHECK(true)` and the worker holding
 * SUPABASE_SERVICE_ROLE_KEY on every path, any caller with the 'brain.write'
 * scope can promote a memory it wrote itself — two tool calls, no human.
 *
 * Fixing this properly needs promotion moved to an admin-gated out-of-band
 * route plus a column-privilege split (withholding can_use_as_instruction /
 * provenance_status / requires_user_confirmation / last_confirmed_at from the
 * MCP tool path's DB role). Until then, treat instruction-grade as an assertion
 * of intent, not a security boundary.
 */
export class AgentMemory {
  constructor(
    private readonly sb: SupabaseClient,
    private readonly workspace = "david",
  ) {}

  async remember(m: AgentMemoryInput): Promise<{ id: string | null; deduped: boolean }> {
    const hash = await sha256Hex(
      `${this.workspace}|${m.memory_type}|${m.content.trim().toLowerCase().replace(/\s+/g, " ")}`,
    );
    // NOTE: OB1's unique index on idempotency_key is PARTIAL
    // (WHERE idempotency_key IS NOT NULL), which PostgREST's upsert/ON CONFLICT
    // can't infer. So: look up first, then insert, and still treat a unique
    // violation (23505) as a dedupe in case of a race.
    const existing = await this.sb
      .from("agent_memories")
      .select("id")
      .eq("workspace_id", this.workspace)
      .eq("idempotency_key", hash)
      .limit(1);
    if (existing.error) throw new Error(existing.error.message);
    if ((existing.data as { id: string }[] | null)?.length) {
      return { id: (existing.data as { id: string }[])[0].id, deduped: true };
    }

    const { data, error } = await this.sb
      .from("agent_memories")
      .insert({
        workspace_id: this.workspace,
        project_id: m.project_id ?? null,
        visibility: "project",
        memory_type: m.memory_type,
        summary: m.summary,
        content: m.content,
        confidence: m.confidence ?? 0.5,
        created_by: "agent",
        provenance_status: "generated",
        review_status: "pending",
        can_use_as_instruction: false,
        can_use_as_evidence: true,
        requires_user_confirmation: true,
        runtime_name: "claude-code",
        task_id: m.task_id ?? null,
        idempotency_key: hash,
        content_hash: hash,
        metadata: m.metadata ?? {},
      })
      .select("id");
    if (error) {
      if ((error as { code?: string }).code === "23505") return { id: null, deduped: true };
      throw new Error(error.message);
    }
    const rows = (data as { id: string }[]) ?? [];
    return { id: rows[0]?.id ?? null, deduped: false };
  }

  async recall(opts: {
    project_id?: string;
    memory_type?: string;
    query?: string;
    include_pending?: boolean;
    limit: number;
  }): Promise<AgentMemoryRow[]> {
    let q = this.sb
      .from("agent_memories")
      .select(MEMORY_COLS)
      .eq("workspace_id", this.workspace)
      .neq("lifecycle_status", "rejected")
      .order("created_at", { ascending: false })
      .limit(opts.limit);
    if (opts.project_id) q = q.eq("project_id", opts.project_id);
    if (opts.memory_type) q = q.eq("memory_type", opts.memory_type);
    // Default to trustworthy memories only; pending ones are opt-in.
    if (!opts.include_pending) q = q.in("review_status", ["confirmed", "evidence_only"]);
    if (opts.query) {
      const t = safeFilterTerm(opts.query);
      if (t) q = q.or(`summary.ilike.%${t}%,content.ilike.%${t}%`);
    }
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return (data as AgentMemoryRow[]) ?? [];
  }

  /** Human-in-the-loop promotion/rejection. Only this can grant instruction-grade trust. */
  async confirm(id: string, decision: "confirm" | "evidence_only" | "reject"): Promise<AgentMemoryRow | null> {
    const patch =
      decision === "confirm"
        ? {
            provenance_status: "user_confirmed",
            review_status: "confirmed",
            can_use_as_instruction: true,
            requires_user_confirmation: false,
            last_confirmed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }
        : decision === "evidence_only"
          ? { review_status: "evidence_only", updated_at: new Date().toISOString() }
          : { review_status: "rejected", lifecycle_status: "rejected", updated_at: new Date().toISOString() };

    const { data, error } = await this.sb
      .from("agent_memories")
      .update(patch)
      .eq("id", id)
      .eq("workspace_id", this.workspace)
      .select(MEMORY_COLS);
    if (error) throw new Error(error.message);
    const rows = (data as AgentMemoryRow[]) ?? [];
    return rows[0] ?? null;
  }
}

/** Build an AgentMemory bound to the same Supabase connection as BrainClient. */
export function agentMemory(env: Env): AgentMemory {
  return new AgentMemory(
    createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } }),
  );
}

/**
 * PostgREST returns 404 code "PGRST202" (or a "Could not find the function"
 * message) when an RPC doesn't exist. Used to degrade Phase-1 calls gracefully
 * to v1 behaviour before the migrations are applied.
 */
function isMissingFunction(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  if (err.code === "PGRST202") return true;
  const m = (err.message ?? "").toLowerCase();
  return m.includes("could not find the function") || m.includes("does not exist");
}
