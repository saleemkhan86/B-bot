import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { rateLimit } from '@/utils/rateLimit';
import { isMissingRelation, type TeamMemberRow } from '@/utils/access';

export const dynamic = 'force-dynamic';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * GET /api/team — list the authenticated owner's team members and invitations.
 * Agents can only ever match rows they own (none), so they get an empty list.
 */
export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { data: members, error } = await supabaseAdmin
      .from('team_members')
      .select('*')
      .eq('owner_id', user.id)
      .order('invited_at', { ascending: false });

    if (error) {
      if (isMissingRelation(error)) {
        return NextResponse.json({ error: 'Team members are not set up yet. Apply the 20261007_team_members migration.' }, { status: 503 });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ members: members ?? [] });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error fetching team members';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/**
 * POST /api/team — invite a team member (Agent role) by email.
 * Owner-only. Sends the invitation from the server with Admin APIs.
 */
export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // The requester must be an owner in their own workspace — membership rows
    // can only be created for owner_id = authenticated user, so agents can
    // never invite on someone else's behalf.
    const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    if (!rateLimit(`team-invite:owner:${user.id}`, 20, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many invitations sent. Please try again later.' }, { status: 429 });
    }
    if (!rateLimit(`team-invite:ip:${ip}`, 30, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many invitations sent. Please try again later.' }, { status: 429 });
    }

    const body = await req.json().catch(() => ({}));
    const email = String(body.email ?? '').trim().toLowerCase();

    if (!EMAIL_RE.test(email) || email.length > 254) {
      return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 });
    }
    if (!rateLimit(`team-invite:email:${email}`, 5, 60 * 60 * 1000)) {
      return NextResponse.json({ error: 'Too many invitations for this email. Please try again later.' }, { status: 429 });
    }
    if (email === (user.email ?? '').toLowerCase()) {
      return NextResponse.json({ error: 'You cannot invite yourself as a team member.' }, { status: 400 });
    }

    // Agent-only accounts (invited members with no workspace of their own)
    // cannot invite anyone.
    const { data: agentRows, error: agentErr } = await supabaseAdmin
      .from('team_members')
      .select('id')
      .eq('user_id', user.id)
      .in('status', ['pending', 'accepted'])
      .limit(1);
    if (agentErr && !isMissingRelation(agentErr)) {
      return NextResponse.json({ error: agentErr.message }, { status: 500 });
    }
    if (agentRows?.length) {
      const { count: ownBots } = await supabaseAdmin
        .from('bots')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id);
      if (!ownBots) {
        return NextResponse.json({ error: 'Only workspace owners can invite team members.' }, { status: 403 });
      }
    }

    const origin = req.nextUrl.origin;
    const redirectUrl = `${origin}/auth/callback?next=/`;

    // Existing membership in this workspace?
    const { data: existingRows, error: existingErr } = await supabaseAdmin
      .from('team_members')
      .select('*')
      .eq('owner_id', user.id)
      .ilike('email', email)
      .limit(1);

    if (existingErr && !isMissingRelation(existingErr)) {
      return NextResponse.json({ error: existingErr.message }, { status: 500 });
    }
    if (existingErr && isMissingRelation(existingErr)) {
      return NextResponse.json({ error: 'Team members are not set up yet. Apply the 20261007_team_members migration.' }, { status: 503 });
    }
    const existing = existingRows?.[0] as TeamMemberRow | undefined;

    if (existing?.status === 'accepted') {
      return NextResponse.json({ error: 'That email is already an active team member.' }, { status: 409 });
    }
    if (existing?.status === 'pending') {
      // Duplicate invitation — resend the sign-in email instead of failing.
      await supabaseAdmin.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: false, emailRedirectTo: redirectUrl },
      });
      return NextResponse.json({ member: existing, resent: true });
    }

    // Resolve the auth user to attach the membership to.
    let authUserId: string | null = null;

    if (existing?.status === 'revoked') {
      // Re-invite a previously revoked member: reuse their account.
      authUserId = existing.user_id;
      // Clear any revocation ban before re-sending.
      await supabaseAdmin.auth.admin.updateUserById(authUserId, { ban_duration: 'none' });
    } else {
      const { data: invited, error: inviteErr } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, {
        redirectTo: redirectUrl,
      });

      if (invited?.user) {
        authUserId = invited.user.id;
      } else if (inviteErr && (inviteErr.code === 'email_exists' || /already registered|already been registered/i.test(inviteErr.message))) {
        // Email already has an account (e.g. an existing Google owner login).
        // generateLink returns the existing user without sending an email;
        // we then send them a magic-link sign-in email instead of an invite.
        console.log('[team] email already exists, using magic-link fallback for:', email);
        const { data: linked, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
          type: 'magiclink',
          email,
          options: { redirectTo: redirectUrl },
        });
        if (linkErr || !linked?.user) {
          console.error('[team] generateLink failed:', linkErr?.message ?? 'no user');
          return NextResponse.json({ error: 'Failed to invite that email address.' }, { status: 502 });
        }
        authUserId = linked.user.id;
        // A previous revocation may have banned a dedicated agent account whose
        // membership row was since removed. Clear that ban so re-inviting works,
        // but never unban an account that owns its own workspace.
        const { count: existingOwnsBots } = await supabaseAdmin
          .from('bots')
          .select('id', { count: 'exact', head: true })
          .eq('user_id', authUserId);
        if (!existingOwnsBots) {
          const { error: unbanErr } = await supabaseAdmin.auth.admin.updateUserById(authUserId, {
            ban_duration: 'none',
          });
          if (unbanErr) {
            console.error('[team] failed to clear ban on re-invited account:', unbanErr.message);
          }
        }
        const { error: otpErr } = await supabaseAdmin.auth.signInWithOtp({
          email,
          options: { shouldCreateUser: false, emailRedirectTo: redirectUrl },
        });
        if (otpErr) {
          console.error('[team] signInWithOtp for existing user failed:', otpErr.message);
          return NextResponse.json({ error: 'Failed to send the sign-in email.' }, { status: 502 });
        }
      } else if (inviteErr) {
        const rateLimited =
          inviteErr.code === 'over_email_send_rate_limit' || /rate limit/i.test(inviteErr.message ?? '');
        // Log the Supabase error code/status only — never tokens or magic links.
        console.error(
          `[team] inviteUserByEmail failed (code=${inviteErr.code ?? 'unknown'} status=${inviteErr.status ?? 'unknown'} rateLimited=${rateLimited})`
        );
        return NextResponse.json(
          {
            error: rateLimited
              ? 'The email provider is rate limited right now. Please try again in an hour.'
              : 'Failed to send the invitation. Please try again later.',
            code: inviteErr.code ?? 'invite_failed',
          },
          { status: rateLimited ? 429 : 502 }
        );
      }
    }

    if (!authUserId) {
      return NextResponse.json({ error: 'Failed to create the invitation.' }, { status: 502 });
    }

    // If re-inviting a revoked member, make sure the magic link goes out too.
    if (existing?.status === 'revoked') {
      const { error: otpErr } = await supabaseAdmin.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: false, emailRedirectTo: redirectUrl },
      });
      if (otpErr) {
        console.error('[team] signInWithOtp for revoked member failed:', otpErr.message);
      }
    }

    const { data: member, error: upsertErr } = await supabaseAdmin
      .from('team_members')
      .upsert(
        {
          owner_id: user.id,
          user_id: authUserId,
          email,
          role: 'agent',
          status: 'pending',
          invited_at: new Date().toISOString(),
          accepted_at: null,
        },
        { onConflict: 'owner_id,user_id' }
      )
      .select('*')
      .single();

    if (upsertErr) {
      console.error('[team] membership upsert failed:', upsertErr.message);
      return NextResponse.json({ error: upsertErr.message }, { status: 500 });
    }

    return NextResponse.json({ member }, { status: 201 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error inviting team member';
    console.error('[team] unexpected error:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
