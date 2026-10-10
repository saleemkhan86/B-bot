import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { rateLimit } from '@/utils/rateLimit';

export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

/**
 * GET /api/chat/messages?botId=…&sessionId=…&after=<ISO>
 *
 * The widget polls this so an agent's reply from the dashboard reaches the
 * visitor while the conversation is open. Read-only, and scoped two ways: the
 * session must belong to the stated bot, and only that session's messages are
 * ever returned.
 */
export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const botId = (searchParams.get('botId') ?? '').trim();
    const sessionId = (searchParams.get('sessionId') ?? '').trim();
    const rawAfter = (searchParams.get('after') ?? '').trim();

    if (!UUID_RE.test(botId) || !UUID_RE.test(sessionId)) {
      return NextResponse.json({ error: 'Invalid conversation reference.' }, { status: 400, headers: corsHeaders });
    }

    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    // Only conversations with a human in them poll (every 8s, ~450 reads an
    // hour per visitor) — but several visitors can share one egress IP, so the
    // ceiling has to clear a couple of those conversations at once.
    if (!rateLimit(`messages:ip:${ip}`, 2000, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many requests.' }, { status: 429, headers: corsHeaders });
    }

    // Default window: a fresh poll with no cursor must not replay old tenants'
    // history — only the last 30 minutes of this conversation.
    const afterDate = new Date(rawAfter);
    const after = !Number.isNaN(afterDate.getTime())
      ? afterDate.toISOString()
      : new Date(Date.now() - 30 * 60 * 1000).toISOString();

    const { data: session, error: sessErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('id, status')
      .eq('id', sessionId)
      .eq('bot_id', botId)
      .maybeSingle();

    if (sessErr) {
      console.error('[messages] session lookup failed:', sessErr.code, sessErr.message);
      return NextResponse.json({ error: 'Could not load messages.' }, { status: 500, headers: corsHeaders });
    }
    if (!session) {
      return NextResponse.json({ error: 'This conversation is no longer available.' }, { status: 404, headers: corsHeaders });
    }

    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('chat_messages')
      .select('id, sender, message_text, message, created_at')
      .eq('session_id', sessionId)
      .eq('bot_id', botId)
      .gt('created_at', after)
      .order('created_at', { ascending: true })
      .limit(50);

    if (msgErr) {
      console.error('[messages] query failed:', msgErr.code, msgErr.message);
      return NextResponse.json({ error: 'Could not load messages.' }, { status: 500, headers: corsHeaders });
    }

    return NextResponse.json(
      {
        messages: (messages || []).map((m) => ({
          id: m.id,
          sender: m.sender === 'agent' ? 'agent' : m.sender === 'user' ? 'user' : 'bot',
          text: (typeof m.message_text === 'string' && m.message_text.trim())
            ? m.message_text
            : (typeof m.message === 'string' ? m.message : ''),
          created_at: m.created_at,
        })),
        session_status: session.status,
      },
      { headers: corsHeaders }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected error';
    console.error('[messages] exception:', msg);
    return NextResponse.json({ error: msg }, { status: 500, headers: corsHeaders });
  }
}
