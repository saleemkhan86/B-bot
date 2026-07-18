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

    const { bot_id, session_id, message_text } = (body as { bot_id?: string; session_id?: string; message_text?: string }) || {};

    if (!bot_id || !session_id || !message_text) {
      return NextResponse.json(
        { error: 'Missing required fields: bot_id, session_id, message_text' },
        { status: 400, headers: corsHeaders }
      );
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

    // ── Single Supabase client for the entire request ─────────
    const supabase = await createClient();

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

    // ── Build system instructions with website context ────────
    const hasValidWebsiteData =
      botData?.website_data &&
      (typeof botData.website_data === 'string'
        ? botData.website_data.trim().length > 0
        : Object.keys(botData.website_data).length > 0);

    //   PASSES THE BUILD (Safe!)
    const websiteContext = hasValidWebsiteData
      ? JSON.stringify(botData?.website_data)
      : 'No additional website context available.';

    const systemPrompt = `${botData?.system_prompt || 'You are a helpful customer support assistant.'}\nContext from company website:\n${websiteContext}`;

    // ── STEP 2: Call Groq API ─────────────────────────────────
    const activeApiKey = botData?.groq_api_key || process.env.GROQ_API_KEY;
    const activeModel = botData?.model_name || DEFAULT_GROQ_MODEL;

    if (!activeApiKey || activeApiKey.trim() === '') {
      console.error('Chat API: Groq API key is missing.');
      return NextResponse.json(
        { error: 'API Key resolution failed. Set GROQ_API_KEY in .env' },
        { status: 400, headers: corsHeaders }
      );
    }

    let botResponseText = '';
    try {
      // Check for client disconnect before the AI call
      if (request.signal.aborted) {
        console.log('Chat API: Client disconnected before Groq call. Skipping.');
        return NextResponse.json(
          { error: 'Request aborted by client' },
          { status: 499, headers: corsHeaders }
        );
      }

      // Race the Groq call against the client's abort signal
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
          temperature: 1,
          max_completion_tokens: 1024,
          top_p: 1,
          stream: false,
        }),
        signal: request.signal, // auto-abort if client disconnects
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

        return NextResponse.json(
          { error: 'AI service communication failed' },
          { status: 500, headers: corsHeaders }
        );
      }

      const groqData = await groqResponse.json();
      botResponseText =
        groqData.choices?.[0]?.message?.content ||
        "I didn't receive a valid response from the AI service.";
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
      return NextResponse.json(
        { error: 'AI service communication failed' },
        { status: 500, headers: corsHeaders }
      );
    }

    // ── STEP 3: Log to DB (fire-and-forget, non-blocking) ────
    (async () => {
      try {
        // Ensure the session exists
        const { error: sessionUpsertError } = await supabase
          .from('chat_sessions')
          .upsert(
            {
              id: session_id,
              bot_id: bot_id,
              visitor_identifier: 'widget_visitor',
            },
            { onConflict: 'id' }
          );

        if (sessionUpsertError) {
          console.error('Chat API: Session upsert error:', sessionUpsertError);
        }

        // Insert both messages in a single batch insert
        const { error: insertError } = await supabase
          .from('chat_messages')
          .insert([
            {
              sender: 'user',
              message_text: message_text,
              session_id: session_id,
              bot_id: bot_id,
            },
            {
              sender: 'bot',
              message_text: botResponseText,
              session_id: session_id,
              bot_id: bot_id,
            },
          ]);

        if (insertError) {
          console.error('Chat API: Message insert error:', insertError);
        }
      } catch (err) {
        console.error('Chat API: Background DB logging failed:', err);
      }
    })();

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
