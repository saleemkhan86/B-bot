// Entitlement resolution for paid plans.
//
// This module MUST stay free of `@/` imports and Node-only dependencies so it
// can be type-stripped and executed directly by `node --test` (see
// tests/billing.test.mts).

export interface SubscriptionRow {
  plan?: string | null;
  status?: string | null;
  current_period_end?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Dodo retains paid access for the remainder of the billing period when a
// subscription is cancelled at the merchant's/customer request
// (`cancel_at_next_billing_date`), so we keep entitlement until
// current_period_end (the Dodo `next_billing_date` captured at last sync) for
// these statuses. `expired`/`failed`/`inactive` mean access truly ended.
const RETAIN_UNTIL_PERIOD_END = new Set(['active', 'cancelled', 'paused']);

function parseDate(value: string | null | undefined): number | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : t;
}

/**
 * Decide whether a subscription row currently grants paid entitlement.
 *
 * - active/paused/cancelled (cancel-at-period-end): entitled until
 *   current_period_end (grace of one day for clock skew), then auto-expired.
 *   An active row with no known period end is treated as entitled (renewal
 *   sync sets the date; we never assume expiry without evidence).
 * - expired / failed / inactive / unknown: never entitled.
 * - A period end already in the past on an active row is treated as lapsed;
 *   recovery/renewal events clear it by moving status back to 'active' and
 *   pushing current_period_end forward.
 */
export function isSubscriptionEntitled(
  row: SubscriptionRow,
  nowIso: string
): boolean {
  const status = (row.status || '').toLowerCase();
  if (!RETAIN_UNTIL_PERIOD_END.has(status)) return false;

  const end = parseDate(row.current_period_end);
  if (end === null) return status === 'active';

  const now = parseDate(nowIso);
  if (now === null) return false;
  return end + DAY_MS > now;
}

/**
 * Resolve a user's effective plan tier.
 *
 * Rules:
 * 1. The newest subscription row that still grants entitlement determines the
 *    paid plan (covers cancel-at-period-end retention).
 * 2. If the user has any subscription rows but none are entitled, the free
 *    tier is enforced — `users.plan` is NOT consulted. This closes the gap
 *    where a stale `users.plan = 'starter'` would keep paid limits after the
 *    subscription expired, failed, or was fully cancelled.
 * 3. `users.plan` is used only when the user has no subscription rows at all
 *    (provisioning default, pre-first-purchase state).
 *
 * Throws when either lookup fails so callers can fail closed.
 */
export function findEntitledPlan(
  rows: SubscriptionRow[],
  nowIso: string
): string | null {
  for (const row of rows) {
    if (isSubscriptionEntitled(row, nowIso)) {
      return row.plan || 'free';
    }
  }
  return null;
}

// SupabaseClient (both @supabase/ssr and @supabase/supabase-js variants).
// A structural type cannot express PostgrestQueryBuilder's generic overloads,
// so this stays loosely typed; the runtime usage is a fixed, small query set.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type QueryClient = { from(table: string): any };

export async function fetchUserPlanTier(
  db: QueryClient,
  userId: string,
  fallbackPlan: string,
  nowIso = new Date().toISOString()
): Promise<string> {
  const { data, error } = await db
    .from('subscriptions')
    .select('plan, status, current_period_end, created_at, updated_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });

  // The subscriptions table may not exist yet (e.g. production before the
  // billing migration runs). PostgREST reports PGRST205, and raw Postgres
  // reports 42P01, for a missing relation. That is a schema-not-provisioned
  // state, NOT evidence of an entitled subscriber, so we fail closed to the
  // free tier instead of trusting `users.plan`: no working checkout could have
  // set a paid `users.plan` while the subscriptions table is absent, so a paid
  // value here would only be stale or hand-edited data. Any other error still
  // propagates so callers fail closed rather than guessing.
  if (error) {
    const missingTable = error.code === 'PGRST205' || error.code === '42P01';
    if (!missingTable) throw error;
    return 'free';
  }

  const rows = data || [];
  const entitled = findEntitledPlan(rows, nowIso);
  if (entitled) return entitled;
  if (rows.length > 0) return 'free';

  const { data: user, error: userErr } = await db
    .from('users')
    .select('plan')
    .eq('id', userId)
    .maybeSingle();
  if (userErr) throw userErr;
  return user?.plan || fallbackPlan;
}
