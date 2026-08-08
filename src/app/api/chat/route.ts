import { NextResponse, NextRequest } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

// ── Constants ────────────────────────────────────────────────
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

// Lead-capture instruction injected into every system prompt.
// Replaces the old keyword-branch handoff logic — the AI itself
// handles the graceful redirect to name + email collection.
const LEAD_CAPTURE_INSTRUCTION =
  'If the user asks to talk to a human, requests customer support, or asks a ' +
  'question you cannot answer from the provided context, do NOT say you are ' +
  'transferring them. Instead, politely apologise and ask for their Name and ' +
  'Email address so a human team member can follow up with them shortly.';

// ── CORS ─────────────────────────────────────────────────────
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

// ── Supabase admin client (one per request) ──────────────────
function makeAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('[chat/route] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing');
  }
  return createSupabaseClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

// ── In-memory bot config cache (5 min TTL) ───────────────────
interface BotDataInfo {
  website_data?:    string | Record<string, unknown> | null;
  system_prompt?:   string | null;
  ai_model?:        string | null;
  model_name?:      string | null;
  temperature?:     number | string | null;
  fallback_response?: string | null;
  groq_api_key?:    string | null;
}
interface CachedBot { data: BotDataInfo; fetchedAt: number; }
const botCache    = new Map<string, CachedBot>();
const CACHE_TTL   = 5 * 60 * 1000;

function getCachedBot(id: string): BotDataInfo | null {
  const e = botCache.get(id);
  if (!e) return null;
  if (Date.now() - e.fetchedAt > CACHE_TTL) { botCache.delete(id); return null; }
  return e.data;
}
function setCachedBot(id: string, data: BotDataInfo) {
  botCache.set(id, { data, fetchedAt: Date.now() });
}

// ── Per-session rate limiter (1 req / sec) ───────────────────
const lastReq   = new Map<string, number>();
const RATE_MS   = 1_000;
let   lastClean = Date.now();

function isRateLimited(sid: string): boolean {
  const now = Date.now();
  // Periodic cleanup so the map doesn't grow unbounded
  if (now - lastClean > 60_000) {
    lastClean = now;
    for (const [k, t] of lastReq) if (now - t > 30_000) lastReq.delete(k);
  }
  const prev = lastReq.get(sid);
  if (prev && now - prev < RATE_MS) return true;
  lastReq.set(sid, now);
  return false;
}

// ── Embedding helper (OpenAI, optional) ─────────────────────
async function generateEmbedding(text: string): Promise<number[] | null> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ input: text, model: 'text-embedding-3-small' }),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return (json?.data?.[0]?.embedding as number[]) ?? null;
  } catch {
    return null;
  }
}

// ── Extract readable text from a website_data / RAG row ─────
function rowText(row: Record<string, unknown>): string {
  return String(
    row.content ?? row.text ?? row.raw_text ?? row.scraped_content ?? row.data ?? ''
  ).trim();
}

// ── RAG context retrieval ────────────────────────────────────
// FULLY ISOLATED: any failure (DB error, network error, missing data)
// is caught here and returns '' — the Groq call always continues.
//
// Bot isolation contract (prevents cross-bot context bleed):
//   • Path 1 (pgvector): filter_bot_id param on match_documents RPC
//     (the RPC is also aliased as match_website_data in some DB schemas)
//   • Path 2 (table scan): .eq('bot_id', botId) on the website_data table
//
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchRagContext(supabase: any, botId: string, query: string): Promise<string> {
  try {
    // Path 1 — pgvector similarity search (requires OPENAI_API_KEY)
    // The RPC may be named `match_documents` or `match_website_data` depending
    // on the Supabase schema version — both accept the same filter_bot_id param.
    if (process.env.OPENAI_API_KEY) {
      try {
        const embedding = await generateEmbedding(query);
        if (embedding) {
          const { data: docs, error } = await supabase.rpc('match_documents', {
            query_embedding: embedding,
            match_threshold: 0.5,
            match_count: 6,
            filter_bot_id: botId,
          });
          if (error) {
            console.warn('[RAG] pgvector RPC error:', error.message);
          } else if (docs && docs.length > 0) {
            const ctx = (docs as Record<string, unknown>[]).map(rowText).filter(Boolean).join('\n\n---\n\n');
            console.log(`[RAG] vector search: ${docs.length} docs, ${ctx.length} chars`);
            return ctx;
          }
        }
      } catch (e) {
        console.warn('[RAG] vector search exception — falling through to table scan:', e);
      }
    }

    // Path 2 — direct table scan (no embeddings needed)
    try {
      const { data: chunks, error } = await supabase
        .from('website_data')
        .select('content, text, raw_text, scraped_content, data')
        .eq('bot_id', botId)
        .limit(6);

      if (error) {
        console.warn(`[RAG] table scan error for bot ${botId}: ${error.message}`);
        return '';
      }
      if (!chunks || chunks.length === 0) {
        console.log(`[RAG] no website_data rows for bot ${botId}`);
        return '';
      }
      const ctx = (chunks as Record<string, unknown>[]).map(rowText).filter(Boolean).join('\n\n---\n\n');
      console.log(`[RAG] table scan: ${chunks.length} rows, ${ctx.length} chars`);
      return ctx;
    } catch (e) {
      console.warn('[RAG] table scan exception:', e);
      return '';
    }
  } catch (outer) {
    // Outermost safety net — RAG must never kill the chat response
    console.error('[RAG] unhandled exception — returning empty context:', outer);
    return '';
  }
}

// ────────────────────────────────────────────────────────────
// POST /api/chat
// ────────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  try {
    // ── 1. Parse body ──────────────────────────────────────────
    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: corsHeaders });
    }

    // ── 2. Extract + validate inputs ───────────────────────────
    const botIdParam = body.botId ?? body.bot_id ?? body.bot;
    if (botIdParam === undefined || botIdParam === null || typeof botIdParam !== 'string' || !botIdParam.trim()) {
      return NextResponse.json({ error: "Missing required parameter: botId" }, { status: 400 });
    }
    const bot_id     = String(botIdParam).trim();
    const rawMessage = String(body.message ?? body.message_text ?? body.prompt ?? body.text ?? '').trim();
    const rawSid     = String(body.sessionId ?? body.session_id ?? body.session ?? '').trim();

    if (!rawMessage) return NextResponse.json({ error: 'Missing message' }, { status: 400, headers: corsHeaders });

    // ── 3. Session ID – sanitise to valid UUID ──────────────────
    const UUID_RE     = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const sessionId   = UUID_RE.test(rawSid) ? rawSid : crypto.randomUUID();

    // ── 4. Rate limit ──────────────────────────────────────────
    if (isRateLimited(sessionId)) {
      return NextResponse.json({ error: 'Too many requests — please wait a moment.' }, { status: 429, headers: corsHeaders });
    }
    if (req.signal.aborted) {
      return NextResponse.json({ error: 'Request aborted' }, { status: 499, headers: corsHeaders });
    }

    const now = new Date().toISOString();

    // ── 5. Admin DB client ─────────────────────────────────────
    let db: ReturnType<typeof makeAdminClient>;
    try {
      db = makeAdminClient();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error('[chat/route] DB client init failed:', msg);
      return NextResponse.json({ error: msg }, { status: 500, headers: corsHeaders });
    }

    // ── 6. Upsert chat session ─────────────────────────────────
    const { error: sessErr } = await db.from('chat_sessions').upsert(
      { id: sessionId, bot_id, visitor_identifier: 'widget_visitor', last_message_at: now },
      { onConflict: 'id' }
    );
    if (sessErr) {
      console.error('[chat/route] session upsert failed:', sessErr.message);
      return NextResponse.json({ error: `Session write failed: ${sessErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // ── 7. Persist user message ────────────────────────────────
    const trimmed = rawMessage;
    let msgErr: { message: string; code?: string } | null = null;

    try {
      const r = await db.from('chat_messages').insert({
        session_id: sessionId, bot_id,
        sender: 'user', message_text: trimmed, created_at: now,
      });
      msgErr = r.error ?? null;

      // Legacy schema fallback ('message' column)
      if (msgErr && (msgErr.message.includes('schema cache') || msgErr.message.includes('column') || msgErr.code === 'PGRST204')) {
        const fb = await db.from('chat_messages').insert({
          session_id: sessionId, bot_id,
          sender: 'user', message: trimmed, created_at: now,
        });
        msgErr = fb.error ?? null;
      }
    } catch (e) {
      msgErr = { message: String(e) };
    }

    if (msgErr) {
      console.error('[chat/route] user message insert failed:', msgErr.message);
      return NextResponse.json({ error: `Message write failed: ${msgErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // ── 8. Load bot configuration ──────────────────────────────
    let botData = getCachedBot(bot_id);
    if (!botData) {
      try {
        const { data, error: botErr } = await db
          .from('bots')
          .select('id, name, system_prompt, temperature, model_name')
          .eq('id', bot_id)
          .maybeSingle();

        if (botErr) {
          console.error('[chat/route] bot fetch error:', botErr.message);
          return NextResponse.json({ error: `Bot fetch failed: ${botErr.message}` }, { status: 500, headers: corsHeaders });
        }
        if (!data) {
          return NextResponse.json({ error: 'Bot not found' }, { status: 404, headers: corsHeaders });
        }
        botData = data as BotDataInfo;
        setCachedBot(bot_id, botData);
      } catch (e) {
        console.error('[chat/route] bot fetch exception:', e);
        return NextResponse.json({ error: 'Bot config unavailable' }, { status: 500, headers: corsHeaders });
      }
    }

    // ── 9. Resolve Groq API key ────────────────────────────────
    // Prefer a bot-specific key stored in the DB; fall back to the
    // server environment variable. If neither is present, return a
    // clear 500 so the problem is immediately visible in logs.
    const groqApiKey = botData.groq_api_key?.trim() || process.env.GROQ_API_KEY?.trim() || '';
    if (!groqApiKey) {
      console.error('[GROQ_CHAT_CRASH]: GROQ_API_KEY is not configured on the server');
      return NextResponse.json(
        { error: 'Groq API key is not configured on the server.' },
        { status: 500, headers: corsHeaders }
      );
    }

    // ── 10. Resolve model ─────────────────────────────────────────────────
    let modelName = botData.model_name;
    if (!modelName || modelName.includes("8192") || modelName.includes("llama3-")) {
      modelName = "llama-3.1-8b-instant";
    }
    const activeModel = modelName;
    console.log(`[chat/route] model resolved: "${botData.model_name}" → "${activeModel}"`);

    // ── 11. Resolve temperature ────────────────────────────────
    const rawTemp    = botData.temperature;
    const activeTemp = typeof rawTemp === 'number' && !isNaN(rawTemp)
      ? rawTemp
      : typeof rawTemp === 'string' ? (parseFloat(rawTemp) || 0.7) : 0.7;

    // ── 12. Resolve system prompt and fallback text ────────────
    const systemPromptBase = botData.system_prompt?.trim() || 'You are a helpful customer support assistant.';
    const customFallback   = botData.fallback_response?.trim() || "I'm sorry, I don't have that information.";

    console.log(`[chat/route] bot=${bot_id} model=${activeModel} temp=${activeTemp}`);

    // ── 13. RAG context (ISOLATED — never throws up) ──────────
    // Each retrieval path has its own try/catch inside fetchRagContext.
    // If everything fails, ragContext = '' and we continue to Groq.
    let ragContext = '';
    try {
      const supabase = createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
      );
      ragContext = await fetchRagContext(supabase, bot_id, trimmed);
    } catch (e) {
      console.warn('[chat/route] RAG retrieval failed — continuing without context:', e);
      ragContext = '';
    }

    // Retrieve Context from website_data Table Separately
    let retrievedContext = "";
    try {
      const supabase = createSupabaseClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
      );
      const { data: siteData } = await supabase
        .from('website_data')
        .select('content')
        .eq('bot_id', bot_id);
        
      if (siteData && siteData.length > 0) {
        retrievedContext = siteData.map((d: any) => d.content || "").join("\n");
      }
    } catch (ragError) {
      console.warn("[RAG WARNING]: Defaulting to empty context.", ragError);
    }

    // Prefer RAG chunks; website_data rows is a fallback if RAG returned nothing
    const combinedContext = [ragContext, retrievedContext].filter(Boolean).join('\n\n---\n\n');
    console.log(`[chat/route] context length: ${combinedContext.length} chars`);

    // ── 14. Build conversation history ────────────────────────
    let history: { role: string; content: string }[] = [];
    try {
      const { data: rows, error: histErr } = await db
        .from('chat_messages')
        .select('sender, message_text')
        .eq('session_id', sessionId)
        .order('created_at', { ascending: false })
        .limit(11);

      if (histErr) {
        console.warn('[chat/route] history fetch error (ignoring):', histErr.message);
      } else {
        let r = rows ?? [];
        // Drop the message we just inserted so it doesn't appear twice
        if (r.length > 0 && r[0].sender === 'user' && r[0].message_text === trimmed) {
          r = r.slice(1);
        }
        history = r
          .slice(0, 10)
          .reverse()
          .map((m: { sender: string; message_text: string | null }) => ({
            role:    m.sender === 'bot' ? 'assistant' : 'user',
            content: (m.message_text ?? '').trim(),
          }))
          .filter((m) => m.content.length > 0);
      }
    } catch (e) {
      console.warn('[chat/route] history exception (ignoring):', e);
    }

    // ── 15. Build system prompt ────────────────────────────────
    const systemPrompt = [
      systemPromptBase,
      LEAD_CAPTURE_INSTRUCTION,
      combinedContext
        ? `--- Knowledge Base Context ---\n${combinedContext}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n')
      .trim();

    // ── 16. Call Groq ──────────────────────────────────────────
    // Every message content field is validated — Groq rejects empty strings.
    const groqMessages = [
      { role: 'system' as const, content: systemPrompt },
      ...history,
      { role: 'user'   as const, content: trimmed },
    ].filter(
      (m): m is { role: 'system' | 'user' | 'assistant'; content: string } =>
        typeof m.content === 'string' && m.content.trim().length > 0
    );

    // Diagnostic payload log — visible in server / Netlify function logs
    console.log('GROQ PAYLOAD:', JSON.stringify({ model: activeModel, message_count: groqMessages.length }, null, 2));

    let botReply = '';
    try {
      const groqRes = await fetch(GROQ_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqApiKey}`,
        },
        body: JSON.stringify({
          model:                activeModel,
          messages:             groqMessages,
          temperature:          activeTemp,
          max_completion_tokens: 1024,
          top_p:                1,
          stream:               false,
        }),
        signal: req.signal,
      });

      if (!groqRes.ok) {
        const errText = await groqRes.text().catch(() => '(unreadable)');
        console.error(`[chat/route] Groq HTTP ${groqRes.status}:`, errText);
        botReply = groqRes.status === 429
          ? 'AI rate limit reached — please try again in a moment.'
          : customFallback;
      } else {
        const json  = await groqRes.json();
        const choice = json?.choices?.[0]?.message?.content;
        botReply = (typeof choice === 'string' && choice.trim()) ? choice.trim() : customFallback;
      }
    } catch (e) {
      console.error('[chat/route] Groq fetch exception:', e);
      botReply = customFallback;
    }

    // ── 17. Persist bot reply (capture id for feedback) ───────────────
    const replyTime = new Date().toISOString();
    let botMessageId: string = crypto.randomUUID(); // fallback id
    try {
      const { data: replyData, error: replyErr } = await db
        .from('chat_messages')
        .insert({
          session_id: sessionId, bot_id,
          sender: 'bot', message_text: botReply, created_at: replyTime,
        })
        .select('id')
        .maybeSingle();

      if (replyErr) {
        // Legacy schema fallback ('message' column)
        if (replyErr.message.includes('schema cache') || replyErr.message.includes('column') ||
            (replyErr as { code?: string }).code === 'PGRST204') {
          const { data: legacyData } = await db
            .from('chat_messages')
            .insert({
              session_id: sessionId, bot_id,
              sender: 'bot', message: botReply, created_at: replyTime,
            })
            .select('id')
            .maybeSingle();
          if (legacyData?.id) botMessageId = String(legacyData.id);
        } else {
          // Non-fatal — reply was generated; just log the write failure
          console.error('[chat/route] bot reply insert failed:', replyErr.message);
        }
      } else if (replyData?.id) {
        botMessageId = String(replyData.id);
      }
    } catch (e) {
      console.error('[chat/route] bot reply insert exception:', e);
    }

    console.log(`[chat/route] 200 OK  session=${sessionId}  reply_len=${botReply.length}  msg_id=${botMessageId}`);
    return NextResponse.json({ response: botReply, messageId: botMessageId }, { headers: corsHeaders });

  } catch (err: unknown) {
    // Top-level safety net — catches anything not caught by the inner blocks.
    // The [GROQ_CHAT_CRASH] tag makes this instantly greppable in Netlify /
    // server logs so the root cause is never buried.
    const message = err instanceof Error ? err.message : String(err);
    console.error('[GROQ_CHAT_CRASH]:', (err as { message?: string })?.message || err);
    return NextResponse.json(
      { error: message || 'Error processing request' },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function GET() {
  return NextResponse.json({ status: 'OK', message: 'Chat API is online' }, { headers: corsHeaders });
}
