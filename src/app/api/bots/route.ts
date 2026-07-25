import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

// GET /api/bots - Get all bots owned by logged-in user + user plan info
export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userError } = await supabase.auth.getUser();

    if (userError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Ensure user record exists
    const { data: userData } = await supabase
      .from('users')
      .select('plan')
      .eq('id', user.id)
      .maybeSingle();

    const plan = userData?.plan || 'pro';

    const { data: bots, error: botsError } = await supabase
      .from('bots')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    if (botsError) {
      return NextResponse.json({ error: botsError.message }, { status: 500 });
    }

    return NextResponse.json({ bots: bots || [], userPlan: plan });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to fetch bots';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// POST /api/bots - Create a new bot (guarded by subscription plan limit: Pro allows up to 2 bots)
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

    // Ensure user record exists
    const { data: userData } = await supabase
      .from('users')
      .select('plan')
      .eq('id', user.id)
      .maybeSingle();

    const plan = userData?.plan || 'pro';

    // Fetch existing bots count for user
    const { data: existingBots, error: countErr } = await supabase
      .from('bots')
      .select('id')
      .eq('user_id', user.id);

    if (countErr) {
      return NextResponse.json({ error: countErr.message }, { status: 500 });
    }

    const botCount = existingBots ? existingBots.length : 0;
    // Guard check: Pro plan allows up to 2 bots, free plan allows 1
    const maxBotsAllowed = plan === 'pro' ? 2 : 1;

    if (botCount >= maxBotsAllowed) {
      return NextResponse.json(
        { 
          error: `Bot limit reached! Your ${plan} plan allows up to ${maxBotsAllowed} active bots. Please delete an existing bot to create a new one.` 
        }, 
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
