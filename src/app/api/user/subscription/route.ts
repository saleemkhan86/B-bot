import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveRequestUser } from '@/utils/billing/api-auth';
import {
  corsHeadersFor,
  storefrontOriginFromEnv,
} from '@/utils/billing/checkout-config';
import { isSubscriptionEntitled } from '@/utils/billing/entitlements';

export const dynamic = 'force-dynamic';

// The commercial site polls this route to confirm a payment landed, so it needs
// the caller's verified subscription from the same place the dashboard reads it.
function cors(req: Request) {
  return corsHeadersFor(
    req.headers.get('origin'),
    storefrontOriginFromEnv(),
    process.env.NODE_ENV !== 'production'
  );
}

export async function OPTIONS(req: Request) {
  return new NextResponse(null, { status: 204, headers: cors(req) });
}

export async function GET(req: Request) {
  const headers = cors(req);
  try {
    const user = await resolveRequestUser(req);

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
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
      return NextResponse.json(
        { error: 'Unable to load subscription. Please retry.' },
        { status: 503, headers }
      );
    }

    // 2. Get user record plan (used only before the first purchase).
    const { data: userData, error: userPlanErr } = await supabaseAdmin
      .from('users')
      .select('plan')
      .eq('id', user.id)
      .maybeSingle();

    if (userPlanErr) {
      return NextResponse.json(
        { error: 'Unable to load subscription. Please retry.' },
        { status: 503, headers }
      );
    }

    // 3. Get billing history (amounts are stored in currency minor units).
    const { data: history, error: histErr } = await supabaseAdmin
      .from('billing_history')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });

    if (histErr) {
      return NextResponse.json(
        { error: 'Unable to load billing history. Please retry.' },
        { status: 503, headers }
      );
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

    // Payment confirmed by the webhook but not yet activated for this
    // account. Shown whenever nothing is entitled, whether or not older
    // subscription rows exist — the storefront uses it to tell "activation
    // pending" apart from "payment pending". Only plan/cycle are exposed;
    // never the attempt id, token, or subscription id.
    let pendingClaim: { plan: string; cycle: string } | null = null;
    if (!entitledRow) {
      const { data: pendingAttempts } = await supabaseAdmin
        .from('checkout_attempts')
        .select('plan_tier, billing_cycle')
        .eq('customer_email', user.email?.toLowerCase() || '')
        .eq('status', 'paid')
        .not('subscription_id', 'is', null)
        .gt('expires_at', nowIso)
        .order('created_at', { ascending: false })
        .limit(1);

      if (pendingAttempts && pendingAttempts.length > 0) {
        pendingClaim = {
          plan: pendingAttempts[0].plan_tier,
          cycle: pendingAttempts[0].billing_cycle,
        };
      }
    }

    return NextResponse.json(
      {
        subscription: {
          plan,
          status,
          current_period_end: currentPeriodEnd,
        },
        ...(pendingClaim ? { pendingClaim } : {}),
        billingHistory: history || [],
      },
      { headers }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching subscription';
    return NextResponse.json({ error: msg }, { status: 500, headers });
  }
}
