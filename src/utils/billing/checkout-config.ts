// Checkout request/return configuration.
//
// This module MUST stay free of `@/` imports and Next-only dependencies so it
// can be type-stripped and executed directly by `node --test` (see
// tests/billing.test.mts).

import {
  isPaidPlan,
  isValidPlanTier,
  VALID_BILLING_CYCLES,
  type BillingCycle,
  type PlanTier,
} from '../../config/plans.ts';

export const FALLBACK_APP_ORIGIN = 'https://app.bbot.fawzxenon.com';
export const FALLBACK_STOREFRONT_ORIGIN = 'https://bbot.fawzxenon.com';

/** Where the purchase journey started. Decides which site gets the return URL. */
export type CheckoutClient = 'dashboard' | 'storefront';

export type CheckoutRequest =
  | {
      ok: true;
      tier: PlanTier;
      cycle: BillingCycle;
      client: CheckoutClient;
    }
  | { ok: false; status: number; error: string };

/**
 * Resolve an origin from configuration, never from request data. A return_url
 * built from the body would hand an attacker an open redirect signed by our own
 * checkout call. Http is accepted only for localhost, so a development run can
 * point at the Vite dev server; a mistyped production value falls back instead
 * of returning the buyer to some other site.
 */
export function normalizeOrigin(
  configured: string | null | undefined,
  fallback: string
): string {
  if (!configured) return fallback;
  try {
    const url = new URL(configured);
    if (url.protocol === 'https:') return url.origin;
    if (
      url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
    ) {
      return url.origin;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function appOriginFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeOrigin(env.NEXT_PUBLIC_APP_URL, FALLBACK_APP_ORIGIN);
}

export function storefrontOriginFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return normalizeOrigin(env.NEXT_PUBLIC_STOREFRONT_URL, FALLBACK_STOREFRONT_ORIGIN);
}

/**
 * Validate the checkout request body. Rejects unknown or non-string plan tiers,
 * the non-purchasable `free` tier, and any billing cycle that is not exactly
 * 'monthly' or 'annual' — a silent default here would bill the wrong product.
 */
export function parseCheckoutRequest(body: unknown): CheckoutRequest {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, status: 400, error: 'Invalid plan tier' };
  }

  const raw = body as { planTier?: unknown; billingCycle?: unknown; client?: unknown };

  const planTier = raw.planTier;
  if (typeof planTier !== 'string' || !isValidPlanTier(planTier)) {
    return { ok: false, status: 400, error: 'Invalid plan tier' };
  }
  if (!isPaidPlan(planTier)) {
    return { ok: false, status: 400, error: 'Cannot checkout a free plan' };
  }

  const billingCycle = raw.billingCycle;
  if (
    typeof billingCycle !== 'string' ||
    !(VALID_BILLING_CYCLES as readonly string[]).includes(billingCycle)
  ) {
    return { ok: false, status: 400, error: 'Invalid billing cycle' };
  }

  return {
    ok: true,
    tier: planTier as PlanTier,
    cycle: billingCycle as BillingCycle,
    // Only an exact match selects the storefront return target; anything else
    // (including forged values) falls back to the dashboard.
    client: raw.client === 'storefront' ? 'storefront' : 'dashboard',
  };
}

/**
 * The URL Dodo sends the buyer back to after a successful checkout.
 * It carries the claim token so the frontend can associate the return
 * with the specific checkout attempt; entitlement never comes from this
 * redirect — it comes from the webhook-written subscription row.
 */
export function buildReturnUrl(
  client: CheckoutClient,
  appOrigin: string,
  storefrontOrigin: string,
  planTier?: string,
  cycle?: string,
  claimToken?: string
): string {
  if (client === 'storefront') {
    const params = new URLSearchParams({ billing: 'success' });
    if (planTier) params.set('plan', planTier);
    if (cycle) params.set('cycle', cycle);
    if (claimToken) params.set('claim', claimToken);
    return `${storefrontOrigin}/?${params.toString()}`;
  }
  const params = new URLSearchParams({ billing: 'success' });
  if (claimToken) params.set('claim', claimToken);
  const qs = params.toString();
  return `${appOrigin}/${qs ? `?${qs}` : ''}`;
}

/**
 * The URL Dodo sends the buyer back to if they cancel or abandon checkout.
 * Includes the claim token so the frontend can show a pending status and
 * let the customer recheck without starting a new purchase.
 */
export function buildCancelUrl(
  client: CheckoutClient,
  appOrigin: string,
  storefrontOrigin: string,
  claimToken?: string
): string {
  if (client === 'storefront') {
    const params = new URLSearchParams({ billing: 'canceled' });
    if (claimToken) params.set('claim', claimToken);
    return `${storefrontOrigin}/?${params.toString()}`;
  }
  const params = new URLSearchParams({ billing: 'canceled' });
  if (claimToken) params.set('claim', claimToken);
  return `${appOrigin}/?${params.toString()}`;
}

/**
 * CORS for the storefront. Only the configured commercial origin is echoed; a
 * request with no Origin (same-origin dashboard, curl, Dodo) needs no headers
 * and gets none. Vary: Origin is required because the response differs per
 * caller.
 */
export function corsHeadersFor(
  requestOrigin: string | null,
  storefrontOrigin: string,
  allowLocalDev = false
): Record<string, string> {
  if (!requestOrigin) return {};
  const allowed = new Set([storefrontOrigin]);
  if (allowLocalDev) allowed.add('http://localhost:5173');
  if (!allowed.has(requestOrigin)) return {};

  return {
    'Access-Control-Allow-Origin': requestOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

/**
 * Validate a customer-supplied email for checkout.
 *
 * In the checkout-first flow the customer is not yet authenticated, so the
 * email comes from the request body. It is used as the Dodo customer email
 * (for receipts) and later matched against the Google sign-in email during
 * the claim step. A malformed address would break both.
 */
export function parseCustomerEmail(body: unknown): { ok: true; email: string } | { ok: false; status: number; error: string } {
  if (typeof body !== 'object' || body === null) {
    return { ok: false, status: 400, error: 'Email is required' };
  }
  const email = (body as { customerEmail?: unknown }).customerEmail;
  if (typeof email !== 'string' || !email.includes('@') || email.length > 254 || email.length < 3) {
    return { ok: false, status: 400, error: 'A valid email is required' };
  }
  return { ok: true, email: email.trim().toLowerCase() };
}

/**
 * The bearer token Supabase must verify. Absent/blank when the caller sends no
 * usable Authorization header, in which case the cookie session is used.
 */
export function bearerTokenFrom(request: {
  headers: { get(name: string): string | null };
}): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  if (!token || scheme.toLowerCase() !== 'bearer') return null;
  const trimmed = token.trim();
  return trimmed || null;
}
