import { NextResponse } from 'next/server';
import DodoPayments from 'dodopayments';
import { resolveRequestUser } from '@/utils/billing/api-auth';
import {
  appOriginFromEnv,
  buildReturnUrl,
  corsHeadersFor,
  parseCheckoutRequest,
  storefrontOriginFromEnv,
} from '@/utils/billing/checkout-config';
import { getDodoProductId, PLAN_TRIAL_DAYS, type PurchasablePlanTier } from '@/config/plans';

export const dynamic = 'force-dynamic';

// DODO_MODE is the explicit switch for rehearsals: Test Mode checkout can be
// exercised from a production build without pointing at live products.
// Without it, the environment follows NODE_ENV as before.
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
    // Cookie session for the dashboard, bearer token for the commercial site.
    // Either way the identity comes from Supabase, not from the request body.
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    }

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

    // The Dodo customer email must come from the verified session, never from
    // the request body: trusting it lets a signed-in user bill and send
    // receipts to an address they do not own.
    const customerEmail = user.email;
    if (!customerEmail) {
      console.error('[CHECKOUT] Authenticated user has no email on file:', user.id);
      return NextResponse.json(
        { error: 'Your account has no email address. Please contact support.' },
        { status: 409, headers }
      );
    }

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
        email: customerEmail,
        name: customerEmail.split('@')[0],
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
      // The commercial site owns the buying journey, so a purchase started
      // there returns there. Both origins come from configuration, never from
      // the request body.
      return_url: buildReturnUrl(
        client,
        appOriginFromEnv(),
        storefrontOriginFromEnv(),
        tier,
        cycle
      ),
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
        { status: 502, headers }
      );
    }

    return NextResponse.json(
      { url: response.payment_link, subscriptionId: response.subscription_id },
      { headers }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[CHECKOUT_ERROR]:', msg);
    // Upstream text (e.g. Dodo's "401 Unauthorized") stays in the logs; the
    // customer only ever sees a generic retry message.
    return NextResponse.json(
      { error: 'We could not start the checkout. Please try again or contact support.' },
      { status: 502, headers }
    );
  }
}
