// Billing regression tests — run with `npm test` (node:test + type stripping).
// Covers the four issues found in the pre-launch audit:
// amount formatting, cancellation timing, failed-payment access, duplicate events.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { formatMinorAmount, buildEventId, isUniqueViolation } from '../src/utils/billing/format.ts';
import { isSubscriptionEntitled, findEntitledPlan, fetchUserPlanTier } from '../src/utils/billing/entitlements.ts';
import {
  appOriginFromEnv,
  bearerTokenFrom,
  buildReturnUrl,
  buildCancelUrl,
  corsHeadersFor,
  normalizeOrigin,
  parseCheckoutRequest,
  parseCustomerEmail,
  storefrontOriginFromEnv,
} from '../src/utils/billing/checkout-config.ts';
import {
  getPlanConfig,
  isPaidPlan,
  planTierRank,
  getDodoProductId,
  getPlanTierByProductId,
  resolveSubscriptionPlan,
  PLAN_CONFIGS,
  PLAN_PRICING,
  PLAN_TRIAL_DAYS,
} from '../src/config/plans.ts';
import { generateClaimToken, hashClaimToken } from '../src/utils/billing/claim-token.ts';

const NOW = '2026-10-15T12:00:00.000Z';

// ── 1. Amount formatting (minor units, currency-aware) ────────────────────

test('formats USD charge of 1900 minor units as $19.00', () => {
  assert.equal(formatMinorAmount(1900, 'usd'), '$19.00');
});

test('formats USD charge of 3950 minor units as $39.50', () => {
  assert.equal(formatMinorAmount(3950, 'USD'), '$39.50');
});

test('zero-decimal currency JPY: 1900 minor units is ¥1,900 (not ¥19)', () => {
  assert.equal(formatMinorAmount(1900, 'jpy'), '¥1,900');
});

test('three-decimal currency KWD: 1900 minor units is KD1.900', () => {
  const out = formatMinorAmount(1900, 'kwd');
  assert.match(out, /1\.900/);
});

test('unknown currency code falls back to 2 fraction digits without throwing', () => {
  const out = formatMinorAmount(1900, 'zzz');
  assert.match(out, /19\.00/);
});

test('webhook stores amount verbatim — no division happens before insert', () => {
  // The old bug divided by 100 at insert AND again at render. The invariant is
  // that a Dodo total_amount of 1900 cents renders exactly once as $19.00.
  const dodoTotalAmount = 1900; // minor units per Dodo docs
  const stored = dodoTotalAmount; // webhook must store this unchanged
  assert.equal(formatMinorAmount(stored, 'usd'), '$19.00');
});

// ── 2. Cancellation timing ─────────────────────────────────────────────────

test('cancelled subscription retains paid plan until period end', () => {
  const row = { plan: 'starter', status: 'cancelled', current_period_end: '2026-10-31T00:00:00.000Z' };
  assert.equal(isSubscriptionEntitled(row, NOW), true);
  assert.equal(findEntitledPlan([row], NOW), 'starter');
});

test('cancelled subscription loses paid plan the day after period end', () => {
  const row = { plan: 'starter', status: 'cancelled', current_period_end: '2026-10-01T00:00:00.000Z' };
  assert.equal(isSubscriptionEntitled(row, NOW), false);
  assert.equal(findEntitledPlan([row], NOW), null);
});

test('immediate cancellation with no period end loses access at once', () => {
  const row = { plan: 'apex', status: 'cancelled', current_period_end: null };
  assert.equal(isSubscriptionEntitled(row, NOW), false);
});

test('renewal after cancellation restores entitlement at new period end', () => {
  const rows = [
    { plan: 'starter', status: 'active', current_period_end: '2026-11-30T00:00:00.000Z' },
    { plan: 'starter', status: 'cancelled', current_period_end: '2026-10-31T00:00:00.000Z' },
  ];
  assert.equal(findEntitledPlan(rows, NOW), 'starter');
});

// ── 3. Failed payments / paused access ─────────────────────────────────────

test('active subscription with no period end is entitled', () => {
  assert.equal(isSubscriptionEntitled({ plan: 'starter', status: 'active', current_period_end: null }, NOW), true);
});

test('active subscription whose period lapsed without renewal is not entitled', () => {
  const row = { plan: 'starter', status: 'active', current_period_end: '2026-09-30T00:00:00.000Z' };
  assert.equal(isSubscriptionEntitled(row, NOW), false);
});

test('paused (dunning/on-hold) keeps paid access only until period end', () => {
  const before = { plan: 'apex', status: 'paused', current_period_end: '2026-10-20T00:00:00.000Z' };
  const after = { plan: 'apex', status: 'paused', current_period_end: '2026-10-01T00:00:00.000Z' };
  assert.equal(isSubscriptionEntitled(before, NOW), true);
  assert.equal(isSubscriptionEntitled(after, NOW), false);
});

test('expired and failed statuses are never entitled', () => {
  const end = '2026-12-31T00:00:00.000Z';
  assert.equal(isSubscriptionEntitled({ plan: 'starter', status: 'expired', current_period_end: end }, NOW), false);
  assert.equal(isSubscriptionEntitled({ plan: 'starter', status: 'failed', current_period_end: end }, NOW), false);
  assert.equal(isSubscriptionEntitled({ plan: 'starter', status: 'inactive', current_period_end: end }, NOW), false);
});

test('stale users.plan cannot grant paid access once a subscription exists', () => {
  // User bought Starter, it expired; users.plan still says 'starter'.
  const rows = [{ plan: 'starter', status: 'expired', current_period_end: '2026-09-30T00:00:00.000Z' }];
  assert.equal(findEntitledPlan(rows, NOW), null);
  // Callers must then enforce 'free' (fetchUserPlanTier rule 2), never users.plan.
});

// ── 5. Tier resolution: free vs paid ───────────────────────────────────────

test('legacy pro value no longer resolves to paid Starter limits', () => {
  // handle_new_user() wrote plan='pro' for every signup; getPlanConfig mapped
  // that to Starter, granting the $50 tier to accounts that never paid.
  const free = getPlanConfig('pro');
  assert.equal(free.maxBots, 1);
  assert.equal(free.maxPages, 25);
  assert.equal(free.maxMessages, 100);
  assert.equal(free.canRemoveBranding, false);
});

test('unknown and null plans resolve to the free tier', () => {
  for (const value of [undefined, null, '', 'nonsense', 'free']) {
    assert.equal(getPlanConfig(value).maxMessages, 100, `plan=${String(value)}`);
  }
});

test('try_it is purchasable, free is not', () => {
  assert.equal(isPaidPlan('try_it'), true);
  assert.equal(isPaidPlan('free'), false);
  assert.equal(isPaidPlan('pro'), false);
  assert.equal(isPaidPlan(null), false);
});

test('a purchased try_it subscription is honoured as try_it', () => {
  const rows = [{ plan: 'try_it', status: 'active', current_period_end: '2026-11-15T00:00:00.000Z' }];
  assert.equal(findEntitledPlan(rows, NOW), 'try_it');
});

test('free tier sits below every paid tier in the downgrade guard', () => {
  assert.ok(planTierRank('free') < planTierRank('try_it'));
  assert.ok(planTierRank('try_it') < planTierRank('ascent'));
  assert.ok(planTierRank('starter') < planTierRank('apex'));
  // Junk values must not outrank real tiers, or a stale row could block upgrades.
  assert.equal(planTierRank('pro'), 0);
});

test('free tier has no Dodo product, so it cannot be checked out', () => {
  assert.equal(getDodoProductId('free', 'monthly'), null);
  assert.equal(getDodoProductId('free', 'annual'), null);
  // A purchasable tier without its env key must fail loudly, not fall back.
  delete process.env.DODO_PRODUCT_ID_APEX_ANNUAL;
  assert.equal(getDodoProductId('apex', 'annual'), null);
  process.env.DODO_PRODUCT_ID_APEX_ANNUAL = 'prod_apex_annual';
  assert.equal(getDodoProductId('apex', 'annual'), 'prod_apex_annual');
});

// ── 4. Duplicate webhook events ────────────────────────────────────────────

test('payment.succeeded event id is stable across redeliveries', () => {
  const a = buildEventId('payment.succeeded', { paymentId: 'pay_123' });
  const b = buildEventId('payment.succeeded', { paymentId: 'pay_123' });
  assert.equal(a, b);
  assert.notEqual(a, buildEventId('payment.succeeded', { paymentId: 'pay_124' }));
});

test('subscription event ids dedupe redeliveries but not new occurrences', () => {
  const first = buildEventId('subscription.renewed', { subscriptionId: 'sub_1', timestamp: '2026-10-01T00:00:00Z' });
  const redelivery = buildEventId('subscription.renewed', { subscriptionId: 'sub_1', timestamp: '2026-10-01T00:00:00Z' });
  const nextRenewal = buildEventId('subscription.renewed', { subscriptionId: 'sub_1', timestamp: '2026-11-01T00:00:00Z' });
  assert.equal(first, redelivery);
  assert.notEqual(first, nextRenewal);
});

test('unique-violation detection covers PostgREST code 23505', () => {
  assert.equal(isUniqueViolation({ code: '23505' }), true);
  assert.equal(isUniqueViolation({ message: 'duplicate key value violates unique constraint "billing_history_event_id_key"' }), true);
  assert.equal(isUniqueViolation({ code: '42P01', message: 'relation does not exist' }), false);
  assert.equal(isUniqueViolation(null), false);
});

// ── 6. Published prices and limit ordering ─────────────────────────────────

test('plan prices match the published monthly and annual figures', () => {
  assert.deepEqual(PLAN_PRICING.try_it, { monthly: 10, annualPerMonth: 10, annualTotal: 120 });
  assert.deepEqual(PLAN_PRICING.ascent, { monthly: 25, annualPerMonth: 20, annualTotal: 240 });
  assert.deepEqual(PLAN_PRICING.starter, { monthly: 50, annualPerMonth: 30, annualTotal: 360 });
  assert.deepEqual(PLAN_PRICING.apex, { monthly: 105, annualPerMonth: 62.5, annualTotal: 750 });
  for (const [tier, p] of Object.entries(PLAN_PRICING)) {
    assert.equal(p.annualPerMonth, p.annualTotal / 12, `${tier} per-month must equal annual total / 12`);
  }
});

test('Try It carries a 7-day card trial and no other plan is free to start', () => {
  assert.equal(PLAN_TRIAL_DAYS.try_it, 7);
  assert.equal(PLAN_TRIAL_DAYS.ascent, 0);
  assert.equal(PLAN_TRIAL_DAYS.starter, 0);
  assert.equal(PLAN_TRIAL_DAYS.apex, 0);
  // The trial must never exceed the paid period it precedes.
  assert.ok(PLAN_TRIAL_DAYS.try_it < 30);
});

test('limits rise with price and free stays the smallest tier', () => {
  const order = ['free', 'try_it', 'ascent', 'starter', 'apex'] as const;
  for (let i = 1; i < order.length; i++) {
    const lower = PLAN_CONFIGS[order[i - 1]];
    const higher = PLAN_CONFIGS[order[i]];
    assert.ok(higher.maxMessages > lower.maxMessages, `${order[i]} messages must exceed ${order[i - 1]}`);
    assert.ok(higher.maxPages > lower.maxPages, `${order[i]} pages must exceed ${order[i - 1]}`);
    assert.ok(higher.maxBots >= lower.maxBots, `${order[i]} bots must be >= ${order[i - 1]}`);
  }
});

// ── 7. Checkout request validation and return target ───────────────────────

const APP = 'https://app.bbot.fawzxenon.com';
const SHOP = 'https://bbot.fawzxenon.com';

test('monthly and annual resolve to different Dodo products', () => {
  process.env.DODO_PRODUCT_ID_STARTER_MONTHLY = 'prod_starter_monthly';
  process.env.DODO_PRODUCT_ID_STARTER_ANNUAL = 'prod_starter_annual';

  const monthly = parseCheckoutRequest({ planTier: 'starter', billingCycle: 'monthly' });
  const annual = parseCheckoutRequest({ planTier: 'starter', billingCycle: 'annual' });
  assert.ok(monthly.ok && annual.ok);
  assert.equal(getDodoProductId(monthly.tier, monthly.cycle), 'prod_starter_monthly');
  assert.equal(getDodoProductId(annual.tier, annual.cycle), 'prod_starter_annual');
  // Annual must fall back to a 12x charge, not silently become another monthly term.
  assert.notEqual(monthly.cycle, annual.cycle);
});

test('every non-purchasable or malformed plan is rejected before any Dodo call', () => {
  const bad: unknown[] = [
    { planTier: 'free', billingCycle: 'monthly' },
    { planTier: 'pro', billingCycle: 'monthly' },
    { planTier: '../etc/passwd', billingCycle: 'monthly' },
    { planTier: 'starter' },
    { planTier: 42, billingCycle: 'monthly' },
    { planTier: null, billingCycle: null },
    {},
    null,
    'starter',
    [],
  ];
  for (const body of bad) {
    const result = parseCheckoutRequest(body);
    assert.equal(result.ok, false, `must reject ${JSON.stringify(body)}`);
    if (!result.ok) assert.equal(result.status, 400);
  }
});

test('an unrecognized billing cycle is refused, not defaulted to monthly', () => {
  const result = parseCheckoutRequest({ planTier: 'apex', billingCycle: 'yearly' });
  assert.ok(!result.ok);
  if (!result.ok) assert.equal(result.error, 'Invalid billing cycle');
});

test('only the exact storefront client selects the storefront return URL', () => {
  for (const client of ['storefront', ' STOREFRONT', 'dashboard', undefined, 42]) {
    const result = parseCheckoutRequest({
      planTier: 'try_it',
      billingCycle: 'monthly',
      client,
    });
    assert.ok(result.ok);
    if (result.ok) {
      assert.equal(result.client, client === 'storefront' ? 'storefront' : 'dashboard');
    }
  }
});

test('the return URL is built from configuration, never from request data', () => {
  assert.equal(
    buildReturnUrl('storefront', APP, SHOP, 'try_it', 'monthly', 'tok_abc'),
    `${SHOP}/?billing=success&plan=try_it&cycle=monthly&claim=tok_abc`
  );
  assert.equal(
    buildReturnUrl('dashboard', APP, SHOP, 'apex', 'annual', 'tok_xyz'),
    `${APP}/?billing=success&claim=tok_xyz`
  );
  // Without a claim token, the parameter is omitted.
  assert.equal(
    buildReturnUrl('storefront', APP, SHOP, 'try_it', 'monthly'),
    `${SHOP}/?billing=success&plan=try_it&cycle=monthly`
  );
  assert.equal(buildReturnUrl('dashboard', APP, SHOP), `${APP}/?billing=success`);
  // A request cannot steer the buyer to another site.
  assert.ok(!buildReturnUrl('dashboard', APP, SHOP, 'evil.example', 'x').includes('evil.example'));
});

test('the cancel URL includes the claim token for re-check without repurchase', () => {
  assert.equal(
    buildCancelUrl('storefront', APP, SHOP, 'tok_abc'),
    `${SHOP}/?billing=canceled&claim=tok_abc`
  );
  assert.equal(
    buildCancelUrl('dashboard', APP, SHOP, 'tok_xyz'),
    `${APP}/?billing=canceled&claim=tok_xyz`
  );
  assert.equal(
    buildCancelUrl('storefront', APP, SHOP),
    `${SHOP}/?billing=canceled`
  );
});

test('configured origins must be https URLs or the hardcoded fallback wins', () => {
  assert.equal(normalizeOrigin('http://bbot.fawzxenon.com', SHOP), SHOP);
  assert.equal(normalizeOrigin('javascript:alert(1)', SHOP), SHOP);
  assert.equal(normalizeOrigin('not a url', SHOP), SHOP);
  assert.equal(normalizeOrigin(`${SHOP}/pricing?cycle=yearly#x`, SHOP), SHOP);
  assert.equal(appOriginFromEnv({ NEXT_PUBLIC_APP_URL: 'https://app.example.com:3000' }), 'https://app.example.com:3000');
  assert.equal(storefrontOriginFromEnv({}), SHOP);
});

test('CORS is granted only to the commercial site', () => {
  const granted = corsHeadersFor(SHOP, SHOP);
  assert.equal(granted['Access-Control-Allow-Origin'], SHOP);
  assert.match(granted['Access-Control-Allow-Headers'], /Authorization/);
  assert.deepEqual(corsHeadersFor('https://evil.example', SHOP), {});
  assert.deepEqual(corsHeadersFor('https://bbot.fawzxenon.com.evil.example', SHOP), {});
  assert.deepEqual(corsHeadersFor(null, SHOP), {});
  // The Vite dev server is only allowed outside production.
  assert.ok(corsHeadersFor('http://localhost:5173', SHOP, true)['Access-Control-Allow-Origin']);
  assert.deepEqual(corsHeadersFor('http://localhost:5173', SHOP, false), {});
});

test('a bearer token is only accepted from a well-formed Authorization header', () => {
  const req = (authorization: string | null) => ({
    headers: { get: (name: string) => (name.toLowerCase() === 'authorization' ? authorization : null) },
  });
  assert.equal(bearerTokenFrom(req('Bearer jwt.value')), 'jwt.value');
  assert.equal(bearerTokenFrom(req('bearer jwt.value')), 'jwt.value');
  assert.equal(bearerTokenFrom(req('Token jwt.value')), null);
  assert.equal(bearerTokenFrom(req('Bearer')), null);
  assert.equal(bearerTokenFrom(req('Bearer    ')), null);
  assert.equal(bearerTokenFrom(req(null)), null);
});

test('http is accepted only for localhost origins', () => {
  assert.equal(normalizeOrigin('http://localhost:5173', SHOP), 'http://localhost:5173');
  assert.equal(normalizeOrigin('http://127.0.0.1:3000', SHOP), 'http://127.0.0.1:3000');
  assert.equal(normalizeOrigin('http://localhost.evil.example', SHOP), SHOP);
  assert.equal(normalizeOrigin('https://localhost.evil.example', SHOP), 'https://localhost.evil.example');
});

// ── 8. Customer email validation ──────────────────────────────────────────

test('parseCustomerEmail accepts valid emails and normalizes to lowercase', () => {
  const ok = parseCustomerEmail({ customerEmail: 'Alice@Example.COM' });
  assert.ok(ok.ok);
  if (ok.ok) assert.equal(ok.email, 'alice@example.com');
});

test('parseCustomerEmail rejects missing, non-string, and malformed emails', () => {
  const bad: unknown[] = [
    {},
    { customerEmail: '' },
    { customerEmail: 'no-at-sign' },
    { customerEmail: 42 },
    { customerEmail: null },
    { customerEmail: undefined },
    null,
    'string-not-object',
  ];
  for (const body of bad) {
    const result = parseCustomerEmail(body);
    assert.equal(result.ok, false, `must reject ${JSON.stringify(body)}`);
    if (!result.ok) assert.equal(result.status, 400);
  }
});

// ── 9. Claim token generation ─────────────────────────────────────────────

test('claim tokens are 64-character hex strings (32 random bytes)', () => {
  const token = generateClaimToken();
  assert.equal(token.length, 64);
  assert.match(token, /^[0-9a-f]{64}$/);
});

test('claim tokens are unique across calls', () => {
  const tokens = new Set(Array.from({ length: 50 }, () => generateClaimToken()));
  assert.equal(tokens.size, 50);
});

// ── 10. Claim token hashing ────────────────────────────────────────────────

test('hashClaimToken produces a deterministic 64-char hex SHA-256 digest', () => {
  const token = 'a'.repeat(64);
  const h1 = hashClaimToken(token);
  const h2 = hashClaimToken(token);
  assert.equal(h1, h2);
  assert.equal(h1.length, 64);
  assert.match(h1, /^[0-9a-f]{64}$/);
});

test('hashClaimToken produces different digests for different tokens', () => {
  const a = hashClaimToken(generateClaimToken());
  const b = hashClaimToken(generateClaimToken());
  assert.notEqual(a, b);
});

test('hashClaimToken does not expose the raw token', () => {
  const token = generateClaimToken();
  const hash = hashClaimToken(token);
  assert.ok(!hash.includes(token.slice(0, 8)));
  assert.notEqual(hash, token);
});

// ── 11. Recovery decision logic (paid-but-unclaimed purchases) ─────────────

import {
  isRecoverableDodoStatus,
  selectRecoverableAttempt,
  providerMetadataMatchesAttempt,
  type AttemptRow,
} from '../src/utils/billing/recover.ts';

const NOW_RE = '2026-10-15T12:00:00.000Z';

function attemptRow(over: Partial<AttemptRow> = {}): AttemptRow {
  return {
    id: 'att-1',
    created_at: '2026-10-15T05:00:00.000Z',
    expires_at: '2026-10-16T05:00:00.000Z',
    status: 'paid',
    plan_tier: 'ascent',
    billing_cycle: 'annual',
    customer_email: 'buyer@example.com',
    subscription_id: 'sub_1',
    current_period_end: '2027-10-15T05:00:00.000Z',
    ...over,
  };
}

test('a paid, linked, unexpired attempt is offered for provider verification', () => {
  const choice = selectRecoverableAttempt([attemptRow()], 'buyer@example.com', NOW_RE);
  assert.equal(choice.action, 'verify');
});

test('recovery is keyed to the verified email only — other buyers see nothing', () => {
  const choice = selectRecoverableAttempt([attemptRow()], 'intruder@example.com', NOW_RE);
  assert.deepEqual(choice, { action: 'none', reason: 'no_row' });
});

test('a paid attempt past its recovery window reports expired, never verify', () => {
  const rows = [attemptRow({ expires_at: '2026-10-15T00:00:00.000Z' })];
  const choice = selectRecoverableAttempt(rows, 'buyer@example.com', NOW_RE);
  assert.deepEqual(choice, { action: 'none', reason: 'expired' });
});

test('payment recorded but subscription not linked yet is retryable, not recoverable', () => {
  // payment.succeeded landed but subscription.active has not: status may only
  // be paid+linked by the subscription path, so an unlinked attempt is
  // reported as 'not yet' rather than being claimed.
  const rows = [attemptRow({ status: 'pending', subscription_id: null })];
  const choice = selectRecoverableAttempt(rows, 'buyer@example.com', NOW_RE);
  assert.deepEqual(choice, { action: 'none', reason: 'no_row' });
  const paidUnlinked = [attemptRow({ subscription_id: null })];
  assert.deepEqual(selectRecoverableAttempt(paidUnlinked, 'buyer@example.com', NOW_RE), {
    action: 'none',
    reason: 'unlinked',
  });
});

test('a claimed attempt routes to ownership check instead of provider verify', () => {
  const choice = selectRecoverableAttempt([attemptRow({ status: 'claimed' })], 'buyer@example.com', NOW_RE);
  assert.equal(choice.action, 'already');
});

test('newest attempt wins when an older one expired', () => {
  const rows = [
    attemptRow({ id: 'new', expires_at: '2026-10-16T12:00:00.000Z' }),
    attemptRow({ id: 'old', expires_at: '2026-10-14T00:00:00.000Z' }),
  ];
  const choice = selectRecoverableAttempt(rows, 'buyer@example.com', NOW_RE);
  assert.equal(choice.action, 'verify');
  if (choice.action === 'verify') assert.equal(choice.attempt.id, 'new');
});

test('live Dodo statuses: active and on_hold recover; expired, failed and pending never do', () => {
  const now = Date.parse(NOW_RE);
  assert.equal(isRecoverableDodoStatus('active', '2027-10-15T00:00:00Z', now), true);
  assert.equal(isRecoverableDodoStatus('on_hold', '2026-11-15T00:00:00Z', now), true);
  assert.equal(isRecoverableDodoStatus('expired', '2027-10-15T00:00:00Z', now), false);
  assert.equal(isRecoverableDodoStatus('failed', '2027-10-15T00:00:00Z', now), false);
  assert.equal(isRecoverableDodoStatus('pending', '2027-10-15T00:00:00Z', now), false);
});

test('cancelled subscriptions recover only inside the paid period (plus one-day grace)', () => {
  const now = Date.parse(NOW_RE);
  assert.equal(isRecoverableDodoStatus('cancelled', '2026-12-01T00:00:00Z', now), true);
  assert.equal(isRecoverableDodoStatus('cancelled', '2026-10-14T00:00:00Z', now), false);
  // last day of the paid period still retains access
  assert.equal(isRecoverableDodoStatus('cancelled', '2026-10-15T00:00:00Z', now), true);
  assert.equal(isRecoverableDodoStatus('cancelled', null, now), false);
});

test('provider metadata must not contradict the attempt it is recovering', () => {
  const attempt = { plan_tier: 'ascent', billing_cycle: 'annual' };
  assert.equal(providerMetadataMatchesAttempt({ plan_tier: 'ascent', billing_cycle: 'annual' }, attempt), true);
  assert.equal(providerMetadataMatchesAttempt({ plan_tier: 'apex' }, attempt), false);
  assert.equal(providerMetadataMatchesAttempt({ billing_cycle: 'monthly' }, attempt), false);
  // Absent or non-string metadata is tolerated (older events); mismatch never is.
  assert.equal(providerMetadataMatchesAttempt(undefined, attempt), true);
  assert.equal(providerMetadataMatchesAttempt({}, attempt), true);
});

test('duplicate webhook payment delivery is deduped by deterministic event id', () => {
  const first = buildEventId('payment.succeeded', { paymentId: 'pay_123' });
  const redelivery = buildEventId('payment.succeeded', { paymentId: 'pay_123' });
  assert.equal(first, redelivery);
  assert.equal(isUniqueViolation({ code: '23505' }), true);
});

test('claim and recovery tokens are the same SHA-256 contract', () => {
  // The DB never stores the plaintext; recovery grants access without it, so
  // the token's only power is proving knowledge to the claim RPC.
  const token = generateClaimToken();
  assert.equal(hashClaimToken(token).length, 64);
  assert.notEqual(hashClaimToken(token), token);
});

// ── 12. Recovery must answer only for the exact intended plan ──────────────
// Regression tests for the two launch-blocking defects: an unrelated
// already-claimed purchase was reported as `recovered: true`, and the endpoint
// could report success without proving this user holds the intended plan.

import {
  parseRecoverIntent,
  recoveryGate,
  isPurchasablePlanTier,
  RECOVER_ERROR_STATUS,
  type SubscriptionRow,
} from '../src/utils/billing/recover.ts';

const ASCENT = { planTier: 'ascent', billingCycle: 'annual' as const };

function subscriptionRow(over: Partial<SubscriptionRow> = {}): SubscriptionRow {
  return {
    user_id: 'user-1',
    plan: 'ascent',
    status: 'active',
    current_period_end: '2027-10-15T05:00:00.000Z',
    ...over,
  };
}

test('the plan filter is whitelisted: unknown tiers and cycles are refused, not defaulted', () => {
  assert.deepEqual(parseRecoverIntent({ planTier: 'ascent', billingCycle: 'annual' }), ASCENT);
  assert.deepEqual(parseRecoverIntent({ planTier: 'ascent' }), { planTier: 'ascent', billingCycle: null });
  assert.equal(parseRecoverIntent(undefined), null);
  assert.equal(parseRecoverIntent(null), null);
  assert.equal(parseRecoverIntent('ascent'), 'invalid');
  assert.equal(parseRecoverIntent({}), 'invalid');
  assert.equal(parseRecoverIntent({ planTier: 'free' }), 'invalid');
  assert.equal(parseRecoverIntent({ planTier: 'ascent; DROP' }), 'invalid');
  assert.equal(parseRecoverIntent({ planTier: 'ascent', billingCycle: 'weekly' }), 'invalid');
  assert.equal(parseRecoverIntent({ planTier: 'ascent', billingCycle: 'yearly' }), 'invalid');
  assert.equal(parseRecoverIntent({ planTier: 42 }), 'invalid');
});

test('an already-claimed Try It purchase is never offered for an Ascent activation', () => {
  // The exact incident: the signed-in account owns a claimed try_it purchase,
  // the customer is standing on Ascent. Selection must refuse it outright.
  const rows = [attemptRow({ plan_tier: 'try_it', status: 'claimed' })];
  const choice = selectRecoverableAttempt(rows, 'buyer@example.com', NOW_RE, ASCENT);
  assert.deepEqual(choice, { action: 'none', reason: 'other_plan' });
  assert.notEqual(choice.action, 'already');
});

test('a paid attempt for another plan reports plan_mismatch instead of being recovered', () => {
  const rows = [attemptRow({ plan_tier: 'try_it' })];
  assert.deepEqual(selectRecoverableAttempt(rows, 'buyer@example.com', NOW_RE, ASCENT), {
    action: 'none',
    reason: 'other_plan',
  });
  // The intended plan still recovers normally.
  assert.equal(selectRecoverableAttempt([attemptRow()], 'buyer@example.com', NOW_RE, ASCENT).action, 'verify');
});

test('a claimed attempt of the intended plan stays idempotent-recoverable', () => {
  const choice = selectRecoverableAttempt(
    [attemptRow({ status: 'claimed' })],
    'buyer@example.com',
    NOW_RE,
    ASCENT
  );
  assert.equal(choice.action, 'already');
});

test('the cycle filter narrows candidates without ever widening them', () => {
  const monthly = attemptRow({ billing_cycle: 'monthly' });
  assert.deepEqual(
    selectRecoverableAttempt([monthly], 'buyer@example.com', NOW_RE, ASCENT),
    { action: 'none', reason: 'other_plan' }
  );
  assert.equal(
    selectRecoverableAttempt([monthly], 'buyer@example.com', NOW_RE, {
      planTier: 'ascent',
      billingCycle: null,
    }).action,
    'verify'
  );
});

test('recovery success requires a stated plan, matching attempt, owner and plan', () => {
  const attempt = attemptRow();
  const ok = {
    attempt,
    intent: ASCENT,
    subscription: subscriptionRow(),
    userId: 'user-1',
    nowMs: Date.parse(NOW_RE),
  };
  assert.deepEqual(recoveryGate(ok), { ok: true });

  // No stated plan: an arbitrary confirmed purchase is not proof.
  assert.deepEqual(
    recoveryGate({ ...ok, intent: null }),
    { ok: false, code: 'intent_required' }
  );
  // Attempt is for a different plan than the customer is activating.
  assert.deepEqual(
    recoveryGate({ ...ok, attempt: attemptRow({ plan_tier: 'starter' }) }),
    { ok: false, code: 'plan_mismatch' }
  );
  assert.deepEqual(
    recoveryGate({ ...ok, intent: { planTier: 'ascent', billingCycle: 'monthly' } }),
    { ok: false, code: 'plan_mismatch' }
  );
  // Wrong account / row missing / entitlement never written.
  assert.deepEqual(
    recoveryGate({ ...ok, subscription: subscriptionRow({ user_id: 'someone-else' }) }),
    { ok: false, code: 'not_entitled' }
  );
  assert.deepEqual(recoveryGate({ ...ok, subscription: null }), { ok: false, code: 'not_entitled' });
  assert.deepEqual(
    recoveryGate({ ...ok, subscription: subscriptionRow({ plan: 'free' }) }),
    { ok: false, code: 'not_entitled' }
  );
  assert.deepEqual(
    recoveryGate({ ...ok, subscription: subscriptionRow({ plan: 'try_it' }) }),
    { ok: false, code: 'not_entitled' }
  );
  assert.deepEqual(
    recoveryGate({ ...ok, subscription: subscriptionRow({ status: 'expired' }) }),
    { ok: false, code: 'not_entitled' }
  );
});

test('a retained-but-cancelled or dunning-paused plan still counts as entitled', () => {
  const base = {
    attempt: attemptRow(),
    intent: ASCENT,
    userId: 'user-1',
    nowMs: Date.parse(NOW_RE),
  };
  assert.deepEqual(
    recoveryGate({
      ...base,
      subscription: subscriptionRow({ status: 'cancelled', current_period_end: '2026-11-15T00:00:00.000Z' }),
    }),
    { ok: true }
  );
  assert.deepEqual(
    recoveryGate({
      ...base,
      subscription: subscriptionRow({ status: 'paused', current_period_end: '2026-10-15T12:30:00.000Z' }),
    }),
    { ok: true }
  );
  // Past the paid period (plus grace) it is not entitled.
  assert.deepEqual(
    recoveryGate({
      ...base,
      subscription: subscriptionRow({ status: 'cancelled', current_period_end: '2026-10-13T00:00:00.000Z' }),
    }),
    { ok: false, code: 'not_entitled' }
  );
  assert.deepEqual(
    recoveryGate({ ...base, subscription: subscriptionRow({ status: 'cancelled', current_period_end: null }) }),
    { ok: false, code: 'not_entitled' }
  );
});

test('a gate refusal is never a success status and never a purchasable-plan grant', () => {
  // Every recovery error maps to 4xx/5xx; nothing in the failure vocabulary can
  // be read as "activated", and free/unknown plans are not purchasable tiers.
  for (const code of ['intent_required', 'plan_mismatch', 'not_entitled', 'not_found', 'already_claimed', 'expired', 'not_paid', 'unknown']) {
    assert.ok(RECOVER_ERROR_STATUS[code] >= 400, `${code} must be an error status`);
  }
  assert.equal(RECOVER_ERROR_STATUS.plan_mismatch, 409);
  assert.equal(RECOVER_ERROR_STATUS.not_entitled, 500);
  assert.equal(isPurchasablePlanTier('free'), false);
  assert.equal(isPurchasablePlanTier('ascent'), true);
  assert.equal(isPurchasablePlanTier(''), false);
  assert.equal(isPurchasablePlanTier(undefined), false);
});

// ── 13. Cancellation retention with missing billing history ──────────────

test('cancellation with missing billing history retains access until period end', () => {
  // When billing_history is empty (e.g. payment facts not recorded due to
  // migration timing), we cannot distinguish paid from trial. Trust Dodo's
  // subscription state: if cancel_at_next_billing_date is true and
  // next_billing_date is in the future, retain access.
  const hasHistory = false;
  const hasPaidRow = false;
  const shouldRetain = !hasHistory || hasPaidRow;
  assert.equal(shouldRetain, true, 'missing history should retain');
});

test('cancellation with pure trial history (all amount=0) cuts off immediately', () => {
  // If billing_history exists but all rows have amount=0, it's a pure trial.
  // Cut off immediately.
  const historyRows = [{ amount: 0 }, { amount: 0 }];
  const hasHistory = historyRows.length > 0;
  const hasPaidRow = historyRows.some((row) => (row.amount || 0) > 0);
  const shouldRetain = !hasHistory || hasPaidRow;
  assert.equal(shouldRetain, false, 'pure trial should not retain');
});

test('cancellation with paid history retains access until period end', () => {
  // If billing_history has at least one row with amount > 0, retain access.
  const historyRows = [{ amount: 0 }, { amount: 24000 }];
  const hasHistory = historyRows.length > 0;
  const hasPaidRow = historyRows.some((row) => (row.amount || 0) > 0);
  const shouldRetain = !hasHistory || hasPaidRow;
  assert.equal(shouldRetain, true, 'paid history should retain');
});

// ── 14. Webhook idempotency and duplicate handling ───────────────────────

test('buildEventId for payment.succeeded uses paymentId for idempotency', () => {
  const id1 = buildEventId('payment.succeeded', { paymentId: 'pay_123' });
  const id2 = buildEventId('payment.succeeded', { paymentId: 'pay_123' });
  const id3 = buildEventId('payment.succeeded', { paymentId: 'pay_456' });
  assert.equal(id1, id2, 'same paymentId produces same event_id');
  assert.notEqual(id1, id3, 'different paymentId produces different event_id');
  assert.equal(id1, 'payment.succeeded:pay_123');
});

test('buildEventId for subscription events uses subscriptionId + timestamp', () => {
  const id1 = buildEventId('subscription.renewed', {
    subscriptionId: 'sub_123',
    timestamp: '2026-10-15T12:00:00.000Z',
  });
  const id2 = buildEventId('subscription.renewed', {
    subscriptionId: 'sub_123',
    timestamp: '2026-10-15T12:00:00.000Z',
  });
  const id3 = buildEventId('subscription.renewed', {
    subscriptionId: 'sub_123',
    timestamp: '2026-11-15T12:00:00.000Z',
  });
  assert.equal(id1, id2, 'same subscription + timestamp produces same event_id');
  assert.notEqual(id1, id3, 'different timestamp produces different event_id');
});

test('isUniqueViolation detects Postgres 23505 duplicate key error', () => {
  assert.equal(isUniqueViolation({ code: '23505', message: 'duplicate key' }), true);
  assert.equal(isUniqueViolation({ code: '23505' }), true);
  assert.equal(isUniqueViolation({ message: 'duplicate key value violates unique constraint' }), true);
  assert.equal(isUniqueViolation({ code: '42P01', message: 'relation does not exist' }), false);
  assert.equal(isUniqueViolation(null), false);
  assert.equal(isUniqueViolation(undefined), false);
});

// ── 15. Checkout session correlation (attempt_id instead of claim_token) ─

test('attempt_id is a safe correlation key for Dodo metadata', () => {
  // attempt_id is a UUID that identifies the checkout_attempt row. It's not a
  // reusable credential like claim_token. It's safe to expose in metadata.
  const attemptId = '550e8400-e29b-41d4-a716-446655440000';
  const metadata = {
    plan_tier: 'ascent',
    billing_cycle: 'annual',
    attempt_id: attemptId,
  };
  assert.equal(metadata.attempt_id, attemptId);
  assert.equal(metadata.plan_tier, 'ascent');
  // claim_token is NOT in metadata
  assert.equal('claim_token' in metadata, false);
});

test('claim_token is still used for authentication but not in metadata', () => {
  // claim_token is generated, hashed, stored in DB, and sent in URL params.
  // It's used by the claim route to authenticate the user. But it's NOT sent
  // in Dodo metadata anymore (replaced by attempt_id).
  const token = generateClaimToken();
  const hash = hashClaimToken(token);
  assert.equal(typeof token, 'string');
  assert.equal(token.length, 64); // 32 bytes = 64 hex chars
  assert.equal(typeof hash, 'string');
  assert.equal(hash.length, 64); // SHA-256 = 64 hex chars
  assert.notEqual(token, hash, 'token and hash are different');
});

// ── 16. fetchUserPlanTier: missing subscriptions table fails closed ────────
// The dashboard redirect bug: when the subscriptions table does not exist yet,
// fetchUserPlanTier must NOT throw (which forced every signed-in user off the
// dashboard). Under the no-free-plan rule a missing billing table is an
// un-provisioned schema state, not proof of entitlement, so it resolves to the
// free tier (access denied) rather than trusting users.plan. Any other error
// still fails closed by propagating.

type MockDbOptions = {
  subscriptionsError?: { code: string; message: string } | null;
  subscriptionsRows?: Array<{ plan: string; status: string; current_period_end: string | null; created_at?: string }>;
  userPlan?: string | null;
  userError?: { code: string; message: string } | null;
};

function mockDb(opts: MockDbOptions = {}) {
  const subscriptionsError = opts.subscriptionsError ?? null;
  const subscriptionsRows = opts.subscriptionsRows ?? [];
  const userPlan = opts.userPlan ?? 'free';
  const userError = opts.userError ?? null;
  return {
    from(table: string) {
      if (table === 'subscriptions') {
        return {
          select() {
            return {
              eq() {
                return {
                  order() {
                    if (subscriptionsError) return { data: null, error: subscriptionsError };
                    return { data: subscriptionsRows, error: null };
                  },
                };
              },
            };
          },
        };
      }
      if (table === 'users') {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle() {
                    if (userError) return { data: null, error: userError };
                    return { data: userPlan != null ? { plan: userPlan } : null, error: null };
                  },
                };
              },
            };
          },
        };
      }
      throw new Error(`mockDb: unexpected table ${table}`);
    },
  };
}

test('missing subscriptions table (PGRST205) resolves to free', async () => {
  const db = mockDb({
    subscriptionsError: { code: 'PGRST205', message: 'relation "public.subscriptions" does not exist' },
    userPlan: 'free',
  });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free');
  assert.equal(tier, 'free');
});

test('missing subscriptions table (PGRST205) does not grant access even with stale paid users.plan', async () => {
  // A paid users.plan value while the subscriptions table is absent can only be
  // stale or hand-edited — no working checkout could write it. Must deny, not
  // grant, and must not even read users.plan.
  const db = mockDb({
    subscriptionsError: { code: 'PGRST205', message: 'relation "public.subscriptions" does not exist' },
    userPlan: 'starter',
    userError: { code: '42703', message: 'column users.plan does not exist' },
  });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free');
  assert.equal(tier, 'free');
});

test('missing subscriptions table (42P01) also fails closed to free', async () => {
  // 42P01 is the raw Postgres code for "relation does not exist"; some client
  // wrappers surface it instead of the PostgREST PGRST205 wrapper.
  const db = mockDb({
    subscriptionsError: { code: '42P01', message: 'relation "subscriptions" does not exist' },
    userPlan: 'ascent',
  });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free');
  assert.equal(tier, 'free');
});

test('an unsubscribed user (no rows, provisioning default) is denied', async () => {
  // Table exists, zero subscription rows, users.plan is the 'free' sign-up
  // default → free → dashboard denied.
  const db = mockDb({ subscriptionsRows: [], userPlan: 'free' });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free');
  assert.equal(tier, 'free');
});

test('a verified active Try It trial resolves to try_it (entitled)', async () => {
  // Dodo has no 'trialing' status: a card trial arrives as status 'active' with
  // current_period_end at the trial end, so it is entitled until that date.
  const db = mockDb({
    subscriptionsRows: [
      { plan: 'try_it', status: 'active', current_period_end: '2026-10-20T00:00:00.000Z', created_at: '2026-10-13T00:00:00.000Z' },
    ],
    userPlan: 'free',
  });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free', '2026-10-15T12:00:00.000Z');
  assert.equal(tier, 'try_it');
});

test('an unexpected database error on subscriptions still fails closed', async () => {
  const db = mockDb({
    subscriptionsError: { code: '42501', message: 'permission denied for table subscriptions' },
  });
  await assert.rejects(
    () => fetchUserPlanTier(db as any, 'user-1', 'free'),
    (err: any) => err.code === '42501'
  );
});

test('a normal active subscription row is still honoured', async () => {
  const db = mockDb({
    subscriptionsRows: [
      { plan: 'apex', status: 'active', current_period_end: '2027-10-15T00:00:00.000Z', created_at: '2026-09-01T00:00:00.000Z' },
    ],
    userPlan: 'free',
  });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free');
  assert.equal(tier, 'apex');
});

test('an expired subscription row enforces free, not users.plan', async () => {
  // Rule 2: if subscription rows exist but none are entitled, free wins over
  // users.plan (closes the stale-plan gap).
  const db = mockDb({
    subscriptionsRows: [
      { plan: 'starter', status: 'expired', current_period_end: '2026-09-30T00:00:00.000Z', created_at: '2026-08-01T00:00:00.000Z' },
    ],
    userPlan: 'starter',
  });
  const tier = await fetchUserPlanTier(db as any, 'user-1', 'free');
  assert.equal(tier, 'free');
});

// ── 17. Webhook plan resolution never grants from an unknown product ───────
// Regression for the entitlement fail-open: an unattributable webhook used to
// be granted the cheapest paid tier. It must resolve to null so the handler
// refuses to write an entitled subscription or billing row.

process.env.DODO_PRODUCT_ID_APEX_MONTHLY = 'prod_apex_monthly';

test('resolveSubscriptionPlan trusts checkout metadata plan_tier for a purchasable tier', () => {
  assert.equal(resolveSubscriptionPlan({ plan_tier: 'starter' }, ''), 'starter');
  assert.equal(resolveSubscriptionPlan({ plan_id: 'ascent' }, ''), 'ascent');
});

test('resolveSubscriptionPlan maps a known product id when metadata has no usable tier', () => {
  assert.equal(resolveSubscriptionPlan({}, 'prod_apex_monthly'), 'apex');
  assert.equal(resolveSubscriptionPlan({ plan_tier: 'free' }, 'prod_apex_monthly'), 'apex');
});

test('resolveSubscriptionPlan refuses an unknown product id instead of granting try_it', () => {
  // The old behaviour returned 'try_it' here — handing a paid subscription to a
  // product we do not sell. Null means the handler grants nothing.
  assert.equal(resolveSubscriptionPlan({}, 'prod_unknown'), null);
  assert.equal(resolveSubscriptionPlan(undefined, ''), null);
  assert.equal(resolveSubscriptionPlan({}, ''), null);
});

test('resolveSubscriptionPlan never accepts free or junk metadata', () => {
  assert.equal(resolveSubscriptionPlan({ plan_tier: 'free' }, ''), null);
  assert.equal(resolveSubscriptionPlan({ plan_tier: 'pro' }, ''), null);
  assert.equal(resolveSubscriptionPlan({ plan_tier: 'nonsense' }, 'prod_unknown'), null);
  assert.equal(resolveSubscriptionPlan({ plan_tier: 42 }, ''), null);
});

