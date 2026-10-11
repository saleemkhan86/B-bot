-- Subscriptions, billing history, leads, and plan-limit hardening
-- Date: 2026-10-10
--
-- This migration is idempotent — safe to run against a live database that
-- may already have some of these tables created manually.

-- ==========================================
-- 1. SUBSCRIPTIONS TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS public.subscriptions (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    subscription_id TEXT NOT NULL UNIQUE,  -- Dodo subscription ID (idempotency key)
    plan TEXT NOT NULL DEFAULT 'free',
    -- Status values mirror Dodo SubscriptionStatus (pending/active/on_hold/
    -- cancelled/failed/expired) mapped to app terms:
    --   active   = paid and current
    --   paused   = Dodo on_hold (dunning after failed payments)
    --   cancelled= cancelled; access retained until current_period_end
    --   expired  = period ended after cancellation
    --   failed   = never activated (first payment failed)
    -- 'trialing' is legacy and no longer written by the webhook.
    status TEXT NOT NULL DEFAULT 'inactive'
        CHECK (status IN ('active', 'trialing', 'past_due', 'cancelled', 'expired', 'failed', 'inactive', 'paused')),
    billing_cycle TEXT NOT NULL DEFAULT 'monthly'
        CHECK (billing_cycle IN ('monthly', 'annual')),
    current_period_start TIMESTAMP WITH TIME ZONE,
    current_period_end TIMESTAMP WITH TIME ZONE,
    dodo_customer_id TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS subscriptions_user_idx
    ON public.subscriptions (user_id);
CREATE INDEX IF NOT EXISTS subscriptions_status_idx
    ON public.subscriptions (user_id, status);
CREATE INDEX IF NOT EXISTS subscriptions_dodo_idx
    ON public.subscriptions (subscription_id);

ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own subscriptions" ON public.subscriptions;
CREATE POLICY "Users can view their own subscriptions"
    ON public.subscriptions
    FOR SELECT
    USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Service role can manage subscriptions" ON public.subscriptions;
CREATE POLICY "Service role can manage subscriptions"
    ON public.subscriptions
    FOR ALL
    USING (true)
    WITH CHECK (true);

-- ==========================================
-- 2. BILLING HISTORY TABLE
-- ==========================================

CREATE TABLE IF NOT EXISTS public.billing_history (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    subscription_id TEXT,
    plan TEXT NOT NULL DEFAULT 'free',
    amount NUMERIC DEFAULT 0 NOT NULL,
    currency TEXT DEFAULT 'usd',
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('paid', 'pending', 'failed', 'refunded', 'cancelled')),
    invoice_url TEXT,
    receipt_url TEXT,
    event_id TEXT UNIQUE,  -- Dodo event ID for idempotency — prevents duplicate billing records
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS billing_history_user_idx
    ON public.billing_history (user_id);
CREATE INDEX IF NOT EXISTS billing_history_subscription_idx
    ON public.billing_history (subscription_id);
CREATE INDEX IF NOT EXISTS billing_history_event_idx
    ON public.billing_history (event_id);

ALTER TABLE public.billing_history ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own billing history" ON public.billing_history;
CREATE POLICY "Users can view their own billing history"
    ON public.billing_history
    FOR SELECT
    USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Service role can manage billing history" ON public.billing_history;
CREATE POLICY "Service role can manage billing history"
    ON public.billing_history
    FOR ALL
    USING (true)
    WITH CHECK (true);

-- ==========================================
-- 3. LEADS TABLE (human handoff requests)
-- ==========================================

CREATE TABLE IF NOT EXISTS public.leads (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID NOT NULL REFERENCES public.bots(id) ON DELETE CASCADE,
    session_id UUID NOT NULL REFERENCES public.chat_sessions(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    user_query TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'in_progress', 'resolved', 'closed')),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE INDEX IF NOT EXISTS leads_bot_idx
    ON public.leads (bot_id);
CREATE INDEX IF NOT EXISTS leads_session_idx
    ON public.leads (session_id);
CREATE INDEX IF NOT EXISTS leads_status_idx
    ON public.leads (bot_id, status);

ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owners and team members can view leads" ON public.leads;
CREATE POLICY "Owners and team members can view leads"
    ON public.leads
    FOR SELECT
    USING (
        EXISTS (
            SELECT 1 FROM public.bots
            WHERE bots.id = leads.bot_id
              AND (
                  bots.user_id = auth.uid()
                  OR EXISTS (
                      SELECT 1 FROM public.team_members tm
                      WHERE tm.owner_id = bots.user_id
                        AND tm.user_id = auth.uid()
                        AND tm.status IN ('pending', 'accepted')
                  )
              )
        )
    );

DROP POLICY IF EXISTS "Owners and team members can insert leads" ON public.leads;
CREATE POLICY "Owners and team members can insert leads"
    ON public.leads
    FOR INSERT
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.bots
            WHERE bots.id = leads.bot_id
              AND (
                  bots.user_id = auth.uid()
                  OR EXISTS (
                      SELECT 1 FROM public.team_members tm
                      WHERE tm.owner_id = bots.user_id
                        AND tm.user_id = auth.uid()
                        AND tm.status IN ('pending', 'accepted')
                  )
              )
        )
    );

DROP POLICY IF EXISTS "Owners and team members can update leads" ON public.leads;
CREATE POLICY "Owners and team members can update leads"
    ON public.leads
    FOR UPDATE
    USING (
        EXISTS (
            SELECT 1 FROM public.bots
            WHERE bots.id = leads.bot_id
              AND (
                  bots.user_id = auth.uid()
                  OR EXISTS (
                      SELECT 1 FROM public.team_members tm
                      WHERE tm.owner_id = bots.user_id
                        AND tm.user_id = auth.uid()
                        AND tm.status IN ('pending', 'accepted')
                  )
              )
        )
    );

-- ==========================================
-- 4. FIX chat_messages SENDER CONSTRAINT
-- ==========================================
-- The handoff system uses sender = 'agent' for human replies. The original
-- schema only allowed 'user' and 'bot'.

ALTER TABLE public.chat_messages DROP CONSTRAINT IF EXISTS chat_messages_sender_check;
ALTER TABLE public.chat_messages ADD CONSTRAINT chat_messages_sender_check
    CHECK (sender IN ('user', 'bot', 'agent'));

-- Also add the 'message' column if it doesn't exist (legacy dual-write column)
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_messages'
          AND column_name = 'message'
    ) THEN
        ALTER TABLE public.chat_messages ADD COLUMN message TEXT;
    END IF;
END $$;

-- ==========================================
-- 5. FIX chat_sessions COLUMNS
-- ==========================================
-- Add columns used by the handoff system that may be missing.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_sessions'
          AND column_name = 'visitor_email'
    ) THEN
        ALTER TABLE public.chat_sessions ADD COLUMN visitor_email TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_sessions'
          AND column_name = 'visitor_identifier'
    ) THEN
        ALTER TABLE public.chat_sessions ADD COLUMN visitor_identifier TEXT NOT NULL DEFAULT 'unknown';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_sessions'
          AND column_name = 'user_agent'
    ) THEN
        ALTER TABLE public.chat_sessions ADD COLUMN user_agent TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_sessions'
          AND column_name = 'ip_address'
    ) THEN
        ALTER TABLE public.chat_sessions ADD COLUMN ip_address TEXT;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'chat_sessions'
          AND column_name = 'updated_at'
    ) THEN
        ALTER TABLE public.chat_sessions ADD COLUMN updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL;
    END IF;
END $$;

-- ==========================================
-- 6. FIX users.plan DEFAULT
-- ==========================================
-- 'try_it' is a PAID plan ($10/mo). Sign-up grants the non-purchasable 'free'
-- tier instead, so nobody receives paid limits before paying.

ALTER TABLE public.users ALTER COLUMN plan SET DEFAULT 'free';

-- Fix the auto-provision trigger to use 'free' instead of 'pro'
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.users (id, email, plan)
  VALUES (new.id, new.email, 'free')
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Existing accounts provisioned with the legacy 'pro' value would otherwise be
-- readable as a paid tier. Only values that are not real tiers are touched, so
-- any genuine purchase history is left alone.
UPDATE public.users
SET plan = 'free'
WHERE plan NOT IN ('free', 'try_it', 'ascent', 'starter', 'apex');

-- ==========================================
-- 7. MIGRATION COMPLETE
-- ==========================================
