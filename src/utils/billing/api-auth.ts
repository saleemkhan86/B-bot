import { supabaseAdmin } from '@/utils/supabase/admin';
import { createClient } from '@/utils/supabase/server';
import { bearerTokenFrom } from './checkout-config';

/**
 * Resolve the caller of a billing API route.
 *
 * The dashboard sends its `@supabase/ssr` cookie session; the commercial site is
 * a different origin with its own session storage, so it sends the access token
 * as a bearer header instead. Both paths are verified by Supabase's auth server
 * (`getUser(token)` round-trips to /user), never by decoding the JWT here — a
 * token supplied by a browser is an untrusted claim until the server says so.
 */
export async function resolveRequestUser(req: Request) {
  const token = bearerTokenFrom(req);

  if (token) {
    const { data, error } = await supabaseAdmin.auth.getUser(token);
    if (error || !data.user) return null;
    return data.user;
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return user ?? null;
}
