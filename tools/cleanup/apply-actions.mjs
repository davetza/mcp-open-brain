#!/usr/bin/env node
/**
 * apply-actions.mjs — Open Brain cleanup executor.
 *
 * Applies a batch of lifecycle actions (delete / archive / update / supersede)
 * to the `thoughts` table via the Supabase PostgREST API + service-role key.
 * Actions are read from a JSONL file (one JSON object per line).
 *
 * SAFETY:
 *   - --dry-run (default) makes ZERO writes: it prints a per-action table and
 *     per-category counts, and validates each target row.
 *   - --execute applies actions SEQUENTIALLY, logs each result, and STOPS on
 *     the first genuine error (so a bad action can't cascade). Already-done
 *     states are SKIPPED with a log instead — a partially-applied run can be
 *     re-run from the same actions file: delete of a missing row, supersede of
 *     an already-superseded row, and archive of an already-archived row all
 *     skip; update simply re-applies (idempotent).
 *   - Rows whose derivation_method = 'meeting-archive-distill' are REFUSED
 *     outright (the 2026-07-14 concurrent meeting-archive import — never touch).
 *   - delete refuses if the row is referenced by others (supersedes / derived_from).
 *   - content fingerprints come from the DB's brain_fingerprint RPC (never
 *     computed locally) so they cannot drift from the unique index.
 *
 * No dependencies beyond Node 20+ (global fetch).
 *
 * Run it (secrets injected from 1Password, never written to disk):
 *   SUPABASE_URL=$(op read "op://<vault>/open-brain-mcp/SUPABASE_URL") \
 *   SUPABASE_SERVICE_ROLE_KEY=$(op read "op://<vault>/open-brain-mcp/SUPABASE_SERVICE_ROLE_KEY") \
 *   OPENROUTER_API_KEY=$(op read "op://<vault>/open-brain-mcp/OPENROUTER_API_KEY") \
 *   node tools/cleanup/apply-actions.mjs actions.jsonl --dry-run
 *   # then, once the dry-run looks right:
 *   ... node tools/cleanup/apply-actions.mjs actions.jsonl --execute
 *
 * ACTION SHAPES (one per JSONL line):
 *   { "action": "delete",    "id": "<uuid>", "reason": "junk / exact dup" }
 *   { "action": "archive",   "id": "<uuid>", "outcome": "obsolete", "metadata_patch": { ... } }
 *   { "action": "update",    "id": "<uuid>", "content": "corrected text", "metadata_patch": { ... } }
 *   { "action": "supersede", "id": "<uuid>", "new_content": "replacement text" }
 *   (supersede accepts "old_id" as an alias for "id"; update/archive accept "metadata_patch".)
 */

import { readFileSync } from "node:fs";

const PROTECTED_DERIVATION = "meeting-archive-distill";
// MUST match EMBED_MODEL in worker/src/brain/client.ts — the pgvector column is
// vector(1536) and mixing embedding models would corrupt semantic search. The
// embed() helper asserts the returned dimension before any write.
const EMBED_MODEL = "openai/text-embedding-3-small";
const EMBED_DIM = 1536;
const OPENROUTER_EMBEDDINGS = "https://openrouter.ai/api/v1/embeddings";

// ── args ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const file = argv.find((a) => !a.startsWith("--"));
const execute = argv.includes("--execute");
const dryRun = argv.includes("--dry-run") || !execute;
// meeting-distill rows are refused by default; require an explicit opt-in for
// a batch that has itself been audited (e.g. the 2026-07-14 distill audit).
const includeDistill = argv.includes("--include-distill");
if (execute && argv.includes("--dry-run")) {
  fail("Pass either --dry-run or --execute, not both.");
}
if (!file) fail("Usage: apply-actions.mjs <actions.jsonl> [--dry-run|--execute]");

// ── env ──────────────────────────────────────────────────────────────────────
const SUPABASE_URL = requireEnv("SUPABASE_URL").replace(/\/+$/, "");
const SERVICE_KEY = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY; // only needed for update/supersede
const REST = `${SUPABASE_URL}/rest/v1`;

// ── load actions ─────────────────────────────────────────────────────────────
const actions = readFileSync(file, "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter(Boolean)
  .map((l, i) => {
    try {
      return normalize(JSON.parse(l), i + 1);
    } catch (e) {
      fail(`Line ${i + 1}: ${e.message}`);
    }
  });

if (!actions.length) fail(`No actions found in ${file}`);

// Warn early if we'll need embeddings but have no key.
const needsEmbeddings = actions.some((a) => a.action === "update" && a.content != null) ||
  actions.some((a) => a.action === "supersede");
if (needsEmbeddings && !OPENROUTER_API_KEY) {
  fail("OPENROUTER_API_KEY is required (some actions re-embed content).");
}

// ── main ─────────────────────────────────────────────────────────────────────
const counts = actions.reduce((m, a) => ((m[a.action] = (m[a.action] ?? 0) + 1), m), {});
console.log(`\nOpen Brain cleanup — ${dryRun ? "DRY RUN (no writes)" : "EXECUTE"} — ${actions.length} action(s)`);
console.log(`Categories: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join("  ")}\n`);

// Table header
console.log(pad("#", 4) + pad("action", 11) + pad("id", 38) + "detail");
console.log("-".repeat(90));

let applied = 0;
let skipped = 0;
let failed = 0;

for (let i = 0; i < actions.length; i++) {
  const a = actions[i];
  const row = String(i + 1);
  try {
    const target = await getThought(a.id);

    console.log(pad(row, 4) + pad(a.action, 11) + pad(a.id, 38) + describe(a));

    // Idempotent resume: a prior partial run may already have applied this
    // action — those states SKIP with a log instead of failing, so the same
    // actions file can simply be re-run after fixing whatever stopped it.
    const skipReason =
      target == null
        ? a.action === "delete"
          ? "already deleted"
          : null
        : a.action === "archive" && target.lifecycle === "archived"
          ? "already archived"
          : a.action === "supersede" && target.lifecycle === "superseded"
            ? "already superseded"
            : null;
    if (skipReason) {
      console.log(`      ~ SKIP (${skipReason})`);
      skipped++;
      continue;
    }

    if (target == null) throw new Error(`no thought with id ${a.id}`);
    if (target.derivation_method === PROTECTED_DERIVATION && !includeDistill) {
      throw new Error(`REFUSED — target is a protected '${PROTECTED_DERIVATION}' row (pass --include-distill for an audited distill batch)`);
    }

    if (dryRun) {
      // In dry-run, also surface delete blockers so the plan is honest.
      if (a.action === "delete") {
        const refs = await referencesTo(a.id);
        if (refs.length) console.log(`      ! would be BLOCKED — referenced by ${refs.length}: ${refs.join(", ")}`);
      }
      applied++; // "would apply"
      continue;
    }

    const result = await applyAction(a, target);
    console.log(`      + ${result}`);
    applied++;
  } catch (e) {
    failed++;
    console.error(`      x action ${row} (${a.action} ${a.id}) failed: ${e.message}`);
    if (!dryRun) {
      console.error(
        `\nStopped on first error. Summary: applied=${applied} skipped=${skipped} failed=${failed} remaining=${actions.length - i - 1}.` +
          `\nFix the above and re-run the SAME file — completed actions will skip.`,
      );
      process.exit(1);
    }
  }
}

console.log(
  dryRun
    ? `\nDry run complete — 0 written. Would apply=${applied}, would skip=${skipped}, problems=${failed}. Re-run with --execute to apply.`
    : `\nDone. Summary: applied=${applied} skipped=${skipped} failed=${failed} (of ${actions.length}).`,
);

// ── action handlers ──────────────────────────────────────────────────────────
async function applyAction(a, target) {
  switch (a.action) {
    case "delete": {
      const refs = await referencesTo(a.id);
      if (refs.length) throw new Error(`referenced by ${refs.length} thought(s) (${refs.join(", ")}) — archive instead`);
      await rest(`/thoughts?id=eq.${a.id}`, { method: "DELETE" });
      return "deleted";
    }
    case "archive": {
      const metadata = mergeMeta(target.metadata, a.metadata_patch, a.outcome);
      await patch(a.id, { lifecycle: "archived", metadata, updated_at: nowIso() });
      return "archived";
    }
    case "update": {
      const body = { updated_at: nowIso() };
      if (a.content != null) {
        body.content = a.content;
        body.embedding = await embed(a.content);
        body.content_fingerprint = await fingerprintRpc(a.content);
      }
      if (a.metadata_patch || a.outcome) body.metadata = mergeMeta(target.metadata, a.metadata_patch, a.outcome);
      await patch(a.id, body);
      return a.content != null ? "updated (re-embedded)" : "metadata updated";
    }
    case "supersede": {
      const embedding = await embed(a.new_content);
      // p_metadata omitted → NULL → the replacement inherits the old thought's
      // full metadata (see supersede_thought in migration 0009).
      const [newId] = await rest("/rpc/supersede_thought", {
        method: "POST",
        body: JSON.stringify({ p_old_id: a.id, p_content: a.new_content, p_embedding: embedding }),
      });
      return `superseded → ${newId ?? "(new)"}`;
    }
    default:
      throw new Error(`unknown action ${a.action}`);
  }
}

// ── helpers ──────────────────────────────────────────────────────────────────
function normalize(o, line) {
  const action = o.action;
  if (!["delete", "archive", "update", "supersede"].includes(action)) {
    throw new Error(`invalid action '${action}'`);
  }
  const id = o.id ?? o.old_id;
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error("missing/invalid uuid id");
  if (action === "supersede" && !strOrNull(o.new_content)) throw new Error("supersede needs new_content");
  if (action === "update" && o.content == null && !o.metadata_patch && o.outcome == null) {
    throw new Error("update needs content, metadata_patch, and/or outcome");
  }
  return {
    action,
    id,
    content: strOrNull(o.content),
    new_content: strOrNull(o.new_content),
    metadata_patch: o.metadata_patch && typeof o.metadata_patch === "object" ? o.metadata_patch : undefined,
    outcome: strOrNull(o.outcome),
    reason: strOrNull(o.reason),
    _line: line,
  };
}

function describe(a) {
  if (a.action === "delete") return a.reason ?? "";
  if (a.action === "archive") return a.outcome ? `outcome=${a.outcome}` : "";
  if (a.action === "update") return a.content != null ? `new content (${a.content.length} chars)` : "metadata only";
  if (a.action === "supersede") return `new content (${a.new_content.length} chars)`;
  return "";
}

async function getThought(id) {
  const rows = await rest(`/thoughts?id=eq.${id}&select=id,metadata,derivation_method,lifecycle`);
  return rows[0] ?? null;
}

/** Ids of thoughts that reference `id` via supersedes or derived_from. */
async function referencesTo(id) {
  const bySup = await rest(`/thoughts?supersedes=eq.${id}&select=id&limit=25`);
  const byDer = await rest(`/thoughts?derived_from=cs.${encodeURIComponent(JSON.stringify([id]))}&select=id&limit=25`);
  return [...bySup.map((r) => r.id), ...byDer.map((r) => r.id)];
}

function mergeMeta(existing, patch, outcome) {
  const base = existing && typeof existing === "object" ? existing : {};
  const overlay = { ...(patch ?? {}) };
  if (outcome) overlay.outcome = outcome;
  return { ...base, ...overlay };
}

async function patch(id, body) {
  await rest(`/thoughts?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(body) });
}

async function embed(text) {
  const r = await fetch(OPENROUTER_EMBEDDINGS, {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: EMBED_MODEL, input: text }),
  });
  if (!r.ok) throw new Error(`embeddings failed: ${r.status} ${await r.text().catch(() => "")}`);
  const d = await r.json();
  const embedding = d?.data?.[0]?.embedding;
  // Guard the vector(1536) column: a wrong/changed model must never write.
  if (!Array.isArray(embedding) || embedding.length !== EMBED_DIM) {
    throw new Error(
      `embedding has ${Array.isArray(embedding) ? embedding.length : "no"} dims, expected ${EMBED_DIM} — model/response mismatch, refusing to write`,
    );
  }
  return embedding;
}

/**
 * Content fingerprint via the DB's own brain_fingerprint RPC (migration 0001)
 * — THE single definition the unique index enforces. Never computed locally:
 * a local reimplementation could drift and silently break dedup. Fails hard
 * if the RPC is missing.
 */
async function fingerprintRpc(content) {
  let rows;
  try {
    rows = await rest("/rpc/brain_fingerprint", {
      method: "POST",
      body: JSON.stringify({ p_content: content }),
    });
  } catch (e) {
    if (/404|PGRST202|Could not find the function/i.test(String(e.message))) {
      throw new Error(
        "brain_fingerprint RPC not found in the database — migration 0001 must be applied. Refusing to compute a fingerprint locally (drift risk).",
      );
    }
    throw e;
  }
  const fp = rows[0];
  if (typeof fp !== "string" || !/^[0-9a-f]{64}$/.test(fp)) {
    throw new Error(`brain_fingerprint returned an unexpected value (${JSON.stringify(fp).slice(0, 80)})`);
  }
  return fp;
}

async function rest(path, opts = {}) {
  const r = await fetch(`${REST}${path}`, {
    ...opts,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=representation",
      ...(opts.headers ?? {}),
    },
  });
  if (!r.ok) throw new Error(`PostgREST ${opts.method ?? "GET"} ${path} → ${r.status} ${await r.text().catch(() => "")}`);
  if (r.status === 204) return [];
  const txt = await r.text();
  if (!txt) return [];
  const parsed = JSON.parse(txt);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function nowIso() {
  return new Date().toISOString();
}
function strOrNull(v) {
  return typeof v === "string" && v.trim() ? v : null;
}
function pad(s, n) {
  s = String(s);
  return s.length >= n ? s + " " : s + " ".repeat(n - s.length);
}
function requireEnv(name) {
  const v = process.env[name];
  if (!v) fail(`Missing required env var ${name}`);
  return v;
}
function fail(msg) {
  console.error(`Error: ${msg}`);
  process.exit(1);
}
