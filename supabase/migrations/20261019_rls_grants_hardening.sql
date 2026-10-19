-- 20261019_rls_grants_hardening.sql
-- Lock the existing application tables down to the access paths the code
-- actually uses, and remove the public (USING / WITH CHECK (true)) policies.
--
-- Traced evidence for every privilege kept or removed lives in the data-access
-- map delivered with this migration. Summary of the rule applied:
--
--   * No browser client touches any table. Verified: the only Supabase browser
--     client in the app is src/utils/supabase/client.ts, imported by exactly two
--     files (src/app/login/LoginClient.tsx, src/app/page-client.tsx), and both
--     call supabase.auth.* only — no .from() anywhere in client code. The
--     dashboard talks to /api/* routes with fetch(); public/widget.js calls only
--     /api/bots/<id>/config, and the embed page calls /api/chat*, whose server
--     routes hold a service-role client that BYPASSES RLS.
--     So `anon` needs zero table privileges.
--   * The operations that execute as `authenticated` (SSR user-scoped client)
--     and must keep working:
--       bots  SELECT / INSERT            (src/app/api/bots/route.ts:27,123)
--       users SELECT / UPDATE            (src/app/api/user/profile/route.ts:16,57)
--       subscriptions SELECT (own row)   (src/utils/billing/entitlements.ts:97
--                                         called with the user client)
--       team_members SELECT (own rows)   — not queried directly, but required
--                                         because the bots policy subquery runs
--                                         with the calling user's privileges;
--                                         see section 2d.
--     Everything else is service-role only.
--
-- Data safety: this migration contains no DELETE, TRUNCATE, DROP TABLE or
-- DROP COLUMN. Policies and grants are metadata only. It is re-runnable: each
-- step checks the live catalog before acting.

-- ==========================================================================
-- 0. Environment assertions.
-- ==========================================================================
-- service_role bypasses RLS (rolbypassrls) and inherits the anon +
-- authenticated memberships, so it never needs its own grants. If either
-- assumption is false in this project the locks below would break every
-- server route, so we refuse to continue instead of discovering that later.
DO $$
DECLARE
    v_bypass TEXT;
    v_web TEXT;
BEGIN
    SELECT string_agg(rolname, ', ') INTO v_bypass
    FROM pg_roles
    WHERE rolname = 'service_role' AND NOT rolbypassrls;
    IF v_bypass IS NOT NULL THEN
        RAISE EXCEPTION 'service_role does not have rolbypassrls. Locking tables against anon/authenticated would break every server route. Aborting.';
    END IF;

    SELECT string_agg(rolname, ', ') INTO v_web
    FROM pg_roles
    WHERE rolname IN ('anon','authenticated') AND (rolbypassrls OR rolsuper);
    IF v_web IS NOT NULL THEN
        RAISE EXCEPTION 'anon/authenticated holds superuser or bypassrls (%). RLS could not constrain it and this migration''s assumptions are invalid. Aborting.', v_web;
    END IF;
END $$;

-- ==========================================================================
-- 1. Remove every policy on the service-role-only tables.
-- ==========================================================================
-- A policy can only widen a row set, never narrow a table privilege, and these
-- tables have no RLS-path reader. Dropping all of them guarantees the known
-- "Allow public …" policies and any other permissive variant are gone without
-- hardcoding names that may differ between environments.
DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT schemaname, tablename, policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename IN (
              'chat_sessions','chat_messages','website_data','message_feedback',
              'ingestion_jobs','bot_analytics','user_subscriptions','bot_blocked_question_examples')
    LOOP
        EXECUTE format('DROP POLICY %I ON %I.%I',
                       v_rec.policyname, v_rec.schemaname, v_rec.tablename);
    END LOOP;
END $$;

-- ==========================================================================
-- 2. Replace the policies on the owner/agent-scoped tables.
-- ==========================================================================
-- leads keeps real owner-or-agent scoping: 20261010 section 3 defines it that
-- way and the handoff dashboard depends on it. Note that RLS policy expressions
-- are NOT privilege-checked (they behave like view rules), so `authenticated`
-- may reference team_members here even though it holds no grant on that table.
DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT schemaname, tablename, policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename IN ('leads','users','bots','team_members')
    LOOP
        EXECUTE format('DROP POLICY %I ON %I.%I',
                       v_rec.policyname, v_rec.schemaname, v_rec.tablename);
    END LOOP;
END $$;

-- 2a. leads — service-role-only. The dashboard reads and writes leads through
-- supabaseAdmin (api/bots/[botId]/leads/route.ts:31,75) and the widget writes
-- through /api/chat/lead, so no RLS-path consumer exists.
-- Guarded because this migration is designed to run BEFORE 20261010, which is
-- what creates the table; an unguarded ALTER TABLE would abort with 42P01.
DO $$
BEGIN
    IF to_regclass('public.leads') IS NOT NULL THEN
        ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
    ELSE
        RAISE NOTICE 'public.leads does not exist yet (created by 20261010) — nothing to lock here';
    END IF;
END $$;

-- 2b. users — own profile only. INSERT stays unavailable: rows are created by
-- the on_auth_user_created trigger, which runs as a SECURITY DEFINER function.
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can read own profile" ON public.users
  FOR SELECT TO authenticated
  USING (id = auth.uid());

CREATE POLICY "Users can update own profile" ON public.users
  FOR UPDATE TO authenticated
  USING (id = auth.uid())
  WITH CHECK (id = auth.uid());

-- 2c. bots — owner write, owner-or-agent read. Mirrors supabase/schema.sql:143-170
-- and src/utils/access.ts:56-90 exactly, including 'pending' membership, which
-- access.ts:29-31 documents as safe because the session can only exist after the
-- invitee proved email ownership.
ALTER TABLE public.bots ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Owners and agents can view bots" ON public.bots
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR EXISTS (
        SELECT 1 FROM public.team_members tm
        WHERE tm.owner_id = bots.user_id
          AND tm.user_id = auth.uid()
          AND tm.status IN ('pending','accepted')
    )
  );

CREATE POLICY "Owners can insert their own bots" ON public.bots
  FOR INSERT TO authenticated
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "Owners can update their own bots" ON public.bots
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

CREATE POLICY "Owners can delete their own bots" ON public.bots
  FOR DELETE TO authenticated
  USING (user_id = auth.uid());

-- 2d. team_members — every SERVER read goes through supabaseAdmin
-- (src/utils/access.ts:41,73, api/team/route.ts:24, api/auth/callback:75), but
-- this table still needs one scoped policy, and the reason is the bots SELECT
-- policy above. PostgreSQL runs "policy expressions ... as part of the query
-- and with the privileges of the user running the query"
-- (docs/current/ddl-rowsecurity.html), and a table with RLS enabled and no
-- policy is default-deny for a non-bypassing role. So if team_members kept zero
-- policies, the EXISTS (SELECT 1 FROM public.team_members …) inside the bots
-- policy would match nothing for an agent, and team workspaces would silently
-- show an empty bot list. Locking the table down further than this would break
-- legitimate owner/agent access, which the brief forbids.
-- Scoping: a user sees only rows about themselves — their own invitation, or
-- the membership rows of a team they own. No cross-tenant visibility.
ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Owners and members can view their own team rows" ON public.team_members
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR owner_id = auth.uid());

-- ==========================================================================
-- 3. Enable RLS on the tables that currently have it disabled.
-- ==========================================================================
-- Safe because the table-level REVOKE in section 4 already denies anon and
-- authenticated; this closes the gap for any role that holds a direct grant.
-- Note: with RLS enabled and zero policies, a non-bypassing role can read and
-- write nothing — which is exactly the intent for these tables.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.chat_messages'::regclass) THEN
        ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.chat_sessions'::regclass) THEN
        ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class WHERE oid = 'public.bot_analytics'::regclass) THEN
        ALTER TABLE public.bot_analytics ENABLE ROW LEVEL SECURITY;
    END IF;
END $$;

DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT c.relname
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname IN ('chat_sessions','chat_messages','bot_analytics')
          AND NOT c.relrowsecurity
    LOOP
        RAISE NOTICE 'RLS still disabled on public.% — not expected after this step', v_rec.relname;
    END LOOP;
END $$;

-- ==========================================================================
-- 4. Table-level privileges. This is the layer that actually blocks writes.
-- ==========================================================================
-- RLS policies do not grant or revoke table privileges, so the public
-- USING (true) policies were only dangerous because anon/authenticated also
-- hold broad grants. Both layers are closed here.
--
-- Target state, derived from the access map:
--   anon          nothing
--   authenticated bots  SELECT, INSERT
--                 users SELECT, UPDATE
--                 team_members SELECT   (needed by the bots policy subquery, 2d)
--                 everything else  no table privilege at all
--   service_role  full (belt-and-braces; it already bypasses RLS)
--
-- Each locked table is revoked to nothing for authenticated, then granted back
-- exactly the privileges in the target list. Declarative, so the list above is
-- the only place the answer lives.
DO $$
DECLARE
    v_rec  RECORD;
    v_grant TEXT;
BEGIN
    FOR v_rec IN
        SELECT c.relname AS tbl
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND c.relname IN (
              'bots','users','team_members','leads','chat_sessions','chat_messages',
              'website_data','message_feedback','ingestion_jobs','bot_analytics',
              'user_subscriptions','bot_blocked_question_examples','user_profiles')
    LOOP
        IF to_regclass('public.' || v_rec.tbl) IS NULL THEN
            CONTINUE;   -- optional table absent from this project
        END IF;

        -- The target privilege set for authenticated, or NULL for none.
        v_grant := CASE v_rec.tbl
                       WHEN 'bots'         THEN 'SELECT, INSERT'
                       WHEN 'users'        THEN 'SELECT, UPDATE'
                       WHEN 'team_members' THEN 'SELECT'
                       ELSE NULL
                   END;

        EXECUTE format('REVOKE ALL ON public.%I FROM anon', v_rec.tbl);
        EXECUTE format('REVOKE ALL ON public.%I FROM authenticated', v_rec.tbl);

        IF v_grant IS NOT NULL THEN
            EXECUTE format('GRANT %s ON public.%I TO authenticated', v_grant, v_rec.tbl);
        END IF;

        EXECUTE format('GRANT ALL ON public.%I TO service_role', v_rec.tbl);
    END LOOP;
END $$;

-- Restore full rights on EVERY public table for service_role, including tables
-- this migration does not lock (billing tables may not exist yet, and any table
-- added later must not be silently orphaned). service_role carries BYPASSRLS, so
-- these grants widen no row set — they only keep the server routes working after
-- the REVOKEs above removed the privileges it inherited as a member of
-- anon/authenticated.
DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT c.relname AS tbl
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
    LOOP
        EXECUTE format('GRANT ALL ON public.%I TO service_role', v_rec.tbl);
    END LOOP;
END $$;

-- ==========================================================================
-- 5. Lock future application tables at creation time.
-- ==========================================================================
-- Without this, any table created by postgres inherits the project's broad
-- default grants and reintroduces the same hole one migration later.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON TABLES FROM anon;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON TABLES FROM authenticated;

-- ==========================================================================
-- 6. Function execute rights.
-- ==========================================================================
-- The RAG match_* functions take an optional filter_bot_id; the hardening in
-- 20260928/20261003 raises when it is NULL, but only service_role should ever
-- reach them. claim/recover are created later by 20261014/20261015, which set
-- their own REVOKE/GRANT; listing them here is a forward-safe no-op today.
DO $$
DECLARE
    v_rec RECORD;
BEGIN
    FOR v_rec IN
        SELECT p.oid::regprocedure AS sig, p.proname AS name
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN ('match_documents','match_documents_fts','match_documents_hybrid',
                            'claim_checkout_attempt','recover_checkout_attempt')
    LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_rec.sig);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role, postgres', v_rec.sig);
    END LOOP;
END $$;

-- handle_new_user is a trigger function (prorettype = trigger) and therefore is
-- never callable over PostgREST. Still, deny execute to browser roles rather
-- than relying on that alone.
DO $$
DECLARE
    v_oid OID;
BEGIN
    SELECT p.oid INTO v_oid
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'handle_new_user';

    IF v_oid IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_oid::regprocedure);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role, postgres', v_oid::regprocedure);
    END IF;
END $$;

-- ==========================================================================
-- 7. Verification (read-only; raises on an unexpected end state).
-- ==========================================================================
DO $$
DECLARE
    v_count INT;
BEGIN
    -- No policy may remain on a locked table that admits every row, or that
    -- targets every role including anon.
    SELECT count(*) INTO v_count
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('chat_sessions','chat_messages','website_data','message_feedback',
                        'ingestion_jobs','bot_analytics','leads','team_members','user_subscriptions')
      AND (roles::text = '{public}' OR roles::text LIKE '%anon%');
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: % policy row(s) still reach anon/public on locked tables', v_count;
    END IF;

    -- anon must hold no table privilege anywhere in public. This deliberately
    -- covers tables outside the locked list, so a billing table created after
    -- this migration with broad defaults is still caught here.
    SELECT count(*) INTO v_count
    FROM information_schema.role_table_grants
    WHERE table_schema = 'public' AND grantee = 'anon';
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: % anon table grant(s) remain in public', v_count;
    END IF;

    -- authenticated must hold only the exact target sets. Anything else means a
    -- table was missed or an unexpected default privilege leaked in.
    --
    -- Billing tables are excluded deliberately: this migration is designed to
    -- run BEFORE 20261010/20261013 create them, and 20261019_billing_
    -- entitlements_hardening.sql owns their grants and verification.
    SELECT count(*) INTO v_count FROM (
        SELECT table_name,
               string_agg(DISTINCT privilege_type, ',' ORDER BY privilege_type) AS privs
        FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND grantee = 'authenticated'
          AND table_name NOT IN ('subscriptions','billing_history','checkout_attempts')
        GROUP BY table_name
    ) g
    WHERE NOT (
        (g.table_name = 'bots'         AND g.privs = 'INSERT,SELECT')
     OR (g.table_name = 'users'        AND g.privs = 'SELECT,UPDATE')
     OR (g.table_name = 'team_members' AND g.privs = 'SELECT')
    );
    IF v_count > 0 THEN
        RAISE EXCEPTION 'Verification failed: % authenticated privilege set(s) outside the target model', v_count;
    END IF;

    -- service_role is a member of anon and authenticated, so the REVOKEs above
    -- also stripped its inherited rights. It must hold every privilege again or
    -- every server route breaks with 42501.
    SELECT count(*) INTO v_count
    FROM information_schema.role_table_grants g
    WHERE g.table_schema = 'public' AND g.grantee = 'service_role'
      AND g.privilege_type = 'SELECT'
      AND g.table_name IN (SELECT c.relname FROM pg_class c
                           JOIN pg_namespace n ON n.oid = c.relnamespace
                           WHERE n.nspname = 'public' AND c.relkind = 'r');
    IF v_count < (SELECT count(*) FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'r') THEN
        RAISE EXCEPTION 'Verification failed: service_role lacks SELECT on % public table(s)',
            (SELECT count(*) FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relkind = 'r') - v_count;
    END IF;
END $$;
