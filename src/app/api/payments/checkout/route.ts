import { NextResponse } from 'next/server';
import DodoPayments from 'dodopayments';
import { createClient } from '@/utils/supabase/server';
import { isValidPlanTier, getDodoProductId, isPaidPlan, PLAN_TRIAL_DAYS, type PlanTier, type BillingCycle, type PurchasablePlanTier } from '@/config/plans';

export const dynamic = 'force-dynamic';

const FALLBACK_APP_ORIGIN = 'https://app.bbot.fawzxenon.com';

// DODO_MODE is the explicit switch for rehearsals: Test Mode checkout can be
// exercised from a production build without pointing at live products.
// Without it, the environment follows NODE_ENV as before.
function dodoEnvironment(): 'live_mode' | 'test_mode' {
  const mode = process.env.DODO_MODE;
  if (mode === 'test_mode' || mode === 'live_mode') return mode;
  return process.env.NODE_ENV === 'production' ? 'live_mode' : 'test_mode';
}

function appOrigin(): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL || FALLBACK_APP_ORIGIN;
  // Never build a return_url from request data — it would be an open redirect
  // handed straight to Dodo.
  try {
    return new URL(configured).origin;
  } catch {
    return FALLBACK_APP_ORIGIN;
  }
}

export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    const { planTier, billingCycle, userEmail } = body as {
      planTier?: string;
      billingCycle?: string;
      userEmail?: string;
    };

    if (!planTier || !isValidPlanTier(planTier)) {
      return NextResponse.json({ error: 'Invalid plan tier' }, { status: 400 });
    }

    if (!isPaidPlan(planTier)) {
      return NextResponse.json({ error: 'Cannot checkout a free plan' }, { status: 400 });
    }

    const cycle: BillingCycle = billingCycle === 'annual' ? 'annual' : 'monthly';
    const tier = planTier as PlanTier;

    const productId = getDodoProductId(tier, cycle);
    if (!productId) {
      console.error(`[CHECKOUT] No Dodo product ID configured for ${tier}/${cycle}`);
      return NextResponse.json({ error: 'This plan is not available for purchase' }, { status: 503 });
    }

    const apiKey = process.env.DODO_PAYMENTS_API_KEY;
    if (!apiKey) {
      console.error('[CHECKOUT] DODO_PAYMENTS_API_KEY not configured');
      return NextResponse.json({ error: 'Payments are not configured. Please contact support.' }, { status: 503 });
    }

    const dodo = new DodoPayments({
      bearerToken: apiKey,
      environment: dodoEnvironment(),
    });

    const response = await dodo.subscriptions.create({
      billing: {
        city: 'City',
        country: 'US',
        state: 'State',
        street: 'Street 1',
        zipcode: '10001',
      },
      customer: {
        email: userEmail || '',
        name: userEmail ? userEmail.split('@')[0] : 'Customer',
      },
      product_id: productId,
      quantity: 1,
      // Dodo collects the card on the payment link and charges nothing until
      // the trial ends. Sent for every tier (0 = charge now) so a stale trial
      // left on the Dodo product cannot change what the customer is billed.
      trial_period_days: PLAN_TRIAL_DAYS[tier as PurchasablePlanTier] ?? 0,
      // Without this Dodo returns no payment_link (it defaults to false), which
      // is why checkout previously handed back a subscription id where a URL
      // was expected and the customer went nowhere.
      payment_link: true,
      return_url: `${appOrigin()}/?billing=success`,
      metadata: {
        user_id: user.id,
        plan_tier: tier,
        billing_cycle: cycle,
      },
    });

    if (!response.payment_link) {
      console.error('[CHECKOUT] Dodo created a subscription without a payment link:', response.subscription_id);
      return NextResponse.json(
        { error: 'We could not start the checkout. Please try again or contact support.' },
        { status: 502 }
      );
    }

    return NextResponse.json({ url: response.payment_link, subscriptionId: response.subscription_id });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[CHECKOUT_ERROR]:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
