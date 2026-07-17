import { createBrowserClient } from '@supabase/ssr'

export function createClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

  // Fallback to placeholder keys during build time SSR / prerendering
  // if environment variables are not supplied.
  if (!url || !key) {
    return createBrowserClient(
      url || 'https://placeholder-url.supabase.co',
      key || 'placeholder-key'
    );
  }

  return createBrowserClient(url, key);
}
