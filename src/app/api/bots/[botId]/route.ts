import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string }>;
}

// GET /api/bots/[botId] - Get single bot details
export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: bot, error } = await supabase
      .from('bots')
      .select('*')
      .eq('id', botId)
      .eq('user_id', user.id)
      .single();

    if (error || !bot) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404 });
    }

    return NextResponse.json({ bot });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching bot';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// PATCH /api/bots/[botId] - Save Factory & Design Configuration
export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    
    // Whitelist allowed updates
    const updates: Record<string, unknown> = {};
    const allowedFields = [
      'name',
      'system_prompt',
      'ai_model',
      'temperature',
      'confidence_threshold',
      'fallback_response',
      'primary_color',
      'bubble_color',
      'container_background',
      'logo_url',
      'launcher_style',
      'remove_branding'
    ];

    if (body.container_color !== undefined && body.container_background === undefined) {
      body.container_background = body.container_color;
    }
    if (body.bg_color !== undefined && body.container_background === undefined) {
      body.container_background = body.bg_color;
    }

    for (const key of allowedFields) {
      if (body[key] !== undefined) {
        updates[key] = body[key];
      }
    }

    const { data: updatedBot, error } = await supabase
      .from('bots')
      .update(updates)
      .eq('id', botId)
      .eq('user_id', user.id)
      .select('*')
      .single();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ bot: updatedBot });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error updating bot';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// DELETE /api/bots/[botId] - Delete Assistant and its vector embeddings
export async function DELETE(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Verify ownership
    const { data: bot, error: botErr } = await supabase
      .from('bots')
      .select('id')
      .eq('id', botId)
      .eq('user_id', user.id)
      .single();

    if (botErr || !bot) {
      return NextResponse.json({ error: 'Bot not found or unauthorized' }, { status: 404 });
    }

    // 1. Clean up website_data (vector embeddings)
    await supabase
      .from('website_data')
      .delete()
      .eq('bot_id', botId);

    // 2. Clean up chat messages and sessions
    await supabase
      .from('chat_messages')
      .delete()
      .eq('bot_id', botId);

    await supabase
      .from('chat_sessions')
      .delete()
      .eq('bot_id', botId);

    // 3. Delete the bot record
    const { error: deleteErr } = await supabase
      .from('bots')
      .delete()
      .eq('id', botId)
      .eq('user_id', user.id);

    if (deleteErr) {
      return NextResponse.json({ error: deleteErr.message }, { status: 500 });
    }

    return NextResponse.json({ success: true, message: 'Assistant and all vector embeddings deleted.' });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error deleting bot';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
