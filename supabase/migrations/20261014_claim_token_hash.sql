-- Replace plaintext claim_token with a SHA-256 hash and add an atomic claim
-- function that prevents concurrent double-claims.
--
-- Date: 2026-10-14
-- Depends on: 20261013_checkout_attempts.sql

-- 1. Add the hash column, backfill (empty — no live data yet), swap columns.

ALTER TABLE public.checkout_attempts
    ADD COLUMN IF NOT EXISTS claim_token_hash TEXT NOT NULL DEFAULT '';

-- The old column carried a UNIQUE constraint (checkout_attempts_claim_token_key)
-- and a btree index (checkout_attempts_claim_token_idx). Both must go before
-- the column can be dropped.
DROP INDEX IF EXISTS public.checkout_attempts_claim_token_idx;
ALTER TABLE public.checkout_attempts
    DROP CONSTRAINT IF EXISTS checkout_attempts_claim_token_key;
ALTER TABLE public.checkout_attempts
    DROP COLUMN IF EXISTS claim_token;

CREATE UNIQUE INDEX IF NOT EXISTS checkout_attempts_claim_token_hash_idx
    ON public.checkout_attempts (claim_token_hash);

-- 2. Atomic claim function.
--
-- A single transaction:
--   a) UPDATE ... WHERE status='paid' AND not expired AND email matches
--      RETURNING — only one concurrent caller wins the row lock.
--   b) Upsert the subscriptions row for the winning caller.
--   c) Update users.plan.
--
-- If any step fails the whole transaction rolls back — no claimed-without-
-- subscription, no subscription-without-claim.

CREATE OR REPLACE FUNCTION public.claim_checkout_attempt(
    p_token_hash TEXT,
    p_email TEXT,
    p_user_id UUID
)
RETURNS JSON
LANGUAGE plpgsql
AS $$
DECLARE
    v_attempt RECORD;
    v_existing RECORD;
BEGIN
    IF p_token_hash IS NULL OR p_token_hash = '' THEN
        RETURN json_build_object('ok', false, 'error', 'invalid_token');
    END IF;

    -- Step (a): atomically flip status from 'paid' to 'claimed'.
    -- The WHERE clause is the single-use guard: only one concurrent transaction
    -- can match, the rest wait on the row lock and then find status != 'paid'.
    UPDATE public.checkout_attempts
    SET status = 'claimed'
    WHERE claim_token_hash = p_token_hash
      AND status = 'paid'
      AND expires_at > now()
      AND LOWER(customer_email) = LOWER(p_email)
    RETURNING id, subscription_id, plan_tier, billing_cycle,
              current_period_end, dodo_customer_id
    INTO v_attempt;

    IF NOT FOUND THEN
        -- Diagnose the failure for a useful error code.
        SELECT id, status, expires_at, customer_email
        INTO v_existing
        FROM public.checkout_attempts
        WHERE claim_token_hash = p_token_hash;

        IF NOT FOUND THEN
            RETURN json_build_object('ok', false, 'error', 'invalid_token');
        END IF;
        IF v_existing.status = 'claimed' THEN
            RETURN json_build_object('ok', false, 'error', 'already_claimed');
        END IF;
        IF v_existing.expires_at <= now() THEN
            RETURN json_build_object('ok', false, 'error', 'expired');
        END IF;
        IF v_existing.status != 'paid' THEN
            RETURN json_build_object('ok', false, 'error', 'not_paid');
        END IF;
        IF LOWER(v_existing.customer_email) != LOWER(p_email) THEN
            RETURN json_build_object('ok', false, 'error', 'email_mismatch');
        END IF;
        RETURN json_build_object('ok', false, 'error', 'unknown');
    END IF;

    IF v_attempt.subscription_id IS NULL THEN
        -- Should not happen (webhook sets it before status goes to 'paid'),
        -- but fail closed rather than create an ownerless subscription.
        RAISE EXCEPTION 'claim_checkout_attempt: paid attempt % has no subscription_id', v_attempt.id;
    END IF;

    -- Step (b): upsert the subscription row.
    INSERT INTO public.subscriptions (
        subscription_id, user_id, plan, billing_cycle,
        status, current_period_end, dodo_customer_id, updated_at
    ) VALUES (
        v_attempt.subscription_id, p_user_id, v_attempt.plan_tier,
        v_attempt.billing_cycle, 'active', v_attempt.current_period_end,
        v_attempt.dodo_customer_id, now()
    )
    ON CONFLICT (subscription_id) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        plan = EXCLUDED.plan,
        billing_cycle = EXCLUDED.billing_cycle,
        status = 'active',
        current_period_end = EXCLUDED.current_period_end,
        dodo_customer_id = EXCLUDED.dodo_customer_id,
        updated_at = now();

    -- Step (c): update the user's plan.
    UPDATE public.users
    SET plan = v_attempt.plan_tier
    WHERE id = p_user_id;

    RETURN json_build_object(
        'ok', true,
        'plan', v_attempt.plan_tier,
        'billing_cycle', v_attempt.billing_cycle,
        'current_period_end', v_attempt.current_period_end
    );
END;
$$;
