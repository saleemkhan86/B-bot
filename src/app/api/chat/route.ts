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
    throw new Error(
      '[Chat API] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing.'
    );
  }
  if (!key.startsWith('eyJ')) {
    throw new Error(
      '[Chat API] SUPABASE_SERVICE_ROLE_KEY does not look like a valid JWT token.'
    );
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
  website_data?: string | Record<string, unknown> | null;
  system_prompt?: string | null;
  groq_api_key?: string | null;
  model_name?: string | null;
  temperature?: number;
  fallback_response?: string;
}

interface CachedBot {
  data: BotDataInfo;
  fetchedAt: number;
}
const botCache = new Map<string, CachedBot>();
const BOT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 Minutes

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

// ── Rate Limiter (1 req/sec per session) ────────────────────
const lastRequestTime = new Map<string, number>();
const RATE_LIMIT_MS = 1000;

function isRateLimited(sessionId: string): boolean {
  const now = Date.now();
  const last = lastRequestTime.get(sessionId);
  if (last && now - last < RATE_LIMIT_MS) {
    return true;
  }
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
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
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

// ── Multi-Tenant Knowledge Context Retrieval ─────────────────
async function fetchBotContext(supabase: any, botId: string, queryText: string): Promise<string> {
  if (!botId || typeof botId !== 'string' || botId.trim() === '') {
    return '';
  }

  let retrievedContext = '';

  try {
    if (process.env.OPENAI_API_KEY) {
      try {
        const queryEmbedding = await generateEmbedding(queryText);
        if (queryEmbedding) {
          const { data: matchedDocs, error: rpcError } = await supabase.rpc('match_documents', {
            query_embedding: queryEmbedding,
            match_threshold: 0.5,
            match_count: 5,
            filter_bot_id: botId,
          });

          if (!rpcError && matchedDocs && matchedDocs.length > 0) {
            retrievedContext = matchedDocs
              .map((doc: any) => doc.content || doc.text || doc.scraped_text)
              .filter(Boolean)
              .join('\n\n');
          }
        }
      } catch (embErr) {
        console.warn('[Chat API] RPC vector search fallback triggered:', embErr);
      }
    }

    if (!retrievedContext) {
      const { data: chunks, error: dbError } = await supabase
        .from('website_data')
        .select('content, text, scraped_text')
        .eq('bot_id', botId)
        .limit(5);

      if (!dbError && chunks && chunks.length > 0) {
        retrievedContext = chunks
          .map((c: any) => c.content || c.text || c.scraped_text)
          .filter(Boolean)
          .join('\n\n');
      }
    }
  } catch (err) {
    console.error('[Chat API] Context retrieval error:', err);
  }

  return retrievedContext;
}

export async function POST(request: NextRequest) {
  cleanupRateLimits();

  try {
    // 1. Parse JSON body
    let bodyObj: Record<string, any> = {};
    try {
      const rawBody = await request.text();
      bodyObj = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return NextResponse.json(
        { error: 'Invalid or empty JSON body' },
        { status: 400, headers: corsHeaders }
      );
    }

    // 2. Extract and Normalize inputs
    const bot_id = (bodyObj.botId || bodyObj.bot_id || bodyObj.bot) as string | undefined;
    const message_text = (bodyObj.message || bodyObj.message_text || bodyObj.prompt || bodyObj.text) as string | undefined;
    const rawSessionId = bodyObj.sessionId || bodyObj.session_id || bodyObj.session;
    const session_id: string = rawSessionId || crypto.randomUUID();

    if (!bot_id) {
      return NextResponse.json(
        { error: 'Missing required field: botId' },
        { status: 400, headers: corsHeaders }
      );
    }

    if (!message_text || !message_text.trim()) {
      return NextResponse.json(
        { error: 'Missing required field: message' },
        { status: 400, headers: corsHeaders }
      );
    }

    // 3. UUID Sanitize
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeSessionId = UUID_RE.test(session_id) ? session_id : crypto.randomUUID();

    // 4. Rate Limiting Check
    if (isRateLimited(safeSessionId)) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait a moment.' },
        { status: 429, headers: corsHeaders }
      );
    }

    if (request.signal.aborted) {
      return NextResponse.json({ error: 'Request aborted' }, { status: 499, headers: corsHeaders });
    }

    const now = new Date().toISOString();
    let db: ReturnType<typeof makeAdminClient>;
    try {
      db = makeAdminClient();
    } catch (initErr: any) {
      return NextResponse.json({ error: initErr.message }, { status: 500, headers: corsHeaders });
    }

    // 5. Upsert Session
    const sessionPayload = {
      id: safeSessionId,
      bot_id: bot_id,
      visitor_identifier: 'widget_visitor',
      last_message_at: now,
      updated_at: now,
    };

    const { error: sessionErr } = await db.from('chat_sessions').upsert(sessionPayload, { onConflict: 'id' });
    if (sessionErr) {
      console.error('[DB WRITE ERROR] Session Upsert Failed:', sessionErr.message);
      return NextResponse.json({ error: `Session Write Failed: ${sessionErr.message}` }, { status: 500, headers: corsHeaders });
    }

    // 6. Persist User Message (Dual-column payload fallback)
    const trimmedMessage = message_text.trim();
    const userMsgPayload = {
      session_id: safeSessionId,
      bot_id: bot_id,
      sender: 'user' as const,
      message_text: trimmedMessage,
      message: trimmedMessage,
      created_at: now,
    };

    let { error: userMsgErr } = await db.from('chat_messages').insert(userMsgPayload);

    if (userMsgErr && (userMsgErr.message.includes('schema cache') || userMsgErr.message.includes('column') || (userMsgErr as any).code === 'PGRST204')) {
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

    // 7. Load Bot Configuration
    let botData = getCachedBot(bot_id);
    if (!botData) {
      const { data, error: botErr } = await db.from('bots').select('*').eq('id', bot_id).maybeSingle();
      if (botErr || !data) {
        return NextResponse.json({ error: 'Bot context not found' }, { status: 404, headers: corsHeaders });
      }
      botData = data;
      setCachedBot(bot_id, botData!);
    }

    // 8. Human Handoff Check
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

      // Mark session as needing human intervention
      const { error: handoffErr } = await db.from('chat_sessions')
        .upsert(
          {
            id: safeSessionId,
            bot_id: bot_id,
            visitor_identifier: 'widget_visitor',
            status: 'needs_human',
            priority: 'high', // Safe across both boolean/string priority schemas
            last_message_at: now,
            updated_at: now,
            ...(capturedEmail ? { user_email: capturedEmail } : {}),
          },
          { onConflict: 'id' }
        );
      if (handoffErr) {
        console.error('[Chat API] Handoff session update error:', handoffErr.message);
      }
    } else {
      // 9. Generate AI Response via Groq
      const supabase = await createClient();
      const retrievedRagContext = await fetchBotContext(supabase, bot_id, trimmedMessage);

      // Fetch the last 10 messages from chat_messages for safeSessionId
      const { data: dbMessages } = await db
        .from('chat_messages')
        .select('sender, message, message_text')
        .eq('session_id', safeSessionId)
        .order('created_at', { ascending: false });

      let historyMessages = dbMessages || [];
      // Skip the current user message if it is already present in the retrieved records
      if (
        historyMessages.length > 0 &&
        historyMessages[0].sender === 'user' &&
        (historyMessages[0].message === trimmedMessage || historyMessages[0].message_text === trimmedMessage)
      ) {
        historyMessages = historyMessages.slice(1);
      }
      // Take the last 10 messages and reverse to ascending order
      const history = historyMessages.slice(0, 10).reverse();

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

      const activeApiKey = botData?.groq_api_key || process.env.GROQ_API_KEY;
      const activeModel = botData?.model_name || DEFAULT_GROQ_MODEL;
      const activeTemp = typeof botData?.temperature === 'number' ? botData.temperature : 0.7;
      const customFallback = botData?.fallback_response || "I'm sorry, I don't have that information.";

      if (!activeApiKey) {
        return NextResponse.json(
          { error: 'API Key resolution failed. Set GROQ_API_KEY in environment variables.' },
          { status: 400, headers: corsHeaders }
        );
      }

      const historyMsgObjects = history.map((msg: any) => ({
        role: msg.sender === 'bot' ? 'assistant' : 'user',
        content: msg.message || msg.message_text || '',
      }));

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
          botResponseText = groqResponse.status === 429 ? 'AI rate limit reached. Please try again shortly.' : customFallback;
        } else {
          const groqData = await groqResponse.json();
          botResponseText = groqData.choices?.[0]?.message?.content || customFallback;
        }
      } catch (aiErr) {
        botResponseText = customFallback;
      }
    }

    // 10. Persist Bot Reply
    const botMsgPayload = {
      session_id: safeSessionId,
      bot_id: bot_id,
      sender: 'bot' as const,
      message_text: botResponseText,
      message: botResponseText,
      created_at: new Date().toISOString(),
    };

    let { error: botMsgErr } = await db.from('chat_messages').insert(botMsgPayload);

    if (botMsgErr && (botMsgErr.message.includes('schema cache') || botMsgErr.message.includes('column') || (botMsgErr as any).code === 'PGRST204')) {
      await db.from('chat_messages').insert({
        session_id: safeSessionId,
        bot_id: bot_id,
        sender: 'bot' as const,
        message: botResponseText,
        created_at: new Date().toISOString(),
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