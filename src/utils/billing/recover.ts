// Recovery decision logic — pure, no `@/` imports or Next-only dependencies so
// it can be type-stripped and executed directly by `node --test`.
//
// The recovery endpoint grants entitlement WITHOUT the claim token, so every
// decision here is deliberately fail-closed: an attempt is only offered for
// provider verification when the row itself proves a payment was linked, the
// window is open, and the email belongs to the verified caller.

/** Dodo SubscriptionStatus values that still represent the customer's paid (or
 * payment-paused) subscription. 'expired'/'failed' ended the purchase;
 * 'pending' never completed. 'cancelled' keeps the period-end grace rule from
 * the entitlement layer. */
const RECOVERABLE_STATUSES = new Set(['active', 'on_hold']);

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AttemptRow {
  id: string;
  created_at: string;
  expires_at: string;
  status: string;
  plan_tier: string;
  billing_cycle: string;
  customer_email: string;
  subscription_id: string | null;
  current_period_end: string | null;
}

/**
 * Tiers a customer can buy. Mirrors `isPaidPlan` in `src/config/plans.ts`;
 * repeated here because this module is deliberately import-free so `node
 * --test` can execute it directly. 'free' is absent on purpose — it is a
 * provisioning default, never something recovery can grant.
 */
const PURCHASABLE_PLAN_TIERS = new Set(['try_it', 'ascent', 'starter', 'apex']);

/**
 * Which purchase the caller is trying to activate.
 *
 * It is a FILTER, never a grant: entitlement always comes from the
 * `checkout_attempts` row the signed webhook wrote for the verified session
 * email, so naming a plan here can only narrow the candidate set. Asking for a
 * plan you never paid for selects no rows and ends in `plan_mismatch`.
 */
export interface RecoverIntent {
  planTier: string;
  billingCycle: 'monthly' | 'annual' | null;
}

export type ParsedIntent = RecoverIntent | null | 'invalid';

/**
 * Strict parse of the optional intent. Anything that is not a whitelisted tier
 * (or a malformed cycle) is `invalid`, which the endpoint answers with 400
 * instead of silently widening what it will match.
 */
export function parseRecoverIntent(raw: unknown): ParsedIntent {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';

  const body = raw as Record<string, unknown>;
  const planTier = body.planTier;
  if (typeof planTier !== 'string' || !PURCHASABLE_PLAN_TIERS.has(planTier)) return 'invalid';

  const cycle = body.billingCycle;
  if (cycle === undefined || cycle === null) return { planTier, billingCycle: null };
  if (cycle !== 'monthly' && cycle !== 'annual') return 'invalid';
  return { planTier, billingCycle: cycle };
}

export function isPurchasablePlanTier(plan: string | null | undefined): boolean {
  return typeof plan === 'string' && PURCHASABLE_PLAN_TIERS.has(plan);
}

function rowMatchesIntent(row: AttemptRow, intent: RecoverIntent): boolean {
  if (row.plan_tier !== intent.planTier) return false;
  if (intent.billingCycle && row.billing_cycle !== intent.billingCycle) return false;
  return true;
}

export type RecoverChoice =
  | { action: 'verify'; attempt: AttemptRow }
  | { action: 'already'; attempt: AttemptRow }
  | { action: 'none'; reason: 'no_row' | 'expired' | 'unlinked' | 'other_plan' };

/**
 * Pick the attempt to recover for a verified email. Rows come filtered by the
 * route (email + status in paid/claimed), newest first; this re-checks the
 * email in code so a route regression cannot widen the match.
 *
 * With an intent, only rows for that exact plan/cycle are candidates. A
 * recoverable row that belongs to a *different* plan is reported as
 * `other_plan` rather than ignored, so the endpoint can say "that purchase is
 * not the one you are activating" instead of reporting it as success.
 */
export function selectRecoverableAttempt(
  rows: AttemptRow[],
  email: string,
  nowIso: string,
  intent: RecoverIntent | null = null
): RecoverChoice {
  const normalized = email.trim().toLowerCase();
  let sawExpired = false;
  let sawUnlinked = false;
  let sawOtherPlan = false;

  for (const row of rows) {
    if (row.customer_email.toLowerCase() !== normalized) continue;

    if (intent && !rowMatchesIntent(row, intent)) {
      sawOtherPlan = true;
      continue;
    }

    if (row.status === 'claimed' && row.subscription_id) {
      return { action: 'already', attempt: row };
    }
    if (row.status === 'paid') {
      if (!row.subscription_id) {
        sawUnlinked = true;
        continue;
      }
      if (row.expires_at > nowIso) {
        return { action: 'verify', attempt: row };
      }
      sawExpired = true;
    }
  }

  if (sawExpired) return { action: 'none', reason: 'expired' };
  if (sawUnlinked) return { action: 'none', reason: 'unlinked' };
  if (sawOtherPlan) return { action: 'none', reason: 'other_plan' };
  return { action: 'none', reason: 'no_row' };
}

export function isRecoverableDodoStatus(
  status: string,
  nextBillingDate: string | null | undefined,
  nowMs: number
): boolean {
  const s = status.toLowerCase();
  if (RECOVERABLE_STATUSES.has(s)) return true;
  if (s === 'cancelled') {
    // Cancelled retains until the paid period end — same clock-skew grace as
    // isSubscriptionEntitled. Without a future period end there is nothing to
    // retain and nothing to recover.
    const endMs = nextBillingDate ? Date.parse(nextBillingDate) : NaN;
    return !Number.isNaN(endMs) && endMs + DAY_MS > nowMs;
  }
  return false;
}

/**
 * Live-subscription / attempt consistency: when Dodo's metadata carries the
 * plan tier our checkout attached, it must match the attempt's recorded tier
 * and cycle before recovery grants anything. Absent metadata is tolerated
 * (older events), mismatch never is.
 */
export function providerMetadataMatchesAttempt(
  metadata: Record<string, unknown> | null | undefined,
  attempt: { plan_tier: string; billing_cycle: string }
): boolean {
  const tier = metadata?.plan_tier;
  if (typeof tier === 'string' && tier !== attempt.plan_tier) return false;
  const cycle = metadata?.billing_cycle;
  if (typeof cycle === 'string' && cycle !== attempt.billing_cycle) return false;
  return true;
}

/** The `subscriptions` row recovery is supposed to have produced. */
export interface SubscriptionRow {
  user_id: string | null;
  plan: string | null;
  status: string | null;
  current_period_end: string | null;
}

export type RecoveryGateResult =
  | { ok: true }
  | { ok: false; code: 'intent_required' | 'plan_mismatch' | 'not_entitled' };

/**
 * The last gate before the endpoint is allowed to say `recovered: true`.
 *
 * Success means one specific thing: this verified user is now entitled to the
 * exact plan they asked to activate. Anything else is refused, including the
 * case that made the old code wrong — an account that owns some *other*
 * confirmed purchase, which used to be reported as a recovery of the plan the
 * customer was standing on screen for.
 */
export function recoveryGate(opts: {
  attempt: Pick<AttemptRow, 'plan_tier' | 'billing_cycle'>;
  intent: RecoverIntent | null;
  subscription: SubscriptionRow | null;
  userId: string;
  nowMs: number;
}): RecoveryGateResult {
  const { attempt, intent, subscription, userId, nowMs } = opts;

  if (!intent) {
    // Without a stated plan there is no way to know whether this claimed row is
    // the purchase the customer is standing on. Fail closed instead of
    // guessing: only the client knows what it was trying to activate.
    return { ok: false, code: 'intent_required' };
  }

  if (
    attempt.plan_tier !== intent.planTier ||
    (intent.billingCycle !== null && attempt.billing_cycle !== intent.billingCycle)
  ) {
    return { ok: false, code: 'plan_mismatch' };
  }

  if (!subscription || !isPurchasablePlanTier(subscription.plan)) {
    return { ok: false, code: 'not_entitled' };
  }
  if (subscription.user_id !== userId) return { ok: false, code: 'not_entitled' };
  if (subscription.plan !== attempt.plan_tier) return { ok: false, code: 'not_entitled' };

  const status = (subscription.status || '').toLowerCase();
  if (status === 'active') return { ok: true };
  if (status === 'paused' || status === 'cancelled') {
    const endMs = subscription.current_period_end
      ? Date.parse(subscription.current_period_end)
      : NaN;
    if (!Number.isNaN(endMs) && endMs + DAY_MS > nowMs) return { ok: true };
  }
  return { ok: false, code: 'not_entitled' };
}

export const RECOVER_ERROR_STATUS: Record<string, number> = {
  not_found: 404,
  already_claimed: 409,
  expired: 410,
  not_paid: 409,
  plan_mismatch: 409,
  intent_required: 409,
  not_entitled: 500,
  unknown: 409,
};

export const RECOVER_ERROR_MESSAGES: Record<string, string> = {
  not_found: 'No recoverable purchase was found for this account.',
  already_claimed: 'This purchase is already linked to a different account. Please contact support.',
  expired: 'The recovery window for this purchase has closed. Please contact support.',
  not_paid: 'Payment has not been confirmed yet. Please wait a moment and try again.',
  plan_mismatch:
    'The confirmed purchase on this account is for a different plan than the one you are activating.',
  intent_required: 'Please tell us which plan you are activating so we can match your purchase.',
  not_entitled:
    'We could not confirm this plan is active on your account. Please try again or contact support.',
  unknown: 'Unable to complete recovery. Please contact support.',
};
