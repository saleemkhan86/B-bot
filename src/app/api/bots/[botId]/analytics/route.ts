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
    const { data: recentMessages } = await supabaseAdmin
      .from('chat_messages')
      .select('created_at')
      .eq('bot_id', botId)
      .order('created_at', { ascending: true })
      .limit(500);

    // Aggregate messages by day/hour for chart display
    const volumeMap = new Map<string, number>();

    // Generate last 7 days keys
    const days: string[] = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const label = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
      days.push(label);
      volumeMap.set(label, 0);
    }

    if (recentMessages && recentMessages.length > 0) {
      recentMessages.forEach((msg) => {
        const d = new Date(msg.created_at);
        const label = d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
        if (volumeMap.has(label)) {
          volumeMap.set(label, (volumeMap.get(label) || 0) + 1);
        }
      });
    }

    const volumeOverTime = days.map((day) => ({
      date: day,
      count: volumeMap.get(day) || 0,
    }));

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
