import { NextResponse } from 'next/server';
import DodoPayments from 'dodopayments';
import { createClient } from '@/utils/supabase/server';
import { isValidPlanTier, getDodoProductId, isPaidPlan, type PlanTier, type BillingCycle } from '@/config/plans';

export const dynamic = 'force-dynamic';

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
      environment: process.env.NODE_ENV === 'production' ? 'live_mode' : 'test_mode',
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
      metadata: {
        user_id: user.id,
        plan_tier: tier,
        billing_cycle: cycle,
      },
    });

    return NextResponse.json({ url: response.payment_link || response.subscription_id });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[CHECKOUT_ERROR]:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
