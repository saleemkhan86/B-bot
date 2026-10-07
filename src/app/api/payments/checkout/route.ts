import { NextResponse } from 'next/server';
import DodoPayments from 'dodopayments';
import { createClient } from '@/utils/supabase/server';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
    // Billing is owner-self-service: require auth and never trust a
    // client-supplied userId — the subscription is always for the caller.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { planId, billingCycle, userEmail } = await req.json();
    const userId = user.id;

    if (!planId) {
      return NextResponse.json({ error: 'Missing planId' }, { status: 400 });
    }

    const apiKey = process.env.DODO_PAYMENTS_API_KEY;
    
    // Fallback URL if SDK or key is absent for development
    if (!apiKey) {
      console.warn('[DODO_PAYMENTS] DODO_PAYMENTS_API_KEY not configured. Returning mock checkout session URL.');
      return NextResponse.json({ 
        url: `https://checkout.dodopayments.com/buy/${planId}?email=${encodeURIComponent(userEmail || '')}` 
      });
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
        email: userEmail || 'customer@example.com',
        name: userEmail ? userEmail.split('@')[0] : 'Customer',
      },
      product_id: planId,
      quantity: 1,
      metadata: {
        user_id: userId || '',
        plan_id: planId,
        billing_cycle: billingCycle || 'monthly',
      },
    });

    return NextResponse.json({ url: response.payment_link || response.subscription_id });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[DODO_PAYMENTS_CHECKOUT_ERROR]:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
