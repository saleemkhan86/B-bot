-- Recovery for paid-but-unclaimed checkout attempts, idempotent claim, and
-- real billing_history recording at activation.
--
-- Date: 2026-10-15
-- Depends on: 20261013_checkout_attempts.sql, 20261014_claim_token_hash.sql
--
-- Failure this fixes: a purchase completes, the webhook flips the attempt to
-- 'paid', but the browser's ~30s claim-poll window exhausts before that lands
-- (delayed webhook) and the in-memory claim token is then lost to a reload or
-- the OAuth round-trip. Nothing in the product could still link the paid
-- attempt, so the buyer kept a real Dodo subscription on a 'free' account.
--
-- 1. checkout_attempts records the payment the webhook saw (amount, currency,
--    payment id) so activation can write an honest billing_history row. The
--    checkout-first webhook path previously dropped this data on the floor
--    ("created during the claim step") and the claim step never created it.
-- 2. claim_checkout_attempt becomes idempotent: a repeated claim by the SAME
--    user that already owns the linked subscription gets ok:true instead of
--    already_claimed, so reloads and duplicate OAuth returns cannot wedge the
--    flow. A different user still gets already_claimed.
-- 3. recover_checkout_attempt links a paid attempt WITHOUT the token. The
--    caller supplies no identifiers beyond the verified session: the route
--    resolved the email, and the subscription_id comes from the attempt row
--    after the route verified the live subscription with Dodo. Guards:
--    status='paid', not expired, email match — the same atomic flip + upsert
--    + plan update as the claim path.
-- 4. Both activation paths insert billing_history ON CONFLICT (event_id) DO
--    NOTHING — duplicate deliveries/recoveries cannot double-record.
-- 5. EXECUTE stays restricted to the service-side roles.

-- ==========================================
-- 1. Payment facts on the attempt row
-- ==========================================

ALTER TABLE public.checkout_attempts
    ADD COLUMN IF NOT EXISTS payment_amount BIGINT,
    ADD COLUMN IF NOT EXISTS payment_currency TEXT,
    ADD COLUMN IF NOT EXISTS payment_id TEXT;

-- ==========================================
-- 2. Idempotent claim
-- ==========================================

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
    v_owner RECORD;
BEGIN
    IF p_token_hash IS NULL OR p_token_hash = '' THEN
        RETURN json_build_object('ok', false, 'error', 'invalid_token');
    END IF;

    UPDATE public.checkout_attempts
    SET status = 'claimed'
    WHERE claim_token_hash = p_token_hash
      AND status = 'paid'
      AND expires_at > now()
      AND LOWER(customer_email) = LOWER(p_email)
    RETURNING id, subscription_id, plan_tier, billing_cycle,
              current_period_end, dodo_customer_id,
              payment_amount, payment_currency, payment_id
    INTO v_attempt;

    IF NOT FOUND THEN
        SELECT id, status, expires_at, customer_email, subscription_id,
               plan_tier, billing_cycle, current_period_end
        INTO v_existing
        FROM public.checkout_attempts
        WHERE claim_token_hash = p_token_hash;

        IF NOT FOUND THEN
            RETURN json_build_object('ok', false, 'error', 'invalid_token');
        END IF;
        IF v_existing.status = 'claimed' THEN
            -- Idempotent re-claim: this user already owns the subscription
            -- linked to the attempt. Return the same success a fresh claim
            -- would, so retries after a partial network failure are harmless.
            IF v_existing.subscription_id IS NOT NULL THEN
                SELECT user_id INTO v_owner
                FROM public.subscriptions
                WHERE subscription_id = v_existing.subscription_id;

                IF FOUND AND v_owner = p_user_id THEN
                    RETURN json_build_object(
                        'ok', true,
                        'plan', v_existing.plan_tier,
                        'billing_cycle', v_existing.billing_cycle,
                        'current_period_end', v_existing.current_period_end,
                        'idempotent', true
                    );
                END IF;
            END IF;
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
        RAISE EXCEPTION 'claim_checkout_attempt: paid attempt % has no subscription_id', v_attempt.id;
    END IF;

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

    UPDATE public.users
    SET plan = v_attempt.plan_tier
    WHERE id = p_user_id;

    IF v_attempt.payment_amount IS NOT NULL THEN
        INSERT INTO public.billing_history (
            user_id, subscription_id, plan, amount, currency,
            status, event_id
        ) VALUES (
            p_user_id, v_attempt.subscription_id, v_attempt.plan_tier,
            v_attempt.payment_amount,
            COALESCE(v_attempt.payment_currency, 'usd'), 'paid',
            COALESCE(v_attempt.payment_id, 'claim:' || v_attempt.subscription_id)
        )
        ON CONFLICT (event_id) DO NOTHING;
    END IF;

    RETURN json_build_object(
        'ok', true,
        'plan', v_attempt.plan_tier,
        'billing_cycle', v_attempt.billing_cycle,
        'current_period_end', v_attempt.current_period_end
    );
END;
$$;

-- ==========================================
-- 3. Tokenless recovery, keyed by the verified email and the subscription the
--    route just confirmed with Dodo.
-- ==========================================

CREATE OR REPLACE FUNCTION public.recover_checkout_attempt(
    p_subscription_id TEXT,
    p_email TEXT,
    p_user_id UUID
)
RETURNS JSON
LANGUAGE plpgsql
AS $$
DECLARE
    v_attempt RECORD;
    v_existing RECORD;
    v_owner RECORD;
BEGIN
    IF p_subscription_id IS NULL OR p_subscription_id = '' THEN
        RETURN json_build_object('ok', false, 'error', 'not_found');
    END IF;

    UPDATE public.checkout_attempts
    SET status = 'claimed'
    WHERE subscription_id = p_subscription_id
      AND LOWER(customer_email) = LOWER(p_email)
      AND status = 'paid'
      AND expires_at > now()
    RETURNING id, subscription_id, plan_tier, billing_cycle,
              current_period_end, dodo_customer_id,
              payment_amount, payment_currency, payment_id
    INTO v_attempt;

    IF NOT FOUND THEN
        SELECT id, status, expires_at, customer_email, subscription_id,
               plan_tier, billing_cycle, current_period_end
        INTO v_existing
        FROM public.checkout_attempts
        WHERE subscription_id = p_subscription_id
          AND LOWER(customer_email) = LOWER(p_email)
        ORDER BY created_at DESC
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN json_build_object('ok', false, 'error', 'not_found');
        END IF;
        IF v_existing.status = 'claimed' THEN
            IF v_existing.subscription_id IS NOT NULL THEN
                SELECT user_id INTO v_owner
                FROM public.subscriptions
                WHERE subscription_id = v_existing.subscription_id;

                IF FOUND AND v_owner = p_user_id THEN
                    RETURN json_build_object(
                        'ok', true,
                        'plan', v_existing.plan_tier,
                        'billing_cycle', v_existing.billing_cycle,
                        'current_period_end', v_existing.current_period_end,
                        'idempotent', true
                    );
                END IF;
            END IF;
            RETURN json_build_object('ok', false, 'error', 'already_claimed');
        END IF;
        IF v_existing.expires_at <= now() THEN
            RETURN json_build_object('ok', false, 'error', 'expired');
        END IF;
        IF v_existing.status != 'paid' THEN
            RETURN json_build_object('ok', false, 'error', 'not_paid');
        END IF;
        RETURN json_build_object('ok', false, 'error', 'unknown');
    END IF;

    IF v_attempt.subscription_id IS NULL THEN
        RAISE EXCEPTION 'recover_checkout_attempt: paid attempt % has no subscription_id', v_attempt.id;
    END IF;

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

    UPDATE public.users
    SET plan = v_attempt.plan_tier
    WHERE id = p_user_id;

    IF v_attempt.payment_amount IS NOT NULL THEN
        INSERT INTO public.billing_history (
            user_id, subscription_id, plan, amount, currency,
            status, event_id
        ) VALUES (
            p_user_id, v_attempt.subscription_id, v_attempt.plan_tier,
            v_attempt.payment_amount,
            COALESCE(v_attempt.payment_currency, 'usd'), 'paid',
            COALESCE(v_attempt.payment_id, 'recovery:' || v_attempt.subscription_id)
        )
        ON CONFLICT (event_id) DO NOTHING;
    END IF;

    RETURN json_build_object(
        'ok', true,
        'plan', v_attempt.plan_tier,
        'billing_cycle', v_attempt.billing_cycle,
        'current_period_end', v_attempt.current_period_end
    );
END;
$$;

-- ==========================================
-- 4. Permissions — service-side only.
-- ==========================================

REVOKE ALL ON FUNCTION public.claim_checkout_attempt(TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_checkout_attempt(TEXT, TEXT, UUID) TO service_role, postgres;

REVOKE ALL ON FUNCTION public.recover_checkout_attempt(TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recover_checkout_attempt(TEXT, TEXT, UUID) TO service_role, postgres;
