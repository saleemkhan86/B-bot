import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export async function OPTIONS() {
  return new Response(null, { status: 200, headers: corsHeaders });
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const { botId, bot_id, sessionId, session_id, email, name, user_query } = body;

    const resolvedBotId = botId || bot_id;
    const resolvedSessionId = sessionId || session_id;

    if (!resolvedBotId) {
      return NextResponse.json({ error: 'Missing bot_id' }, { status: 400, headers: corsHeaders });
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });

    // Attempt to insert into public.leads table
    const { data, error } = await supabase
      .from('leads')
      .insert({
        bot_id: resolvedBotId,
        session_id: resolvedSessionId || null,
        email: email || null,
        name: name || null,
        user_query: user_query || null,
      })
      .select();

    if (error) {
      console.error('[lead] Error inserting lead into database:', error.message);
      // Return 200 even on error to fail gracefully as per reliability & error safety guidelines
      return NextResponse.json({ success: false, error: error.message }, { status: 200, headers: corsHeaders });
    }

    // Also update chat_sessions status/priority if it exists
    try {
      if (resolvedSessionId) {
        await supabase
          .from('chat_sessions')
          .update({
            status: 'needs_human',
            priority: true,
            user_email: email || null
          })
          .eq('id', resolvedSessionId);
      }
    } catch (sessErr) {
      console.warn('[lead] Failed to update chat session status:', sessErr);
    }

    return NextResponse.json({ success: true, data }, { status: 200, headers: corsHeaders });
  } catch (err: any) {
    console.error('[lead] Unexpected exception:', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 200, headers: corsHeaders });
  }
}
