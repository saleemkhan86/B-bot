import { NextResponse } from 'next/server'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { supabaseAdmin } from '@/utils/supabase/admin'
import type { EmailOtpType } from '@supabase/supabase-js'

export const dynamic = 'force-dynamic';

// OTP types that may arrive via token_hash. 'signup' is deliberately excluded
// so this route can never be used to create new accounts.
const ALLOWED_OTP_TYPES: EmailOtpType[] = ['invite', 'magiclink', 'email', 'recovery'];

// Only allow same-origin relative paths to prevent open redirects.
function safeRedirectPath(next: string | null): string {
  if (next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\')) {
    return next;
  }
  return '/';
}

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url)
  const code = searchParams.get('code')
  const tokenHash = searchParams.get('token_hash')
  const type = searchParams.get('type')
  const next = safeRedirectPath(searchParams.get('next'))

  const cookieStore = await cookies()
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) => {
              cookieStore.set(name, value, options)
            })
          } catch {
            // The `setAll` method was called from a Server Component.
            // This can be ignored if you have middleware refreshing
            // user sessions.
          }
        },
      },
    }
  )

  let userId: string | null = null
  let authError: unknown = null

  if (code) {
    // PKCE flow — Google OAuth and browser-initiated magic links.
    const { data, error } = await supabase.auth.exchangeCodeForSession(code)
    userId = data?.user?.id ?? null
    authError = error
  } else if (tokenHash && type && ALLOWED_OTP_TYPES.includes(type as EmailOtpType)) {
    // Implicit flow — invitation emails and server-initiated magic links.
    const { data, error } = await supabase.auth.verifyOtp({
      token_hash: tokenHash,
      type: type as EmailOtpType,
    })
    userId = data?.user?.id ?? null
    authError = error
  } else {
    authError = new Error('Missing code or token_hash parameter')
  }

  if (!authError && userId) {
    // First successful sign-in for an invited member marks the invitation accepted.
    try {
      await supabaseAdmin
        .from('team_members')
        .update({ status: 'accepted', accepted_at: new Date().toISOString() })
        .eq('user_id', userId)
        .eq('status', 'pending')
    } catch (err) {
      console.warn('[auth/callback] failed to mark membership accepted:', err)
    }
    return NextResponse.redirect(`${origin}${next}`)
  }

  if (authError) {
    console.warn('[auth/callback] session exchange failed:', authError)
  }

  // return the user to an error page with instructions
  return NextResponse.redirect(`${origin}/login?error=true`)
}
