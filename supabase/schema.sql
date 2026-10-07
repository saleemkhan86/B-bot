-- Supabase Database Schema for B.bot (Updated with Bot Factory, Design Customization, Handoff & Plan fields)

-- Enable UUID extension if not already enabled
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ==========================================
-- TABLES
-- ==========================================

-- 1. Users Table (Linked to native Supabase Auth)
CREATE TABLE IF NOT EXISTS public.users (
    id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL PRIMARY KEY,
    email TEXT,
    plan TEXT DEFAULT 'pro' NOT NULL, -- 'free' or 'pro' (Pro plan allows up to 2 bots)
    full_name TEXT,
    phone TEXT,
    company TEXT,
    job_title TEXT,
    country TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. Bots Table
CREATE TABLE IF NOT EXISTS public.bots (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    user_id UUID REFERENCES public.users(id) ON DELETE CASCADE NOT NULL,
    name TEXT DEFAULT 'My AI Assistant' NOT NULL,
    website_url TEXT NOT NULL,
    website_data TEXT, -- Long-form text column to hold compiled webpage content
    system_prompt TEXT DEFAULT 'You are a helpful AI customer support assistant.',
    ai_model TEXT DEFAULT 'gpt-4o-mini' NOT NULL, -- 'gpt-4o' or 'gpt-4o-mini'
    temperature NUMERIC DEFAULT 0.7 NOT NULL,
    confidence_threshold NUMERIC DEFAULT 0.5 NOT NULL,
    fallback_response TEXT DEFAULT 'I''m sorry, I don''t have that information.' NOT NULL,
    primary_color TEXT DEFAULT '#6366f1' NOT NULL,
    bubble_color TEXT DEFAULT '#f3f4f6' NOT NULL,
    container_background TEXT DEFAULT '#ffffff' NOT NULL,
    logo_url TEXT,
    launcher_style TEXT DEFAULT 'chat-bubble' NOT NULL,
    remove_branding BOOLEAN DEFAULT false NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 3. Chat Sessions Table (Tracks unique external website visitors per bot & handoff status)
CREATE TABLE IF NOT EXISTS public.chat_sessions (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    visitor_identifier TEXT NOT NULL, -- To track unique external visitors
    status TEXT DEFAULT 'active' NOT NULL, -- 'active', 'needs_human', 'resolved'
    priority BOOLEAN DEFAULT false NOT NULL,
    user_email TEXT,
    last_message_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 4. Chat Messages Table
CREATE TABLE IF NOT EXISTS public.chat_messages (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    session_id UUID REFERENCES public.chat_sessions(id) ON DELETE CASCADE NOT NULL,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    sender TEXT CHECK (sender IN ('user', 'bot')) NOT NULL,
    message_text TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 5. Ingestion Jobs Table (Tracks asynchronous website crawl & indexing jobs)
CREATE TABLE IF NOT EXISTS public.ingestion_jobs (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    tenant_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
    starting_url TEXT NOT NULL,
    status TEXT DEFAULT 'PENDING' NOT NULL CHECK (status IN ('PENDING', 'CRAWLING', 'PROCESSING', 'EMBEDDING', 'INDEXING', 'COMPLETED', 'FAILED')),
    pages_discovered INT DEFAULT 0 NOT NULL,
    pages_crawled INT DEFAULT 0 NOT NULL,
    pages_failed INT DEFAULT 0 NOT NULL,
    total_chunks INT DEFAULT 0 NOT NULL,
    total_chars INT DEFAULT 0 NOT NULL,
    error_message TEXT,
    details JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 6. Vector Store / Embeddings & Normalized Knowledge Chunks Table
CREATE TABLE IF NOT EXISTS public.website_data (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    tenant_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
    source_id TEXT,
    source_type TEXT DEFAULT 'website_crawl',
    source_url TEXT,
    canonical_url TEXT,
    page_title TEXT,
    heading TEXT,
    content_type TEXT DEFAULT 'general',
    content TEXT NOT NULL,
    embedding vector(1536),
    crawl_timestamp TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()),
    document_version INT DEFAULT 1,
    chunk_index INT DEFAULT 0,
    content_hash TEXT,
    chunk_hash TEXT,
    fts tsvector GENERATED ALWAYS AS (
        to_tsvector('english', coalesce(page_title, '') || ' ' || coalesce(heading, '') || ' ' || content)
    ) STORED,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 6. Team Members Table (invite-only Agent access to an owner's workspace)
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



-- ==========================================
-- ROW-LEVEL SECURITY (RLS) POLICIES
-- ==========================================

-- Enable RLS on all tables
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.website_data ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_members ENABLE ROW LEVEL SECURITY;

-- 1. Users Policy
CREATE POLICY "Users can manage their own profile" 
ON public.users
FOR ALL 
USING (auth.uid() = id);

-- 2. Bots Policies (owners full control; team members read-only)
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

-- 3. Chat Sessions Policies (team members may view and update for handoffs; delete is owner-only)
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

-- 4. Chat Messages Policies (team members may view and reply; edit/delete is owner-only)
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

-- 5. Website Data Policies (knowledge content: team members read-only)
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

-- 6. Team Members Policies
CREATE POLICY "Owners manage their team members"
ON public.team_members
FOR ALL
USING (owner_id = auth.uid())
WITH CHECK (owner_id = auth.uid());

CREATE POLICY "Members can view their own membership"
ON public.team_members
FOR SELECT
USING (user_id = auth.uid());

-- ==========================================
-- TRIGGERS & FUNCTIONS
-- ==========================================

-- Automatically create a user record in public.users when a new user signs up in Supabase Auth
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.users (id, email, plan)
  VALUES (new.id, new.email, 'pro')
  ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email;
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE PROCEDURE public.handle_new_user();
