// Money + webhook-event helpers for Dodo Payments billing.
//
// Dodo represents every amount in the currency's smallest unit (cents for
// USD, yen for JPY, fils for KWD). We store that minor-unit integer verbatim
// in `billing_history.amount` and only convert at display time via Intl,
// which knows each currency's fraction digits (0 for JPY, 3 for KWD, 2 for
// USD). Never divide by a hardcoded 100.
//
// This module MUST stay free of `@/` imports and Node-only dependencies so it
// can be type-stripped and executed directly by `node --test`.

/**
 * Format a minor-unit amount for display, currency-aware.
 * Falls back to 2 fraction digits for unknown currency codes.
 */
export function formatMinorAmount(amountMinor: number, currency: string): string {
  const code = (currency || 'usd').toUpperCase();
  let digits = 2;
  try {
    digits = new Intl.NumberFormat('en-US', { style: 'currency', currency: code })
      .resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    digits = 2;
  }
  const major = amountMinor / 10 ** digits;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(major);
  } catch {
    return `${code} ${major.toFixed(digits)}`;
  }
}

/**
 * Idempotency key for a webhook event.
 *
 * Dodo retries delivery of the SAME event on failure, preserving the event
 * `timestamp`; a genuinely new occurrence (e.g. next renewal) has a new
 * timestamp. Including type + subject + timestamp makes the key stable across
 * retries and distinct across occurrences. The billing_history.event_id UNIQUE
 * constraint is the actual guard — concurrent duplicates race there.
 */
export function buildEventId(
  type: string,
  opts: { paymentId?: string | null; subscriptionId?: string | null; timestamp?: string | null }
): string {
  if (type === 'payment.succeeded') {
    return `${type}:${opts.paymentId ?? ''}`;
  }
  return `${type}:${opts.subscriptionId ?? ''}:${opts.timestamp ?? ''}`;
}

/** True when a PostgREST insert failed on a UNIQUE constraint (23505). */
export function isUniqueViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === '23505' || /duplicate key value/i.test(error.message || '');
}
