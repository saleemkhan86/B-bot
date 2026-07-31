import { NextResponse, NextRequest } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

// ── Groq API config ──────────────────────────────────────────
// Uses the OpenAI-compatible REST endpoint — no SDK needed.
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';

// ── CORS ──────────────────────────────────────────────────────
// Wildcard CORS so widget.js can be embedded on any external domain.
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

/**
 * Creates a fresh Supabase admin client per-request.
 * Using a per-request instance (instead of a module-level singleton)
 * guarantees the service-role key is read from process.env at call time,
 * which avoids stale-env bugs in long-running serverless containers.
 */
function makeAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error(
      '[Chat API] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set in .env.local'
    );
  }
  if (!key.startsWith('eyJ')) {
    throw new Error(
      '[Chat API] SUPABASE_SERVICE_ROLE_KEY does not look like a JWT. ' +
      'Go to Supabase → Project Settings → API → service_role (secret) and copy the eyJ... value.'
    );
  }

  return createSupabaseClient(url, key, {
    auth: {
      persistSession:    false,
      autoRefreshToken:  false,
      detectSessionInUrl: false,
    },
  });
}

// ============================================================
// In-memory cache for bot data to avoid querying Supabase on
// every single chat message. Cache entries expire after 5 minutes.
// ============================================================
interface BotDataInfo {
  website_data?: string | Record<string, unknown> | null;
  system_prompt?: string | null;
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

// ============================================================
// Simple per-session rate limiter: 1 request per second.
// Prevents rapid-fire messages (double-clicks, Enter spam)
// from burning through the Groq free-tier quota.
// ============================================================
const lastRequestTime = new Map<string, number>();
const RATE_LIMIT_MS = 1000; // 1 second between messages per session

function isRateLimited(sessionId: string): boolean {
  const now = Date.now();
  const last = lastRequestTime.get(sessionId);
  if (last && now - last < RATE_LIMIT_MS) {
    return true;
  }
  lastRequestTime.set(sessionId, now);
  return false;
}

// Periodically clean up stale rate limit entries (runs lazily)
let lastCleanup = Date.now();
function cleanupRateLimits() {
  const now = Date.now();
  if (now - lastCleanup < 60_000) return; // Only clean every 60s
  lastCleanup = now;
  for (const [key, time] of lastRequestTime.entries()) {
    if (now - time > 30_000) lastRequestTime.delete(key);
  }
}

// ── Generate OpenAI Embedding for Query ───────────────────────
async function generateEmbedding(text: string): Promise<number[] | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  try {
    const res = await fetch('https://api.openai.com/v1/embeddings', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        input: text,
        model: 'text-embedding-3-small',
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.data?.[0]?.embedding || null;
  } catch {
    return null;
  }
}

// ── Strict Multi-Tenant Knowledge Context Retrieval ──────────────────────────
async function fetchBotContext(supabase: any, botId: string, queryText: string): Promise<string> {
  // CRITICAL MULTI-TENANT ISOLATION: If botId is missing or invalid, return empty context
  if (!botId || typeof botId !== 'string' || botId.trim() === '') {
    console.warn('Chat API: Missing or invalid bot_id. Returning empty context for data safety.');
    return '';
  }

  let retrievedContext = '';

  try {
    // 1. Vector Search RPC call (match_documents) filtered strictly by filter_bot_id
    if (process.env.OPENAI_API_KEY) {
      try {
        const queryEmbedding = await generateEmbedding(queryText);
        if (queryEmbedding) {
          const { data: matchedDocs, error: rpcError } = await supabase.rpc('match_documents', {
            query_embedding: queryEmbedding,
            match_threshold: 0.5,
            match_count: 5,
            filter_bot_id: botId, // Enforce WHERE bot_id = filter_bot_id in RPC
          });

          if (!rpcError && matchedDocs && matchedDocs.length > 0) {
            retrievedContext = matchedDocs.map((doc: any) => doc.content).filter(Boolean).join('\n\n');
          }
        }
      } catch (embErr) {
        console.warn('Chat API: RPC vector search fallback to direct query:', embErr);
      }
    }

    // 2. Direct query on website_data table strictly filtered by bot_id
    if (!retrievedContext) {
      const { data: chunks, error: dbError } = await supabase
        .from('website_data')
        .select('content')
        .eq('bot_id', botId) // Strict multi-tenant isolation filter
        .limit(5);

      if (!dbError && chunks && chunks.length > 0) {
        retrievedContext = chunks.map((c: any) => c.content).filter(Boolean).join('\n\n');
      }
    }
  } catch (err) {
    console.error('Chat API: Error fetching context for bot:', err);
  }

  return retrievedContext;
}

export async function POST(request: NextRequest) {
  cleanupRateLimits();

  try {
    // ── Parse body ─────────────────────────────────────────────────
    let rawBody: string | null = null;
    let bodyObj: Record<string, any> = {};
    try {
      rawBody = await request.text();
      bodyObj = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      console.error('Chat API: Failed to parse JSON body. Raw body:', rawBody);
      return NextResponse.json(
        { error: 'Invalid or empty JSON body' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── Normalize payload ───────────────────────────────────────────
    // Accept camelCase, snake_case, and legacy field names from all callers.
    const bot_id = (
      bodyObj.botId || bodyObj.bot_id || bodyObj.bot
    ) as string | undefined;

    const message_text = (
      bodyObj.message || bodyObj.message_text || bodyObj.prompt || bodyObj.text
    ) as string | undefined;

    // Auto-generate sessionId if absent so widget sessions are never lost
    const rawSessionId = bodyObj.sessionId || bodyObj.session_id || bodyObj.session;
    const session_id: string = rawSessionId || crypto.randomUUID();

    // Log the normalized payload for debugging
    console.log('Chat API: Received payload →', {
      bot_id: bot_id || '(missing)',
      session_id,
      message_text: message_text ? message_text.slice(0, 60) : '(missing)',
      raw_keys: Object.keys(bodyObj),
    });

    if (!bot_id) {
      console.error('Chat API: Missing botId. Full body:', JSON.stringify(bodyObj));
      return NextResponse.json(
        { error: 'Missing required field: botId (or bot_id)' },
        { status: 400, headers: corsHeaders }
      );
    }

    if (!message_text || !message_text.trim()) {
      console.error('Chat API: Missing message. Full body:', JSON.stringify(bodyObj));
      return NextResponse.json(
        { error: 'Missing required field: message (or message_text / prompt)' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── UUID validation ───────────────────────────────────────────────
    // Supabase UUID columns reject non-UUID strings with a 22P02 error.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeSessionId = UUID_RE.test(session_id) ? session_id : crypto.randomUUID();
    if (!UUID_RE.test(session_id)) {
      console.warn('Chat API: session_id was not a valid UUID; generated new one:', safeSessionId);
    }

    // ── Admin client health-check ──────────────────────────────────────
    // Verify the service-role key is present and looks like a JWT (eyJ...).
    const svcKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!svcKey || !svcKey.startsWith('eyJ')) {
      console.error(
        'Chat API: SUPABASE_SERVICE_ROLE_KEY is missing or does not look like a JWT. ' +
        'Go to Supabase → Project Settings → API → service_role secret and paste it into .env.local.'
      );
    }

    // ── Rate limit check ───────────────────────────────────────────────
    if (isRateLimited(safeSessionId)) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait a moment before sending another message.' },
        { status: 429, headers: corsHeaders }
      );
    }

    // ── Client disconnect early-exit ────────────────────────────────────
    if (request.signal.aborted) {
      return NextResponse.json({ error: 'Request aborted by client' }, { status: 499, headers: corsHeaders });
    }

    const now = new Date().toISOString();

    // Re-create per request so env vars are always fresh and auth options are explicit.
    let db: ReturnType<typeof makeAdminClient>;
    try {
      db = makeAdminClient();
    } catch (initErr: any) {
      console.error('[Chat API] Admin client init failed:', initErr.message);
      return NextResponse.json(
        { error: initErr.message },
        { status: 500, headers: corsHeaders }
      );
    }

    // ── STEP 1: Upsert chat session ──────────────────────────────────────────
    // db uses the service-role key → bypasses RLS for widget traffic.
    const sessionPayload = {
      id:                 safeSessionId,
      bot_id:             bot_id,
      visitor_identifier: 'widget_visitor',
      last_message_at:    now,
    };
    console.log('[Chat API] Upserting session →', sessionPayload);

    const { error: sessionErr } = await db
      .from('chat_sessions')
      .upsert(sessionPayload, { onConflict: 'id' });

    if (sessionErr) {
      console.error('[DB WRITE ERROR] Session Upsert Failed:', {
        message: sessionErr.message,
        code:    (sessionErr as any).code,
        details: (sessionErr as any).details,
        hint:    (sessionErr as any).hint,
      });
      return NextResponse.json(
        { error: `Session Write Failed: ${sessionErr.message}` },
        { status: 500, headers: corsHeaders }
      );
    }
    console.log('[Chat API] ✔ Session upserted:', safeSessionId);

    // ── STEP 2: Persist user message ─────────────────────────────────────────
    // Include both `message` and `message_text` so the insert succeeds
    // regardless of which column name the DB schema uses.
    const trimmedMessage = message_text.trim();
    const userMsgPayload = {
      session_id:   safeSessionId,
      bot_id:       bot_id,
      sender:       'user' as const,
      message_text: trimmedMessage, // schema.sql column name
      message:      trimmedMessage, // fallback if column was named differently
      created_at:   now,
    };
    console.log('[Chat API] Inserting user message →', {
      session_id:   userMsgPayload.session_id,
      bot_id:       userMsgPayload.bot_id,
      sender:       userMsgPayload.sender,
      message_text: trimmedMessage.slice(0, 60),
    });

    let { error: userMsgErr } = await db
      .from('chat_messages')
      .insert(userMsgPayload);

    // If PostgREST rejects the payload due to an unrecognised column (schema cache
    // mismatch), retry with only the alternate column name.
    if (userMsgErr && (userMsgErr.message.includes('schema cache') || userMsgErr.message.includes('column') || (userMsgErr as any).code === 'PGRST204')) {
      console.warn('[Chat API] Dual-column insert rejected, retrying with message only:', userMsgErr.message);
      const fallback = await db
        .from('chat_messages')
        .insert({
          session_id:   safeSessionId,
          bot_id:       bot_id,
          sender:       'user' as const,
          message:      trimmedMessage,
          created_at:   now,
        });
      userMsgErr = fallback.error;
    }

    if (userMsgErr) {
      console.error('[DB WRITE ERROR] User Message Insert Failed:', {
        message: userMsgErr.message,
        code:    (userMsgErr as any).code,
        details: (userMsgErr as any).details,
        hint:    (userMsgErr as any).hint,
      });
      return NextResponse.json(
        { error: `User Message Write Failed: ${userMsgErr.message}` },
        { status: 500, headers: corsHeaders }
      );
    }
    console.log('[Chat API] ✔ User message inserted');

    // ── STEP 3: Load bot data (cached or DB) ──────────────────────────────────────
    let botData = getCachedBot(bot_id);

    if (!botData) {
      try {
        const { data, error: botErr } = await db
          .from('bots')
          .select('*')
          .eq('id', bot_id)
          .maybeSingle();

        if (botErr) {
          console.error('[Chat API] Bot fetch error:', botErr.message);
          return NextResponse.json({ error: 'Failed to retrieve bot context.' }, { status: 500, headers: corsHeaders });
        }

        botData = data;
        if (botData) setCachedBot(bot_id, botData);
      } catch (dbErr) {
        console.error('[Chat API] Supabase connection failed:', dbErr);
        return NextResponse.json({ error: 'Database connection failed' }, { status: 500, headers: corsHeaders });
      }
    }

    // ── STEP 4: Human handoff intent detection ────────────────────────────────
    const handoffTriggers = [
      'connect me to a human', 'talk to agent', 'talk to a human',
      'speak with human', 'speak to agent', 'connect to agent',
      'human support', 'representative', 'real person', 'speak to a person',
    ];

    const lowerMessage = message_text.trim().toLowerCase();
    const isHandoffRequested = handoffTriggers.some((t) => lowerMessage.includes(t));

    const emailMatch = message_text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const capturedEmail = emailMatch ? emailMatch[0] : null;

    let botResponseText = '';

    if (isHandoffRequested) {
      botResponseText =
        "I understand! I've notified our support team. Please drop your email address below, along with any specific details about your request. Our team will review our chat history and get back to you directly as soon as possible!";

      // Tag session as needing human (fire-and-forget, uses per-request db)
      db
        .from('chat_sessions')
        .upsert(
          {
            id:                 safeSessionId,
            bot_id:             bot_id,
            visitor_identifier: 'widget_visitor',
            status:             'needs_human',
            priority:           true,
            last_message_at:    now,
            ...(capturedEmail ? { user_email: capturedEmail } : {}),
          },
          { onConflict: 'id' }
        )
        .then(({ error }) => {
          if (error) console.error('[Chat API] Handoff session update error:', error.message);
        });
    } else {
      // ── STEP 5: Build system prompt with RAG context ───────────────────────
      // Use regular supabase client for RAG (vector search needs user-scoped client or admin)
      const supabase = await createClient();
      const retrievedRagContext = await fetchBotContext(supabase, bot_id, message_text);

      const hasValidWebsiteData =
        botData?.website_data &&
        (typeof botData.website_data === 'string'
          ? botData.website_data.trim().length > 0
          : Object.keys(botData.website_data).length > 0);

      const directWebsiteContext = hasValidWebsiteData
        ? typeof botData?.website_data === 'string'
          ? botData.website_data
          : JSON.stringify(botData?.website_data)
        : '';

      const combinedContext =
        [retrievedRagContext, directWebsiteContext].filter(Boolean).join('\n\n') ||
        'No additional website context available.';

      const systemPrompt = `${botData?.system_prompt || 'You are a helpful customer support assistant.'}\nContext from company knowledge base:\n${combinedContext}`;

      // ── STEP 6: Call Groq AI ──────────────────────────────────────────────
      const activeApiKey  = botData?.groq_api_key || process.env.GROQ_API_KEY;
      const activeModel   = botData?.model_name   || DEFAULT_GROQ_MODEL;
      const activeTemp    = typeof (botData as any)?.temperature === 'number' ? (botData as any).temperature : 0.7;
      const customFallback = (botData as any)?.fallback_response || "I'm sorry, I don't have that information.";

      if (!activeApiKey || activeApiKey.trim() === '') {
        console.error('Chat API: Groq API key is missing.');
        return NextResponse.json(
          { error: 'API Key resolution failed. Set GROQ_API_KEY in .env' },
          { status: 400, headers: corsHeaders }
        );
      }

      try {
        if (request.signal.aborted) {
          return NextResponse.json({ error: 'Request aborted by client' }, { status: 499, headers: corsHeaders });
        }

        const groqResponse = await fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${activeApiKey}`,
          },
          body: JSON.stringify({
            model:                activeModel,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user',   content: message_text },
            ],
            temperature:          activeTemp,
            max_completion_tokens: 1024,
            top_p:                1,
            stream:               false,
          }),
          signal: request.signal,
        });

        if (!groqResponse.ok) {
          const errBody = await groqResponse.text();
          console.error(`Chat API: Groq returned ${groqResponse.status}:`, errBody);
          botResponseText = groqResponse.status === 429
            ? 'AI rate limit reached. Please wait a moment.'
            : customFallback;
        } else {
          const groqData = await groqResponse.json();
          botResponseText = groqData.choices?.[0]?.message?.content || customFallback;
        }
      } catch (aiErr: unknown) {
        const isAbortErr = aiErr instanceof Error && aiErr.name === 'AbortError';
        if (isAbortErr || request.signal.aborted) {
          return NextResponse.json({ error: 'Request aborted by client' }, { status: 499, headers: corsHeaders });
        }
        console.error('Chat API: Groq API call failed:', aiErr);
        botResponseText = customFallback;
      }
    }

    // ── STEP 7: Persist bot reply ──────────────────────────────────────────
    const botMsgPayload = {
      session_id:   safeSessionId,
      bot_id:       bot_id,
      sender:       'bot' as const,
      message_text: botResponseText, // schema.sql column name
      message:      botResponseText, // fallback if column was named differently
      created_at:   new Date().toISOString(),
    };
    console.log('[Chat API] Inserting bot reply →', {
      session_id: botMsgPayload.session_id,
      sender:     botMsgPayload.sender,
      message_text: botResponseText.slice(0, 60),
    });

    let { error: botMsgErr } = await db
      .from('chat_messages')
      .insert(botMsgPayload);

    // Schema-cache fallback: retry with only the alternate column name
    if (botMsgErr && (botMsgErr.message.includes('schema cache') || botMsgErr.message.includes('column') || (botMsgErr as any).code === 'PGRST204')) {
      console.warn('[Chat API] Bot reply dual-column insert rejected, retrying with message only:', botMsgErr.message);
      const fallback = await db
        .from('chat_messages')
        .insert({
          session_id: safeSessionId,
          bot_id:     bot_id,
          sender:     'bot' as const,
          message:    botResponseText,
          created_at: new Date().toISOString(),
        });
      botMsgErr = fallback.error;
    }

    if (botMsgErr) {
      console.error('[DB WRITE ERROR] Bot Reply Insert Failed:', {
        message: botMsgErr.message,
        code:    (botMsgErr as any).code,
        details: (botMsgErr as any).details,
        hint:    (botMsgErr as any).hint,
      });
      // Don't block the response — the user already got their answer.
    } else {
      console.log('[Chat API] ✔ Bot reply inserted');
    }

    return NextResponse.json({ response: botResponseText }, { headers: corsHeaders });

  } catch (err: unknown) {
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') ||
      (typeof err === 'object' && err !== null && 'code' in err && (err as { code: string }).code === 'ECONNRESET') ||
      request.signal.aborted;

    if (isAbort) {
      console.log('Chat API: Client connection reset/aborted. No action needed.');
      return NextResponse.json({ error: 'Connection reset' }, { status: 499, headers: corsHeaders });
    }

    console.error('Chat API: Critical error:', err);
    const message = err instanceof Error ? err.message : 'Unknown error';
    return NextResponse.json(
      { error: 'Internal processing error', details: message },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function GET() {
  return NextResponse.json({ status: 'OK', message: 'Chat API is online' }, { headers: corsHeaders });
}

