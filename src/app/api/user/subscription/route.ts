import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userErr } = await supabase.auth.getUser();

    if (userErr || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 1. Get active subscription
    const { data: sub } = await supabaseAdmin
      .from('subscriptions')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .maybeSingle();

    // 2. Get user record plan
    const { data: userData } = await supabaseAdmin
      .from('users')
      .select('plan')
      .eq('id', user.id)
      .maybeSingle();

    // 3. Get billing history
    const { data: history } = await supabaseAdmin
      .from('billing_history')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    const activePlan = sub?.plan || userData?.plan || 'try_it';
    const status = sub?.status || 'active';
    const currentPeriodEnd = sub?.current_period_end || null;

    return NextResponse.json({
      subscription: {
        plan: activePlan,
        status,
        current_period_end: currentPeriodEnd,
      },
      billingHistory: history || [],
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching subscription';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
