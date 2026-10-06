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
    maxPages: 1000,
    maxMessages: 8000,
    canRemoveBranding: false,
    supportTier: 'developer',
  },
  starter: {
    maxBots: 3,
    maxPages: 5000,
    maxMessages: 12000,
    canRemoveBranding: true,
    supportTier: 'priority',
  },
  apex: {
    maxBots: 5,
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
  if (p === 'ascent') return PLAN_CONFIGS.ascent;
  return PLAN_CONFIGS.try_it;
}
