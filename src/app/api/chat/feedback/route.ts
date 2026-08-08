import { NextResponse, NextRequest } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';

export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

function makeAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('[feedback] Missing Supabase env vars');
  return createSupabaseClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/**
 * POST /api/chat/feedback
 *
 * Body: { messageId: string, sessionId: string, botId: string, rating: 'up' | 'down' }
 *
 * Inserts / upserts a row in `message_feedback` and also updates the
 * `chat_messages` row's `feedback` column (if the column exists).
 */
export async function POST(req: NextRequest) {
  try {
    let body: Record<string, unknown> = {};
    try {
      const raw = await req.text();
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: corsHeaders });
    }

    const messageId = String(body.messageId ?? '').trim();
    const sessionId = String(body.sessionId ?? '').trim();
    const botId     = String(body.botId     ?? '').trim();
    const rating    = String(body.rating    ?? '').trim(); // 'up' | 'down'

    if (!messageId || !sessionId || !botId || !rating) {
      return NextResponse.json(
        { error: 'Missing required fields: messageId, sessionId, botId, rating' },
        { status: 400, headers: corsHeaders }
      );
    }

    if (rating !== 'up' && rating !== 'down') {
      return NextResponse.json(
        { error: "rating must be 'up' or 'down'" },
        { status: 400, headers: corsHeaders }
      );
    }

    const db = makeAdminClient();

    // ── Try updating the chat_messages row directly (schema may have `feedback`) ──
    try {
      await db
        .from('chat_messages')
        .update({ feedback: rating, feedback_at: new Date().toISOString() })
        .eq('id', messageId)
        .eq('session_id', sessionId)
        .eq('bot_id', botId);
      // Not a hard failure if the column doesn't exist — handled below
    } catch {
      // Column may not exist; we fall through to the dedicated table
    }

    // ── Upsert into a dedicated `message_feedback` table (if it exists) ─────────
    // Schema: (message_id PK, session_id, bot_id, rating, created_at)
    const { error: fbErr } = await db.from('message_feedback').upsert(
      {
        message_id:  messageId,
        session_id:  sessionId,
        bot_id:      botId,
        rating,
        created_at:  new Date().toISOString(),
      },
      { onConflict: 'message_id' }
    );

    if (fbErr) {
      // The table may not exist yet — that is non-fatal; just log it
      console.warn('[feedback] message_feedback upsert failed (table may not exist):', fbErr.message);
    }

    console.log(`[feedback] ${rating} recorded for message=${messageId} session=${sessionId} bot=${botId}`);
    return NextResponse.json({ success: true }, { headers: corsHeaders });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[feedback] unhandled error:', message);
    return NextResponse.json({ error: message }, { status: 500, headers: corsHeaders });
  }
}
