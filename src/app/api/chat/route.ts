import { NextResponse, NextRequest } from 'next/server';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

// ── Groq API config ──────────────────────────────────────────
// Uses the OpenAI-compatible REST endpoint — no SDK needed.
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';

// ── CORS ──────────────────────────────────────────────────────
function getChatCorsHeaders(request: Request) {
  const origin = request.headers.get('origin');
  const allowedOrigins = [
    'https://estateflow11.netlify.app',
    'http://localhost:5173',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
    'null'
  ];

  let allowedOrigin = 'https://estateflow11.netlify.app'; // fallback
  if (origin) {
    const isAllowed = allowedOrigins.includes(origin) ||
      origin.startsWith('http://localhost:') ||
      origin.startsWith('http://127.0.0.1:');
    if (isAllowed) {
      allowedOrigin = origin;
    }
  }

  return {
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: getChatCorsHeaders(request) });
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
  const corsHeaders = getChatCorsHeaders(request);

  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid or empty JSON body' },
        { status: 400, headers: corsHeaders }
      );
    }

    const bodyObj = body as any;
    const bot_id = bodyObj.botId || bodyObj.bot_id;
    const session_id = bodyObj.sessionId || bodyObj.session_id;
    const message_text = bodyObj.message || bodyObj.message_text;
    const sender = bodyObj.sender; // 'user' or 'bot'

    if (!bot_id || !session_id || !message_text) {
      return NextResponse.json(
        { error: 'Missing required fields: botId/bot_id, sessionId/session_id, message/message_text' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── Single Supabase client for the entire request ─────────
    const supabase = await createClient();

    // ── Log-only Flow (Direct message logging from widgets/external) ─────────
    if (sender && (sender === 'user' || sender === 'bot')) {
      try {
        const { error: sessionUpsertError } = await supabase
          .from('chat_sessions')
          .upsert(
            {
              id: session_id,
              bot_id: bot_id,
              visitor_identifier: 'widget_visitor',
              last_message_at: new Date().toISOString()
            },
            { onConflict: 'id' }
          );

        if (sessionUpsertError) {
          console.error('Chat API (log-only): Session upsert error:', sessionUpsertError);
        }

        const { error: insertError } = await supabase
          .from('chat_messages')
          .insert({
            sender: sender,
            message_text: message_text,
            session_id: session_id,
            bot_id: bot_id,
          });

        if (insertError) {
          console.error('Chat API (log-only): Message insert error:', insertError);
          return NextResponse.json({ error: insertError.message }, { status: 500, headers: corsHeaders });
        }

        return NextResponse.json({ success: true }, { headers: corsHeaders });
      } catch (err: any) {
        console.error('Chat API (log-only): Exception:', err);
        return NextResponse.json({ error: err.message || err }, { status: 500, headers: corsHeaders });
      }
    }

    // ── Rate limit check ──────────────────────────────────────
    if (isRateLimited(session_id)) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait a moment before sending another message.' },
        { status: 429, headers: corsHeaders }
      );
    }

    // ── Client disconnect early-exit ──────────────────────────
    if (request.signal.aborted) {
      console.log('Chat API: Client disconnected before processing. Skipping.');
      return NextResponse.json(
        { error: 'Request aborted by client' },
        { status: 499, headers: corsHeaders }
      );
    }

    // ── STEP 1: Get bot data (from cache or DB) ───────────────
    let botData = getCachedBot(bot_id);

    if (!botData) {
      try {
        const res = await supabase
          .from('bots')
          .select('*')
          .eq('id', bot_id)
          .maybeSingle();

        if (res.error) {
          console.error('Chat API: Error fetching bot from Supabase:', res.error);
          return NextResponse.json(
            { error: 'Failed to retrieve bot context.' },
            { status: 500, headers: corsHeaders }
          );
        }

        botData = res.data;
        if (botData) {
          setCachedBot(bot_id, botData);
        }
      } catch (dbErr) {
        console.error('Chat API: Supabase connection failed:', dbErr);
        return NextResponse.json(
          { error: 'Database connection failed' },
          { status: 500, headers: corsHeaders }
        );
      }
    }

    // ── Human Handoff Intent Detection ─────────────────────────────────
    const handoffTriggers = [
      'connect me to a human',
      'talk to agent',
      'talk to a human',
      'speak with human',
      'speak to agent',
      'connect to agent',
      'human support',
      'representative',
      'real person',
      'speak to a person'
    ];

    const lowerMessage = message_text.trim().toLowerCase();
    const isHandoffRequested = handoffTriggers.some((trigger) => lowerMessage.includes(trigger));

    // Extract email if message contains an email address (for handoff follow-up)
    const emailMatch = message_text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
    const capturedEmail = emailMatch ? emailMatch[0] : null;

    let botResponseText = '';

    if (isHandoffRequested) {
      botResponseText = "I understand! I've notified our support team. Please drop your email address below, along with any specific details about your request. Our team will review our chat history and get back to you directly as soon as possible!";
      
      // Asynchronously tag session in Supabase as priority: true & status: 'needs_human'
      (async () => {
        try {
          await supabase
            .from('chat_sessions')
            .upsert({
              id: session_id,
              bot_id: bot_id,
              visitor_identifier: 'widget_visitor',
              status: 'needs_human',
              priority: true,
              ...(capturedEmail ? { user_email: capturedEmail } : {}),
              last_message_at: new Date().toISOString()
            }, { onConflict: 'id' });
        } catch (err) {
          console.error('Failed to set priority handoff on session:', err);
        }
      })();
    } else {
      // ── Build system instructions with strict bot_id multi-tenant context ────────
      const retrievedRagContext = await fetchBotContext(supabase, bot_id, message_text);

      const hasValidWebsiteData =
        botData?.website_data &&
        (typeof botData.website_data === 'string'
          ? botData.website_data.trim().length > 0
          : Object.keys(botData.website_data).length > 0);

      const directWebsiteContext = hasValidWebsiteData
        ? typeof botData?.website_data === 'string' ? botData.website_data : JSON.stringify(botData?.website_data)
        : '';

      const combinedContext = [retrievedRagContext, directWebsiteContext].filter(Boolean).join('\n\n') || 'No additional website context available.';

      const systemPrompt = `${botData?.system_prompt || 'You are a helpful customer support assistant.'}\nContext from company knowledge base:\n${combinedContext}`;

      // ── STEP 2: Call Groq API ─────────────────────────────────
      const activeApiKey = botData?.groq_api_key || process.env.GROQ_API_KEY;
      const activeModel = botData?.model_name || DEFAULT_GROQ_MODEL;
      const activeTemp = typeof (botData as any)?.temperature === 'number' ? (botData as any).temperature : 0.7;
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
          console.log('Chat API: Client disconnected before Groq call. Skipping.');
          return NextResponse.json(
            { error: 'Request aborted by client' },
            { status: 499, headers: corsHeaders }
          );
        }

        const aiPromise = fetch(GROQ_API_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${activeApiKey}`,
          },
          body: JSON.stringify({
            model: activeModel,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: message_text },
            ],
            temperature: activeTemp,
            max_completion_tokens: 1024,
            top_p: 1,
            stream: false,
          }),
          signal: request.signal,
        });

        const groqResponse = await aiPromise;

        if (!groqResponse.ok) {
          const errBody = await groqResponse.text();
          console.error(`Chat API: Groq returned ${groqResponse.status}:`, errBody);

          if (groqResponse.status === 429) {
            return NextResponse.json(
              { error: 'AI rate limit reached. Please wait a moment.' },
              { status: 429, headers: corsHeaders }
            );
          }

          botResponseText = customFallback;
        } else {
          const groqData = await groqResponse.json();
          botResponseText =
            groqData.choices?.[0]?.message?.content ||
            customFallback;
        }
      } catch (aiErr: unknown) {
        const errName = aiErr instanceof Error ? aiErr.name : '';
        if (errName === 'AbortError' || request.signal.aborted) {
          console.log('Chat API: Client disconnected during Groq call. Aborting gracefully.');
          return NextResponse.json(
            { error: 'Request aborted by client' },
            { status: 499, headers: corsHeaders }
          );
        }
        console.error('Chat API: Groq API call failed:', aiErr);
        botResponseText = customFallback;
      }
    }

    return NextResponse.json({ response: botResponseText }, { headers: corsHeaders });
  } catch (err: unknown) {
    // Client disconnected (ECONNRESET) — log cleanly, don't treat as a crash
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

export async function GET(request: NextRequest) {
  return NextResponse.json({ status: 'OK', message: 'API is online' }, { headers: getChatCorsHeaders(request) });
}
