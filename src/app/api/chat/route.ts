import { NextResponse, NextRequest } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';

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

    // Accept both naming conventions (camelCase from embed, snake_case from legacy callers)
    const bot_id     = bodyObj.botId     || bodyObj.bot_id;
    const session_id = bodyObj.sessionId || bodyObj.session_id;
    const message_text = bodyObj.message || bodyObj.message_text;

    if (!bot_id || !session_id || !message_text) {
      return NextResponse.json(
        { error: 'Missing required fields: botId, sessionId, message' },
        { status: 400, headers: corsHeaders }
      );
    }

    // ── Rate limit check ──────────────────────────────────────────────────────
    if (isRateLimited(session_id)) {
      return NextResponse.json(
        { error: 'Too many requests. Please wait a moment before sending another message.' },
        { status: 429, headers: corsHeaders }
      );
    }

    // ── Client disconnect early-exit ──────────────────────────────────────────
    if (request.signal.aborted) {
      return NextResponse.json({ error: 'Request aborted by client' }, { status: 499, headers: corsHeaders });
    }

    const now = new Date().toISOString();

    // ── STEP 1: Upsert chat session (supabaseAdmin bypasses RLS for widget traffic) ──
    const { error: sessionErr } = await supabaseAdmin
      .from('chat_sessions')
      .upsert(
        {
          id:                   session_id,
          bot_id:               bot_id,
          visitor_identifier:   'widget_visitor',
          last_message_at:      now,
        },
        { onConflict: 'id' }
      );

    if (sessionErr) {
      console.error('Chat API: Session upsert error:', sessionErr.message);
    }

    // ── STEP 2: Persist user message ─────────────────────────────────────────
    const { error: userMsgErr } = await supabaseAdmin
      .from('chat_messages')
      .insert({
        session_id:   session_id,
        bot_id:       bot_id,
        sender:       'user',
        message_text: message_text,
        created_at:   now,
      });

    if (userMsgErr) {
      console.error('Chat API: User message insert error:', userMsgErr.message);
    }

    // ── STEP 3: Load bot data (cached or DB via admin client) ─────────────────
    let botData = getCachedBot(bot_id);

    if (!botData) {
      try {
        const { data, error: botErr } = await supabaseAdmin
          .from('bots')
          .select('*')
          .eq('id', bot_id)
          .maybeSingle();

        if (botErr) {
          console.error('Chat API: Bot fetch error:', botErr.message);
          return NextResponse.json({ error: 'Failed to retrieve bot context.' }, { status: 500, headers: corsHeaders });
        }

        botData = data;
        if (botData) setCachedBot(bot_id, botData);
      } catch (dbErr) {
        console.error('Chat API: Supabase connection failed:', dbErr);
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

      // Tag session as needing human (fire-and-forget)
      supabaseAdmin
        .from('chat_sessions')
        .upsert(
          {
            id:                 session_id,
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
          if (error) console.error('Chat API: Handoff session update error:', error.message);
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

    // ── STEP 7: Persist bot reply ─────────────────────────────────────────────
    const { error: botMsgErr } = await supabaseAdmin
      .from('chat_messages')
      .insert({
        session_id:   session_id,
        bot_id:       bot_id,
        sender:       'bot',
        message_text: botResponseText,
        created_at:   new Date().toISOString(),
      });

    if (botMsgErr) {
      console.error('Chat API: Bot message insert error:', botMsgErr.message);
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

