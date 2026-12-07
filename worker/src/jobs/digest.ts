/**
 * Weekly Open Brain digest.
 *
 * Runs Mondays (cron "0 7 * * 1"): summarises the last 7 days of captures,
 * pulls out open action items, resurfaces a few older thoughts ("panning for
 * gold"), emails the result via Resend, and files the digest back into the brain
 * as a `digest` thought so the review loop itself compounds.
 *
 * Email follows the house pattern (freeagent-mcp / portfolio-weekly):
 * POST api.resend.com/emails with MAIL_FROM / MAIL_TO.
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import type { Env } from "../env.js";
import { activeOnly } from "../brain/client.js";
import { consoleLogger } from "../log.js";

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const DIGEST_MODEL = "openai/gpt-4o-mini";
const WEEK_DAYS = 7;
const RESURFACE_AGE_DAYS = 30;
const MAX_THOUGHTS = 150;
const SNIPPET = 600;

interface Row {
  id: string;
  content: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface DigestResult {
  sent: boolean;
  thisWeek: number;
  resurfaced: number;
}

function arr(m: Record<string, unknown>, k: string): string[] {
  return Array.isArray(m?.[k]) ? (m[k] as string[]) : [];
}

async function weekThoughts(sb: SupabaseClient): Promise<Row[]> {
  const since = new Date(Date.now() - WEEK_DAYS * 86400_000).toISOString();
  // meeting_notes are Jamie's domain (transcripts/digests/actions live there and
  // on the Chief of Staff board) — the weekly digest only synthesises the
  // durable layer: decisions, lessons, observations, references, ideas.
  const { data, error } = await activeOnly(
    sb
      .from("thoughts")
      .select("id,content,metadata,created_at")
      .gte("created_at", since)
      .neq("metadata->>type", "meeting_notes"),
  )
    .order("created_at", { ascending: true })
    .limit(MAX_THOUGHTS);
  if (error) throw new Error(`digest week query failed: ${error.message}`);
  return (data as Row[]) ?? [];
}

/** A few older thoughts to resurface — deliberately not recent, to prompt recall. */
async function resurface(sb: SupabaseClient, n = 3): Promise<Row[]> {
  const before = new Date(Date.now() - RESURFACE_AGE_DAYS * 86400_000).toISOString();
  const { count } = await activeOnly(
    sb
      .from("thoughts")
      .select("*", { count: "exact", head: true })
      .lt("created_at", before)
      .neq("metadata->>type", "meeting_notes"),
  );
  if (!count) return [];
  const offset = Math.max(0, Math.floor(Math.random() * Math.max(1, count - n)));
  const { data } = await activeOnly(
    sb
      .from("thoughts")
      .select("id,content,metadata,created_at")
      .lt("created_at", before)
      .neq("metadata->>type", "meeting_notes"),
  )
    .order("created_at", { ascending: true })
    .range(offset, offset + n - 1);
  return (data as Row[]) ?? [];
}

async function summarise(env: Env, rows: Row[]): Promise<string> {
  const corpus = rows
    .map((r, i) => {
      const m = r.metadata || {};
      const meta = [
        `type=${m.type ?? "?"}`,
        arr(m, "topics").length ? `topics=${arr(m, "topics").join("/")}` : "",
        arr(m, "people").length ? `people=${arr(m, "people").join("/")}` : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `[${i + 1}] (${new Date(r.created_at).toISOString().slice(0, 10)} ${meta})\n${r.content.slice(0, SNIPPET)}`;
    })
    .join("\n\n");

  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: DIGEST_MODEL,
      messages: [
        {
          role: "system",
          content:
            "You write a concise weekly review of someone's durable captured knowledge (decisions, lessons, constraints, observations, ideas — day-to-day tasks and meetings are handled elsewhere and are deliberately absent). Output GitHub-flavoured Markdown with exactly these sections:\n" +
            "## Themes — 3-5 bullets, the threads that actually recurred this week. Be specific, name people/projects.\n" +
            "## Decisions worth revisiting — decisions captured this week (or implied) that have consequences later: what was decided, and what would make it worth re-opening. Omit if genuinely none.\n" +
            "## Contradictions & drift — anything captured this week that conflicts with or quietly supersedes something earlier in the corpus. Omit if none.\n" +
            "## Worth a second look — 1-3 things captured then never followed up.\n" +
            "Do NOT produce a to-do list — tasks live on the Chief of Staff board. Be direct and useful, not flattering. No preamble, no closing remarks. If the week is thin, say so briefly rather than padding.",
        },
        { role: "user", content: `Here are this week's captured thoughts:\n\n${corpus}` },
      ],
    }),
  });
  if (!r.ok) throw new Error(`digest LLM failed: ${r.status} ${await r.text().catch(() => "")}`);
  const d = (await r.json()) as { choices: { message: { content: string } }[] };
  return d.choices[0].message.content.trim();
}

function mdToHtml(md: string): string {
  // Deliberately minimal: the digest markdown we generate only uses ##, -, **.
  const esc = (s: string) => s.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" })[c] ?? c);
  return esc(md)
    .replace(/^## (.+)$/gm, '<h2 style="margin:24px 0 8px;font-size:17px;color:#111;">$1</h2>')
    .replace(/^\s*[-*] (.+)$/gm, '<li style="margin:4px 0;">$1</li>')
    .replace(/(<li[\s\S]*?<\/li>)(?!\s*<li)/g, '<ul style="margin:0;padding-left:20px;">$1</ul>')
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/^(?!<[hul])(.+)$/gm, '<p style="margin:8px 0;">$1</p>');
}

async function sendEmail(env: Env, subject: string, html: string): Promise<void> {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [env.MAIL_TO], subject, html }),
  });
  if (!r.ok) throw new Error(`resend failed: ${r.status} ${await r.text().catch(() => "")}`);
}

export async function runDigest(env: Env): Promise<DigestResult> {
  const sb = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const rows = await weekThoughts(sb);

  const week = `${new Date(Date.now() - WEEK_DAYS * 86400_000).toISOString().slice(0, 10)} → ${new Date()
    .toISOString()
    .slice(0, 10)}`;

  let bodyMd: string;
  if (rows.length === 0) {
    bodyMd = "## Themes\n\n- Nothing captured this week. The brain is quiet.";
  } else {
    bodyMd = await summarise(env, rows);
  }

  const older = await resurface(sb);
  if (older.length) {
    bodyMd +=
      "\n\n## From the archive\n\n" +
      older
        .map((o) => `- *(${new Date(o.created_at).toISOString().slice(0, 10)})* ${o.content.slice(0, 200).replace(/\s+/g, " ")}…`)
        .join("\n");
  }

  const html =
    `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:680px;margin:0 auto;color:#111;line-height:1.5;">` +
    `<p style="color:#666;font-size:13px;margin:0 0 4px;">Open Brain · weekly review · ${week}</p>` +
    `<p style="color:#666;font-size:13px;margin:0 0 16px;">${rows.length} durable thought(s) captured this week (meetings & tasks excluded — they live in Jamie and on the Chief of Staff board)</p>` +
    mdToHtml(bodyMd) +
    `<p style="color:#888;font-size:12px;margin-top:28px;">Generated from your Open Brain. Reply-to-capture isn't wired — capture via Slack or any MCP client.</p></div>`;

  await sendEmail(env, `Open Brain — weekly review (${rows.length} thoughts)`, html);

  // File the digest back into the brain so the review loop compounds.
  try {
    const embedRes = await fetch(`${OPENROUTER_BASE}/embeddings`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openai/text-embedding-3-small", input: bodyMd }),
    });
    const ej = (await embedRes.json()) as { data: { embedding: number[] }[] };
    await sb.rpc("capture_thought_dedup", {
      p_content: `Weekly review (${week})\n\n${bodyMd}`,
      p_embedding: ej.data[0].embedding,
      p_metadata: { type: "reference", source: "digest", topics: ["weekly-review"] },
    });
  } catch (e) {
    consoleLogger.warn(`digest: failed to file back into brain: ${e instanceof Error ? e.message : String(e)}`);
  }

  return { sent: true, thisWeek: rows.length, resurfaced: older.length };
}
