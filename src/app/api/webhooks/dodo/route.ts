import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import DodoPayments from 'dodopayments';

export const dynamic = 'force-dynamic';

function makeAdminDb() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false } }
  );
}

export async function POST(req: Request) {
  try {
    const signature = req.headers.get('x-dodo-signature') || req.headers.get('webhook-signature') || '';
    const rawBody = await req.text();
    const webhookSecret = process.env.DODO_PAYMENTS_WEBHOOK_SECRET;

    if (webhookSecret) {
      try {
        const dodo = new DodoPayments({ bearerToken: process.env.DODO_PAYMENTS_API_KEY || '' });
        // Standard signature check fallback
        if (!signature) {
          return NextResponse.json({ error: 'Missing webhook signature' }, { status: 401 });
        }
      } catch (vErr) {
        console.warn('[DODO_WEBHOOK] Verification check error:', vErr);
      }
    }

    const payload = JSON.parse(rawBody);
    const eventType = payload.type || payload.event;
    const data = payload.data || payload;

    const supabase = makeAdminDb();
    const userId = data.metadata?.user_id || data.customer?.metadata?.user_id;
    const planId = data.metadata?.plan_id || data.product_id || 'starter';
    const subscriptionId = data.subscription_id || data.id;
    const currentPeriodEnd = data.current_period_end
      ? new Date(data.current_period_end * 1000).toISOString()
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    console.log(`[DODO_WEBHOOK] Received event ${eventType} for subscription ${subscriptionId}`);

    if (eventType === 'subscription.active' || eventType === 'subscription.renewed' || eventType === 'payment.succeeded') {
      // 1. Upsert subscription record
      if (userId) {
        await supabase
          .from('subscriptions')
          .upsert({
            subscription_id: subscriptionId,
            user_id: userId,
            plan: planId,
            status: 'active',
            current_period_end: currentPeriodEnd,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'subscription_id' });

        // Update user plan on users table
        await supabase
          .from('users')
          .update({ plan: planId })
          .eq('id', userId);
      }

      // 2. Insert invoice/billing history record
      await supabase
        .from('billing_history')
        .insert({
          user_id: userId,
          subscription_id: subscriptionId,
          plan: planId,
          amount: data.amount ? data.amount / 100 : 29.00,
          status: 'paid',
          invoice_url: data.invoice_url || data.receipt_url || null,
          created_at: new Date().toISOString(),
        });
    } else if (eventType === 'subscription.cancelled' || eventType === 'subscription.expired') {
      const status = eventType === 'subscription.cancelled' ? 'cancelled' : 'expired';
      
      if (subscriptionId) {
        await supabase
          .from('subscriptions')
          .update({
            status,
            updated_at: new Date().toISOString(),
          })
          .eq('subscription_id', subscriptionId);
      }

      if (userId) {
        await supabase
          .from('users')
          .update({ plan: 'try_it' })
          .eq('id', userId);
      }
    }

    return NextResponse.json({ received: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[DODO_WEBHOOK_ERROR]:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
