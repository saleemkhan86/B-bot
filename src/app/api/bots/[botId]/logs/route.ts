import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveBotAccess } from '@/utils/access';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string }>;
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify bot access (owner or invited team member)
    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404 });
    }

    // Fetch all sessions for this bot using supabaseAdmin to guarantee non-zero metrics
    const { data: sessions, error: sessErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('*')
      .eq('bot_id', botId)
      .order('priority', { ascending: false })
      .order('last_message_at', { ascending: false });

    if (sessErr) {
      return NextResponse.json({ error: sessErr.message }, { status: 500 });
    }

    if (!sessions || sessions.length === 0) {
      return NextResponse.json({ sessions: [] });
    }

    // Fetch messages for all these sessions using supabaseAdmin.
    // Select both message_text and message columns to handle both schema variants:
    // - Current schema: message_text (set by recent chat route)
    // - Legacy rows: message column (set by older dual-write fallback)
    const sessionIds = sessions.map((s) => s.id);
    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('chat_messages')
      .select('id, session_id, sender, message_text, message, created_at')
      .in('session_id', sessionIds)
      .order('created_at', { ascending: true });

    if (msgErr) {
      console.error('[Logs API] Messages fetch error:', msgErr.message);
      // Non-fatal — return sessions with empty message arrays rather than a 500
    }

    // Group messages by session, resolving text from message_text first, then message
    const messagesBySession = new Map<string, Array<{ id: string; sender: string; message_text: string; created_at: string }>>();
    (messages || []).forEach((msg) => {
      // Resolve the display text — prefer message_text, fall back to message column
      const resolvedText: string =
        (typeof msg.message_text === 'string' && msg.message_text.trim()
          ? msg.message_text
          : typeof msg.message === 'string' && msg.message.trim()
          ? msg.message
          : '(empty message)');

      const existing = messagesBySession.get(msg.session_id) || [];
      existing.push({
        id: msg.id,
        sender: msg.sender ?? 'bot',
        message_text: resolvedText,
        created_at: msg.created_at,
      });
      messagesBySession.set(msg.session_id, existing);
    });

    const fullSessions = sessions.map((s) => ({
      id: s.id,
      visitor: s.visitor_identifier || `Visitor ${s.id.slice(0, 4)}`,
      status: s.status,
      priority: s.priority,
      // chat_sessions has no `user_email` column; the visitor email lives on
      // visitor_email. Reading the wrong name made every session look anonymous.
      user_email: s.visitor_email ?? null,
      last_message_at: s.last_message_at,
      created_at: s.created_at,
      messages: messagesBySession.get(s.id) || [],
    }));

    return NextResponse.json({ sessions: fullSessions });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching logs';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
