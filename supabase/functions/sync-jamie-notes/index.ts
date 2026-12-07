import { createClient } from "@supabase/supabase-js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY")!;
const NOTION_API_KEY = Deno.env.get("NOTION_API_KEY")!;

// Notion database ID for the Jamie AI meeting notes DB
const JAMIE_NOTES_DB_ID = "REPLACE_WITH_YOUR_NOTION_DATABASE_ID";
const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const NOTION_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";
const MAX_PAGES_PER_RUN = 25;
const TIMEOUT_BUDGET_MS = 120_000;
// Proactive throttle between Notion API calls to stay under the 3 req/s rate limit
const NOTION_DELAY_MS = 350;
const MAX_CONTENT_WORDS = 5000;
const MAX_BLOCK_DEPTH = 5;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

// Set per-request so warm starts don't immediately exhaust the budget
let startTime = Date.now();

function withinBudget(): boolean {
  return Date.now() - startTime < TIMEOUT_BUDGET_MS;
}

async function notionFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const r = await fetch(`${NOTION_BASE}${path}`, {
    ...options,
    headers: {
      "Authorization": `Bearer ${NOTION_API_KEY}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
      ...options.headers,
    },
  });
  if (r.status === 429) {
    if (!withinBudget()) throw new Error("Notion rate limited and timeout budget exhausted");
    const retryAfter = parseInt(r.headers.get("Retry-After") || "2", 10);
    console.warn(`Notion rate limited, retrying after ${retryAfter}s`);
    await delay(retryAfter * 1000);
    return notionFetch(path, options);
  }
  await delay(NOTION_DELAY_MS);
  return r;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- OpenRouter helpers (same pattern as ingest-thought) ---

async function getEmbedding(text: string): Promise<number[]> {
  const r = await fetch(`${OPENROUTER_BASE}/embeddings`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model: "openai/text-embedding-3-small", input: text }),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => "");
    throw new Error(`OpenRouter embeddings failed: ${r.status} ${msg}`);
  }
  const d = await r.json();
  return d.data[0].embedding;
}

async function extractMetadata(text: string): Promise<Record<string, unknown>> {
  const r = await fetch(`${OPENROUTER_BASE}/chat/completions`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "openai/gpt-4o-mini",
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Extract metadata from this meeting summary. Return JSON with:
- "people": array of people mentioned (empty if none)
- "action_items": array of to-dos/tasks (empty if none)
- "dates_mentioned": array of dates YYYY-MM-DD (empty if none)
- "topics": array of 1-3 short topic tags (always at least one)
- "key_decisions": array of key decisions made (empty if none)
Only extract what's explicitly there.`,
        },
        { role: "user", content: text },
      ],
    }),
  });
  if (!r.ok) {
    const msg = await r.text().catch(() => "");
    throw new Error(`OpenRouter chat failed: ${r.status} ${msg}`);
  }
  const d = await r.json();
  try {
    return JSON.parse(d.choices[0].message.content);
  } catch {
    return { topics: ["uncategorized"], type: "meeting_notes" };
  }
}

// --- Notion block-to-text converter ---

function richTextToPlain(richTexts: Array<{ plain_text: string }>): string {
  return richTexts.map((rt) => rt.plain_text).join("");
}

interface NotionBlock {
  id: string;
  type: string;
  has_children: boolean;
  [key: string]: unknown;
}

function blockToText(block: NotionBlock): string | null {
  const type = block.type;
  const data = block[type] as Record<string, unknown> | undefined;
  if (!data) return null;

  const rt = data.rich_text as Array<{ plain_text: string }> | undefined;

  switch (type) {
    case "heading_1": {
      const text = rt ? richTextToPlain(rt) : "";
      return `\n# ${text}\n`;
    }
    case "heading_2": {
      const text = rt ? richTextToPlain(rt) : "";
      return `\n## ${text}\n`;
    }
    case "heading_3": {
      const text = rt ? richTextToPlain(rt) : "";
      return `\n### ${text}\n`;
    }
    case "paragraph": {
      const text = rt ? richTextToPlain(rt) : "";
      return text ? `${text}\n` : "";
    }
    case "bulleted_list_item": {
      const text = rt ? richTextToPlain(rt) : "";
      return `- ${text}\n`;
    }
    case "numbered_list_item": {
      const text = rt ? richTextToPlain(rt) : "";
      return `- ${text}\n`;
    }
    case "to_do": {
      const text = rt ? richTextToPlain(rt) : "";
      const checked = data.checked ? "x" : " ";
      return `- [${checked}] ${text}\n`;
    }
    case "toggle": {
      const text = rt ? richTextToPlain(rt) : "";
      return text ? `${text}\n` : "";
    }
    case "quote": {
      const text = rt ? richTextToPlain(rt) : "";
      return `> ${text}\n`;
    }
    case "callout": {
      const text = rt ? richTextToPlain(rt) : "";
      return text ? `${text}\n` : "";
    }
    case "divider":
      return "---\n";
    case "child_page":
    case "child_database":
    case "embed":
    case "image":
    case "video":
    case "file":
    case "bookmark":
      return null;
    default:
      return null;
  }
}

async function fetchPageBlocks(pageId: string, depth = 0): Promise<string> {
  if (depth > MAX_BLOCK_DEPTH) return "";
  const lines: string[] = [];
  let cursor: string | undefined = undefined;
  let hasMore = true;

  while (hasMore && withinBudget()) {
    const params = cursor ? `?start_cursor=${cursor}` : "";
    const r = await notionFetch(`/blocks/${pageId}/children${params}`);
    if (!r.ok) {
      console.error(`Failed to fetch blocks for ${pageId}: ${r.status}`);
      break;
    }
    const data = await r.json();

    for (const block of data.results as NotionBlock[]) {
      // Jamie appends a full transcript as the last section — stop here since
      // transcripts are too large for embedding and add noise to search results
      if (block.type === "heading_1") {
        const h1Data = block.heading_1 as { rich_text: Array<{ plain_text: string }> } | undefined;
        if (h1Data?.rich_text) {
          const text = richTextToPlain(h1Data.rich_text);
          if (text.toLowerCase().includes("transcript")) {
            return lines.join("");
          }
        }
      }

      const text = blockToText(block);
      if (text) lines.push(text);

      if (block.has_children && block.type !== "child_page" && block.type !== "child_database") {
        const childText = await fetchPageBlocks(block.id, depth + 1);
        if (childText) lines.push(childText);
      }
    }

    hasMore = data.has_more;
    cursor = data.next_cursor;
  }

  return lines.join("");
}

// --- Notion database query ---

interface NotionPage {
  id: string;
  last_edited_time: string;
  created_time: string;
  properties: Record<string, unknown>;
}

async function queryJamieNotesPages(): Promise<NotionPage[]> {
  const allPages: NotionPage[] = [];
  let cursor: string | undefined = undefined;
  let hasMore = true;

  while (hasMore && withinBudget()) {
    const body: Record<string, unknown> = {
      sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
      filter: {
        property: "title",
        title: { does_not_contain: " - Transcript" },
      },
    };
    if (cursor) body.start_cursor = cursor;

    const r = await notionFetch(`/databases/${JAMIE_NOTES_DB_ID}/query`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const msg = await r.text().catch(() => "");
      throw new Error(`Notion database query failed: ${r.status} ${msg}`);
    }
    const data = await r.json();
    allPages.push(...(data.results as NotionPage[]));
    hasMore = data.has_more;
    cursor = data.next_cursor;
  }

  return allPages;
}

function extractPageProperties(page: NotionPage): {
  title: string;
  attendees: string;
  meetingDate: string | null;
} {
  const props = page.properties;

  // Title
  let title = "";
  const titleProp = props["Name"] || props["title"] || props["Title"];
  if (titleProp && (titleProp as Record<string, unknown>).type === "title") {
    const titleArr = (titleProp as { title: Array<{ plain_text: string }> }).title;
    title = titleArr.map((t) => t.plain_text).join("");
  }

  // Attendees
  let attendees = "";
  const attendeeProp = props["Attendees"];
  if (attendeeProp) {
    const type = (attendeeProp as Record<string, unknown>).type;
    if (type === "rich_text") {
      const rt = (attendeeProp as { rich_text: Array<{ plain_text: string }> }).rich_text;
      attendees = rt.map((t) => t.plain_text).join("");
    }
  }

  // Date
  let meetingDate: string | null = null;
  const dateProp = props["Date"];
  if (dateProp && (dateProp as Record<string, unknown>).type === "date") {
    const dateVal = (dateProp as { date: { start: string } | null }).date;
    if (dateVal?.start) meetingDate = dateVal.start;
  }

  return { title, attendees, meetingDate };
}

// --- Main sync logic ---

async function syncPage(page: NotionPage): Promise<{
  success: boolean;
  thoughtId?: string;
  error?: string;
}> {
  try {
    const { title, attendees, meetingDate } = extractPageProperties(page);
    // Fall back to Notion page creation time if no explicit meeting date is set
    const effectiveDate = meetingDate || page.created_time;

    // Fetch and convert page blocks to text
    let content = await fetchPageBlocks(page.id);
    if (!content.trim()) {
      return { success: false, error: "Empty page content" };
    }

    // Build formatted thought content
    const header = [
      `Meeting: ${title}`,
      `Date: ${effectiveDate.split("T")[0]}`,
      attendees ? `Attendees: ${attendees}` : null,
      "",
    ]
      .filter((l) => l !== null)
      .join("\n");

    let fullContent = `${header}\n${content}`;

    // Truncate if too long: keep header + Executive Summary + Tasks
    const wordCount = fullContent.split(/\s+/).length;
    if (wordCount > MAX_CONTENT_WORDS) {
      const execMatch = content.match(
        /(?:^|\n)(## Executive Summary[\s\S]*?)(?=\n## |\n# |$)/i
      );
      const tasksMatch = content.match(
        /(?:^|\n)(# Tasks[\s\S]*?)(?=\n# |$)/i
      );
      const truncated = [
        execMatch ? execMatch[1] : "",
        tasksMatch ? tasksMatch[1] : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      // If sections weren't found, fall back to a hard character slice
      const body = truncated.trim() ? truncated : content.slice(0, 10000);
      fullContent = `${header}\n${body}\n\n[Content truncated — full summary available in Notion]`;
    }

    // Generate embedding and extract metadata in parallel
    const [embedding, rawMetadata] = await Promise.all([
      getEmbedding(fullContent),
      extractMetadata(fullContent),
    ]);

    // Override metadata with structured fields
    const metadata = {
      ...rawMetadata,
      source: "jamie",
      type: "meeting_notes",
      notion_page_id: page.id,
      meeting_date: effectiveDate,
      title,
      attendees: attendees ? attendees.split(",").map((a) => a.trim()) : [],
    };

    // Check if we're updating an existing thought
    const { data: existing } = await supabase
      .from("synced_notion_pages")
      .select("thought_id")
      .eq("notion_page_id", page.id)
      .single();

    let thoughtId: string;

    if (existing?.thought_id) {
      // Update existing thought
      const { error } = await supabase
        .from("thoughts")
        .update({ content: fullContent, embedding, metadata })
        .eq("id", existing.thought_id);
      if (error) throw new Error(`Failed to update thought: ${error.message}`);
      thoughtId = existing.thought_id;
    } else {
      // Insert new thought
      const { data: inserted, error } = await supabase
        .from("thoughts")
        .insert({ content: fullContent, embedding, metadata })
        .select("id")
        .single();
      if (error) throw new Error(`Failed to insert thought: ${error.message}`);
      if (!inserted) throw new Error("Insert returned no row — check RLS policies");
      thoughtId = inserted.id;
    }

    // Upsert tracking record
    const { error: trackError } = await supabase
      .from("synced_notion_pages")
      .upsert(
        {
          notion_page_id: page.id,
          notion_last_edited: page.last_edited_time,
          thought_id: thoughtId,
          title,
          meeting_date: effectiveDate,
          sync_status: "success",
          error_message: null,
          synced_at: new Date().toISOString(),
        },
        { onConflict: "notion_page_id" }
      );
    if (trackError) {
      console.error(`Failed to upsert tracking record: ${trackError.message}`);
    }

    return { success: true, thoughtId };
  } catch (err) {
    const errorMsg = (err as Error).message;
    // Record the error in tracking table
    await supabase
      .from("synced_notion_pages")
      .upsert(
        {
          notion_page_id: page.id,
          notion_last_edited: page.last_edited_time,
          sync_status: "error",
          error_message: errorMsg,
          synced_at: new Date().toISOString(),
        },
        { onConflict: "notion_page_id" }
      )
      .catch(() => {});
    return { success: false, error: errorMsg };
  }
}

Deno.serve(async (_req: Request): Promise<Response> => {
  try {
    startTime = Date.now();
    console.log("sync-jamie-notes: starting sync run");

    // Query all non-transcript pages from Jamie Notes
    const pages = await queryJamieNotesPages();
    console.log(`Found ${pages.length} pages in Jamie Notes`);

    // Get existing sync records for change detection
    const { data: syncedRecords } = await supabase
      .from("synced_notion_pages")
      .select("notion_page_id, notion_last_edited");
    const syncedMap = new Map(
      (syncedRecords || []).map((r: { notion_page_id: string; notion_last_edited: string }) => [
        r.notion_page_id,
        r.notion_last_edited,
      ])
    );

    // Filter to pages that need syncing
    const toSync = pages.filter((page) => {
      const lastSynced = syncedMap.get(page.id);
      if (!lastSynced) return true; // Never synced
      return lastSynced !== page.last_edited_time; // Edited since last sync
    });

    console.log(`${toSync.length} pages need syncing`);

    // Process in batches up to MAX_PAGES_PER_RUN
    const batch = toSync.slice(0, MAX_PAGES_PER_RUN);
    let processed = 0;
    let succeeded = 0;
    let failed = 0;

    for (const page of batch) {
      if (!withinBudget()) {
        console.log(`Timeout budget reached after ${processed} pages, stopping`);
        break;
      }

      const { title } = extractPageProperties(page);
      console.log(`Syncing: ${title} (${page.id})`);

      const result = await syncPage(page);
      processed++;

      if (result.success) {
        succeeded++;
        console.log(`  -> OK (thought: ${result.thoughtId})`);
      } else {
        failed++;
        console.error(`  -> FAILED: ${result.error}`);
      }
    }

    const summary = {
      total_in_db: pages.length,
      needing_sync: toSync.length,
      processed,
      succeeded,
      failed,
      remaining: Math.max(0, toSync.length - processed),
      elapsed_ms: Date.now() - startTime,
    };
    console.log("sync-jamie-notes: completed", JSON.stringify(summary));

    return new Response(JSON.stringify(summary), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    console.error("sync-jamie-notes: fatal error", (err as Error).message);
    return new Response(
      JSON.stringify({ error: (err as Error).message }),
      { status: 500, headers: { "Content-Type": "application/json" } }
    );
  }
});
