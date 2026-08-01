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

    // Verify bot ownership
    const { data: bot, error: botErr } = await supabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .single();

    if (botErr || !bot) {
      return NextResponse.json({ error: 'Unauthorized or Bot not found' }, { status: 403 });
    }

    // 1. Total sessions count
    const { count: totalConversations, error: convErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('*', { count: 'exact', head: true })
      .eq('bot_id', botId);

    // 2. Total messages count
    const { count: totalMessages, error: msgErr } = await supabaseAdmin
      .from('chat_messages')
      .select('*', { count: 'exact', head: true })
      .eq('bot_id', botId);

    // 3. Priority Handoffs count
    const { count: handoffCount, error: handoffErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('*', { count: 'exact', head: true })
      .eq('bot_id', botId)
      .or('priority.eq.true,status.eq.needs_human');

    if (convErr || msgErr || handoffErr) {
      console.warn('Analytics query issue:', { convErr, msgErr, handoffErr });
    }

    // 4. Fetch recent chat messages to aggregate message volume over time
    const { data: rawMessages, error: rawMsgErr } = await supabaseAdmin
      .from('chat_messages')
      .select('created_at')
      .eq('bot_id', botId);

    if (rawMsgErr) {
      console.warn('Analytics volume query issue:', rawMsgErr);
    }

    // Group message count by date (YYYY-MM-DD)
    const volumeMap: Record<string, number> = {};
    (rawMessages || []).forEach((msg) => {
      if (msg.created_at) {
        const dateKey = new Date(msg.created_at).toISOString().split('T')[0];
        volumeMap[dateKey] = (volumeMap[dateKey] || 0) + 1;
      }
    });

    // Convert map to array for chart components, sorted by date ascending
    const volumeOverTime = Object.entries(volumeMap)
      .map(([date, count]) => ({
        date,
        count,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const avgMessagesPerSession = totalConversations && totalConversations > 0 
      ? Math.round(((totalMessages || 0) / totalConversations) * 10) / 10 
      : 0;

    return NextResponse.json({
      analytics: {
        totalConversations: totalConversations || 0,
        totalMessages: totalMessages || 0,
        handoffCount: handoffCount || 0,
        avgMessagesPerSession,
        volumeOverTime,
      }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching analytics';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
