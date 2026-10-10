export type PlanTier = 'try_it' | 'ascent' | 'starter' | 'apex';

export interface PlanLimits {
  maxBots: number;
  maxPages: number;
  maxMessages: number;
  canRemoveBranding: boolean;
  supportTier: 'standard' | 'developer' | 'priority' | 'founder_priority';
}

export const PLAN_CONFIGS: Record<PlanTier, PlanLimits> = {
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

export const VALID_PLAN_TIERS = Object.keys(PLAN_CONFIGS) as PlanTier[];

export const VALID_BILLING_CYCLES = ['monthly', 'annual'] as const;
export type BillingCycle = (typeof VALID_BILLING_CYCLES)[number];

export function isValidPlanTier(plan: string): plan is PlanTier {
  return VALID_PLAN_TIERS.includes(plan as PlanTier);
}

export function isPaidPlan(plan: string | null | undefined): boolean {
  if (!plan) return false;
  const p = plan.toLowerCase();
  return p === 'ascent' || p === 'starter' || p === 'apex';
}

/**
 * Maps plan tiers to Dodo Payments product IDs.
 * These must be set via environment variables before checkout can work.
 * Format: DODO_PRODUCT_ID_<TIER>_<CYCLE> (e.g., DODO_PRODUCT_ID_STARTER_MONTHLY)
 */
export function getDodoProductId(plan: PlanTier, cycle: BillingCycle): string | null {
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

export function getPlanConfig(plan: string | null | undefined): PlanLimits {
  const p = (plan || 'try_it').toLowerCase();
  if (p === 'apex') return PLAN_CONFIGS.apex;
  if (p === 'starter' || p === 'pro') return PLAN_CONFIGS.starter;
  if (p === 'ascent') return PLAN_CONFIGS.ascent;
  return PLAN_CONFIGS.try_it;
}
