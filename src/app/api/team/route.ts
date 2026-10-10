import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { supabaseAdmin } from '@/utils/supabase/admin';
import { rateLimit } from '@/utils/rateLimit';
import { generateMemberPassword } from '@/utils/password';
import { isMissingRelation, type TeamMemberRow } from '@/utils/access';

export const dynamic = 'force-dynamic';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * GET /api/team — list the authenticated owner's team members.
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
 * POST /api/team — provision a team member (Agent role) for the caller's own
 * workspace and return a generated password exactly once.
 *
 * No email is sent: the owner relays the credential to the member directly.
 * This keeps invitations working without SMTP while preserving the invariant
 * that membership is only ever created for owner_id = authenticated user, so
 * an agent can never invite into someone else's workspace.
 */
export async function POST(req: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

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

    // Existing membership in this workspace?
    const { data: existingRows, error: existingErr } = await supabaseAdmin
      .from('team_members')
      .select('*')
      .eq('owner_id', user.id)
      .ilike('email', email)
      .limit(1);

    if (existingErr && isMissingRelation(existingErr)) {
      return NextResponse.json({ error: 'Team members are not set up yet. Apply the 20261007_team_members migration.' }, { status: 503 });
    }
    if (existingErr) {
      return NextResponse.json({ error: existingErr.message }, { status: 500 });
    }
    const existing = existingRows?.[0] as TeamMemberRow | undefined;

    if (existing?.status === 'accepted') {
      return NextResponse.json(
        { error: 'That email is already an active team member. Use Reset password to rotate their credential.' },
        { status: 409 }
      );
    }

    const password = generateMemberPassword();
    let authUserId: string | null = null;

    const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });

    if (created?.user) {
      authUserId = created.user.id;
    } else if (createErr && (createErr.code === 'email_exists' || createErr.code === 'user_already_exists')) {
      // The mailbox already has an auth account (a past invitation, or a Google
      // owner login). Adopt it only when it is not somebody's own workspace.
      const { data: probe, error: probeErr } = await supabaseAdmin.auth.admin.generateLink({
        type: 'magiclink',
        email,
      });
      const existingUserId = probe?.user?.id ?? null;
      if (probeErr || !existingUserId) {
        console.error('[team] could not resolve existing auth user (code=%s)', probeErr?.code ?? 'unknown');
        return NextResponse.json({ error: 'Failed to prepare that account. Please try again.' }, { status: 502 });
      }

      const { count: targetOwnsBots } = await supabaseAdmin
        .from('bots')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', existingUserId);

      if (targetOwnsBots) {
        // Never overwrite the credential of a real workspace owner.
        return NextResponse.json(
          { error: 'That email already owns a B.bot workspace and cannot be added as a team member.' },
          { status: 409 }
        );
      }

      const { error: pwErr } = await supabaseAdmin.auth.admin.updateUserById(existingUserId, {
        password,
        email_confirm: true,
        ban_duration: 'none',
      });
      if (pwErr) {
        console.error('[team] failed to set password on existing account (code=%s)', pwErr.code ?? 'unknown');
        return NextResponse.json({ error: 'Failed to prepare that account. Please try again.' }, { status: 502 });
      }
      authUserId = existingUserId;
    } else if (createErr) {
      // Never log the credential itself; the code is what matters here.
      console.error('[team] createUser failed (code=%s status=%s)', createErr.code ?? 'unknown', createErr.status ?? 'unknown');
      return NextResponse.json(
        { error: 'Failed to create the team account. Please try again later.', code: createErr.code ?? 'provision_failed' },
        { status: 502 }
      );
    }

    if (!authUserId) {
      return NextResponse.json({ error: 'Failed to create the team account.' }, { status: 502 });
    }

    const { data: member, error: upsertErr } = await supabaseAdmin
      .from('team_members')
      .upsert(
        {
          owner_id: user.id,
          user_id: authUserId,
          email,
          role: 'agent',
          status: 'accepted',
          invited_at: existing?.invited_at ?? new Date().toISOString(),
          accepted_at: new Date().toISOString(),
        },
        { onConflict: 'owner_id,user_id' }
      )
      .select('*')
      .single();

    if (upsertErr) {
      console.error('[team] membership upsert failed:', upsertErr.message);
      return NextResponse.json({ error: upsertErr.message }, { status: 500 });
    }

    // Returned once, never persisted, never logged.
    return NextResponse.json({ member, password }, { status: existing ? 200 : 201 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Error creating team member';
    console.error('[team] unexpected error:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
