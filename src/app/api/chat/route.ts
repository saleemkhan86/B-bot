import { NextResponse, NextRequest } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

// ── Groq API Config ──────────────────────────────────────────
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';

// ── CORS Headers ─────────────────────────────────────────────
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

/**
 * Creates a fresh Supabase admin client per-request to prevent stale env-var issues.
 */
function makeAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error('[Chat API] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing.');
  }
  if (!key.startsWith('eyJ')) {
    throw new Error('[Chat API] SUPABASE_SERVICE_ROLE_KEY does not look like a valid JWT token.');
  }

  return createSupabaseClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

// ── In-Memory Bot Cache ─────────────────────────────────────
interface BotDataInfo {
  // Core fields present in the bots table schema
  website_data?: string | Record<string, unknown> | null;
  system_prompt?: string | null;
  ai_model?: string | null;        // column name in DB (maps to Groq model)
  temperature?: number | null;
  fallback_response?: string | null;
  // Optional extended fields (not in base schema but supported if added)
  groq_api_key?: string | null;
  model_name?: string | null;
}

interface CachedBot {
  data: BotDataInfo;
  fetchedAt: number;
}
const botCache = new Map<string, CachedBot>();
const BOT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

function getCachedBot(botId: string): BotDataInfo | null {
  const entry = botCache.get(botId);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > BOT_CACHE_TTL_MS) {
    botCache.delete(botId);
    return null;
  }
  return entry.data;
}

function setCachedBot(botId: string, data: BotDataInfo): void {
  botCache.set(botId, { data, fetchedAt: Date.now() });
}

// Invalidate cache when settings change (called externally is fine too)
function invalidateBotCache(botId: string): void {
  botCache.delete(botId);
}

// ── Rate Limiter (1 req/sec per session) ────────────────────
const lastRequestTime = new Map<string, number>();
const RATE_LIMIT_MS = 1000;

function isRateLimited(sessionId: string): boolean {
  const now = Date.now();
  const last = lastRequestTime.get(sessionId);
  if (last && now - last < RATE_LIMIT_MS) return true;
  lastRequestTime.set(sessionId, now);
  return false;
}

let lastCleanup = Date.now();
function cleanupRateLimits() {
  const now = Date.now();
  if (now - lastCleanup < 60_000) return;
  lastCleanup = now;
  for (const [key, time] of lastRequestTime.entries()) {
    if (now - time > 30_000) lastRequestTime.delete(key);
  }
}

// ── Embedding Generator for Vector Search ───────────────────
async function generateEmbedding(text: string): Promise<number[] | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ input: text, model: 'text-embedding-3-small' }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.data?.[0]?.embedding || null;
  } catch {
    return null;
  }
}

// ── Multi-Tenant Knowledge Context Retrieval (RAG) ───────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchBotContext(supabase: any, botId: string, queryText: string): Promise<string> {
  if (!botId || typeof botId !== 'string' || botId.trim() === '') {
    console.log(`[RAG DEBUG] Bot ID: ${botId} | Skipped — empty botId`);
    return '';
  }

  let retrievedContext = '';

  try {
    // ── Path 1: Vector similarity search via pgvector RPC ──────────────────
    if (process.env.OPENAI_API_KEY) {
      try {
        const queryEmbedding = await generateEmbedding(queryText);
        if (queryEmbedding) {
          const { data: matchedDocs, error: rpcError } = await supabase.rpc('match_documents', {
            query_embedding: queryEmbedding,
            match_threshold: 0.5,
            match_count: 8,
            filter_bot_id: botId,
          });

          if (!rpcError && matchedDocs && matchedDocs.length > 0) {
            retrievedContext = matchedDocs
              // Try every known content column name for flexibility
              .map((doc: Record<string, unknown>) =>
                (doc.content || doc.text || doc.raw_text || doc.scraped_content || doc.data || '') as string
              )
              .filter(Boolean)
              .join('\n\n---\n\n');

            console.log(
              `[RAG DEBUG] Bot ID: ${botId} | Vector search hit ${matchedDocs.length} docs | Retrieved Context Length: ${retrievedContext.length}`
            );
          } else if (rpcError) {
            console.warn('[RAG DEBUG] RPC match_documents error:', rpcError.message);
          }
        }
      } catch (embErr) {
        console.warn('[RAG DEBUG] Embedding/RPC fallback triggered:', embErr);
      }
    }

    // ── Path 2: Direct table scan fallback (no embeddings) ─────────────────
    if (!retrievedContext) {
      // Select all likely content columns; use only what's present
      const { data: chunks, error: dbError } = await supabase
        .from('website_data')
        .select('content, text, raw_text, scraped_content, data')
        .eq('bot_id', botId)   // ← strict bot_id filter — no cross-tenant leakage
        .limit(8);

      if (dbError) {
        console.error(`[RAG DEBUG] Bot ID: ${botId} | website_data table scan error: ${dbError.message}`);
      } else if (chunks && chunks.length > 0) {
        retrievedContext = chunks
          .map((c: Record<string, unknown>) =>
            (c.content || c.text || c.raw_text || c.scraped_content || c.data || '') as string
          )
          .filter(Boolean)
          .join('\n\n---\n\n');

        console.log(
          `[RAG DEBUG] Bot ID: ${botId} | Table scan hit ${chunks.length} rows | Retrieved Context Length: ${retrievedContext.length}`
        );
      } else {
        console.log(
          `[RAG DEBUG] Bot ID: ${botId} | No rows found in website_data table`
        );
      }
    }
  } catch (err) {
    console.error(`[RAG DEBUG] Bot ID: ${botId} | Context retrieval exception:`, err);
  }

  if (!retrievedContext) {
    console.log(`[RAG DEBUG] Bot ID: ${botId} | Retrieved Context Length: 0 (no knowledge found)`);
  }

  return retrievedContext;
}

export async function POST(request: NextRequest) {
  cleanupRateLimits();

  try {
    // 1. Parse JSON body
    let bodyObj: Record<string, unknown> = {};
    try {
      const rawBody = await request.text();
      bodyObj = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return NextResponse.json(
        { error: 'Invalid or empty JSON body' },
        { status: 400, headers: corsHeaders }
      );
    }

    // 2. Extract and normalise inputs
    const bot_id = (bodyObj.botId || bodyObj.bot_id || bodyObj.bot) as string | undefined;
    const message_text = (bodyObj.message || bodyObj.message_text || bodyObj.prompt || bodyObj.text) as string | undefined;
    const rawSessionId = bodyObj.sessionId || bodyObj.session_id || bodyObj.session;
    const session_id: string = (rawSessionId as string) || crypto.randomUUID();

    if (!bot_id) {
      return NextResponse.json({ error: 'Missing required field: botId' }, { status: 400, headers: corsHeaders });
    }
    if (!message_text || !message_text.trim()) {
      return NextResponse.json({ error: 'Missing required field: message' }, { status: 400, headers: corsHeaders });
    }

    // 3. UUID sanitise
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeSessionId = UUID_RE.test(session_id) ? session_id : crypto.randomUUID();

    // 4. Rate limiting
    if (isRateLimited(safeSessionId)) {
      return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429, headers: corsHeaders });
    }

    if (request.signal.aborted) {
      return NextResponse.json({ error: 'Request aborted' }, { status: 499, headers: corsHeaders });
    }

    const now = new Date().toISOString();
    let db: ReturnType<typeof makeAdminClient>;
    try {
      db = makeAdminClient();
    } catch (initErr: unknown) {
      const msg = initErr instanceof Error ? initErr.message : 'Admin client init failed';
      return NextResponse.json({ error: msg }, { status: 500, headers: corsHeaders });
    }

    // 5. Upsert session (omit updated_at — not in base schema)
    const { error: sessionErr } = await db.from('chat_sessions').upsert(
      {
        id: safeSessionId,
        bot_id: bot_id,
        visitor_identifier: 'widget_visitor',
        last_message_at: now,
      },
      { onConflict: 'id' }
    );
    if (sessionErr) {
      console.error('[DB WRITE ERROR] Session Upsert Failed:', sessionErr.message);
      return NextResponse.json({ error: `Session Write Failed: ${sessionErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // 5b. ── Human Takeover Guard ──────────────────────────────────────────────
    // If a support agent has taken control of this session, do NOT generate an AI
    // reply — just persist the user's message and return an acknowledgement.
    const { data: sessionRow } = await db
      .from('chat_sessions')
      .select('status')
      .eq('id', safeSessionId)
      .single();

    const isHumanTakeover = sessionRow?.status === 'human_takeover';

    // 6. Persist user message (dual-column fallback for schema variants)
    const trimmedMessage = message_text.trim();
    const userMsgPayload = {
      session_id: safeSessionId,
      bot_id: bot_id,
      sender: 'user' as const,
      message_text: trimmedMessage,
      created_at: now,
    };

    let { error: userMsgErr } = await db.from('chat_messages').insert(userMsgPayload);

    if (userMsgErr && (
      userMsgErr.message.includes('schema cache') ||
      userMsgErr.message.includes('column') ||
      (userMsgErr as { code?: string }).code === 'PGRST204'
    )) {
      // Legacy schema may use 'message' column instead of 'message_text'
      const fallback = await db.from('chat_messages').insert({
        session_id: safeSessionId,
        bot_id: bot_id,
        sender: 'user' as const,
        message: trimmedMessage,
        created_at: now,
      });
      userMsgErr = fallback.error;
    }

    if (userMsgErr) {
      console.error('[DB WRITE ERROR] User Message Insert Failed:', userMsgErr.message);
      return NextResponse.json({ error: `User Message Write Failed: ${userMsgErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // ── If agent has taken over, skip AI entirely ────────────────────────────
    if (isHumanTakeover) {
      console.log(`[Chat API] Session ${safeSessionId} is in human_takeover mode — AI response suppressed.`);
      return NextResponse.json(
        { response: null, human_takeover: true },
        { headers: corsHeaders }
      );
    }

    // 7. Load bot configuration (SELECT * to capture all columns including ai_model)
    let botData = getCachedBot(bot_id);
    if (!botData) {
      const { data, error: botErr } = await db
        .from('bots')
        .select('website_data, system_prompt, ai_model, temperature, fallback_response, groq_api_key, model_name')
        .eq('id', bot_id)
        .maybeSingle();

      if (botErr || !data) {
        return NextResponse.json({ error: 'Bot context not found' }, { status: 404, headers: corsHeaders });
      }
      botData = data as BotDataInfo;
      setCachedBot(bot_id, botData);
    }

    // ── Resolve active model: prefer explicit model_name, then ai_model, then default
    const activeApiKey = botData.groq_api_key || process.env.GROQ_API_KEY;
    const activeModel = botData.model_name || botData.ai_model || DEFAULT_GROQ_MODEL;
    const activeTemp = typeof botData.temperature === 'number' ? botData.temperature : 0.7;
    const customFallback = botData.fallback_response || "I'm sorry, I don't have that information.";
    const systemPromptBase = botData.system_prompt || 'You are a helpful customer support assistant.';

    console.log(`[Chat API] Bot ${bot_id} | model=${activeModel} | temp=${activeTemp} | system_prompt_length=${systemPromptBase.length}`);

    if (!activeApiKey) {
      return NextResponse.json(
        { error: 'API Key resolution failed. Set GROQ_API_KEY in environment variables.' },
        { status: 400, headers: corsHeaders }
      );
    }

    // 8. Human handoff trigger check (keyword-based)
    const handoffTriggers = [
      'connect me to a human', 'talk to agent', 'talk to a human',
      'speak with human', 'speak to agent', 'connect to agent',
      'human support', 'representative', 'real person', 'speak to a person',
    ];
    const lowerMessage = trimmedMessage.toLowerCase();
    const isHandoffRequested = handoffTriggers.some((t) => lowerMessage.includes(t));
    const emailMatch = trimmedMessage.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const capturedEmail = emailMatch ? emailMatch[0] : null;

    let botResponseText = '';

    if (isHandoffRequested) {
      botResponseText =
        "I understand! I've notified our support team. Please drop your email address below, along with any specific details about your request. Our team will review our chat history and get back to you directly as soon as possible!";

      const { error: handoffErr } = await db.from('chat_sessions').upsert(
        {
          id: safeSessionId,
          bot_id: bot_id,
          visitor_identifier: 'widget_visitor',
          status: 'needs_human',
          priority: true,
          last_message_at: now,
          ...(capturedEmail ? { user_email: capturedEmail } : {}),
        },
        { onConflict: 'id' }
      );
      if (handoffErr) {
        console.error('[Chat API] Handoff session update error:', handoffErr.message);
      }
    } else {
      // 9. RAG context retrieval
      const supabase = await createClient();
      const retrievedRagContext = await fetchBotContext(supabase, bot_id, trimmedMessage);

      // 9b. Direct website_data from bot row (already scraped/stored blob)
      const hasValidWebsiteData =
        botData.website_data &&
        (typeof botData.website_data === 'string'
          ? botData.website_data.trim().length > 0
          : Object.keys(botData.website_data as object).length > 0);

      const directWebsiteContext = hasValidWebsiteData
        ? typeof botData.website_data === 'string'
          ? botData.website_data
          : JSON.stringify(botData.website_data)
        : '';

      // RAG chunks take priority; direct blob is secondary
      const combinedContext =
        [retrievedRagContext, directWebsiteContext].filter(Boolean).join('\n\n---\n\n') ||
        'No additional website context available.';

      console.log(`[RAG DEBUG] Bot ID: ${bot_id} | Combined context length injected into prompt: ${combinedContext.length}`);

      const systemPrompt = `${systemPromptBase}\n\n--- Knowledge Base Context ---\n${combinedContext}`;

      // 9c. Conversation history (last 10 turns, ascending)
      const { data: dbMessages } = await db
        .from('chat_messages')
        .select('sender, message, message_text')
        .eq('session_id', safeSessionId)
        .order('created_at', { ascending: false })
        .limit(11); // +1 so we can strip the just-inserted user message

      let historyMessages = dbMessages || [];
      // Strip the current user message if it appears at the top (just inserted)
      if (
        historyMessages.length > 0 &&
        historyMessages[0].sender === 'user' &&
        (historyMessages[0].message === trimmedMessage || historyMessages[0].message_text === trimmedMessage)
      ) {
        historyMessages = historyMessages.slice(1);
      }
      const history = historyMessages.slice(0, 10).reverse();

      const historyMsgObjects = history.map((msg: Record<string, unknown>) => ({
        role: msg.sender === 'bot' ? 'assistant' : 'user',
        content: (msg.message_text || msg.message || '') as string,
      }));

      // 10. Groq inference
      try {
        const groqResponse = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeApiKey}`,
          },
          body: JSON.stringify({
            model: activeModel,
            messages: [
              { role: 'system', content: systemPrompt },
              ...historyMsgObjects,
              { role: 'user', content: trimmedMessage },
            ],
            temperature: activeTemp,
            max_completion_tokens: 1024,
            top_p: 1,
            stream: false,
          }),
          signal: request.signal,
        });

        if (!groqResponse.ok) {
          const errBody = await groqResponse.text().catch(() => '');
          console.error(`[Chat API] Groq error ${groqResponse.status}:`, errBody);
          botResponseText =
            groqResponse.status === 429
              ? 'AI rate limit reached. Please try again shortly.'
              : customFallback;
        } else {
          const groqData = await groqResponse.json();
          botResponseText = groqData.choices?.[0]?.message?.content || customFallback;
        }
      } catch (aiErr) {
        console.error('[Chat API] Groq fetch exception:', aiErr);
        botResponseText = customFallback;
      }
    }

    // 11. Persist bot reply (dual-column fallback)
    const botReplyTime = new Date().toISOString();
    const botMsgPayload = {
      session_id: safeSessionId,
      bot_id: bot_id,
      sender: 'bot' as const,
      message_text: botResponseText,
      created_at: botReplyTime,
    };

    let { error: botMsgErr } = await db.from('chat_messages').insert(botMsgPayload);

    if (botMsgErr && (
      botMsgErr.message.includes('schema cache') ||
      botMsgErr.message.includes('column') ||
      (botMsgErr as { code?: string }).code === 'PGRST204'
    )) {
      await db.from('chat_messages').insert({
        session_id: safeSessionId,
        bot_id: bot_id,
        sender: 'bot' as const,
        message: botResponseText,
        created_at: botReplyTime,
      });
    }

    return NextResponse.json({ response: botResponseText }, { headers: corsHeaders });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json({ error: 'Internal processing error', details: message }, { status: 500, headers: corsHeaders });
  }
}

export async function GET() {
  return NextResponse.json({ status: 'OK', message: 'Chat API is online' }, { headers: corsHeaders });
}
