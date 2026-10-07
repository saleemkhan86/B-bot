import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { getPlanConfig } from '@/config/plans';
import { getActiveMemberships } from '@/utils/access';

export const dynamic = 'force-dynamic';

async function getUserPlanTier(supabase: any, userId: string): Promise<string> {
  // Check subscriptions table first
  const { data: subData } = await supabase
    .from('subscriptions')
    .select('plan, status')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .maybeSingle();

  if (subData && (subData.status === 'active' || subData.status === 'trialing')) {
    return subData.plan || 'try_it';
  }

  // Fallback to users table plan
  const { data: userData } = await supabase
    .from('users')
    .select('plan')
    .eq('id', userId)
    .maybeSingle();

  return userData?.plan || 'try_it';
}

// GET /api/bots - Get all bots the logged-in user may access (own + team workspaces)
export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userError } = await supabase.auth.getUser();

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const planTier = await getUserPlanTier(supabase, user.id);

    const { data: ownBots, error: botsError } = await supabase
      .from('bots')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    if (botsError) {
      return NextResponse.json({ error: botsError.message }, { status: 500 });
    }

    const bots = (ownBots ?? []).map((b: Record<string, unknown>) => ({ ...b, access_role: 'owner' }));

    // Team workspaces this user was invited to (Agent role).
    const memberships = await getActiveMemberships(user.id);
    if (memberships.length > 0) {
      const ownerIds = [...new Set(memberships.map((m) => m.owner_id))].filter((id) => id !== user.id);
      if (ownerIds.length > 0) {
        const { data: teamBots, error: teamErr } = await supabaseAdmin
          .from('bots')
          .select('*')
          .in('user_id', ownerIds)
          .order('created_at', { ascending: false });

        if (teamErr) {
          return NextResponse.json({ error: teamErr.message }, { status: 500 });
        }
        for (const b of teamBots ?? []) {
          bots.push({ ...b, access_role: 'agent' });
        }
      }
    }

    return NextResponse.json({
      bots,
      userPlan: planTier,
      memberships: memberships.map((m) => ({
        id: m.id,
        owner_id: m.owner_id,
        role: m.role,
        status: m.status,
      })),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to fetch bots';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// POST /api/bots - Create a new bot (guarded by subscription plan limit)
export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userError } = await supabase.auth.getUser();

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { name, website_url } = await req.json();

    if (!website_url || typeof website_url !== 'string') {
      return NextResponse.json({ error: 'Website URL is required' }, { status: 400 });
    }

    const planTier = await getUserPlanTier(supabase, user.id);
    const planConfig = getPlanConfig(planTier);

    // Fetch existing bots count for user
    const { data: existingBots, error: countErr } = await supabase
      .from('bots')
      .select('id')
      .eq('user_id', user.id);

    if (countErr) {
      return NextResponse.json({ error: countErr.message }, { status: 500 });
    }

    const botCount = existingBots ? existingBots.length : 0;

    if (botCount >= planConfig.maxBots) {
      return NextResponse.json(
        { error: 'Bot limit reached for your plan.' },
        { status: 403 }
      );
    }

    const botName = name || `Bot ${botCount + 1}`;

    const { data: newBot, error: createErr } = await supabase
      .from('bots')
      .insert({
        user_id: user.id,
        name: botName,
        website_url: website_url.trim(),
        system_prompt: 'You are a helpful AI customer support assistant.',
        ai_model: 'gpt-4o-mini',
        temperature: 0.7,
        confidence_threshold: 0.5,
        fallback_response: "I'm sorry, I don't have that information.",
        primary_color: '#6366f1',
        bubble_color: '#f3f4f6',
        launcher_style: 'chat-bubble',
        remove_branding: false
      })
      .select('*')
      .single();

    if (createErr) {
      return NextResponse.json({ error: createErr.message }, { status: 500 });
    }

    return NextResponse.json({ bot: newBot });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to create bot';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
