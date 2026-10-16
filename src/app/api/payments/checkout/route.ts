import { NextResponse } from 'next/server';
import DodoPayments from 'dodopayments';
import { supabaseAdmin } from '@/utils/supabase/admin';
import {
  appOriginFromEnv,
  buildReturnUrl,
  buildCancelUrl,
  corsHeadersFor,
  parseCheckoutRequest,
  parseCustomerEmail,
  storefrontOriginFromEnv,
} from '@/utils/billing/checkout-config';
import { getDodoProductId, PLAN_TRIAL_DAYS, type PurchasablePlanTier } from '@/config/plans';
import { generateClaimToken, hashClaimToken } from '@/utils/billing/claim-token';

export const dynamic = 'force-dynamic';

function dodoEnvironment(): 'live_mode' | 'test_mode' {
  const mode = process.env.DODO_MODE;
  if (mode === 'test_mode' || mode === 'live_mode') return mode;
  return process.env.NODE_ENV === 'production' ? 'live_mode' : 'test_mode';
}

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

export async function POST(req: Request) {
  const headers = cors(req);
  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: 'Invalid plan tier' }, { status: 400, headers });
    }

    const request = parseCheckoutRequest(body);
    if (!request.ok) {
      return NextResponse.json({ error: request.error }, { status: request.status, headers });
    }
    const { tier, cycle, client } = request;

    const emailResult = parseCustomerEmail(body);
    if (!emailResult.ok) {
      return NextResponse.json({ error: emailResult.error }, { status: emailResult.status, headers });
    }
    const customerEmail = emailResult.email;

    const productId = getDodoProductId(tier, cycle);
    if (!productId) {
      console.error(`[CHECKOUT] No Dodo product ID configured for ${tier}/${cycle}`);
      return NextResponse.json(
        { error: 'This plan is not available for purchase' },
        { status: 503, headers }
      );
    }

    const apiKey = process.env.DODO_PAYMENTS_API_KEY;
    if (!apiKey) {
      console.error('[CHECKOUT] DODO_PAYMENTS_API_KEY not configured');
      return NextResponse.json(
        { error: 'Payments are not configured. Please contact support.' },
        { status: 503, headers }
      );
    }

    const claimToken = generateClaimToken();
    const appOrigin = appOriginFromEnv();
    const storefrontOrigin = storefrontOriginFromEnv();

    const dodo = new DodoPayments({
      bearerToken: apiKey,
      environment: dodoEnvironment(),
    });

    const trialDays = PLAN_TRIAL_DAYS[tier as PurchasablePlanTier] ?? 0;
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

    const { data: attempt, error: insertError } = await supabaseAdmin
      .from('checkout_attempts')
      .insert({
        claim_token_hash: hashClaimToken(claimToken),
        plan_tier: tier,
        billing_cycle: cycle,
        customer_email: customerEmail,
        client,
        status: 'pending',
        expires_at: expiresAt,
      })
      .select('id')
      .single();

    if (insertError || !attempt) {
      console.error('[CHECKOUT] Failed to store checkout attempt:', insertError?.message);
      return NextResponse.json(
        { error: 'We could not start the checkout. Please try again.' },
        { status: 500, headers }
      );
    }

    const session = await dodo.checkoutSessions.create({
      product_cart: [{ product_id: productId, quantity: 1 }],
      customer: { email: customerEmail },
      return_url: buildReturnUrl(client, appOrigin, storefrontOrigin, tier, cycle, claimToken),
      cancel_url: buildCancelUrl(client, appOrigin, storefrontOrigin, claimToken),
      subscription_data: trialDays > 0 ? { trial_period_days: trialDays } : undefined,
      metadata: {
        plan_tier: tier,
        billing_cycle: cycle,
        attempt_id: attempt.id,
      },
    });

    const checkoutUrl = session.checkout_url;
    if (!checkoutUrl) {
      console.error('[CHECKOUT] Dodo created a session without a checkout URL:', session.session_id);
      return NextResponse.json(
        { error: 'We could not start the checkout. Please try again or contact support.' },
        { status: 502, headers }
      );
    }

    const { error: updateError } = await supabaseAdmin
      .from('checkout_attempts')
      .update({ checkout_session_id: session.session_id })
      .eq('id', attempt.id);

    if (updateError) {
      console.error('[CHECKOUT] Failed to link session to attempt:', updateError.message);
    }

    return NextResponse.json(
      { url: checkoutUrl, claimToken },
      { headers }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[CHECKOUT_ERROR]:', msg);
    return NextResponse.json(
      { error: 'We could not start the checkout. Please try again or contact support.' },
      { status: 502, headers }
    );
  }
}
