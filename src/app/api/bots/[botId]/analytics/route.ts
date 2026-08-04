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

    // 4. Fetch recent chat messages and sessions to aggregate daily volume
    const { data: rawMessages, error: rawMsgErr } = await supabaseAdmin
      .from('chat_messages')
      .select('created_at')
      .eq('bot_id', botId);

    const { data: rawSessions, error: rawSessErr } = await supabaseAdmin
      .from('chat_sessions')
      .select('created_at, last_message_at, updated_at, priority, status')
      .eq('bot_id', botId);

    if (rawMsgErr || rawSessErr) {
      console.warn('Analytics volume query issues:', { rawMsgErr, rawSessErr });
    }

    const messagesMap: Record<string, number> = {};
    (rawMessages || []).forEach((msg) => {
      if (msg.created_at) {
        const dateKey = new Date(msg.created_at).toISOString().split('T')[0];
        messagesMap[dateKey] = (messagesMap[dateKey] || 0) + 1;
      }
    });

    const conversationsMap: Record<string, number> = {};
    (rawSessions || []).forEach((sess) => {
      if (sess.created_at) {
        const dateKey = new Date(sess.created_at).toISOString().split('T')[0];
        conversationsMap[dateKey] = (conversationsMap[dateKey] || 0) + 1;
      }
    });

    const liveSessionsMap: Record<string, number> = {};
    (rawSessions || []).forEach((sess) => {
      const dates = new Set<string>();
      if (sess.created_at) dates.add(new Date(sess.created_at).toISOString().split('T')[0]);
      if (sess.last_message_at) dates.add(new Date(sess.last_message_at).toISOString().split('T')[0]);
      if (sess.updated_at) dates.add(new Date(sess.updated_at).toISOString().split('T')[0]);
      dates.forEach((d) => {
        liveSessionsMap[d] = (liveSessionsMap[d] || 0) + 1;
      });
    });

    const handoffsMap: Record<string, number> = {};
    (rawSessions || []).forEach((sess) => {
      const isHandoff = sess.priority === true || sess.status === 'needs_human';
      if (isHandoff) {
        const dates = new Set<string>();
        if (sess.created_at) dates.add(new Date(sess.created_at).toISOString().split('T')[0]);
        if (sess.updated_at) dates.add(new Date(sess.updated_at).toISOString().split('T')[0]);
        dates.forEach((d) => {
          handoffsMap[d] = (handoffsMap[d] || 0) + 1;
        });
      }
    });

    const allDates = Array.from(
      new Set([
        ...Object.keys(messagesMap),
        ...Object.keys(conversationsMap),
        ...Object.keys(liveSessionsMap),
        ...Object.keys(handoffsMap),
      ])
    ).sort();

    const liveSessionsHistory: { date: string; count: number }[] = [];
    const conversationsHistory: { date: string; count: number }[] = [];
    const messagesHistory: { date: string; count: number }[] = [];
    const handoffsHistory: { date: string; count: number }[] = [];
    const avgMessagesPerSessionHistory: { date: string; count: number }[] = [];
    const messageVolumeHistory: { date: string; messages: number; conversations: number }[] = [];
    const volumeOverTime: { date: string; messages: number; conversations: number; count: number }[] = [];

    const todayStr = new Date().toISOString().split('T')[0];
    let minDateStr = allDates.length > 0 ? allDates[0] : '';
    if (!minDateStr) {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setUTCDate(sevenDaysAgo.getUTCDate() - 6);
      minDateStr = sevenDaysAgo.toISOString().split('T')[0];
    }

    let current = new Date(minDateStr + 'T00:00:00Z');
    const limit = new Date(todayStr + 'T00:00:00Z');

    while (current <= limit) {
      const dateKey = current.toISOString().split('T')[0];
      const msgCount = messagesMap[dateKey] || 0;
      const convCount = conversationsMap[dateKey] || 0;
      const liveCount = liveSessionsMap[dateKey] || 0;
      const handoffCount = handoffsMap[dateKey] || 0;
      const avgMsgs = convCount > 0 ? Math.round((msgCount / convCount) * 10) / 10 : 0;

      liveSessionsHistory.push({ date: dateKey, count: liveCount });
      conversationsHistory.push({ date: dateKey, count: convCount });
      messagesHistory.push({ date: dateKey, count: msgCount });
      handoffsHistory.push({ date: dateKey, count: handoffCount });
      avgMessagesPerSessionHistory.push({ date: dateKey, count: avgMsgs });
      messageVolumeHistory.push({ date: dateKey, messages: msgCount, conversations: convCount });
      volumeOverTime.push({
        date: dateKey,
        messages: msgCount,
        conversations: convCount,
        count: msgCount,
      });

      current.setUTCDate(current.getUTCDate() + 1);
    }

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
        liveSessionsHistory,
        conversationsHistory,
        messagesHistory,
        handoffsHistory,
        avgMessagesPerSessionHistory,
        messageVolumeHistory,
      }
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching analytics';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
