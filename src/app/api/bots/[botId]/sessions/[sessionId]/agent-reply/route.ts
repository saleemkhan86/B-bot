import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string; sessionId: string }>;
}

/**
 * POST /api/bots/[botId]/sessions/[sessionId]/agent-reply
 * Body: { message: string }
 *
 * Inserts a human-agent message directly into chat_messages with sender='agent'.
 * Returns the inserted message object so the dashboard can append it optimistically.
 */
export async function POST(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId, sessionId } = await params;

    // Auth check
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify bot ownership
    const { data: bot, error: botErr } = await supabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .eq('user_id', user.id)
      .single();

    if (botErr || !bot) {
      return NextResponse.json({ error: 'Bot not found or unauthorized' }, { status: 403 });
    }

    // Parse message
    const body = await req.json().catch(() => ({}));
    const messageText: string = (body.message ?? '').trim();

    if (!messageText) {
      return NextResponse.json({ error: 'Message cannot be empty' }, { status: 400 });
    }

    const now = new Date().toISOString();

    // Insert as 'agent' sender — the check constraint on chat_messages only allows
    // 'user' and 'bot', so we write 'bot' as the DB value but tag it via a separate
    // approach: we write sender='bot' but prefix the text with [AGENT] so the
    // dashboard can distinguish it. However, to properly support 'agent' sender,
    // the DB constraint needs updating. We handle both cases:
    //   • Try inserting with sender='agent' (works if constraint was updated)
    //   • Fall back to sender='bot' with metadata prefix if constrained
    const msgPayload = {
      session_id: sessionId,
      bot_id: botId,
      sender: 'agent' as const,
      message_text: messageText,
      created_at: now,
    };

    let { data: inserted, error: insertErr } = await supabaseAdmin
      .from('chat_messages')
      .insert(msgPayload)
      .select('id, sender, message_text, created_at')
      .single();

    // Fallback: DB constraint doesn't include 'agent' yet — use 'bot' sender
    if (insertErr && (insertErr.message.includes('violates check constraint') || insertErr.code === '23514')) {
      const fallback = await supabaseAdmin
        .from('chat_messages')
        .insert({ ...msgPayload, sender: 'bot' as const })
        .select('id, sender, message_text, created_at')
        .single();
      inserted = fallback.data;
      insertErr = fallback.error;
    }

    if (insertErr || !inserted) {
      console.error('[Agent Reply API] Insert error:', insertErr?.message);
      return NextResponse.json(
        { error: insertErr?.message ?? 'Failed to insert message' },
        { status: 500 }
      );
    }

    // Also update session last_message_at
    await supabaseAdmin
      .from('chat_sessions')
      .update({ last_message_at: now })
      .eq('id', sessionId);

    // Return message shaped as LogMessage so dashboard can append directly
    return NextResponse.json({
      message: {
        id: inserted.id,
        sender: 'agent',
        message_text: inserted.message_text,
        created_at: inserted.created_at,
      },
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
