-- B.bot Team Members (invite-only Agent role)
-- Date: 2026-10-07
-- Purpose:
--   Adds a workspace membership table linking invited agents to an owner's
--   workspace (workspace = owner's public.users row; bots belong to owners via
--   bots.user_id). Updates RLS so team members get READ access to the owner's
--   bots/conversations and may reply/handle handoffs, while all mutations of
--   bot configuration, knowledge, and membership remain owner-only.
--
-- NOTE: public.leads is accessed exclusively server-side with the service-role
-- key after an explicit bot-access check, so no leads policy change is needed.

-- ==========================================
-- 1. TEAM MEMBERS TABLE
-- ==========================================
CREATE TABLE IF NOT EXISTS public.team_members (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    owner_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'agent' CHECK (role IN ('agent')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked')),
    invited_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    accepted_at TIMESTAMP WITH TIME ZONE,
    UNIQUE (owner_id, user_id)
);

CREATE INDEX IF NOT EXISTS team_members_user_idx ON public.team_members (user_id);
CREATE INDEX IF NOT EXISTS team_members_owner_idx ON public.team_members (owner_id);
CREATE INDEX IF NOT EXISTS team_members_email_idx ON public.team_members (lower(email));

ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Owners manage their team members" ON public.team_members;
CREATE POLICY "Owners manage their team members"
ON public.team_members
FOR ALL
USING (owner_id = auth.uid())
WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS "Members can view their own membership" ON public.team_members;
CREATE POLICY "Members can view their own membership"
ON public.team_members
FOR SELECT
USING (user_id = auth.uid());

-- ==========================================
-- 2. BOTS POLICIES (split read from write)
-- ==========================================
-- Owners keep full control. Team members (pending invite or accepted, i.e. not
-- revoked) get SELECT only. 'pending' is safe because a session for that
-- user_id can only exist after the invitee proves email ownership.

DROP POLICY IF EXISTS "Users can manage their own bots" ON public.bots;

CREATE POLICY "Owners and team members can view bots"
ON public.bots
FOR SELECT
USING (
    auth.uid() = user_id
    OR EXISTS (
        SELECT 1 FROM public.team_members tm
        WHERE tm.owner_id = bots.user_id
          AND tm.user_id = auth.uid()
          AND tm.status IN ('pending', 'accepted')
    )
);

CREATE POLICY "Owners can insert their own bots"
ON public.bots
FOR INSERT
WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Owners can update their own bots"
ON public.bots
FOR UPDATE
USING (auth.uid() = user_id)
WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Owners can delete their own bots"
ON public.bots
FOR DELETE
USING (auth.uid() = user_id);

-- ==========================================
-- 3. CHAT SESSIONS POLICIES
-- ==========================================
DROP POLICY IF EXISTS "Users can view sessions of their bots" ON public.chat_sessions;

CREATE POLICY "Owners and team members can view sessions"
ON public.chat_sessions
FOR SELECT
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_sessions.bot_id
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

CREATE POLICY "Owners and team members can update sessions"
ON public.chat_sessions
FOR UPDATE
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_sessions.bot_id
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

CREATE POLICY "Owners and team members can insert sessions"
ON public.chat_sessions
FOR INSERT
WITH CHECK (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_sessions.bot_id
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

CREATE POLICY "Owners can delete sessions"
ON public.chat_sessions
FOR DELETE
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_sessions.bot_id
          AND bots.user_id = auth.uid()
    )
);

-- ==========================================
-- 4. CHAT MESSAGES POLICIES
-- ==========================================
DROP POLICY IF EXISTS "Users can view messages of their bots" ON public.chat_messages;

CREATE POLICY "Owners and team members can view messages"
ON public.chat_messages
FOR SELECT
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_messages.bot_id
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

CREATE POLICY "Owners and team members can insert messages"
ON public.chat_messages
FOR INSERT
WITH CHECK (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_messages.bot_id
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

CREATE POLICY "Owners can update messages"
ON public.chat_messages
FOR UPDATE
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_messages.bot_id
          AND bots.user_id = auth.uid()
    )
);

CREATE POLICY "Owners can delete messages"
ON public.chat_messages
FOR DELETE
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = chat_messages.bot_id
          AND bots.user_id = auth.uid()
    )
);

-- ==========================================
-- 5. WEBSITE DATA POLICIES (knowledge content)
-- ==========================================
DROP POLICY IF EXISTS "Users can manage website data for their bots" ON public.website_data;

CREATE POLICY "Owners and team members can view website data"
ON public.website_data
FOR SELECT
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = website_data.bot_id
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

CREATE POLICY "Owners can insert website data"
ON public.website_data
FOR INSERT
WITH CHECK (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = website_data.bot_id
          AND bots.user_id = auth.uid()
    )
);

CREATE POLICY "Owners can update website data"
ON public.website_data
FOR UPDATE
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = website_data.bot_id
          AND bots.user_id = auth.uid()
    )
);

CREATE POLICY "Owners can delete website data"
ON public.website_data
FOR DELETE
USING (
    EXISTS (
        SELECT 1 FROM public.bots
        WHERE bots.id = website_data.bot_id
          AND bots.user_id = auth.uid()
    )
);
