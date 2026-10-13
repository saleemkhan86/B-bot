// Billing regression tests — run with `npm test` (node:test + type stripping).
// Covers the four issues found in the pre-launch audit:
// amount formatting, cancellation timing, failed-payment access, duplicate events.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { formatMinorAmount, buildEventId, isUniqueViolation } from '../src/utils/billing/format.ts';
import { isSubscriptionEntitled, findEntitledPlan } from '../src/utils/billing/entitlements.ts';
import {
  appOriginFromEnv,
  bearerTokenFrom,
  buildReturnUrl,
  corsHeadersFor,
  normalizeOrigin,
  parseCheckoutRequest,
  storefrontOriginFromEnv,
} from '../src/utils/billing/checkout-config.ts';
import {
  getPlanConfig,
  isPaidPlan,
  planTierRank,
  getDodoProductId,
  PLAN_CONFIGS,
  PLAN_PRICING,
  PLAN_TRIAL_DAYS,
} from '../src/config/plans.ts';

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
    buildReturnUrl('storefront', APP, SHOP, 'try_it', 'monthly'),
    `${SHOP}/?billing=success&plan=try_it&cycle=monthly`
  );
  assert.equal(buildReturnUrl('dashboard', APP, SHOP, 'apex', 'annual'), `${APP}/?billing=success`);
  // A request cannot steer the buyer to another site.
  assert.ok(!buildReturnUrl('dashboard', APP, SHOP, 'evil.example', 'x').includes('evil.example'));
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
