import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { rateLimit } from '@/utils/rateLimit';

export const dynamic = 'force-dynamic';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const MAX_NAME = 120;
const MAX_EMAIL = 254;
const MAX_QUERY = 4000;

function json(body: unknown, init: { status: number }) {
  return NextResponse.json(body, { ...init, headers: corsHeaders });
}

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

/**
 * POST /api/chat/lead — a widget visitor submits a human-handoff request.
 *
 * The browser supplies a bot id and a session id, so both are verified against
 * the database here: the session must belong to the stated bot. That keeps one
 * tenant from writing handoffs (or session status changes) into another's
 * conversation.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const botId = String(body.botId ?? body.bot_id ?? '').trim();
    const sessionId = String(body.sessionId ?? body.session_id ?? '').trim();
    const name = String(body.name ?? '').trim();
    const email = String(body.email ?? '').trim().toLowerCase();
    const userQuery = String(body.user_query ?? '').trim();

    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    if (!rateLimit(`lead:ip:${ip}`, 30, 60 * 60 * 1000)) {
      return json({ error: 'Too many requests. Please try again in a little while.' }, { status: 429 });
    }

    if (!UUID_RE.test(botId) || !UUID_RE.test(sessionId)) {
      return json({ error: 'Invalid conversation reference.' }, { status: 400 });
    }
    if (!name || name.length > MAX_NAME) {
      return json({ error: `Please enter your name (max ${MAX_NAME} characters).` }, { status: 400 });
    }
    if (!EMAIL_RE.test(email) || email.length > MAX_EMAIL) {
      return json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }
    if (!userQuery || userQuery.length > MAX_QUERY) {
      return json({ error: `Please describe your issue (max ${MAX_QUERY} characters).` }, { status: 400 });
    }

    // Verify the session exists AND belongs to this bot — never trust the ids
    // supplied by the browser.
    const { data: session, error: sessErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('id, bot_id, status')
      .eq('id', sessionId)
      .eq('bot_id', botId)
      .maybeSingle();

    if (sessErr) {
      console.error('[lead] session lookup failed:', sessErr.code, sessErr.message);
      return json({ error: 'Could not record your request. Please try again.' }, { status: 500 });
    }
    if (!session) {
      return json({ error: 'This conversation is no longer available.' }, { status: 404 });
    }

    // Idempotency: a retry (double click, or a resubmit after a network drop)
    // must not create a second open handoff for the same conversation.
    const { data: openLead, error: openErr } = await supabaseAdmin
      .from('leads')
      .select('id, name, email, user_query, status, created_at, session_id, bot_id')
      .eq('session_id', sessionId)
      .eq('bot_id', botId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (openErr) {
      console.error('[lead] existing lead lookup failed:', openErr.code, openErr.message);
    }
    if (openLead) {
      return json({ success: true, lead: openLead, deduped: true }, { status: 200 });
    }

    const { data: lead, error: insertErr } = await supabaseAdmin
      .from('leads')
      .insert({
        bot_id: botId,
        session_id: sessionId,
        name,
        email,
        user_query: userQuery,
        status: 'pending',
      })
      .select('id, name, email, user_query, status, created_at, session_id, bot_id')
      .single();

    if (insertErr) {
      console.error('[lead] insert failed:', insertErr.code, insertErr.message);
      return json({ error: 'Could not record your request. Please try again.' }, { status: 500 });
    }

    // Flag the conversation for the dashboard. `visitor_email` is the real
    // column on chat_sessions — the previous `user_email` write meant this
    // update failed silently and handoffs never surfaced as priority.
    const { error: updateErr } = await supabaseAdmin
      .from('chat_sessions')
      .update({ status: 'needs_human', priority: true, visitor_email: email })
      .eq('id', sessionId)
      .eq('bot_id', botId);

    if (updateErr) {
      // Non-fatal: the handoff itself is recorded and reviewable.
      console.error('[lead] session flag update failed:', updateErr.code, updateErr.message);
    }

    return json({ success: true, lead }, { status: 201 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected error';
    console.error('[lead] unexpected exception:', msg);
    return json({ error: 'Could not record your request. Please try again.' }, { status: 500 });
  }
}
