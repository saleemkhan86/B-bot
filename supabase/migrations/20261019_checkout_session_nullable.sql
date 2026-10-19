-- 20261019_checkout_session_nullable.sql — fix checkout insert lifecycle
--
-- The checkout route (src/app/api/payments/checkout/route.ts) creates a
-- checkout_attempts row BEFORE calling the Dodo API to create the checkout
-- session, because it needs the attempt.id to embed in the session metadata.
-- The session_id is backfilled after the Dodo call succeeds (line 132-135).
--
-- 20261013 declared checkout_session_id NOT NULL UNIQUE, which caused every
-- checkout insert to fail with a NOT NULL violation. This migration relaxes
-- the NOT NULL constraint while preserving the UNIQUE constraint and all
-- existing data.
--
-- Safe to apply whether the column is already nullable or not (DROP NOT NULL
-- is idempotent in Postgres). Does not drop the column or its uniqueness.
--
-- Date: 2026-10-19

ALTER TABLE public.checkout_attempts
    ALTER COLUMN checkout_session_id DROP NOT NULL;
