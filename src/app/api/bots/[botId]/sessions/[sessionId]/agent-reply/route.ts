import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveBotAccess } from '@/utils/access';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string; sessionId: string }>;
}

/**
 * POST /api/bots/[botId]/sessions/[sessionId]/agent-reply
 * Body: { message: string }
 *
 * Atomically:
 *   1. Sets session status = 'human_takeover' so the AI is suppressed immediately.
 *   2. Inserts the agent message into chat_messages with sender = 'agent'.
 *      Falls back to sender = 'bot' if the DB check constraint hasn't been updated yet.
 *   3. Updates session last_message_at.
 *
 * Returns the inserted message shaped as LogMessage so the dashboard can
 * append it to local state without a full reload.
 */
export async function POST(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId, sessionId } = await params;

    // ── Auth ──────────────────────────────────────────────────────────────────
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify bot access — owners and invited team members may reply
    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found or unauthorized' }, { status: 403 });
    }

    // ── Validate message ──────────────────────────────────────────────────────
    const body = await req.json().catch(() => ({}));
    const messageText: string = String(body.message ?? '').trim();

    if (!messageText) {
      return NextResponse.json({ error: 'Message cannot be empty' }, { status: 400 });
    }
    if (messageText.length > 4000) {
      return NextResponse.json({ error: 'Message is too long' }, { status: 400 });
    }

    // The session id comes from the browser — it must belong to this bot, or an
    // agent could write messages into another workspace's conversation.
    const { data: sessionRow, error: sessionErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('id')
      .eq('id', sessionId)
      .eq('bot_id', botId)
      .maybeSingle();

    if (sessionErr) {
      console.error('[Agent Reply API] Session lookup error:', sessionErr.message);
    }
    if (!sessionRow) {
      return NextResponse.json({ error: 'Session not found for this assistant' }, { status: 404 });
    }

    const now = new Date().toISOString();

    // ── Step 1: Atomically activate human takeover ────────────────────────────
    // This ensures the AI is suppressed BEFORE the message is stored, so even
    // if the widget fires another request in the same millisecond it will see
    // human_takeover and return early.
    const { error: takeoverErr } = await supabaseAdmin
      .from('chat_sessions')
      .update({ status: 'human_takeover', last_message_at: now })
      .eq('id', sessionId)
      .eq('bot_id', botId);

    if (takeoverErr) {
      // Non-fatal — log and continue; the message is still worth inserting
      console.error('[Agent Reply API] Takeover status update error:', takeoverErr.message);
    }

    // ── Step 2: Insert agent message ──────────────────────────────────────────
    // Try sender = 'agent' first. Fall back to sender = 'bot' if the DB check
    // constraint only allows ('user', 'bot').
    let inserted: { id: string; sender: string; message_text: string; created_at: string } | null = null;
    let insertErr: { message: string; code?: string } | null = null;

    const agentPayload = {
      session_id: sessionId,
      bot_id: botId,
      sender: 'agent' as const,
      // `message` is NOT NULL in this schema; omitting it fails the insert and
      // the agent reply would never be stored. Write both column variants.
      message: messageText,
      message_text: messageText,
      created_at: now,
    };

    const agentResult = await supabaseAdmin
      .from('chat_messages')
      .insert(agentPayload)
      .select('id, sender, message_text, created_at')
      .single();

    inserted = agentResult.data ?? null;
    insertErr = agentResult.error ?? null;

    // Constraint fallback: 'agent' not in the allowed senders list yet
    if (
      insertErr &&
      (insertErr.message.includes('violates check constraint') || insertErr.code === '23514')
    ) {
      const fallbackResult = await supabaseAdmin
        .from('chat_messages')
        .insert({ ...agentPayload, sender: 'bot' as const })
        .select('id, sender, message_text, created_at')
        .single();
      inserted = fallbackResult.data ?? null;
      insertErr = fallbackResult.error ?? null;
    }

    if (insertErr || !inserted) {
      console.error('[Agent Reply API] Message insert error:', insertErr?.message);
      return NextResponse.json(
        { error: insertErr?.message ?? 'Failed to insert agent message' },
        { status: 500 }
      );
    }

    // ── Return the inserted message as LogMessage ─────────────────────────────
    return NextResponse.json({
      message: {
        id: inserted.id,
        // Always return 'agent' to the dashboard regardless of what was stored in DB
        sender: 'agent',
        message_text: inserted.message_text,
        created_at: inserted.created_at,
      },
      // Let the client know the session is now in takeover mode
      session_status: 'human_takeover',
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected error';
    console.error('[Agent Reply API] Unhandled exception:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
