import { NextResponse } from 'next/server';
import DodoPayments from 'dodopayments';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { resolveRequestUser } from '@/utils/billing/api-auth';
import {
  corsHeadersFor,
  storefrontOriginFromEnv,
} from '@/utils/billing/checkout-config';
import { isPaidPlan } from '@/config/plans';
import {
  isRecoverableDodoStatus,
  parseRecoverIntent,
  providerMetadataMatchesAttempt,
  recoveryGate,
  selectRecoverableAttempt,
  RECOVER_ERROR_STATUS,
  RECOVER_ERROR_MESSAGES,
  type AttemptRow,
  type SubscriptionRow,
} from '@/utils/billing/recover';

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

/**
 * Recover a paid-but-unclaimed purchase without the claim token.
 *
 * Entitlement never comes from the caller: the plan, cycle, subscription id
 * and user id are all taken from the verified session, the `checkout_attempts`
 * row the signed webhook wrote for that email, a live subscription lookup
 * against Dodo with our own API key, and the `subscriptions` row we end up
 * reading back. The only thing the body contributes is WHICH of the caller's
 * own purchases they mean to activate — and that acts purely as a filter, so
 * naming a plan the caller did not buy matches nothing.
 *
 * Recovery is idempotent: repeating it for the same plan returns the same
 * success, once, and only when the caller is entitled to that plan.
 */
export async function POST(req: Request) {
  const headers = cors(req);
  try {
    const user = await resolveRequestUser(req);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers });
    }
    if (!user.email) {
      return NextResponse.json(
        { error: 'Your account has no email to match a purchase against.' },
        { status: 403, headers }
      );
    }

    // A stated plan is mandatory: without it we cannot tell whether a
    // confirmed purchase on this account is the one standing on screen, and
    // guessing is exactly how an unrelated subscription used to be reported as
    // a successful recovery.
    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      rawBody = undefined;
    }
    const parsedIntent = parseRecoverIntent(rawBody);
    if (parsedIntent === 'invalid') {
      return NextResponse.json(
        { error: 'A valid planTier is required to recover a purchase.' },
        { status: 400, headers }
      );
    }
    if (parsedIntent === null) {
      return NextResponse.json(
        { error: RECOVER_ERROR_MESSAGES.intent_required },
        { status: 409, headers }
      );
    }
    const intent = parsedIntent;

    const email = user.email.trim().toLowerCase();
    const now = new Date();

    // checkout_attempts is only ever written lowercase by the checkout route
    // (parseCustomerEmail), so an exact match is safe and avoids wildcard
    // matching entirely.
    const { data: rows, error: rowsErr } = await supabaseAdmin
      .from('checkout_attempts')
      .select('id, created_at, expires_at, status, plan_tier, billing_cycle, customer_email, subscription_id, current_period_end')
      .eq('customer_email', email)
      .in('status', ['paid', 'claimed'])
      .order('created_at', { ascending: false })
      .limit(10);

    if (rowsErr) {
      console.error('[RECOVER] attempt lookup failed:', rowsErr.message);
      return NextResponse.json(
        { error: 'Unable to load your purchase. Please retry.' },
        { status: 503, headers }
      );
    }

    const choice = selectRecoverableAttempt(
      (rows ?? []) as AttemptRow[],
      email,
      now.toISOString(),
      intent
    );

    if (choice.action === 'none') {
      if (choice.reason === 'expired') {
        return NextResponse.json(
          { error: RECOVER_ERROR_MESSAGES.expired },
          { status: 410, headers }
        );
      }
      if (choice.reason === 'unlinked') {
        return NextResponse.json(
          { error: RECOVER_ERROR_MESSAGES.not_paid },
          { status: 409, headers }
        );
      }
      if (choice.reason === 'other_plan') {
        console.warn('[RECOVER] confirmed purchase is for another plan than', intent.planTier);
        return NextResponse.json(
          { error: RECOVER_ERROR_MESSAGES.plan_mismatch },
          { status: RECOVER_ERROR_STATUS.plan_mismatch, headers }
        );
      }
      return NextResponse.json(
        { error: RECOVER_ERROR_MESSAGES.not_found },
        { status: 404, headers }
      );
    }

    if (choice.action === 'already') {
      // A claimed row for this email: confirm this exact user actually owns
      // the linked subscription before calling it recovered.
      const { data: owned, error: ownErr } = await supabaseAdmin
        .from('subscriptions')
        .select('user_id, plan, status, current_period_end')
        .eq('subscription_id', choice.attempt.subscription_id!)
        .maybeSingle();
      if (ownErr) {
        return NextResponse.json(
          { error: 'Unable to load your subscription. Please retry.' },
          { status: 503, headers }
        );
      }

      const gate = recoveryGate({
        attempt: choice.attempt,
        intent,
        subscription: (owned as SubscriptionRow | null) ?? null,
        userId: user.id,
        nowMs: now.getTime(),
      });
      if (!gate.ok) {
        console.warn('[RECOVER] already-claimed row refused:', gate.code, choice.attempt.id);
        return NextResponse.json(
          { error: RECOVER_ERROR_MESSAGES[gate.code] },
          { status: RECOVER_ERROR_STATUS[gate.code] || 500, headers }
        );
      }

      return NextResponse.json(
        {
          recovered: true,
          idempotent: true,
          subscription: {
            plan: choice.attempt.plan_tier,
            billing_cycle: choice.attempt.billing_cycle,
            status: owned?.status || 'active',
            current_period_end: owned?.current_period_end || choice.attempt.current_period_end,
          },
        },
        { headers }
      );
    }

    // 'verify': confirm with the provider before touching any entitlement.
    const apiKey = process.env.DODO_PAYMENTS_API_KEY;
    if (!apiKey) {
      console.error('[RECOVER] DODO_PAYMENTS_API_KEY not configured');
      return NextResponse.json(
        { error: 'Payments are not configured. Please contact support.' },
        { status: 503, headers }
      );
    }

    const attempt = choice.attempt;
    let dodoSub: Awaited<ReturnType<DodoPayments['subscriptions']['retrieve']>>;
    try {
      const dodo = new DodoPayments({ bearerToken: apiKey, environment: dodoEnvironment() });
      dodoSub = await dodo.subscriptions.retrieve(attempt.subscription_id!);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[RECOVER] Dodo subscription verification failed:', msg);
      return NextResponse.json(
        { error: 'We could not verify the purchase with the payment provider. Please retry shortly.' },
        { status: 502, headers }
      );
    }

    if (
      dodoSub.subscription_id !== attempt.subscription_id ||
      !isRecoverableDodoStatus(dodoSub.status, dodoSub.next_billing_date, now.getTime())
    ) {
      console.error('[RECOVER] provider state not recoverable for attempt', attempt.id, 'status:', dodoSub.status);
      return NextResponse.json(
        { error: 'The payment provider has not confirmed this subscription as active.' },
        { status: 409, headers }
      );
    }

    if (!providerMetadataMatchesAttempt(dodoSub.metadata as Record<string, unknown> | null, attempt)) {
      console.error('[RECOVER] metadata mismatch for attempt', attempt.id);
      return NextResponse.json(
        { error: 'Purchase details do not match our records. Please contact support.' },
        { status: 409, headers }
      );
    }

    const { data, error: rpcErr } = await supabaseAdmin.rpc('recover_checkout_attempt', {
      p_subscription_id: attempt.subscription_id!,
      p_email: email,
      p_user_id: user.id,
    });

    if (rpcErr) {
      console.error('[RECOVER] RPC error:', rpcErr.message);
      return NextResponse.json(
        { error: 'Unable to complete recovery. Please contact support.' },
        { status: 500, headers }
      );
    }

    const result = data as {
      ok: boolean;
      error?: string;
      plan?: string;
      billing_cycle?: string;
      current_period_end?: string | null;
      idempotent?: boolean;
    };

    if (!result.ok) {
      const code = result.error || 'unknown';
      const status = RECOVER_ERROR_STATUS[code] || 500;
      const message = RECOVER_ERROR_MESSAGES[code] || RECOVER_ERROR_MESSAGES.unknown;
      return NextResponse.json({ error: message }, { status, headers });
    }

    if (!isPaidPlan(result.plan || '')) {
      console.error('[RECOVER] RPC returned non-purchasable plan:', result.plan);
      return NextResponse.json({ error: 'Invalid plan configuration' }, { status: 500, headers });
    }

    // The RPC answered with a plan other than the attempt's: the write did not
    // land where we think it did. Never report success on an inconsistent
    // answer — the caller must show an error/retry state instead.
    if (result.plan !== attempt.plan_tier) {
      console.error(
        '[RECOVER] RPC plan', result.plan, 'does not match attempt plan', attempt.plan_tier
      );
      return NextResponse.json(
        { error: RECOVER_ERROR_MESSAGES.not_entitled },
        { status: 500, headers }
      );
    }

    // Read the entitlement back from the database rather than trusting the
    // write: success means this user now holds this exact plan.
    const { data: written, error: readErr } = await supabaseAdmin
      .from('subscriptions')
      .select('user_id, plan, status, current_period_end')
      .eq('subscription_id', attempt.subscription_id!)
      .maybeSingle();
    if (readErr) {
      console.error('[RECOVER] entitlement read-back failed:', readErr.message);
      return NextResponse.json(
        { error: 'Unable to confirm your plan. Please retry.' },
        { status: 503, headers }
      );
    }

    const gate = recoveryGate({
      attempt,
      intent,
      subscription: (written as SubscriptionRow | null) ?? null,
      userId: user.id,
      nowMs: now.getTime(),
    });
    if (!gate.ok) {
      console.error('[RECOVER] post-recovery gate refused:', gate.code, attempt.id);
      return NextResponse.json(
        { error: RECOVER_ERROR_MESSAGES[gate.code] },
        { status: RECOVER_ERROR_STATUS[gate.code] || 500, headers }
      );
    }

    return NextResponse.json(
      {
        recovered: true,
        idempotent: Boolean(result.idempotent),
        subscription: {
          plan: result.plan,
          billing_cycle: result.billing_cycle || attempt.billing_cycle,
          status: written?.status || 'active',
          current_period_end: written?.current_period_end || result.current_period_end || null,
        },
      },
      { headers }
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error recovering purchase';
    console.error('[RECOVER_ERROR]:', msg);
    return NextResponse.json(
      { error: 'Unable to complete recovery. Please contact support.' },
      { status: 500, headers }
    );
  }
}
