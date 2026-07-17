-- Supabase Database Schema for B.bot

-- Enable UUID extension if not already enabled
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ==========================================
-- TABLES
-- ==========================================

-- 1. Users Table (Linked to native Supabase Auth)
CREATE TABLE IF NOT EXISTS public.users (
    id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL PRIMARY KEY,
    email TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 2. Bots Table
CREATE TABLE IF NOT EXISTS public.bots (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    user_id UUID REFERENCES public.users(id) ON DELETE CASCADE NOT NULL,
    website_url TEXT NOT NULL,
    website_data TEXT, -- Long-form text column to hold compiled webpage content
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

-- 3. Chat Sessions Table (Tracks unique external website visitors per bot)
CREATE TABLE IF NOT EXISTS public.chat_sessions (
    id UUID DEFAULT uuid_generate_v4() PRIMARY KEY,
    bot_id UUID REFERENCES public.bots(id) ON DELETE CASCADE NOT NULL,
    visitor_identifier TEXT NOT NULL, -- To track unique external visitors (e.g., fingerprint, IP, or cookie ID)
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


-- ==========================================
-- ROW-LEVEL SECURITY (RLS) POLICIES
-- ==========================================

-- Enable RLS on all tables
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

-- 1. Users Policy
-- Users can only view and modify their own record
CREATE POLICY "Users can manage their own profile" 
ON public.users
FOR ALL 
USING (auth.uid() = id);

-- 2. Bots Policy
-- Users can only view and manage bots they created
CREATE POLICY "Users can manage their own bots" 
ON public.bots
FOR ALL 
USING (auth.uid() = user_id);

-- 3. Chat Sessions Policy
-- Users can only view chat sessions for their own bots
CREATE POLICY "Users can view sessions of their bots" 
ON public.chat_sessions
FOR ALL 
USING (
    EXISTS (
        SELECT 1 FROM public.bots 
        WHERE bots.id = chat_sessions.bot_id 
        AND bots.user_id = auth.uid()
    )
);

-- 4. Chat Messages Policy
-- Users can only view chat messages for their own bots
CREATE POLICY "Users can view messages of their bots" 
ON public.chat_messages
FOR ALL 
USING (
    EXISTS (
        SELECT 1 FROM public.bots 
        WHERE bots.id = chat_messages.bot_id 
        AND bots.user_id = auth.uid()
    )
);

-- ==========================================
-- TRIGGERS (Optional but recommended for auth sync)
-- ==========================================
-- Automatically create a user record in public.users when a new user signs up in Supabase Auth
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.users (id, email)
  VALUES (new.id, new.email);
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- Drop the trigger if it exists to avoid errors on multiple runs
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;

CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE PROCEDURE public.handle_new_user();
