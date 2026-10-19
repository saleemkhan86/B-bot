import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import DodoPayments from 'dodopayments';
import type { Webhooks } from 'dodopayments/resources/webhooks/webhooks';
import { resolveSubscriptionPlan } from '@/config/plans';
import { buildEventId, isUniqueViolation } from '@/utils/billing/format';
import { isSubscriptionEntitled } from '@/utils/billing/entitlements';
import { hashClaimToken } from '@/utils/billing/claim-token';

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
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('[dodo/webhook] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not configured');
  }
  return createClient(url, key, { auth: { persistSession: false } });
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
  const attemptId = typeof metadata.attempt_id === 'string' ? metadata.attempt_id : null;
  const claimToken = typeof metadata.claim_token === 'string' ? metadata.claim_token : null;

  // Checkout-first flow: no user_id yet, but we have attempt_id or claim_token.
  // billing_history needs an owner, so record the payment facts on the
  // attempt itself; claim/recover write the history row at activation.
  if (!userId && (attemptId || claimToken)) {
    const { data: attempt, error: attemptErr } = await supabase
      .from('checkout_attempts')
      .select('id')
      .eq('id', attemptId || '')
      .maybeSingle();
    if (attemptErr) throw attemptErr;
    if (!attempt && claimToken) {
      const { data: legacyAttempt, error: legacyErr } = await supabase
        .from('checkout_attempts')
        .select('id')
        .eq('claim_token_hash', hashClaimToken(claimToken))
        .maybeSingle();
      if (legacyErr) throw legacyErr;
      if (!legacyAttempt) return;
      const { error: recordErr } = await supabase
        .from('checkout_attempts')
        .update({
          payment_amount: data.total_amount ?? 0,
          payment_currency: (data.currency || 'usd').toLowerCase(),
          payment_id: data.payment_id || null,
        })
        .eq('id', legacyAttempt.id)
        .is('payment_id', null);
      if (recordErr) throw recordErr;
      return;
    }
    if (!attempt) return;
    const { error: recordErr } = await supabase
      .from('checkout_attempts')
      .update({
        payment_amount: data.total_amount ?? 0,
        payment_currency: (data.currency || 'usd').toLowerCase(),
        payment_id: data.payment_id || null,
      })
      .eq('id', attempt.id)
      .is('payment_id', null);
    if (recordErr) throw recordErr;
    return;
  }

  if (!userId) return;

  // `total_amount` is already in the currency's minor unit (cents USD, yen JPY,
  // fils KWD) — store it verbatim; display converts via Intl fraction digits.
  const eventId = buildEventId(event.type, { paymentId: data.payment_id || '' });

  const paidPlan = resolveSubscriptionPlan(metadata, '');
  if (!paidPlan) {
    // We cannot attribute this payment to a purchasable plan; recording it as
    // `free` would be wrong and there is nothing to grant.
    console.error('[DODO_WEBHOOK] payment.succeeded for unrecognised plan, skipping', data.subscription_id || '');
    return;
  }

  const { error: insertError } = await supabase.from('billing_history').insert({
    user_id: userId,
    subscription_id: data.subscription_id || null,
    plan: paidPlan,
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
  const attemptId = typeof metadata.attempt_id === 'string' ? metadata.attempt_id : null;
  const claimToken = typeof metadata.claim_token === 'string' ? metadata.claim_token : null;
  const subscriptionId = data.subscription_id;
  const productId = data.product_id || '';
  const planTier = resolveSubscriptionPlan(metadata, productId);
  const nowIso = new Date().toISOString();

  // Checkout-first flow: no user_id yet, but we have attempt_id or claim_token.
  // Link the subscription_id to the checkout_attempt; the claim route will create the subscriptions row.
  if (!userId && (attemptId || claimToken)) {
    let attempt: { id: string; status: string; subscription_id: string | null } | null = null;
    if (attemptId) {
      const { data: found, error: attemptErr } = await supabase
        .from('checkout_attempts')
        .select('id, status, subscription_id')
        .eq('id', attemptId)
        .maybeSingle();
      if (attemptErr) throw attemptErr;
      attempt = found;
    }
    if (!attempt && claimToken) {
      const { data: found, error: legacyErr } = await supabase
        .from('checkout_attempts')
        .select('id, status, subscription_id')
        .eq('claim_token_hash', hashClaimToken(claimToken))
        .maybeSingle();
      if (legacyErr) throw legacyErr;
      attempt = found;
    }
    if (!attempt) return;

    if (event.type === 'subscription.active' || event.type === 'subscription.renewed' || event.type === 'subscription.plan_changed') {
      // Only link when the attempt is still pending. A 'paid' attempt already
      // has a subscription_id — overwriting it with a different one from a
      // redelivered or unrelated event would orphan the original purchase.
      if (attempt.status !== 'pending') return;

      const { error } = await supabase
        .from('checkout_attempts')
        .update({
          subscription_id: subscriptionId,
          status: 'paid',
          current_period_end: data.next_billing_date || null,
          dodo_customer_id: typeof metadata.customer_id === 'string' ? metadata.customer_id : null,
        })
        .eq('id', attempt.id)
        .eq('status', 'pending');
      if (error) throw error;
    } else if (event.type === 'subscription.cancelled' || event.type === 'subscription.expired' || event.type === 'subscription.failed') {
      const { error } = await supabase
        .from('checkout_attempts')
        .update({ status: 'expired' })
        .eq('id', attempt.id)
        .in('status', ['pending', 'paid']);
      if (error) throw error;
    }
    return;
  }

  // Entitlement must come from a plan we configured and a session we own. If
  // the event carries no user_id, or we cannot attribute it to a purchasable
  // plan, refuse: never fabricate a paid `subscriptions` row from an unknown
  // product id or absent metadata.
  if (!userId || planTier === null) {
    if (planTier === null) {
      console.error('[DODO_WEBHOOK] Unrecognised product/plan, refusing to grant entitlement', subscriptionId);
    }
    return;
  }

  const upsertRow = {
    subscription_id: subscriptionId,
    user_id: userId,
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
      //
      // However, if billing_history is missing entirely (e.g. payment facts not
      // recorded due to a migration timing issue), we cannot distinguish a paid
      // subscription from a trial. In that case, trust the subscription state
      // from Dodo: if cancel_at_next_billing_date is true and next_billing_date
      // is in the future, retain access. Only cut off immediately if we have
      // explicit evidence of a pure trial (billing_history exists but all rows
      // have amount = 0).
      const { data: historyRows, error: histErr } = await supabase
        .from('billing_history')
        .select('amount')
        .eq('subscription_id', subscriptionId)
        .eq('status', 'paid');
      if (histErr) throw histErr;

      const hasHistory = (historyRows || []).length > 0;
      const hasPaidRow = (historyRows || []).some((row) => (row.amount || 0) > 0);

      // Retain if: (has history with paid rows) OR (no history at all — trust Dodo)
      // Cut off if: has history but all rows are amount = 0 (pure trial)
      const shouldRetain = !hasHistory || hasPaidRow;

      const retainUntilEnd =
        shouldRetain &&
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
