import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { rateLimit } from '@/utils/rateLimit';
import { ACTIVE_MEMBER_STATUSES, isMissingRelation } from '@/utils/access';

export const dynamic = 'force-dynamic';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * POST /api/auth/team-signin
 * Sends a magic-link / OTP email to an INVITED team member only.
 * Never creates accounts (shouldCreateUser: false) and returns a generic
 * response for unknown emails to avoid account enumeration.
 */
export async function POST(req: NextRequest) {
  try {
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    if (!rateLimit(`team-signin:ip:${ip}`, 10, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many attempts. Please try again later.' }, { status: 429 });
    }

    const body = await req.json().catch(() => ({}));
    const email = String(body.email ?? '').trim().toLowerCase();

    if (!EMAIL_RE.test(email) || email.length > 254) {
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }

    if (!rateLimit(`team-signin:email:${email}`, 3, 10 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many attempts for this email. Please try again later.' }, { status: 429 });
    }

    // Only emails with an active (non-revoked) invitation may receive a sign-in email.
    const { data: memberships, error } = await supabaseAdmin
      .from('team_members')
      .select('user_id')
      .ilike('email', email)
      .in('status', [...ACTIVE_MEMBER_STATUSES])
      .limit(1);

    if (error && !isMissingRelation(error)) {
      console.error('[team-signin] membership lookup failed:', error.message);
      return NextResponse.json({ error: 'Unable to process sign-in right now.' }, { status: 500 });
    }

    const membership = memberships?.[0];
    if (membership) {
      const origin = req.nextUrl.origin;
      const { error: otpErr } = await supabaseAdmin.auth.signInWithOtp({
        email,
        options: {
          shouldCreateUser: false,
          emailRedirectTo: `${origin}/auth/callback?next=/`,
        },
      });
      if (otpErr) {
        // Supabase may rate-limit email sends; keep the response generic.
        console.error('[team-signin] signInWithOtp failed:', otpErr.message);
      }
    }

    // Generic success regardless of membership to prevent email enumeration.
    return NextResponse.json({
      sent: true,
      message: 'If that email has been invited to a team, a sign-in link has been sent.',
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Team sign-in error';
    console.error('[team-signin] unexpected error:', msg);
    return NextResponse.json({ error: 'Unable to process sign-in right now.' }, { status: 500 });
  }
}
