import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import DodoPayments from 'dodopayments';
import type { Webhooks } from 'dodopayments/resources/webhooks/webhooks';
import { isPaidPlan, getPlanTierByProductId, type PlanTier } from '@/config/plans';
import { buildEventId, isUniqueViolation } from '@/utils/billing/format';
import { isSubscriptionEntitled } from '@/utils/billing/entitlements';

export const dynamic = 'force-dynamic';

const HANDLED_EVENT_TYPES = new Set([
  'subscription.active',
  'subscription.renewed',
  'subscription.plan_changed',
  'subscription.cancelled',
  'subscription.expired',
  'subscription.failed',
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
  // Only purchasable tiers can own a subscription, so `free` is never accepted
  // even though it is a valid PlanTier value.
  if (typeof metaPlan === 'string' && isPaidPlan(metaPlan)) return metaPlan as PlanTier;

  const byProduct = getPlanTierByProductId(productId);
  if (byProduct) return byProduct;

  // Unrecognised product: grant the cheapest paid tier rather than a higher one.
  return 'try_it';
}

// A downgrade must never cut off access that another, still-paid subscription
// of the same customer owes them.
async function hasOtherEntitledSubscription(
  supabase: ReturnType<typeof makeAdminDb>,
  userId: string,
  subscriptionId: string,
  nowIso: string
): Promise<boolean> {
  const { data: siblings, error: sibErr } = await supabase
    .from('subscriptions')
    .select('plan, status, current_period_end, created_at, updated_at')
    .eq('user_id', userId)
    .neq('subscription_id', subscriptionId);
  if (sibErr) throw sibErr;
  return (siblings || []).some((row) =>
    isSubscriptionEntitled(row as { plan?: string | null; status?: string | null; current_period_end?: string | null }, nowIso)
  );
}

export async function POST(req: Request) {  const rawBody = await req.text();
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
  if (!userId) return;

  // `total_amount` is already in the currency's minor unit (cents USD, yen JPY,
  // fils KWD) — store it verbatim; display converts via Intl fraction digits.
  const eventId = buildEventId(event.type, { paymentId: data.payment_id || '' });

  const { error: insertError } = await supabase.from('billing_history').insert({
    user_id: userId,
    subscription_id: data.subscription_id || null,
    plan: resolvePlanTier(metadata, ''),
    amount: data.total_amount ?? 0,
    currency: (data.currency || 'usd').toLowerCase(),
    status: 'paid',
    invoice_url: data.invoice_url || null,
    receipt_url: data.receipt_url || null,
    event_id: eventId,
  });

  // The event_id UNIQUE constraint is the idempotency guard. A 23505 means a
  // concurrent duplicate delivery already recorded this payment — not an error.
  if (insertError && !isUniqueViolation(insertError)) {
    throw insertError;
  }
}

async function handleSubscriptionEvent(
  supabase: ReturnType<typeof makeAdminDb>,
  event: { data: { subscription_id: string; metadata?: Record<string, string | number | boolean>; product_id?: string; next_billing_date?: string; previous_billing_date?: string; cancel_at_next_billing_date?: boolean; cancelled_at?: string | null; status?: string }; timestamp: string; type: string }
) {
  const { data } = event;
  const metadata = data.metadata || {};
  const userId = typeof metadata.user_id === 'string' ? metadata.user_id : null;
  const subscriptionId = data.subscription_id;
  const productId = data.product_id || '';
  const planTier = resolvePlanTier(metadata, productId);
  const nowIso = new Date().toISOString();

  const upsertRow = {
    subscription_id: subscriptionId,
    user_id: userId || '',
    plan: planTier,
    billing_cycle: typeof metadata.billing_cycle === 'string' ? metadata.billing_cycle : 'monthly',
    current_period_end: data.next_billing_date || null,
    dodo_customer_id: typeof metadata.customer_id === 'string' ? metadata.customer_id : null,
    updated_at: nowIso,
  };

  switch (event.type) {
    case 'subscription.active':
    case 'subscription.renewed':
    case 'subscription.plan_changed': {
      if (!userId) return;
      const { error } = await supabase
        .from('subscriptions')
        .upsert({ ...upsertRow, status: 'active' }, { onConflict: 'subscription_id' });
      if (error) throw error;

      const { error: userErr } = await supabase
        .from('users')
        .update({ plan: planTier })
        .eq('id', userId);
      if (userErr) throw userErr;
      return;
    }

    case 'subscription.cancelled': {
      // Dodo semantics (verified live with a completed Test Mode purchase): a
      // customer/merchant cancellation sets cancel_at_next_billing_date and
      // next_billing_date stays the end of the current period. Access persists
      // until then, so we store status 'cancelled' and keep current_period_end —
      // the entitlement layer (isSubscriptionEntitled) keeps the paid plan until
      // that date and only then falls back to the free tier. Without a period
      // end we cannot honour retention either, so treat it as ended immediately.
      if (!userId) return;
      const periodEndMs = data.next_billing_date ? Date.parse(data.next_billing_date) : NaN;

      // Retention is owed only for time the customer was actually charged for.
      // A trial does produce a recorded payment — of amount 0 — and during a
      // trial next_billing_date is the trial end, so without the amount filter a
      // day-1 cancellation would keep the plan for the whole free week that
      // Dodo will never charge for. Owner decision 2026-10-11: cut it at once.
      const { count: paidCount, error: paidErr } = await supabase
        .from('billing_history')
        .select('id', { count: 'exact', head: true })
        .eq('subscription_id', subscriptionId)
        .eq('status', 'paid')
        .gt('amount', 0);
      if (paidErr) throw paidErr;

      const retainUntilEnd =
        (paidCount || 0) > 0 &&
        data.cancel_at_next_billing_date === true &&
        !Number.isNaN(periodEndMs) &&
        periodEndMs > Date.now();

      const endedImmediately = !retainUntilEnd;

      const { error } = await supabase
        .from('subscriptions')
        .upsert(
          {
            ...upsertRow,
            // 'cancelled' stays entitled until current_period_end (plus a day of
            // clock-skew grace in isSubscriptionEntitled), which is right for a
            // paid period and wrong for a trial that was never charged. 'expired'
            // is the schema's "access truly ended" state, so an unearned
            // cancellation lands there instead of merely clearing users.plan.
            status: endedImmediately ? 'expired' : 'cancelled',
            current_period_end: endedImmediately ? nowIso : upsertRow.current_period_end
          },
          { onConflict: 'subscription_id' }
        );
      if (error) throw error;

      if (endedImmediately) {
        const otherEntitled = await hasOtherEntitledSubscription(supabase, userId, subscriptionId, nowIso);
        if (!otherEntitled) {
          const { error: userErr } = await supabase
            .from('users')
            .update({ plan: 'free' })
            .eq('id', userId);
          if (userErr) throw userErr;
        }
      }
      return;
    }

    case 'subscription.on_hold': {
      // Dodo puts subscriptions on hold after repeated payment failures
      // (dunning). Store 'paused'; paid entitlement is retained only until the
      // existing current_period_end via isSubscriptionEntitled, so a hold does
      // not silently extend access. Recovery arrives as subscription.renewed /
      // subscription.active, which resets status to 'active'.
      if (!userId) return;
      const { error } = await supabase
        .from('subscriptions')
        .upsert({ ...upsertRow, status: 'paused' }, { onConflict: 'subscription_id' });
      if (error) throw error;
      return;
    }

    case 'subscription.expired':
    case 'subscription.failed': {
      // 'expired' = period ended after cancellation; 'failed' = never became
      // active (e.g. first payment failed). Either way entitlement is over —
      // downgrade now. Data (bots, chats) is untouched; only the plan drops.
      if (!userId) return;
      const status = event.type === 'subscription.expired' ? 'expired' : 'failed';
      const { error } = await supabase
        .from('subscriptions')
        .upsert({ ...upsertRow, status }, { onConflict: 'subscription_id' });
      if (error) throw error;

      // Downgrade only if no other subscription for this user is still entitled
      // (e.g. user holds a second, active plan).
      const stillEntitled = await hasOtherEntitledSubscription(supabase, userId, subscriptionId, nowIso);

      if (!stillEntitled) {
        const { error: userErr } = await supabase
          .from('users')
          .update({ plan: 'free' })
          .eq('id', userId);
        if (userErr) throw userErr;
      }
      return;
    }

    default:
      return;
  }
}
