-- 20261019_signup_trigger.sql — ensure the signup trigger exists and is correct
--
-- This migration ensures the handle_new_user() function and on_auth_user_created
-- trigger exist with the correct properties. It does NOT replace an existing
-- function or trigger unless they are missing entirely.
--
-- If the function exists but has unexpected properties (wrong language, not
-- SECURITY DEFINER, wrong schema), the migration stops and requires manual review.
-- If the trigger exists but points to a different function, the migration stops
-- and requires manual review.
--
-- schema.sql defines this trigger, but schema.sql was never fully applied to
-- production (evidence: users.plan was missing until 20261018). If the trigger
-- is absent, new signups never get a public.users row, and the billing stack
-- (which requires a users row for FK and entitlement) breaks.
--
-- Ordering: no dependency on 20261010 (this migration is self-contained).
--
-- Date: 2026-10-19

DO $$
DECLARE
    v_function_exists BOOLEAN;
    v_function_language TEXT;
    v_function_security TEXT;
    v_function_schema TEXT;
    v_trigger_exists BOOLEAN;
    v_trigger_function TEXT;
BEGIN
    -- Step 1: Check if handle_new_user() exists
    SELECT EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON p.pronamespace = n.oid
        WHERE p.proname = 'handle_new_user'
        AND n.nspname = 'public'
    ) INTO v_function_exists;

    IF v_function_exists THEN
        -- Function exists; verify its properties
        SELECT l.lanname,
               CASE WHEN p.prosecdef THEN 'SECURITY DEFINER' ELSE 'SECURITY INVOKER' END,
               n.nspname
        INTO v_function_language, v_function_security, v_function_schema
        FROM pg_proc p
        JOIN pg_language l ON p.prolang = l.oid
        JOIN pg_namespace n ON p.pronamespace = n.oid
        WHERE p.proname = 'handle_new_user'
        AND n.nspname = 'public';

        -- Verify it's a plpgsql function (expected)
        IF v_function_language != 'plpgsql' THEN
            RAISE EXCEPTION 'handle_new_user() exists but is not plpgsql (found %). Manual review required.', v_function_language;
        END IF;

        -- Verify it's SECURITY DEFINER (required for trigger to insert into public.users)
        IF v_function_security != 'SECURITY DEFINER' THEN
            RAISE EXCEPTION 'handle_new_user() exists but is not SECURITY DEFINER (found %). Manual review required.', v_function_security;
        END IF;

        -- Verify it's in the public schema (expected)
        IF v_function_schema != 'public' THEN
            RAISE EXCEPTION 'handle_new_user() exists but is in schema % instead of public. Manual review required.', v_function_schema;
        END IF;

        RAISE NOTICE 'handle_new_user() exists with expected properties. Not replacing.';
    ELSE
        -- Function doesn't exist; create it with the established definition
        RAISE NOTICE 'handle_new_user() does not exist. Creating it.';

        CREATE OR REPLACE FUNCTION public.handle_new_user()
        RETURNS TRIGGER
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = public
        AS $$
        BEGIN
            INSERT INTO public.users (id, email, plan)
            VALUES (NEW.id, NEW.email, 'free')
            ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;
            RETURN NEW;
        END;
        $$;
    END IF;

    -- Step 2: Check if the trigger exists
    SELECT EXISTS (
        SELECT 1 FROM pg_trigger t
        JOIN pg_class c ON t.tgrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE t.tgname = 'on_auth_user_created'
        AND c.relname = 'users'
        AND n.nspname = 'auth'
    ) INTO v_trigger_exists;

    IF v_trigger_exists THEN
        -- Trigger exists; check what function it points to
        SELECT p.proname
        INTO v_trigger_function
        FROM pg_trigger t
        JOIN pg_proc p ON t.tgfoid = p.oid
        JOIN pg_class c ON t.tgrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE t.tgname = 'on_auth_user_created'
        AND c.relname = 'users'
        AND n.nspname = 'auth';

        IF v_trigger_function = 'handle_new_user' THEN
            RAISE NOTICE 'Trigger on_auth_user_created exists and points to handle_new_user(). No action needed.';
        ELSE
            RAISE EXCEPTION 'Trigger on_auth_user_created exists but points to %() instead of handle_new_user(). Manual review required.', v_trigger_function;
        END IF;
    ELSE
        -- Trigger doesn't exist; create it
        RAISE NOTICE 'Trigger on_auth_user_created does not exist. Creating it.';

        CREATE TRIGGER on_auth_user_created
        AFTER INSERT ON auth.users
        FOR EACH ROW EXECUTE PROCEDURE public.handle_new_user();
    END IF;
END $$;

-- ==========================================
-- SAFE RECOVERY PROCEDURE
-- ==========================================
-- If this migration needs to be rolled back, use the following procedure to
-- preserve pre-existing objects:
--
-- 1. Before running this migration, record the state:
--    SELECT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'handle_new_user' AND pronamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')) AS function_existed;
--    SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'on_auth_user_created' AND tgrelid = 'auth.users'::regclass) AS trigger_existed;
--
-- 2. If rollback is needed:
--    - If function_existed = false, drop the function: DROP FUNCTION IF EXISTS public.handle_new_user();
--    - If trigger_existed = false, drop the trigger: DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
--    - If either existed before, do NOT drop them (they are pre-existing objects).
--
-- This ensures we only remove objects created by this migration, preserving
-- any pre-existing function or trigger.
