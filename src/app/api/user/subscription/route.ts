import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { isSubscriptionEntitled } from '@/utils/billing/entitlements';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user }, error: userErr } = await supabase.auth.getUser();

    if (userErr || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // 1. Get subscriptions (newest first). One user may have several rows over
    // time (re-purchases create new subscription_ids); the newest ENTITLED one
    // wins. A cancelled subscription stays entitled until its paid period end.
    const { data: subs, error: subsErr } = await supabaseAdmin
      .from('subscriptions')
      .select('plan, status, current_period_end, billing_cycle, created_at, updated_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    if (subsErr) {
      return NextResponse.json({ error: 'Unable to load subscription. Please retry.' }, { status: 503 });
    }

    // 2. Get user record plan (used only before the first purchase).
    const { data: userData, error: userPlanErr } = await supabaseAdmin
      .from('users')
      .select('plan')
      .eq('id', user.id)
      .maybeSingle();

    if (userPlanErr) {
      return NextResponse.json({ error: 'Unable to load subscription. Please retry.' }, { status: 503 });
    }

    // 3. Get billing history (amounts are stored in currency minor units).
    const { data: history, error: histErr } = await supabaseAdmin
      .from('billing_history')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    if (histErr) {
      return NextResponse.json({ error: 'Unable to load billing history. Please retry.' }, { status: 503 });
    }

    const nowIso = new Date().toISOString();
    const rows = subs || [];
    const entitledRow = rows.find((r) => isSubscriptionEntitled(r, nowIso));

    let plan: string;
    let status: string;
    let currentPeriodEnd: string | null;

    if (entitledRow) {
      plan = entitledRow.plan || 'free';
      status = (entitledRow.status || 'active').toLowerCase();
      currentPeriodEnd = entitledRow.current_period_end || null;
    } else if (rows.length > 0) {
      // Subscription history exists but nothing is entitled (expired / failed /
      // cancelled past period end). Enforce free tier; do NOT trust users.plan.
      plan = 'free';
      status = (rows[0].status || 'expired').toLowerCase();
      currentPeriodEnd = null;
    } else {
      // No purchases yet — provisioning default from the users table.
      plan = userData?.plan || 'free';
      status = 'active';
      currentPeriodEnd = null;
    }

    return NextResponse.json({
      subscription: {
        plan,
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
