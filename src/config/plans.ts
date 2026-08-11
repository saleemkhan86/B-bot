export type PlanTier = 'try_it' | 'starter' | 'apex';

export interface PlanLimits {
  maxBots: number;
  maxPages: number;
  maxMessages: number;
  canRemoveBranding: boolean;
  supportTier: 'standard' | 'developer' | 'founder_priority';
}

export const PLAN_CONFIGS: Record<PlanTier, PlanLimits> = {
  try_it: {
    maxBots: 1,
    maxPages: 200,
    maxMessages: 4000,
    canRemoveBranding: false,
    supportTier: 'standard',
  },
  starter: {
    maxBots: 2,
    maxPages: 1000,
    maxMessages: 8000,
    canRemoveBranding: false,
    supportTier: 'developer',
  },
  apex: {
    maxBots: 4,
    maxPages: 10000,
    maxMessages: 15000,
    canRemoveBranding: true,
    supportTier: 'founder_priority',
  },
};

export function getPlanConfig(plan: string | null | undefined): PlanLimits {
  const p = (plan || 'try_it').toLowerCase();
  if (p === 'apex') return PLAN_CONFIGS.apex;
  if (p === 'starter' || p === 'pro') return PLAN_CONFIGS.starter;
  return PLAN_CONFIGS.try_it;
}
