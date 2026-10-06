-- Add profile columns to users table for Account Settings
-- These columns store personal information editable by the user

ALTER TABLE public.users
ADD COLUMN IF NOT EXISTS full_name TEXT,
ADD COLUMN IF NOT EXISTS phone TEXT,
ADD COLUMN IF NOT EXISTS company TEXT,
ADD COLUMN IF NOT EXISTS job_title TEXT,
ADD COLUMN IF NOT EXISTS country TEXT;

-- Backfill full_name from user_metadata for existing users who logged in via Google
UPDATE public.users u
SET full_name = COALESCE(
  NULLIF(raw_user_meta_data->>'full_name', ''),
  NULLIF(raw_user_meta_data->>'name', '')
)
FROM auth.users au
WHERE u.id = au.id
  AND u.full_name IS NULL;
