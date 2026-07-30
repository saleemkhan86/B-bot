import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';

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

    // Verify bot ownership using RLS-enforced client
    const { data: bot, error: botErr } = await supabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .single();

    if (botErr || !bot) {
      return NextResponse.json({ error: 'Unauthorized or Bot not found' }, { status: 403 });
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

    // Fetch messages for all these sessions using supabaseAdmin
    const sessionIds = sessions.map((s) => s.id);
    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('chat_messages')
      .select('*')
      .in('session_id', sessionIds)
      .order('created_at', { ascending: true });

    if (msgErr) {
      return NextResponse.json({ error: msgErr.message }, { status: 500 });
    }

    // Group messages by session
    const messagesBySession = new Map<string, Array<{ id: string; sender: string; message_text: string; created_at: string }>>();
    (messages || []).forEach((msg) => {
      const existing = messagesBySession.get(msg.session_id) || [];
      existing.push({
        id: msg.id,
        sender: msg.sender,
        message_text: msg.message_text,
        created_at: msg.created_at,
      });
      messagesBySession.set(msg.session_id, existing);
    });

    const fullSessions = sessions.map((s) => ({
      id: s.id,
      visitor: s.visitor_identifier || `Visitor ${s.id.slice(0, 4)}`,
      status: s.status,
      priority: s.priority,
      user_email: s.user_email,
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
