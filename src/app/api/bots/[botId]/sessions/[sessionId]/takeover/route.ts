import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveBotAccess } from '@/utils/access';

export const dynamic = 'force-dynamic';

interface RouteParams {
  params: Promise<{ botId: string; sessionId: string }>;
}

/**
 * PATCH /api/bots/[botId]/sessions/[sessionId]/takeover
 * Body: { status: 'human_takeover' | 'active' | 'resolved' }
 *
 * Sets the session status to control whether the AI is paused.
 * When status === 'human_takeover', the chat route will skip AI generation.
 */
export async function PATCH(req: NextRequest, { params }: RouteParams) {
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

    // Verify bot access — owners and invited team members may manage handoffs
    const access = await resolveBotAccess(botId, user.id);
    if (!access) {
      return NextResponse.json({ error: 'Bot not found or unauthorized' }, { status: 403 });
    }

    // Parse new status
    const body = await req.json().catch(() => ({}));
    const newStatus: string = body.status ?? 'active';

    const validStatuses = ['active', 'needs_human', 'human_takeover', 'resolved'];
    if (!validStatuses.includes(newStatus)) {
      return NextResponse.json(
        { error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` },
        { status: 400 }
      );
    }

    // Update the session — bot_id is part of the filter so a session id from
    // another workspace can never be flipped.
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('chat_sessions')
      .update({ status: newStatus })
      .eq('id', sessionId)
      .eq('bot_id', botId)
      .select('id, status')
      .maybeSingle();

    if (updateErr) {
      console.error('[Takeover API] Update error:', updateErr?.message);
      return NextResponse.json(
        { error: updateErr.message ?? 'Session update failed' },
        { status: 500 }
      );
    }

    if (!updated) {
      return NextResponse.json({ error: 'Session not found for this assistant' }, { status: 404 });
    }

    return NextResponse.json({ session: updated });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
