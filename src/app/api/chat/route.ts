import { NextResponse, NextRequest } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

// ── Groq API Config ──────────────────────────────────────────
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

// ── CORS Headers ─────────────────────────────────────────────
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

// ── Admin client factory ─────────────────────────────────────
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
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

// ── In-Memory Bot Cache ──────────────────────────────────────
interface BotDataInfo {
  website_data?: string | Record<string, unknown> | null;
  system_prompt?: string | null;
  ai_model?: string | null;
  temperature?: number | null;
  fallback_response?: string | null;
  groq_api_key?: string | null;
  model_name?: string | null;
}

interface CachedBot { data: BotDataInfo; fetchedAt: number; }
const botCache = new Map<string, CachedBot>();
const BOT_CACHE_TTL_MS = 5 * 60 * 1000;

function getCachedBot(botId: string): BotDataInfo | null {
  const entry = botCache.get(botId);
  if (!entry) return null;
  if (Date.now() - entry.fetchedAt > BOT_CACHE_TTL_MS) { botCache.delete(botId); return null; }
  return entry.data;
}
function setCachedBot(botId: string, data: BotDataInfo): void {
  botCache.set(botId, { data, fetchedAt: Date.now() });
}

// ── Rate Limiter ─────────────────────────────────────────────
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

// ── Embedding Generator ──────────────────────────────────────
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
    return (data?.data?.[0]?.embedding as number[]) ?? null;
  } catch {
    return null;
  }
}

// ── Extract text from a row using any known content column ───
function extractRowText(row: Record<string, unknown>): string {
  return String(
    row.content ?? row.text ?? row.raw_text ?? row.scraped_content ?? row.data ?? ''
  ).trim();
}

// ── RAG Context Retrieval ────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchBotContext(supabase: any, botId: string, queryText: string): Promise<string> {
  if (!botId) {
    console.log('[RAG DEBUG] Skipped — empty botId');
    return '';
  }

  let retrievedContext = '';

  try {
    // Path 1: pgvector similarity search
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

          if (rpcError) {
            console.warn(`[RAG DEBUG] Bot ${botId} | RPC error: ${rpcError.message}`);
          } else if (matchedDocs && matchedDocs.length > 0) {
            retrievedContext = (matchedDocs as Record<string, unknown>[])
              .map(extractRowText)
              .filter(Boolean)
              .join('\n\n---\n\n');
            console.log(`[RAG DEBUG] Bot ${botId} | Vector: ${matchedDocs.length} docs | Context length: ${retrievedContext.length}`);
          }
        }
      } catch (embErr) {
        console.warn('[RAG DEBUG] Embedding/RPC exception — falling back to table scan:', embErr);
      }
    }

    // Path 2: Direct table scan fallback
    if (!retrievedContext) {
      const { data: chunks, error: dbError } = await supabase
        .from('website_data')
        .select('content, text, raw_text, scraped_content, data')
        .eq('bot_id', botId)
        .limit(8);

      if (dbError) {
        // Non-fatal — log and continue without RAG context
        console.error(`[RAG DEBUG] Bot ${botId} | Table scan error: ${dbError.message}`);
      } else if (chunks && chunks.length > 0) {
        retrievedContext = (chunks as Record<string, unknown>[])
          .map(extractRowText)
          .filter(Boolean)
          .join('\n\n---\n\n');
        console.log(`[RAG DEBUG] Bot ${botId} | Table scan: ${chunks.length} rows | Context length: ${retrievedContext.length}`);
      } else {
        console.log(`[RAG DEBUG] Bot ${botId} | No rows found in website_data`);
      }
    }
  } catch (err) {
    // Catch-all so RAG failure never kills the chat response
    console.error(`[RAG DEBUG] Bot ${botId} | Unhandled exception:`, err);
  }

  console.log(`[RAG DEBUG] Bot ${botId} | Final retrieved context length: ${retrievedContext.length}`);
  return retrievedContext ?? '';
}

// ── Main POST handler ────────────────────────────────────────
export async function POST(request: NextRequest) {
  cleanupRateLimits();

  try {
    // 1. Parse body
    let bodyObj: Record<string, unknown> = {};
    try {
      const rawBody = await request.text();
      bodyObj = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch (parseErr) {
      console.error('[CHAT API ERROR] Body parse failed:', parseErr);
      return NextResponse.json({ error: 'Invalid or empty JSON body' }, { status: 400, headers: corsHeaders });
    }

    // 2. Normalise inputs
    const bot_id = String(bodyObj.botId ?? bodyObj.bot_id ?? bodyObj.bot ?? '').trim() || undefined;
    const raw_message = String(bodyObj.message ?? bodyObj.message_text ?? bodyObj.prompt ?? bodyObj.text ?? '').trim();
    const rawSessionId = String(bodyObj.sessionId ?? bodyObj.session_id ?? bodyObj.session ?? '').trim();

    if (!bot_id) {
      return NextResponse.json({ error: 'Missing required field: botId' }, { status: 400, headers: corsHeaders });
    }
    if (!raw_message) {
      return NextResponse.json({ error: 'Missing required field: message' }, { status: 400, headers: corsHeaders });
    }

    // 3. UUID sanitise
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeSessionId = UUID_RE.test(rawSessionId) ? rawSessionId : crypto.randomUUID();

    // 4. Rate limit
    if (isRateLimited(safeSessionId)) {
      return NextResponse.json({ error: 'Too many requests. Please wait a moment.' }, { status: 429, headers: corsHeaders });
    }
    if (request.signal.aborted) {
      return NextResponse.json({ error: 'Request aborted' }, { status: 499, headers: corsHeaders });
    }

    const now = new Date().toISOString();

    // 5. Admin DB client
    let db: ReturnType<typeof makeAdminClient>;
    try {
      db = makeAdminClient();
    } catch (initErr) {
      const msg = initErr instanceof Error ? initErr.message : 'Admin client init failed';
      console.error('[CHAT API ERROR] makeAdminClient:', msg);
      return NextResponse.json({ error: msg }, { status: 500, headers: corsHeaders });
    }

    // 6. Upsert session
    const { error: sessionErr } = await db.from('chat_sessions').upsert(
      { id: safeSessionId, bot_id, visitor_identifier: 'widget_visitor', last_message_at: now },
      { onConflict: 'id' }
    );
    if (sessionErr) {
      console.error('[CHAT API ERROR] Session upsert failed:', sessionErr.message);
      return NextResponse.json({ error: `Session write failed: ${sessionErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // 7. Human takeover guard — read session status AFTER upsert
    let isHumanTakeover = false;
    try {
      const { data: sessionRow, error: sessReadErr } = await db
        .from('chat_sessions')
        .select('status')
        .eq('id', safeSessionId)
        .single();
      if (sessReadErr) {
        console.warn('[CHAT API] Could not read session status:', sessReadErr.message);
      } else {
        isHumanTakeover = sessionRow?.status === 'human_takeover';
      }
    } catch (sessReadEx) {
      console.warn('[CHAT API] Session status read exception:', sessReadEx);
    }

    // 8. Persist user message
    const trimmedMessage = raw_message;
    let userMsgErr: { message: string; code?: string } | null = null;
    try {
      const result = await db.from('chat_messages').insert({
        session_id: safeSessionId,
        bot_id,
        sender: 'user',
        message_text: trimmedMessage,
        created_at: now,
      });
      userMsgErr = result.error ?? null;

      // Legacy schema fallback ('message' column instead of 'message_text')
      if (
        userMsgErr &&
        (userMsgErr.message.includes('schema cache') ||
          userMsgErr.message.includes('column') ||
          userMsgErr.code === 'PGRST204')
      ) {
        const fallback = await db.from('chat_messages').insert({
          session_id: safeSessionId,
          bot_id,
          sender: 'user',
          message: trimmedMessage,
          created_at: now,
        });
        userMsgErr = fallback.error ?? null;
      }
    } catch (msgInsertEx) {
      console.error('[CHAT API ERROR] User message insert exception:', msgInsertEx);
      userMsgErr = { message: String(msgInsertEx) };
    }

    if (userMsgErr) {
      console.error('[CHAT API ERROR] User message insert failed:', userMsgErr.message);
      return NextResponse.json({ error: `Message write failed: ${userMsgErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // 9. If human has taken over — skip AI, acknowledge silently
    if (isHumanTakeover) {
      console.log(`[Chat API] Session ${safeSessionId} — human_takeover active; AI suppressed.`);
      return NextResponse.json({ response: null, human_takeover: true }, { headers: corsHeaders });
    }

    // 10. Load bot config (uses cache, falls back to DB SELECT)
    let botData = getCachedBot(bot_id);
    if (!botData) {
      try {
        const { data, error: botErr } = await db
          .from('bots')
          .select('website_data, system_prompt, ai_model, temperature, fallback_response, groq_api_key, model_name')
          .eq('id', bot_id)
          .maybeSingle();

        if (botErr) {
          console.error('[CHAT API ERROR] Bot fetch error:', botErr.message);
          return NextResponse.json({ error: `Bot fetch failed: ${botErr.message}` }, { status: 500, headers: corsHeaders });
        }
        if (!data) {
          return NextResponse.json({ error: 'Bot not found' }, { status: 404, headers: corsHeaders });
        }
        botData = data as BotDataInfo;
        setCachedBot(bot_id, botData);
      } catch (botFetchEx) {
        console.error('[CHAT API ERROR] Bot fetch exception:', botFetchEx);
        return NextResponse.json({ error: 'Bot config unavailable' }, { status: 500, headers: corsHeaders });
      }
    }

    // Resolve runtime parameters — defensive coercions so bad DB values never crash
    const activeApiKey = botData.groq_api_key?.trim() || process.env.GROQ_API_KEY;

    // ── API key guard ────────────────────────────────────────────────────────
    if (!activeApiKey) {
      console.error('[CHAT_ROUTE_ERROR] MISSING GROQ API KEY — set GROQ_API_KEY in environment variables.');
      return NextResponse.json({ error: 'API key not configured. Set GROQ_API_KEY in environment.' }, { status: 400, headers: corsHeaders });
    }

    // ── Model validation — only allow known active Groq models ───────────────
    const VALID_GROQ_MODELS = [
      'llama3-8b-8192',
      'llama3-70b-8192',
      'llama-3.1-8b-instant',
      'llama-3.1-70b-versatile',
      'llama-3.3-70b-versatile',
      'llama-3.3-70b-specdec',
      'gemma2-9b-it',
      'mixtral-8x7b-32768',
    ];
    const SAFE_FALLBACK_MODEL = 'llama3-8b-8192';
    const rawModel = botData.model_name?.trim() || botData.ai_model?.trim() || '';
    const activeModel = VALID_GROQ_MODELS.includes(rawModel) ? rawModel : SAFE_FALLBACK_MODEL;
    if (!VALID_GROQ_MODELS.includes(rawModel)) {
      console.warn(`[Chat API] Bot ${bot_id} model "${rawModel}" is not in the valid list — falling back to ${SAFE_FALLBACK_MODEL}`);
    }

    // parseFloat handles string-typed temperature values stored in DB (e.g. "0.7")
    const rawTemp = botData.temperature;
    const activeTemp = (typeof rawTemp === 'number' && !isNaN(rawTemp))
      ? rawTemp
      : (typeof rawTemp === 'string' ? parseFloat(rawTemp) || 0.2 : 0.2);
    const customFallback   = botData.fallback_response?.trim() || "I'm sorry, I don't have that information.";
    const systemPromptBase = botData.system_prompt?.trim()     || '';

    console.log(`[Chat API] Bot ${bot_id} | model=${activeModel} | temp=${activeTemp} | prompt_len=${systemPromptBase.length}`);

    // 11. Handoff trigger detection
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
        "I understand! I've notified our support team. Please drop your email address below along with any details. Our team will review the chat history and reach out directly.";

      const { error: handoffErr } = await db.from('chat_sessions').upsert(
        {
          id: safeSessionId,
          bot_id,
          visitor_identifier: 'widget_visitor',
          status: 'needs_human',
          priority: true,
          last_message_at: now,
          ...(capturedEmail ? { user_email: capturedEmail } : {}),
        },
        { onConflict: 'id' }
      );
      if (handoffErr) {
        console.error('[Chat API] Handoff upsert error:', handoffErr.message);
      }
    } else {
      // 12. RAG context (safe — never throws)
      let retrievedRagContext = '';
      try {
        const supabase = await createClient();
        retrievedRagContext = await fetchBotContext(supabase, bot_id, trimmedMessage);
      } catch (ragEx) {
        console.error('[CHAT API ERROR] RAG context exception (continuing without context):', ragEx);
      }

      // Bot row website_data as secondary context
      let directWebsiteContext = '';
      try {
        const wd = botData.website_data;
        if (wd) {
          directWebsiteContext = typeof wd === 'string' ? wd.trim() : JSON.stringify(wd);
        }
      } catch {
        directWebsiteContext = '';
      }

      const combinedContext =
        [retrievedRagContext, directWebsiteContext].filter(Boolean).join('\n\n---\n\n') ||
        'No additional context available.';

      console.log(`[RAG DEBUG] Bot ${bot_id} | Combined context injected into prompt: ${combinedContext.length} chars`);

      // 13. Load conversation history
      let historyMsgObjects: { role: string; content: string }[] = [];
      try {
        const { data: dbMessages, error: histErr } = await db
          .from('chat_messages')
          .select('sender, message_text')
          .eq('session_id', safeSessionId)
          .order('created_at', { ascending: false })
          .limit(11);

        if (histErr) {
          console.warn('[Chat API] History fetch error (continuing):', histErr.message);
        } else {
          let rows = dbMessages ?? [];
          // Strip the just-inserted user message from the top
          if (
            rows.length > 0 &&
            rows[0].sender === 'user' &&
            rows[0].message_text === trimmedMessage
          ) {
            rows = rows.slice(1);
          }
          historyMsgObjects = rows
            .slice(0, 10)
            .reverse()
            .map((msg: { sender: string; message_text: string | null }) => {
              const content = (msg.message_text ?? '').trim();
              return {
                role: msg.sender === 'bot' ? 'assistant' : 'user',
                content,
              };
            })
            // Filter out messages with empty content — Groq rejects them
            .filter((m) => m.content.length > 0);
        }
      } catch (histEx) {
        console.warn('[Chat API] History exception (continuing without history):', histEx);
      }

      // 14. Groq inference
      try {
        // ── Lead-capture instruction always appended to every system prompt ───
        const LEAD_CAPTURE_INSTRUCTION =
          'If the user asks to speak to a human, requests customer support, or if you cannot ' +
          'answer their question using the provided context, DO NOT say you are transferring ' +
          'them. Instead, politely apologise and ask them to provide their Name and Email ' +
          'address so a human team member can reach out to them shortly.';

        // Safe system prompt — guarantee non-empty string, never undefined/null
        const safeSystemPrompt = (
          (systemPromptBase || 'You are a helpful customer support assistant.') +
          '\n\n' + LEAD_CAPTURE_INSTRUCTION +
          '\n\n--- Knowledge Base Context ---\n' +
          (combinedContext || '')
        ).trim();

        // Build messages array — every content field must be a non-empty string.
        // Groq returns a 400 if any message has null / empty content.
        const groqMessages = [
          { role: 'system' as const, content: safeSystemPrompt },
          ...(Array.isArray(historyMsgObjects) ? historyMsgObjects : []),
          { role: 'user' as const,   content: trimmedMessage },
        ].filter(
          (m): m is { role: 'system' | 'user' | 'assistant'; content: string } =>
            typeof m.content === 'string' && m.content.trim().length > 0
        );

        // ── Debug payload log (visible in server logs for troubleshooting) ───
        console.log('GROQ PAYLOAD:', JSON.stringify({ model: activeModel, messages: groqMessages }, null, 2));
        console.log(`[Chat API] Calling Groq | model=${activeModel} | messages=${groqMessages.length}`);

        const groqResponse = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeApiKey}`,
          },
          body: JSON.stringify({
            model: activeModel,
            messages: groqMessages,
            temperature: activeTemp,
            max_completion_tokens: 1024,
            top_p: 1,
            stream: false,
          }),
          signal: request.signal,
        });

        if (!groqResponse.ok) {
          const errBody = await groqResponse.text().catch(() => '(unreadable)');
          console.error(`[CHAT API ERROR] Groq responded ${groqResponse.status}:`, errBody);
          botResponseText =
            groqResponse.status === 429
              ? 'AI rate limit reached. Please try again shortly.'
              : customFallback;
        } else {
          const groqData = await groqResponse.json();
          const choice = groqData?.choices?.[0]?.message?.content;
          botResponseText = (typeof choice === 'string' && choice.trim()) ? choice.trim() : customFallback;
        }
      } catch (aiErr) {
        console.error('[CHAT API ERROR] Groq fetch exception:', aiErr);
        botResponseText = customFallback;
      }
    }

    // 15. Persist bot reply
    const botReplyTime = new Date().toISOString();
    try {
      const { error: botMsgErr } = await db.from('chat_messages').insert({
        session_id: safeSessionId,
        bot_id,
        sender: 'bot',
        message_text: botResponseText,
        created_at: botReplyTime,
      });

      if (botMsgErr) {
        if (
          botMsgErr.message.includes('schema cache') ||
          botMsgErr.message.includes('column') ||
          (botMsgErr as { code?: string }).code === 'PGRST204'
        ) {
          await db.from('chat_messages').insert({
            session_id: safeSessionId,
            bot_id,
            sender: 'bot',
            message: botResponseText,
            created_at: botReplyTime,
          });
        } else {
          // Non-fatal — response was generated, just log the write failure
          console.error('[CHAT API ERROR] Bot reply insert failed:', botMsgErr.message);
        }
      }
    } catch (replyInsertEx) {
      console.error('[CHAT API ERROR] Bot reply insert exception:', replyInsertEx);
    }

    console.log(`[Chat API] 200 OK — session=${safeSessionId} | reply_len=${botResponseText.length}`);
    return NextResponse.json({ response: botResponseText }, { headers: corsHeaders });

  } catch (err: unknown) {
    // Top-level catch — logs the EXACT error with a searchable tag
    console.error('[CHAT_ROUTE_ERROR]:', err);
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      { error: 'Error processing your request', details: message },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function GET() {
  return NextResponse.json({ status: 'OK', message: 'Chat API is online' }, { headers: corsHeaders });
}
