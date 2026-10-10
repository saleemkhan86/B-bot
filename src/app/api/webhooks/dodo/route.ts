import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import DodoPayments from 'dodopayments';
import type { Webhooks } from 'dodopayments/resources/webhooks/webhooks';
import { isValidPlanTier, getPlanTierByProductId, type PlanTier } from '@/config/plans';

export const dynamic = 'force-dynamic';

const HANDLED_EVENT_TYPES = new Set([
  'subscription.active',
  'subscription.renewed',
  'subscription.plan_changed',
  'subscription.cancelled',
  'subscription.expired',
  'subscription.on_hold',
  'payment.succeeded',
]);

function makeAdminDb() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false } }
  );
}

function resolvePlanTier(metadata: Record<string, string | number | boolean> | undefined, productId: string): PlanTier {
  const metaPlan = metadata?.plan_tier || metadata?.plan_id;
  if (typeof metaPlan === 'string' && isValidPlanTier(metaPlan)) return metaPlan;

  const byProduct = getPlanTierByProductId(productId);
  if (byProduct) return byProduct;

  return 'try_it';
}

export async function POST(req: Request) {
  const rawBody = await req.text();
  const webhookKey = process.env.DODO_PAYMENTS_WEBHOOK_KEY;

  if (!webhookKey) {
    console.error('[DODO_WEBHOOK] DODO_PAYMENTS_WEBHOOK_KEY not configured — rejecting event');
    return NextResponse.json({ error: 'Webhook verification not configured' }, { status: 401 });
  }

  let event: Webhooks.UnwrapWebhookEvent;
  try {
    const dodo = new DodoPayments({
      bearerToken: process.env.DODO_PAYMENTS_API_KEY || '',
      webhookKey,
    });

    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => {
      headers[key] = value;
    });

    event = dodo.webhooks.unwrap(rawBody, { headers });
  } catch (verifyErr) {
    console.error('[DODO_WEBHOOK] Signature verification failed:', verifyErr instanceof Error ? verifyErr.message : verifyErr);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  const eventType = event.type;
  if (!HANDLED_EVENT_TYPES.has(eventType)) {
    return NextResponse.json({ received: true, ignored: true });
  }

  const supabase = makeAdminDb();

  try {
    if (eventType === 'payment.succeeded') {
      await handlePaymentSucceeded(supabase, event as Parameters<typeof handlePaymentSucceeded>[1]);
    } else {
      await handleSubscriptionEvent(supabase, event as Parameters<typeof handleSubscriptionEvent>[1]);
    }
  } catch (dbErr) {
    console.error(`[DODO_WEBHOOK] DB error for ${eventType}:`, dbErr instanceof Error ? dbErr.message : dbErr);
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

async function handlePaymentSucceeded(
  supabase: ReturnType<typeof makeAdminDb>,
  event: { data: { metadata?: Record<string, string | number | boolean>; payment_id?: string; subscription_id?: string | null; total_amount?: number; currency?: string; receipt_url?: string | null; invoice_url?: string | null }; timestamp: string; type: string }
) {
  const { data } = event;
  const metadata = data.metadata || {};
  const userId = typeof metadata.user_id === 'string' ? metadata.user_id : null;
  const subscriptionId = data.subscription_id || null;
  const paymentId = data.payment_id || '';

  const eventId = `${event.type}:${paymentId}`;

  const { error: dupCheck } = await supabase
    .from('billing_history')
    .select('id')
    .eq('event_id', eventId)
    .limit(1)
    .maybeSingle();

  if (dupCheck) {
    console.warn('[DODO_WEBHOOK] billing_history event_id dedup check failed:', dupCheck.message);
  }

  const { data: existing } = await supabase
    .from('billing_history')
    .select('id')
    .eq('event_id', eventId)
    .limit(1)
    .maybeSingle();

  if (existing) {
    return;
  }

  const planTier = resolvePlanTier(metadata, '');

  await supabase.from('billing_history').insert({
    user_id: userId,
    subscription_id: subscriptionId,
    plan: planTier,
    amount: data.total_amount ? data.total_amount / 100 : 0,
    currency: data.currency || 'usd',
    status: 'paid',
    invoice_url: data.invoice_url || null,
    receipt_url: data.receipt_url || null,
    event_id: eventId,
  });
}

async function handleSubscriptionEvent(
  supabase: ReturnType<typeof makeAdminDb>,
  event: { data: { subscription_id: string; metadata?: Record<string, string | number | boolean>; product_id?: string; next_billing_date?: string; status?: string }; timestamp: string; type: string }
) {
  const { data } = event;
  const metadata = data.metadata || {};
  const userId = typeof metadata.user_id === 'string' ? metadata.user_id : null;
  const subscriptionId = data.subscription_id;
  const productId = data.product_id || '';
  const planTier = resolvePlanTier(metadata, productId);

  const isActiveEvent = event.type === 'subscription.active' || event.type === 'subscription.renewed' || event.type === 'subscription.plan_changed';

  if (isActiveEvent) {
    if (userId) {
      await supabase
        .from('subscriptions')
        .upsert({
          subscription_id: subscriptionId,
          user_id: userId,
          plan: planTier,
          status: 'active',
          billing_cycle: typeof metadata.billing_cycle === 'string' ? metadata.billing_cycle : 'monthly',
          current_period_end: data.next_billing_date || null,
          dodo_customer_id: typeof metadata.customer_id === 'string' ? metadata.customer_id : null,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'subscription_id' });

      await supabase
        .from('users')
        .update({ plan: planTier })
        .eq('id', userId);
    }

    const eventId = `${event.type}:${subscriptionId}:${event.timestamp}`;
    const { data: existing } = await supabase
      .from('billing_history')
      .select('id')
      .eq('event_id', eventId)
      .limit(1)
      .maybeSingle();

    if (!existing && userId) {
      await supabase.from('billing_history').insert({
        user_id: userId,
        subscription_id: subscriptionId,
        plan: planTier,
        amount: 0,
        currency: 'usd',
        status: 'paid',
        event_id: eventId,
      });
    }
  } else {
    const status = event.type === 'subscription.cancelled' ? 'cancelled'
      : event.type === 'subscription.expired' ? 'expired'
      : event.type === 'subscription.on_hold' ? 'paused'
      : 'inactive';

    await supabase
      .from('subscriptions')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('subscription_id', subscriptionId);

    if (userId && (event.type === 'subscription.cancelled' || event.type === 'subscription.expired')) {
      await supabase
        .from('users')
        .update({ plan: 'try_it' })
        .eq('id', userId);
    }
  }
}
