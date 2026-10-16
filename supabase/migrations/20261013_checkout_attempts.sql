-- Checkout attempts: bridges the gap between an unauthenticated checkout
-- and the later Google sign-in that claims the subscription.
--
-- Flow:
--   1. Customer picks a plan on the commercial site, enters email.
--   2. Backend creates a checkout_attempts row (status 'pending') and a
--      Dodo checkout session. Returns the checkout_url + a claim_token.
--   3. Customer pays on Dodo's hosted page.
--   4. Dodo webhook (subscription.active) writes the subscriptions row and
--      fills in checkout_attempts.subscription_id + status 'paid'.
--   5. Customer signs in via Google, presents the claim_token.
--   6. /api/payments/claim verifies email match + subscription status,
--      marks the attempt 'claimed', and attaches the subscription to the user.
--
-- Date: 2026-10-13

CREATE TABLE IF NOT EXISTS public.checkout_attempts (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    checkout_session_id TEXT NOT NULL UNIQUE,
    claim_token TEXT NOT NULL UNIQUE,
    plan_tier TEXT NOT NULL,
    billing_cycle TEXT NOT NULL
        CHECK (billing_cycle IN ('monthly', 'annual')),
    customer_email TEXT NOT NULL,
    client TEXT NOT NULL
        CHECK (client IN ('storefront', 'dashboard')),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'paid', 'claimed', 'expired')),
    subscription_id TEXT,
    current_period_end TIMESTAMP WITH TIME ZONE,
    dodo_customer_id TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX IF NOT EXISTS checkout_attempts_claim_token_idx
    ON public.checkout_attempts (claim_token);
CREATE INDEX IF NOT EXISTS checkout_attempts_session_idx
    ON public.checkout_attempts (checkout_session_id);
CREATE INDEX IF NOT EXISTS checkout_attempts_email_idx
    ON public.checkout_attempts (customer_email);

ALTER TABLE public.checkout_attempts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role can manage checkout attempts" ON public.checkout_attempts;
CREATE POLICY "Service role can manage checkout attempts"
    ON public.checkout_attempts
    FOR ALL
    USING (true)
    WITH CHECK (true);
