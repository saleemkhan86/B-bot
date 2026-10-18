export type PlanTier = 'free' | 'try_it' | 'ascent' | 'starter' | 'apex';

export interface PlanLimits {
  maxBots: number;
  maxPages: number;
  maxMessages: number;
  canRemoveBranding: boolean;
  supportTier: 'standard' | 'developer' | 'priority' | 'founder_priority';
}

export const PLAN_CONFIGS: Record<PlanTier, PlanLimits> = {
  // Not purchasable. This is the sign-up state and the downgrade target when a
  // subscription lapses, so it must stay below every paid tier.
  free: {
    maxBots: 1,
    maxPages: 25,
    maxMessages: 100,
    canRemoveBranding: false,
    supportTier: 'standard',
  },
  try_it: {
    maxBots: 1,
    maxPages: 200,
    maxMessages: 4000,
    canRemoveBranding: false,
    supportTier: 'standard',
  },
  ascent: {
    maxBots: 2,
    maxPages: 500,
    maxMessages: 8000,
    canRemoveBranding: false,
    supportTier: 'developer',
  },
  starter: {
    maxBots: 4,
    maxPages: 1000,
    maxMessages: 12000,
    canRemoveBranding: true,
    supportTier: 'priority',
  },
  apex: {
    maxBots: 8,
    maxPages: 3000,
    maxMessages: 18000,
    canRemoveBranding: true,
    supportTier: 'founder_priority',
  },
};

/** Tiers that can be bought; mirrors isPaidPlan and excludes `free`. */
export type PurchasablePlanTier = keyof typeof PLAN_PRICING;

/**
 * Card-required Dodo trials, in days. Every purchasable tier is listed on
 * purpose: checkout always sends this value, so a trial configured (or left
 * behind) on a Dodo product cannot silently override what we advertise.
 * 0 means "charge immediately".
 */
export const PLAN_TRIAL_DAYS: Record<PurchasablePlanTier, number> = {
  try_it: 7,
  ascent: 0,
  starter: 0,
  apex: 0,
};

export const VALID_PLAN_TIERS = Object.keys(PLAN_CONFIGS) as PlanTier[];

/**
 * Lowest to highest, following the declaration order of PLAN_CONFIGS.
 * Used to block in-app downgrades: Dodo has no plan-change call here, so
 * "downgrading" would open a second subscription while the old one keeps
 * charging.
 */
export function planTierRank(plan: string | null | undefined): number {
  const index = VALID_PLAN_TIERS.indexOf((plan || 'free') as PlanTier);
  return index === -1 ? 0 : index;
}

export interface PlanPricing {
  /** USD charged each month on the monthly cycle. */
  monthly: number;
  /** USD per month when billed annually. */
  annualPerMonth: number;
  /** USD charged once for the whole annual term. */
  annualTotal: number;
}

/**
 * Prices shown in the dashboard and sent to Dodo as the product choice.
 * Dodo's product configuration is authoritative for what is actually charged;
 * these values must be kept in sync with it and with the commercial site.
 */
export const PLAN_PRICING: Record<'try_it' | 'ascent' | 'starter' | 'apex', PlanPricing> = {
  try_it: { monthly: 10, annualPerMonth: 10, annualTotal: 120 },
  ascent: { monthly: 25, annualPerMonth: 20, annualTotal: 240 },
  starter: { monthly: 50, annualPerMonth: 30, annualTotal: 360 },
  apex: { monthly: 105, annualPerMonth: 62.5, annualTotal: 750 },
};

export const VALID_BILLING_CYCLES = ['monthly', 'annual'] as const;
export type BillingCycle = (typeof VALID_BILLING_CYCLES)[number];

export function isValidPlanTier(plan: string): plan is PlanTier {
  return VALID_PLAN_TIERS.includes(plan as PlanTier);
}

export function isPaidPlan(plan: string | null | undefined): boolean {
  if (!plan) return false;
  const p = plan.toLowerCase();
  return p === 'try_it' || p === 'ascent' || p === 'starter' || p === 'apex';
}

/**
 * Maps plan tiers to Dodo Payments product IDs.
 * These must be set via environment variables before checkout can work.
 * Format: DODO_PRODUCT_ID_<TIER>_<CYCLE> (e.g., DODO_PRODUCT_ID_STARTER_MONTHLY)
 */
export function getDodoProductId(plan: PlanTier, cycle: BillingCycle): string | null {
  if (!isPaidPlan(plan)) return null;
  const envKey = `DODO_PRODUCT_ID_${plan.toUpperCase()}_${cycle.toUpperCase()}`;
  return process.env[envKey] || null;
}

export function getPlanTierByProductId(productId: string): PlanTier | null {
  for (const tier of VALID_PLAN_TIERS) {
    for (const cycle of VALID_BILLING_CYCLES) {
      if (getDodoProductId(tier, cycle) === productId) return tier;
    }
  }
  return null;
}

/**
 * Resolve which purchasable plan a Dodo webhook is entitled to grant, from the
 * checkout metadata we attached and, failing that, the product id we configured.
 *
 * Returns `null` when neither identifies a purchasable tier. Callers MUST treat
 * `null` as "do not grant" — the previous behaviour fell back to `try_it` for an
 * unrecognised product, which handed a paid subscription to any event we could
 * not attribute to a real product. Never infer entitlement from an unknown id.
 */
export function resolveSubscriptionPlan(
  metadata: Record<string, string | number | boolean> | undefined,
  productId: string
): PlanTier | null {
  // Only purchasable tiers can own a subscription, so `free` is never accepted
  // even though it is a valid PlanTier value.
  const metaPlan = metadata?.plan_tier ?? metadata?.plan_id;
  if (typeof metaPlan === 'string' && isPaidPlan(metaPlan)) return metaPlan as PlanTier;

  return getPlanTierByProductId(productId);
}

export function getPlanConfig(plan: string | null | undefined): PlanLimits {
  const p = (plan || 'free').toLowerCase();
  if (p === 'apex') return PLAN_CONFIGS.apex;
  if (p === 'starter') return PLAN_CONFIGS.starter;
  if (p === 'ascent') return PLAN_CONFIGS.ascent;
  if (p === 'try_it') return PLAN_CONFIGS.try_it;
  // Unknown and legacy values (including the pre-billing 'pro' rows) resolve to
  // the free tier. Mapping 'pro' to a paid plan handed out Starter limits to
  // every account that had never purchased anything.
  return PLAN_CONFIGS.free;
}
