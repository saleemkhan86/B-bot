import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string }>;
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();

    const { data: bot, error } = await supabase
      .from('bots')
      .select('name, primary_color, bubble_color, container_background, logo_url, launcher_style, remove_branding')
      .eq('id', botId)
      .single();

    if (error || !bot) {
      return NextResponse.json({
        name: 'B.bot Assistant',
        bot_name: 'B.bot Assistant',
        primary_color: '#6366f1',
        bubble_color: '#f3f4f6',
        container_background: '#ffffff',
        logo_url: null,
        launcher_style: 'chat-bubble',
        remove_branding: false,
      }, { headers: corsHeaders });
    }

    return NextResponse.json({
      ...bot,
      bot_name: bot.name
    }, { headers: corsHeaders });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error';
    return NextResponse.json({ error: msg }, { status: 500, headers: corsHeaders });
  }
}
