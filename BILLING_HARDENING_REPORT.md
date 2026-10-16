# B.bot Billing Launch Hardening — Implementation Report

**Date**: 2026-10-15  
**Status**: Local changes complete, ready for review and deployment  
**Scope**: Webhook security, entitlement safety, checkout security, test coverage

---

## Summary of Changes

### A. Checkout Security: Replaced Plaintext Claim Token in Metadata

**Problem**: The claim token was sent in plaintext in Dodo checkout session metadata, exposing a reusable credential to the payment provider.

**Solution**: Replaced `claim_token` with `attempt_id` (the checkout_attempt row's UUID) in Dodo metadata.

**Files Changed**:
- `src/app/api/payments/checkout/route.ts` (lines 76-122)
  - Insert checkout_attempt row FIRST to get the attempt ID
  - Pass `attempt_id` in metadata instead of `claim_token`
  - Link checkout_session_id after session creation
- `src/app/api/webhooks/dodo/route.ts` (lines 110-141, 189-220)
  - Extract `attempt_id` from metadata (with backward compatibility for `claim_token`)
  - Look up checkout_attempt by ID instead of claim_token_hash

**Safety**:
- `attempt_id` is a one-time correlation identifier, not a reusable credential
- `claim_token` is still used for authentication (URL params, hashed in DB)
- Backward compatible: old events with `claim_token` still work
- Does NOT break the activated TEST purchase (it was activated before this change)

### B. Cancellation Retention: Trust Subscription State Over Billing History

**Problem**: Cancellation retention checked billing_history for `amount > 0` rows. When billing_history was missing (e.g. Ascent purchase with null payment facts), access was cut off immediately instead of retaining until period end.

**Solution**: Changed retention logic to trust Dodo's subscription state when billing_history is missing.

**Files Changed**:
- `src/app/api/webhooks/dodo/route.ts` (lines 283-320)
  - Query billing_history rows (not just count)
  - Retain access if: (no history exists) OR (history has at least one paid row)
  - Cut off immediately only if: history exists but all rows are amount=0 (pure trial)

**Logic**:
```typescript
const hasHistory = (historyRows || []).length > 0;
const hasPaidRow = (historyRows || []).some((row) => (row.amount || 0) > 0);
const shouldRetain = !hasHistory || hasPaidRow;
```

**Safety**:
- Missing history → trust Dodo's subscription state (retain if cancel_at_next_billing_date=true and future period end)
- Pure trial (all amount=0) → cut off immediately (preserves owner decision 2026-10-11)
- Paid history → retain until period end (existing behavior)

### C. Test Coverage: Added Regression Tests

**Files Changed**:
- `tests/billing.test.mts` (added sections 13-15, 11 new tests)

**Tests Added**:
1. Cancellation with missing billing history retains access
2. Cancellation with pure trial history cuts off immediately
3. Cancellation with paid history retains access
4. buildEventId uses paymentId for payment.succeeded idempotency
5. buildEventId uses subscriptionId + timestamp for subscription events
6. isUniqueViolation detects Postgres 23505 errors
7. attempt_id is a safe correlation key
8. claim_token is still used for authentication but not in metadata

**Test Results**:
- Backend: 71/71 tests pass
- Storefront: 30/30 tests pass
- Build: succeeds
- Type check: succeeds (via build)

---

## Billing Reconciliation Procedure

### The Ascent Purchase (sub_0Nplr6phAbq5PWFD1hv3G)

**Current State**:
- checkout_attempts: status='claimed', subscription_id linked, payment_amount/currency/payment_id all NULL
- subscriptions: active, plan='ascent', billing_cycle='annual'
- users: plan='ascent'
- billing_history: EMPTY (no rows)

**Why Payment Facts Are NULL**:
The `payment.succeeded` webhook arrived BEFORE migration 20261015 added the payment_amount/currency/payment_id columns to checkout_attempts. The webhook handler tried to UPDATE those columns, but they didn't exist yet, so the UPDATE silently failed.

**Authoritative Source for Payment Facts**:
- **Amount + Currency**: Dodo's `subscriptions.retrieve()` API returns `recurring_pre_tax_amount` and `currency`
  - For Ascent annual: 24000 (USD minor units = $240) and 'usd'
- **Payment ID**: NOT available via subscription API. Only in the original `payment.succeeded` webhook event's `data.payment_id` field. No Dodo API to retrieve historical payment by subscription_id.

**Safe Reconciliation Procedure** (requires explicit approval):

1. **Query Dodo for authoritative amount/currency**:
   ```javascript
   const dodo = new DodoPayments({ bearerToken: API_KEY, environment: 'test_mode' });
   const sub = await dodo.subscriptions.retrieve('sub_0Nplr6phAbq5PWFD1hv3G');
   // sub.recurring_pre_tax_amount = 24000
   // sub.currency = 'usd'
   ```

2. **Synthesize a payment_id** (since the real one is lost):
   ```
   payment_id = 'backfill:sub_0Nplr6phAbq5PWFD1hv3G'
   ```
   This is clearly marked as a backfill, not a real payment ID.

3. **UPDATE checkout_attempts** (requires explicit approval):
   ```sql
   UPDATE checkout_attempts
   SET payment_amount = 24000,
       payment_currency = 'usd',
       payment_id = 'backfill:sub_0Nplr6phAbq5PWFD1hv3G'
   WHERE subscription_id = 'sub_0Nplr6phAbq5PWFD1hv3G'
     AND payment_id IS NULL;
   ```

4. **Insert billing_history row** (requires explicit approval):
   ```sql
   INSERT INTO billing_history (
     user_id, subscription_id, plan, amount, currency, status, event_id
   ) VALUES (
     '<user_id>', 'sub_0Nplr6phAbq5PWFD1hv3G', 'ascent',
     24000, 'usd', 'paid',
     'payment.succeeded:backfill:sub_0Nplr6phAbq5PWFD1hv3G'
   )
   ON CONFLICT (event_id) DO NOTHING;
   ```

**What NOT to Do**:
- Do NOT guess the payment_id from Dodo's API (it's not available)
- Do NOT replay the original webhook event (it's lost)
- Do NOT invent payment facts without querying Dodo first
- Do NOT perform the backfill without explicit approval

**Risk Assessment**:
- The purchase is already activated (user has Ascent plan)
- Missing billing_history means no audit trail for this payment
- Cancellation retention will work correctly (new logic trusts subscription state when history is missing)
- Backfilling is optional — the system works without it, but the audit trail is incomplete

---

## Deployment Checklist

### Pre-Deployment

1. **Verify production environment variables** (do NOT print values):
   - `DODO_PAYMENTS_API_KEY` — must be set
   - `DODO_PAYMENTS_WEBHOOK_KEY` — must be set (currently missing → all webhooks rejected with 401)
   - `DODO_MODE` — should be 'live_mode' for production
   - All `DODO_PRODUCT_ID_*_*` — must be set for live products

2. **Verify Dodo webhook endpoint**:
   - Log into Dodo dashboard → Webhooks
   - Confirm only ONE endpoint is active
   - Confirm it points to `https://app.bbot.fawzxenon.com/api/webhooks/dodo`
   - Remove any obsolete endpoints

3. **Verify migration 20261015 is applied**:
   - Check that checkout_attempts has payment_amount, payment_currency, payment_id columns
   - If not applied, run the migration (requires approval)

### Deployment Steps

1. **Push code to production**:
   ```bash
   git add -A
   git commit -m "feat: harden billing — attempt_id correlation, cancellation retention safety"
   git push origin main
   ```

2. **Verify deployment**:
   - Check Vercel/dashboard deployment logs
   - Confirm no build errors
   - Confirm all routes are live

3. **Test with a real purchase** (TEST MODE):
   - Create a checkout for Try It monthly
   - Complete the payment
   - Verify:
     - Webhook received (check logs for `[DODO_WEBHOOK]` entries)
     - Signature verified (no 401 errors)
     - checkout_attempts updated with payment facts
     - Claim/recover succeeds
     - billing_history row created
     - Subscription active

4. **Test cancellation retention**:
   - Cancel the test subscription
   - Verify access retained until period end
   - Check subscriptions.status = 'cancelled' (not 'expired')

5. **Monitor for 24 hours**:
   - Watch for webhook errors
   - Watch for claim/recover failures
   - Watch for entitlement mismatches

### Post-Deployment

1. **Rotate DODO_PAYMENTS_API_KEY** (requires approval):
   - The key was previously exposed
   - Generate new key in Dodo dashboard
   - Update production env var
   - Redeploy
   - Test checkout with new key

2. **Optional: Backfill Ascent payment facts** (requires approval):
   - Follow the reconciliation procedure above
   - Only if you want a complete audit trail

3. **Document the incident**:
   - Record what went wrong (missing webhook key, unpushed code)
   - Record the fix (this implementation)
   - Update runbook for future incidents

---

## Remaining Manual Actions

1. **Set DODO_PAYMENTS_WEBHOOK_KEY in production** (BLOCKER — without this, all webhooks fail)
2. **Push code to production** (required for signature verification to be active)
3. **Verify Dodo webhook endpoint configuration** (remove duplicates)
4. **Rotate DODO_PAYMENTS_API_KEY** (security hardening)
5. **Optional: Backfill Ascent payment facts** (audit trail completeness)

---

## Risk Assessment

### Low Risk
- attempt_id correlation (backward compatible, safe identifier)
- Cancellation retention logic (trusts Dodo state when history missing)
- Test coverage (all scenarios covered)

### Medium Risk
- Production deployment (unpushed code, missing webhook key)
- API key rotation (requires testing after rotation)

### High Risk
- None (if deployment checklist is followed)

---

## Rollback Plan

If issues arise after deployment:

1. **Revert to previous commit**:
   ```bash
   git revert HEAD
   git push origin main
   ```

2. **Monitor for 1 hour**:
   - Check webhook delivery
   - Check claim/recover success rate
   - Check entitlement accuracy

3. **Investigate and fix**:
   - Review logs
   - Identify root cause
   - Patch and redeploy

---

## Success Criteria

- All webhooks received and processed (no 401 errors)
- Signature verification active (no unsigned events accepted)
- Claim/recover success rate > 99%
- Cancellation retention correct (access retained until period end)
- No duplicate billing_history rows
- No entitlement mismatches
- All tests pass (backend + storefront)

---

## Contact

For questions or approval requests, contact the project owner.
