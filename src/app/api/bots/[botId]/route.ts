import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveBotAccess } from '@/utils/access';
import { isPaidPlan } from '@/config/plans';
import { fetchUserPlanTier } from '@/utils/billing/entitlements';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string }>;
}

// GET /api/bots/[botId] - Get single bot details (owner or invited team member)
export async function GET(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404 });
    }

    return NextResponse.json({ bot: access.bot, access_role: access.role });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching bot';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// PATCH /api/bots/[botId] - Save Factory & Design Configuration (owner only)
export async function PATCH(req: NextRequest, { params }: RouteParams) {
  try {
    const { botId } = await params;
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found' }, { status: 404 });
    }
    if (access.role !== 'owner') {
      return NextResponse.json({ error: 'Only the workspace owner can change bot configuration.' }, { status: 403 });
    }

    const planTier = await fetchUserPlanTier(supabase, user.id, 'free');
    if (!isPaidPlan(planTier)) {
      return NextResponse.json(
        { error: 'A paid subscription is required to modify bot configuration.' },
        { status: 403 }
      );
    }

    const body = await req.json();
    
    // Map body attributes including system_prompt/instructions aliases
    const name = body.name;
    const system_prompt = body.system_prompt !== undefined ? body.system_prompt : body.instructions;
    const fallback_response = body.fallback_response;
    const temperature = body.temperature !== undefined ? parseFloat(body.temperature) : undefined;
    const confidence_threshold = body.confidence_threshold !== undefined ? parseFloat(body.confidence_threshold) : undefined;
    const primary_color = body.primary_color;
    const bubble_color = body.bubble_color;
    const container_background = body.container_background || body.container_color || body.bg_color;
    const logo_url = body.logo_url;
    const launcher_style = body.launcher_style;
    const remove_branding = body.remove_branding !== undefined ? Boolean(body.remove_branding) : undefined;

    const updates: Record<string, unknown> = {};
    if (name !== undefined) updates.name = name;
    if (system_prompt !== undefined) updates.system_prompt = system_prompt;
    if (fallback_response !== undefined) updates.fallback_response = fallback_response;
    if (temperature !== undefined) updates.temperature = temperature;
    if (confidence_threshold !== undefined) updates.confidence_threshold = confidence_threshold;
    if (primary_color !== undefined) updates.primary_color = primary_color;
    if (bubble_color !== undefined) updates.bubble_color = bubble_color;
    if (container_background !== undefined) updates.container_background = container_background;
    if (logo_url !== undefined) updates.logo_url = logo_url;
    if (launcher_style !== undefined) updates.launcher_style = launcher_style;
    if (remove_branding !== undefined) updates.remove_branding = remove_branding;

    const { data: updatedBot, error } = await supabaseAdmin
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

    // Verify ownership — deleting a bot is owner-only
    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found or unauthorized' }, { status: 404 });
    }
    if (access.role !== 'owner') {
      return NextResponse.json({ error: 'Only the workspace owner can delete a bot.' }, { status: 403 });
    }

    // 1. Clean up website_data (vector embeddings)
    await supabaseAdmin
      .from('website_data')
      .delete()
      .eq('bot_id', botId);

    // 2. Clean up chat messages and sessions
    await supabaseAdmin
      .from('chat_messages')
      .delete()
      .eq('bot_id', botId);

    await supabaseAdmin
      .from('chat_sessions')
      .delete()
      .eq('bot_id', botId);

    // 3. Delete the bot record
    const { error: deleteErr } = await supabaseAdmin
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
