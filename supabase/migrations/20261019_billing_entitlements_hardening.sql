-- 20261019_billing_entitlements_hardening.sql
--
-- Locks the three billing tables against browser clients, fixes the default
-- privileges that future billing tables inherit, and hardens the signup
-- function's search_path WITHOUT touching its body or its trigger.
--
-- This migration must run AFTER the billing schema exists
-- (20261010 -> subscriptions, billing_history; 20261013 -> checkout_attempts).
-- It reports rather than fails when a table is absent, so it is safe to
-- re-run and safe to run before a partially-applied schema is repaired.
--
-- The threat this closes, concretely: subscriptions.status has a CHECK that
-- accepts 'active', and fetchUserPlanTier grants a tier to any entitled row.
-- Before the billing fix in commit 6ef6b74 the webhook could also fabricate a
-- row for an unrecognised product. With anon/authenticated holding table INSERT
-- plus a public USING (true) policy, an unauthenticated caller could write an
-- 'active' paid subscription for any user_id and read paid limits for free.
-- Table privileges are the layer that prevents that; RLS policies narrow rows.
--
-- Data safety: no DELETE, TRUNCATE, DROP TABLE or DROP COLUMN. Metadata only.

-- ==========================================================================
-- 1. subscriptions / billing_history — read-your-own-entitlement, write nothing
-- ==========================================================================
DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT c.relname AS tbl
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname IN ('subscriptions','billing_history')
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_rec.tbl);

        -- Drop whatever is there now, including the 20261010
        -- "Service role can manage …" policies whose USING (true) /
        -- WITH CHECK (true) admit every row for every role.
        DECLARE
            v_pol RECORD;
        BEGIN
            FOR v_pol IN
                SELECT policyname FROM pg_policies
                WHERE schemaname = 'public' AND tablename = v_rec.tbl
            LOOP
                EXECUTE format('DROP POLICY %I ON public.%I', v_pol.policyname, v_rec.tbl);
            END LOOP;
        END;

        EXECUTE format('CREATE POLICY "%s: owners may read" ON public.%I
                          FOR SELECT TO authenticated
                          USING (user_id = auth.uid())', v_rec.tbl, v_rec.tbl);

        -- Write path is service-role only: the Dodo webhook, the claim RPC and
        -- the recover RPC all use an admin client that carries BYPASSRLS.
        EXECUTE format('REVOKE ALL ON public.%I FROM anon', v_rec.tbl);
        EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', v_rec.tbl);
        EXECUTE format('GRANT SELECT ON public.%I TO authenticated', v_rec.tbl);
        EXECUTE format('GRANT ALL ON public.%I TO service_role', v_rec.tbl);
    END LOOP;
END $$;

-- ==========================================================================
-- 2. checkout_attempts — service-role only, no browser read of any kind
-- ==========================================================================
-- A checkout attempt row carries customer_email, plan_tier and the claim token
-- hash. Nothing in the browser reads this table: /api/payments/checkout writes
-- it, /api/payments/claim and /api/payments/recover call RPCs, and
-- /api/user/subscription reads pending attempts through supabaseAdmin.
DO $$
DECLARE
    v_pol RECORD;
BEGIN
    IF to_regclass('public.checkout_attempts') IS NULL THEN
        RAISE NOTICE 'public.checkout_attempts absent — run 20261013 first; skipping this step';
        RETURN;
    END IF;

    ALTER TABLE public.checkout_attempts ENABLE ROW LEVEL SECURITY;

    FOR v_pol IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'checkout_attempts'
    LOOP
        EXECUTE format('DROP POLICY %I ON public.checkout_attempts', v_pol.policyname);
    END LOOP;

    -- Deliberately NO policy: RLS enabled with zero policies means a
    -- non-bypassing role sees and changes nothing.
    REVOKE ALL ON public.checkout_attempts FROM anon;
    REVOKE ALL ON public.checkout_attempts FROM authenticated;
    GRANT ALL ON public.checkout_attempts TO service_role;
END $$;

-- ==========================================================================
-- 3. Default privileges for future billing tables.
-- ==========================================================================
-- 20261010 / 20261013 / 20261014 / 20261015 create these tables as whatever
-- role runs the dashboard SQL. Without a default-privilege lock, each new
-- billing table inherits the project's broad grants and reopens the hole this
-- migration just closed — for every future billing migration, not just this one.
--
-- FOR Role A affects only objects created BY Role A, so all plausible
-- migration roles are covered. Restricted to TABLES and ROUTINES: leaving
-- schemas and sequences alone avoids locking later schema additions out.
DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT r.rolname AS rol
        FROM pg_roles r
        WHERE r.rolname IN ('postgres','supabase_admin','supabase_migrations','service_role')
    LOOP
        BEGIN
            EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public
                              REVOKE ALL ON TABLES FROM anon', v_rec.rol);
            EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public
                              REVOKE ALL ON TABLES FROM authenticated', v_rec.rol);
            EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public
                              REVOKE ALL ON ROUTINES FROM anon', v_rec.rol);
            EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public
                              REVOKE ALL ON ROUTINES FROM authenticated', v_rec.rol);
            RAISE NOTICE 'default privileges locked for role %', v_rec.rol;
        EXCEPTION WHEN insufficient_privilege THEN
            RAISE NOTICE 'could not set default privileges for role % (not a member) — skipping', v_rec.rol;
        END;
    END LOOP;
END $$;

-- ==========================================================================
-- 4. handle_new_user() — pin search_path, preserving body and trigger.
-- ==========================================================================
-- 20261010 line 268 creates this function as SECURITY DEFINER with no
-- SET search_path, and 20261019_signup_trigger.sql only inspects language /
-- prosecdef / schema, so it will report "Not replacing" and leave the gap open.
--
-- ALTER FUNCTION changes only the function's GUC settings: prosrc is untouched,
-- the trigger keeps pointing at the same oid, and nothing is dropped or
-- recreated. The body is safe under a pinned path because it is fully
-- qualified (INSERT INTO public.users), so this is a pure hardening step.
DO $$
DECLARE
    v_oid     OID;
    v_config  TEXT[];
    v_trigger TEXT;
BEGIN
    SELECT p.oid, p.proconfig INTO v_oid, v_config
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'handle_new_user';

    IF v_oid IS NULL THEN
        RAISE EXCEPTION 'public.handle_new_user() does not exist. Run 20261010 (or 20261019_signup_trigger.sql) before this migration.';
    END IF;

    -- Confirm the function the trigger depends on is the one we are about to
    -- alter, and that it still returns trigger. If the live trigger points
    -- somewhere else we stop instead of hardening the wrong object.
    SELECT p.proname INTO v_trigger
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    WHERE NOT t.tgisinternal
      AND t.tgname = 'on_auth_user_created'
      AND t.tgrelid = 'auth.users'::regclass;

    IF v_trigger IS NULL THEN
        RAISE WARNING 'No enabled on_auth_user_created trigger on auth.users. signups will not provision public.users rows. Run 20261019_signup_trigger.sql.';
    ELSIF v_trigger <> 'handle_new_user' THEN
        RAISE EXCEPTION 'on_auth_user_created points to %(), not handle_new_user(). Refusing to alter a function nothing calls. Manual review required.', v_trigger;
    END IF;

    IF v_config IS NOT NULL AND EXISTS (
        SELECT 1 FROM unnest(v_config) c WHERE c LIKE 'search_path=%'
    ) THEN
        RAISE NOTICE 'handle_new_user() already pins search_path (%) — no change', (
            SELECT string_agg(c, ', ') FROM unnest(v_config) c WHERE c LIKE 'search_path=%');
    ELSE
        ALTER FUNCTION public.handle_new_user() SET search_path = public;
        RAISE NOTICE 'handle_new_user() pinned to search_path = public (body and trigger unchanged)';
    END IF;
END $$;

-- ==========================================================================
-- 5. Verification (read-only; raises on an unexpected end state).
-- ==========================================================================
DO $$
DECLARE
    v_count INT;
BEGIN
    -- No browser role may be able to write an entitlement, billing or checkout row.
    SELECT count(*) INTO v_count
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name IN ('subscriptions','billing_history','checkout_attempts')
      AND grantee IN ('anon','authenticated')
      AND privilege_type <> 'SELECT';
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: % anon/authenticated write grant(s) remain on billing tables', v_count;
    END IF;

    SELECT count(*) INTO v_count
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name IN ('subscriptions','billing_history','checkout_attempts')
      AND grantee = 'anon';
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: % anon grant(s) remain on billing tables', v_count;
    END IF;

    -- checkout_attempts must be invisible to authenticated, even for reads.
    SELECT count(*) INTO v_count
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public'
      AND table_name = 'checkout_attempts'
      AND grantee = 'authenticated';
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: authenticated still holds % grant(s) on checkout_attempts', v_count;
    END IF;

    -- No billing policy may target anon or every role.
    SELECT count(*) INTO v_count
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('subscriptions','billing_history','checkout_attempts')
      AND (roles::text = '{public}' OR roles::text LIKE '%anon%');
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: % billing policy row(s) still reach anon/public', v_count;
    END IF;

    -- The signup function must pin search_path and still be SECURITY DEFINER.
    IF to_regprocedure('public.handle_new_user()') IS NOT NULL THEN
        SELECT count(*) INTO v_count
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'handle_new_user'
          AND p.prosecdef
          AND EXISTS (SELECT 1 FROM unnest(p.proconfig) c WHERE c = 'search_path=public');
        IF v_count <> 1 THEN
            RAISE EXCEPTION 'Verification failed: handle_new_user() is not SECURITY DEFINER with search_path=public';
        END IF;
    END IF;

    RAISE NOTICE 'Billing entitlement hardening verified';
END $$;
